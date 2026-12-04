'use strict';
// Автоответ рассылки: клиент ответил на сообщение — один раз отправляем ему заранее заданный текст.
// Очередь живёт в messages.auto_reply (pending → sending → sent | failed | skipped), поэтому переживает перезапуск.
const { db, logEvent } = require('./db');
const { client } = require('./greenapi');
const { renderTemplate, randInt } = require('./util');
const monitoring = require('./monitoring');

const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
const DELAY_MIN_MS = Math.max(0, num(process.env.AUTOREPLY_DELAY_MIN_SEC, 5)) * 1000;
const DELAY_MAX_MS = Math.max(DELAY_MIN_MS, num(process.env.AUTOREPLY_DELAY_MAX_SEC, 15) * 1000);
const TICK_MS = Math.max(20, num(process.env.AUTOREPLY_TICK_MS, 2000));
const GIVE_UP_MS = 30 * 60 * 1000; // нет рабочего номера дольше получаса — ответ уже неуместен

let timer = null;
let ticking = false;

/** Клиент написал: если у последней рассылки для него задан автоответ и он ещё не уходил — ставим в очередь */
async function schedule(phone) {
  const at = Date.now() + randInt(DELAY_MIN_MS, DELAY_MAX_MS);
  const r = await db.prepare(`UPDATE messages SET auto_reply = 'pending', auto_reply_at = ?
    WHERE id = (SELECT id FROM messages WHERE phone = ? AND sent_at IS NOT NULL ORDER BY sent_at DESC, id DESC LIMIT 1)
      AND auto_reply IS NULL
      AND EXISTS (SELECT 1 FROM campaigns c WHERE c.id = messages.campaign_id AND c.reply_text <> '')`).run(at, phone);
  return r.changes > 0;
}

async function sendOne(row) {
  const claimed = await db.prepare("UPDATE messages SET auto_reply = 'sending' WHERE id = ? AND auto_reply = 'pending'").run(row.id);
  if (!claimed.changes) return;
  const finish = (status) => db.prepare('UPDATE messages SET auto_reply = ? WHERE id = ?').run(status, row.id);
  try {
    const contact = await db.prepare('SELECT * FROM contacts WHERE id = ?').get(row.contact_id);
    if (contact?.opted_out) return void (await finish('skipped'));
    // отвечаем с того же номера, с которого писали; если он отключён — с любого рабочего
    const ready = await db.prepare("SELECT * FROM instances WHERE enabled = 1 AND state = 'authorized' ORDER BY id").all();
    const inst = ready.find((i) => i.id === row.instance_id) || ready[0];
    if (!inst) {
      if (Date.now() - row.auto_reply_at < GIVE_UP_MS) return void (await finish('pending')); // подождём, пока номер вернётся
      await finish('failed');
      await logEvent(`Автоответ для +${row.phone} не отправлен: нет подключённого номера WhatsApp`, 'warn');
      return;
    }
    let vars = {};
    try {vars = JSON.parse(contact?.vars || '{}') || {};} catch {/* пусто */}
    const text = renderTemplate(row.reply_text, { ...vars, name: contact?.name || '', phone: row.phone });
    if (!text) return void (await finish('skipped'));
    try {
      await client(inst).sendMessage(row.phone, text);
    } catch (e) {
      await finish('failed');
      await logEvent(`Автоответ для +${row.phone} не отправлен: ${String(e.message || e).slice(0, 300)}`, 'warn', inst.id);
      return;
    }
    await finish('sent');
    await db.prepare('INSERT INTO outbox(instance_id, phone, text, created_at) VALUES (?, ?, ?, ?)').run(inst.id, row.phone, text, Date.now());
  } catch (e) {
    await finish('failed').catch(() => {});
    throw e;
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const due = await db.prepare(`SELECT m.id, m.phone, m.contact_id, m.instance_id, m.auto_reply_at, c.reply_text
      FROM messages m JOIN campaigns c ON c.id = m.campaign_id
      WHERE m.auto_reply = 'pending' AND m.auto_reply_at <= ? ORDER BY m.auto_reply_at LIMIT 10`).all(Date.now());
    for (const row of due) await sendOne(row);
  } finally {
    ticking = false;
  }
}

async function start() {
  // после перезапуска «зависшие» в отправке не повторяем: лучше без автоответа, чем два одинаковых
  await db.prepare("UPDATE messages SET auto_reply = 'failed' WHERE auto_reply = 'sending'").run();
  timer = setInterval(() => tick().catch((e) => {
    if (!timer) return;
    console.error('autoreply tick', e);
    monitoring.captureError(e, 'autoreply-tick');
  }), TICK_MS);
}
function stop() {
  clearInterval(timer);
  timer = null;
}

module.exports = { schedule, tick, start, stop };
