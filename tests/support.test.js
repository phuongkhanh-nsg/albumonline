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
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT);
    INSERT INTO users VALUES ('admin1', 'admin', 'admin@example.test'), ('admin2', 'admin', 'other@example.test'), ('super', 'admin', 'placeholder'), ('user', 'user', 'user@example.test');
    CREATE TABLE support_conversations (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, visitor_name TEXT NOT NULL,
      contact TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE support_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL REFERENCES support_conversations(id), sender TEXT NOT NULL, body TEXT NOT NULL,
      created_at TEXT NOT NULL, email_status TEXT NOT NULL DEFAULT '', email_attempted_at TEXT);
    CREATE TABLE support_admin_reads (conversation_id TEXT, admin_id TEXT, last_message_id INTEGER,
      PRIMARY KEY (conversation_id, admin_id));
    CREATE TABLE support_rate_limits (key TEXT, minute INTEGER, count INTEGER, PRIMARY KEY (key, minute));
  `);
  db.prepare('UPDATE users SET email = ? WHERE id = ?').run(require('../config/superAdmin'), 'super');
  const state = { failEmail: false, emails: [], jobs: [], hold: null };
  const send = async (type, payload) => {
    state.emails.push({ type, ...payload });
    if (state.hold) await state.hold;
    if (state.failEmail) throw new Error('SMTP unavailable');
  };
  const modules = {
    express, crypto: require('node:crypto'), '../db/database': db,
    '@vercel/functions': { waitUntil: promise => state.jobs.push(promise) },
    '../config/superAdmin': require('../config/superAdmin'),
    '../services/supportEmail': require('../services/supportEmail'),
    '../middleware/auth': { requireAuth(req, res, next) {
      if (!req.headers.authorization) return res.status(401).json({ error: 'Đăng nhập' });
      req.user = { id: req.headers.authorization };
      next();
    } },
    '../services/emailService': {
      sendSupportAdminEmail: payload => send('admin', payload),
      sendSupportReplyEmail: payload => send('visitor', payload),
    },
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
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  return { db, state, call, async drain() { await Promise.all(state.jobs.splice(0)); }, close() { server.close(); db.close(); } };
}

test('support conversations isolate visitors and notify each admin independently', async t => {
  const x = await setup();
  t.after(() => x.close());
  const id = 'a'.repeat(32), token = 'b'.repeat(64), requestId = 'c'.repeat(32);
  const url = `/visitor/${id}/messages`;
  let result = await x.call(url, { token, body: { requestId, message: 'Xin hỗ trợ', name: 'Lan', contact: 'lan@example.test' } });
  assert.equal(result.status, 200);
  assert.equal(result.data.emailStatus, 'pending');
  await x.drain();
  assert.equal(x.state.emails.length, 1);
  assert.equal(x.state.emails[0].message, 'Xin hỗ trợ');
  assert.equal(x.state.emails[0].contact, 'lan@example.test');
  result = await x.call(url, { token, body: { requestId, message: 'Xin hỗ trợ' } });
  assert.equal(result.status, 200);
  assert.equal(x.state.emails.length, 1);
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
  const reply = await x.call(`/admin/conversations/${id}/messages`, { admin: 'admin1', body: { requestId: 'e'.repeat(32), message: 'Chào bạn' } });
  assert.equal(reply.data.emailStatus, 'pending');
  await x.drain();
  assert.equal(x.state.emails[1].type, 'visitor');
  assert.equal(x.state.emails[1].contact, 'lan@example.test');
  assert.equal(x.state.emails[1].message, 'Chào bạn');
  const messages = await x.call(url, { token });
  assert.deepEqual(messages.data.map(message => message.sender), ['visitor', 'admin']);
  assert.equal(messages.data[1].body, 'Chào bạn');
});

test('support stores messages when email fails and allows admins to retry', async t => {
  const x = await setup();
  t.after(() => x.close());
  x.state.failEmail = true;
  const result = await x.call(`/visitor/${'a'.repeat(32)}/messages`, {
    token: 'b'.repeat(64), body: { requestId: 'c'.repeat(32), message: 'Góp ý', contact: 'visitor@example.test' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.emailStatus, 'pending');
  await x.drain();
  assert.equal(x.db.prepare('SELECT email_status FROM support_messages').get().email_status, 'failed');
  x.state.failEmail = false;
  const retry = await x.call(`/admin/messages/${result.data.id}/retry-email`, { admin: 'admin1', method: 'POST' });
  assert.equal(retry.data.emailStatus, 'pending');
  await x.drain();
  assert.equal(x.db.prepare('SELECT email_status FROM support_messages').get().email_status, 'sent');
  assert.equal(x.state.emails[1].message, 'Góp ý');
});

test('email is required for new and legacy conversations before replying', async t => {
  const x = await setup();
  t.after(() => x.close());
  const id = 'a'.repeat(32), token = 'b'.repeat(64), url = `/visitor/${id}/messages`;
  for (const contact of ['', 'not-an-email', 'one@example.test,two@example.test']) {
    const result = await x.call(url, { token, body: { requestId: 'c'.repeat(32), message: 'Hello', contact } });
    assert.equal(result.status, 400);
  }
  assert.equal(x.db.prepare('SELECT COUNT(*) AS count FROM support_conversations').get().count, 0);
  const hash = require('node:crypto').createHash('sha256').update(token).digest('hex');
  x.db.prepare('INSERT INTO support_conversations VALUES (?, ?, ?, ?, ?)').run(id, hash, 'Lan', '123456789', new Date().toISOString());
  const thread = await x.call(url, { token });
  assert.equal(thread.headers.get('x-support-email-required'), 'true');
  assert.equal((await x.call(`/admin/conversations/${id}/messages`, {
    admin: 'admin1', body: { requestId: 'd'.repeat(32), message: 'Hello' },
  })).status, 400);
  assert.equal((await x.call(url, {
    token, body: { requestId: 'c'.repeat(32), message: 'Hello', contact: 'LAN@example.test' },
  })).status, 200);
  await x.drain();
  assert.equal(x.db.prepare('SELECT contact FROM support_conversations').get().contact, 'lan@example.test');
  assert.equal((await x.call(url, { token })).headers.get('x-support-email-required'), 'false');
});

test('only superadmin can delete visitor messages and deletion is conversation-scoped', async t => {
  const x = await setup();
  t.after(() => x.close());
  const id = 'a'.repeat(32), token = 'b'.repeat(64);
  const created = await x.call(`/visitor/${id}/messages`, {
    token, body: { requestId: 'c'.repeat(32), message: 'Xóa tôi', contact: 'visitor@example.test' },
  });
  await x.drain();
  const reply = await x.call(`/admin/conversations/${id}/messages`, {
    admin: 'admin1', body: { requestId: 'd'.repeat(32), message: 'Trả lời' },
  });
  await x.drain();
  const endpoint = `/admin/conversations/${id}/messages/${created.data.id}`;
  assert.equal((await x.call(endpoint, { admin: 'admin1', method: 'DELETE' })).status, 403);
  assert.equal((await x.call(`/admin/conversations/${'f'.repeat(32)}/messages/${created.data.id}`, { admin: 'super', method: 'DELETE' })).status, 404);
  assert.equal((await x.call(`/admin/conversations/${id}/messages/${reply.data.id}`, { admin: 'super', method: 'DELETE' })).status, 404);
  assert.equal((await x.call(endpoint, { admin: 'super', method: 'DELETE' })).status, 200);
  assert.equal((await x.call(`/visitor/${id}/messages`, { token })).data.length, 1);
  assert.equal((await x.call('/admin/unread', { admin: 'admin1' })).data.count, 0);
});

test('another admin cannot alter the superadmin account to gain its support privileges', async t => {
  const x = await setup();
  t.after(() => x.close());
  const module = { exports: {} };
  const dependencies = {
    express, crypto: require('node:crypto'), 'node-fetch': require('node-fetch'),
    '../db/database': x.db,
    '../config/superAdmin': require('../config/superAdmin'),
    '../middleware/auth': { requireAuth(req, res, next) { req.user = { id: 'admin1', role: 'admin' }; next(); } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8'), {
    module, require: name => dependencies[name], process, console,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/auth', module.exports);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/admin/users/super`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ newPassword: 'new-password' }),
  });
  assert.equal(response.status, 403);
});

test('message response does not wait for SMTP and duplicate retries do not send twice', async t => {
  const x = await setup();
  t.after(() => x.close());
  let release;
  x.state.hold = new Promise(resolve => { release = resolve; });
  const id = 'a'.repeat(32), token = 'b'.repeat(64);
  const body = { requestId: 'c'.repeat(32), message: 'Chậm SMTP', contact: 'visitor@example.test' };
  const result = await x.call(`/visitor/${id}/messages`, { token, body });
  assert.equal(result.data.emailStatus, 'pending');
  assert.equal(x.db.prepare('SELECT email_status FROM support_messages').get().email_status, 'pending');
  const again = await x.call(`/visitor/${id}/messages`, { token, body });
  assert.equal(again.data.id, result.data.id);
  await x.call(`/admin/messages/${result.data.id}/retry-email`, { admin: 'admin1', method: 'POST' });
  assert.equal(x.state.emails.length, 1);
  release();
  await x.drain();
  assert.equal(x.db.prepare('SELECT email_status FROM support_messages').get().email_status, 'sent');
});

test('failed reply email can be retried without duplicating the reply', async t => {
  const x = await setup();
  t.after(() => x.close());
  const id = 'a'.repeat(32), token = 'b'.repeat(64);
  await x.call(`/visitor/${id}/messages`, {
    token, body: { requestId: 'c'.repeat(32), message: 'Hello', contact: 'visitor@example.test' },
  });
  await x.drain();
  x.state.failEmail = true;
  const reply = await x.call(`/admin/conversations/${id}/messages`, {
    admin: 'admin1', body: { requestId: 'd'.repeat(32), message: 'Phản hồi' },
  });
  await x.drain();
  assert.equal(x.db.prepare('SELECT email_status FROM support_messages WHERE id = ?').get(reply.data.id).email_status, 'failed');
  x.state.failEmail = false;
  const retryUrl = `/admin/messages/${reply.data.id}/retry-email`;
  await Promise.all([x.call(retryUrl, { admin: 'admin1', method: 'POST' }), x.call(retryUrl, { admin: 'admin1', method: 'POST' })]);
  await x.drain();
  assert.equal(x.state.emails.filter(email => email.type === 'visitor').length, 2);
  assert.equal(x.state.emails.at(-1).message, 'Phản hồi');
  assert.equal(x.db.prepare('SELECT COUNT(*) AS count FROM support_messages').get().count, 2);
});

test('support admin renders empty and selected conversations and keeps reply controls usable', async () => {
  function element() {
    return {
      children: [], hidden: false, textContent: '', value: '', listeners: {},
      replaceChildren() { this.children = []; this.textContent = ''; },
      appendChild(child) { this.children.push(child); },
      append(...children) { this.children.push(...children); },
      setAttribute() {},
      addEventListener(name, callback) { this.listeners[name] = callback; },
      querySelector() { return element(); },
    };
  }
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  let conversations = [];
  let interval;
  let readCount = 0;
  const context = {
    document: { getElementById: get, createElement: element, hidden: false },
    getToken: () => 'token',
    refreshSelectionNotifications: async () => {},
    setInterval(callback) { interval = callback; }, crypto: require('node:crypto').webcrypto, Uint8Array, console,
    api: async url => {
      if (url.endsWith('/read')) { readCount++; return {}; }
      if (url.endsWith('/messages')) return {
        conversation: { visitor_name: 'Lan', contact: 'email' },
        messages: [{ id: 1, sender: 'visitor', body: 'Xin chào', email_status: 'sent' }],
      };
      return conversations;
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/support-admin.js'), 'utf8'), context);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.equal(get('supportConversationCount').textContent, 0);
  assert.equal(get('supportConversations').children[0].className, 'support-list-empty');

  conversations = [{ id: 'a', visitor_name: 'Lan', unread_count: 1 }];
  const contextWithConversation = { ...context, document: { ...context.document } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/support-admin.js'), 'utf8'), contextWithConversation);
  await settle();
  const button = get('supportConversations').children[0];
  button.listeners.click();
  await settle();
  assert.equal(get('supportThreadTitle').textContent, 'Lan');
  assert.equal(get('supportThreadEmpty').hidden, true);
  assert.equal(get('supportThreadMessages').hidden, false);
  assert.equal(get('supportThreadMessages').children[0].children[0].textContent, 'Xin chào');
  assert.equal(get('supportReplyForm').hidden, false);
  assert.equal(readCount, 1);
  interval();
  await settle();
  assert.equal(readCount, 1);
  get('supportConversations').children[0].listeners.click();
  await settle();
  assert.equal(readCount, 2);
});

test('notification bell keeps support unread count when album notifications fail', async () => {
  const nodes = {
    '.notification-list': { innerHTML: '' },
    '.notification-badge': { hidden: true, textContent: '' },
    '.notification-toggle': { setAttribute(name, value) { this[name] = value; } },
  };
  const context = {
    window: { addEventListener() {} },
    document: {
      addEventListener() {},
      querySelector: selector => nodes[selector],
      getElementById: id => id === 'adminSupportLink' ? {} : null,
    },
    console: { error() {} },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/utils.js'), 'utf8'), context);
  context.getToken = () => 'token';
  context.api = async url => {
    if (url.includes('/albums/')) throw new Error('unavailable');
    return { count: 2 };
  };
  await context.refreshSelectionNotifications();
  assert.equal(nodes['.notification-badge'].textContent, '2');
  assert.equal(nodes['.notification-badge'].hidden, false);
  assert.match(nodes['.notification-list'].innerHTML, /2 tin nhắn mới/);
  assert.match(nodes['.notification-list'].innerHTML, /Không thể tải/);
});
