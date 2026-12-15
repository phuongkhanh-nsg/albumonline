const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const Database = require('better-sqlite3');

async function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT);
    INSERT INTO users VALUES ('admin1', 'admin'), ('admin2', 'admin'), ('user', 'user');
    CREATE TABLE support_conversations (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, visitor_name TEXT NOT NULL,
      contact TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE support_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL REFERENCES support_conversations(id), sender TEXT NOT NULL, body TEXT NOT NULL,
      created_at TEXT NOT NULL, email_status TEXT NOT NULL DEFAULT '');
    CREATE TABLE support_admin_reads (conversation_id TEXT, admin_id TEXT, last_message_id INTEGER,
      PRIMARY KEY (conversation_id, admin_id));
    CREATE TABLE support_rate_limits (key TEXT, minute INTEGER, count INTEGER, PRIMARY KEY (key, minute));
  `);
  const state = { failEmail: false, emails: 0 };
  const modules = {
    express, crypto: require('node:crypto'), '../db/database': db,
    '../middleware/auth': { requireAuth(req, res, next) {
      if (!req.headers.authorization) return res.status(401).json({ error: 'Đăng nhập' });
      req.user = { id: req.headers.authorization };
      next();
    } },
    '../services/emailService': { async sendSupportAdminEmail() {
      state.emails++;
      if (state.failEmail) throw new Error('SMTP unavailable');
    } },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/support.js'), 'utf8'), {
    module, require: name => modules[name], console, Buffer, Date,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/support', module.exports);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/support`;
  async function call(url, { admin, token, body, method = body ? 'POST' : 'GET' } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (admin) headers.Authorization = admin;
    if (token) headers['X-Support-Token'] = token;
    const response = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  return { db, state, call, close() { server.close(); db.close(); } };
}

test('support conversations isolate visitors and notify each admin independently', async t => {
  const x = await setup();
  t.after(() => x.close());
  const id = 'a'.repeat(32), token = 'b'.repeat(64), requestId = 'c'.repeat(32);
  const url = `/visitor/${id}/messages`;
  let result = await x.call(url, { token, body: { requestId, message: 'Xin hỗ trợ', name: 'Lan', contact: 'contact' } });
  assert.equal(result.status, 200);
  assert.equal(result.data.emailStatus, 'sent');
  assert.equal(x.state.emails, 1);
  result = await x.call(url, { token, body: { requestId, message: 'Xin hỗ trợ' } });
  assert.equal(result.status, 200);
  assert.equal(x.state.emails, 1);
  assert.equal((await x.call(url, { token: 'd'.repeat(64) })).status, 404);
  assert.equal((await x.call('/admin/conversations', { admin: 'user' })).status, 403);
  assert.equal((await x.call('/admin/unread', { admin: 'admin1' })).data.count, 1);
  assert.equal((await x.call('/admin/unread', { admin: 'admin2' })).data.count, 1);
  const detail = await x.call(`/admin/conversations/${id}/messages`, { admin: 'admin1' });
  assert.equal(detail.data.conversation.visitor_name, 'Lan');
  assert.equal(detail.data.conversation.token_hash, undefined);
  const lastMessageId = detail.data.messages[0].id;
  assert.equal((await x.call(`/admin/conversations/${id}/read`, { admin: 'admin1', body: { lastMessageId } })).status, 200);
  assert.equal((await x.call('/admin/unread', { admin: 'admin1' })).data.count, 0);
  assert.equal((await x.call('/admin/unread', { admin: 'admin2' })).data.count, 1);
  await x.call(`/admin/conversations/${id}/messages`, { admin: 'admin1', body: { requestId: 'e'.repeat(32), message: 'Chào bạn' } });
  const messages = await x.call(url, { token });
  assert.deepEqual(messages.data.map(message => message.sender), ['visitor', 'admin']);
  assert.equal(messages.data[1].body, 'Chào bạn');
});

test('support stores messages when email fails and allows admins to retry', async t => {
  const x = await setup();
  t.after(() => x.close());
  x.state.failEmail = true;
  const result = await x.call(`/visitor/${'a'.repeat(32)}/messages`, {
    token: 'b'.repeat(64), body: { requestId: 'c'.repeat(32), message: 'Góp ý' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.emailStatus, 'failed');
  x.state.failEmail = false;
  const retry = await x.call(`/admin/messages/${result.data.id}/retry-email`, { admin: 'admin1', method: 'POST' });
  assert.equal(retry.data.emailStatus, 'sent');
  assert.equal(x.db.prepare('SELECT email_status FROM support_messages').get().email_status, 'sent');
});
