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
      contact TEXT NOT NULL, created_at TEXT NOT NULL, first_notification_request_id TEXT NOT NULL DEFAULT '');
    CREATE TABLE support_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE, sender TEXT NOT NULL, body TEXT NOT NULL,
      created_at TEXT NOT NULL, email_status TEXT NOT NULL DEFAULT '', email_attempted_at TEXT);
    CREATE TABLE support_conversation_endings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE,
      last_message_id INTEGER NOT NULL, created_at TEXT NOT NULL, send_transcript INTEGER NOT NULL,
      visitor_status TEXT NOT NULL, admin_status TEXT NOT NULL, visitor_attempted_at TEXT, admin_attempted_at TEXT,
      UNIQUE (conversation_id, last_message_id)
    );
    CREATE TABLE support_admin_reads (conversation_id TEXT REFERENCES support_conversations(id) ON DELETE CASCADE,
      admin_id TEXT REFERENCES users(id) ON DELETE CASCADE, last_message_id INTEGER,
      PRIMARY KEY (conversation_id, admin_id));
    CREATE TABLE support_rate_limits (key TEXT, minute INTEGER, count INTEGER, PRIMARY KEY (key, minute));
  `);
  db.prepare('UPDATE users SET email = ? WHERE id = ?').run(require('../config/superAdmin'), 'super');
  const state = { failEmail: false, failType: null, emails: [], jobs: [], hold: null };
  const send = async (type, payload) => {
    state.emails.push({ type, ...payload });
    if (state.hold) await state.hold;
    if (state.failEmail || state.failType === type) throw new Error('SMTP unavailable');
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
      sendSupportTranscriptEmail: payload => send(`transcript-${payload.recipient}`, payload),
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
  x.db.prepare('INSERT INTO support_conversations (id, token_hash, visitor_name, contact, created_at) VALUES (?, ?, ?, ?, ?)').run(id, hash, 'Lan', '123456789', new Date().toISOString());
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

test('only superadmin can delete an entire conversation and its dependent data', async t => {
  const x = await setup();
  t.after(() => x.close());
  const token = 'b'.repeat(64), firstId = 'a'.repeat(32), secondId = 'f'.repeat(32);
  const first = await x.call(`/visitor/${firstId}/messages`, {
    token, body: { requestId: 'c'.repeat(32), message: 'First', contact: 'visitor@example.test' },
  });
  await x.call(`/visitor/${secondId}/messages`, {
    token, body: { requestId: 'd'.repeat(32), message: 'Second', contact: 'visitor@example.test' },
  });
  await x.drain();
  await x.call(`/admin/conversations/${firstId}/read`, { admin: 'admin1', body: { lastMessageId: first.data.id } });
  const url = `/admin/conversations/${firstId}`;
  assert.equal((await x.call(url, { method: 'DELETE' })).status, 401);
  assert.equal((await x.call(url, { admin: 'admin1', method: 'DELETE' })).status, 403);
  assert.equal((await x.call(url, { admin: 'super', method: 'DELETE' })).status, 200);
  assert.equal((await x.call(url, { admin: 'super', method: 'DELETE' })).status, 404);
  assert.equal((await x.call(`/visitor/${firstId}/messages`, { token })).status, 404);
  assert.equal((await x.call(`/visitor/${secondId}/messages`, { token })).data.length, 1);
  assert.equal(x.db.prepare('SELECT COUNT(*) AS count FROM support_admin_reads WHERE conversation_id = ?').get(firstId).count, 0);
  assert.equal(x.db.prepare('SELECT COUNT(*) AS count FROM support_messages WHERE conversation_id = ?').get(firstId).count, 0);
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

test('only the first visitor message notifies superadmin, including after reopening', async t => {
  const x = await setup();
  t.after(() => x.close());
  const id = 'a'.repeat(32), token = 'b'.repeat(64), url = `/visitor/${id}/messages`;
  await x.call(url, { token, body: { requestId: 'c'.repeat(32), message: 'First', contact: 'visitor@example.test' } });
  await x.drain();
  const second = await x.call(url, { token, body: { requestId: 'd'.repeat(32), message: 'Second' } });
  assert.equal(second.data.emailStatus, 'not_required');
  await x.call(`/visitor/${id}/end`, { token, body: { requestId: 'e'.repeat(32), sendTranscript: false } });
  assert.equal((await x.call(url, { token })).headers.get('x-support-closed'), 'true');
  const third = await x.call(url, { token, body: { requestId: 'f'.repeat(32), message: 'Continue' } });
  assert.equal(third.data.emailStatus, 'not_required');
  assert.equal((await x.call(`/admin/messages/${second.data.id}/retry-email`, { admin: 'admin1', method: 'POST' })).status, 409);
  assert.equal((await x.call(url, { token })).headers.get('x-support-closed'), 'false');
  assert.equal(x.state.emails.length, 1);
});

test('simultaneous initial visitor messages trigger one admin notification', async t => {
  const x = await setup();
  t.after(() => x.close());
  const id = 'a'.repeat(32), token = 'b'.repeat(64), url = `/visitor/${id}/messages`;
  const results = await Promise.all(['c', 'd'].map(char => x.call(url, {
    token, body: { requestId: char.repeat(32), message: char, contact: 'visitor@example.test' },
  })));
  await x.drain();
  assert.deepEqual(results.map(result => result.data.emailStatus).sort(), ['not_required', 'pending']);
  assert.equal(x.state.emails.length, 1);
});

test('ending with transcript sends both recipients once and retries only failed delivery', async t => {
  const x = await setup();
  t.after(() => x.close());
  const id = 'a'.repeat(32), token = 'b'.repeat(64), url = `/visitor/${id}/messages`;
  await x.call(url, { token, body: { requestId: 'c'.repeat(32), message: 'Question', contact: 'visitor@example.test' } });
  await x.drain();
  await x.call(`/admin/conversations/${id}/messages`, { admin: 'admin1', body: { requestId: 'd'.repeat(32), message: 'Answer' } });
  await x.drain();
  x.state.failType = 'transcript-admin';
  const body = { requestId: 'e'.repeat(32), sendTranscript: true };
  const end = await x.call(`/visitor/${id}/end`, { token, body });
  assert.equal(end.status, 200);
  assert.equal(end.data.visitorStatus, 'pending');
  await x.drain();
  let state = await x.call(url, { token });
  assert.equal(state.headers.get('x-support-visitor-email'), 'sent');
  assert.equal(state.headers.get('x-support-admin-email'), 'failed');
  assert.equal(x.state.emails.find(email => email.type === 'transcript-visitor').messages.map(message => message.body).join(','), 'Question,Answer');
  await x.call(`/visitor/${id}/end`, { token, body });
  assert.equal(x.state.emails.filter(email => email.type === 'transcript-visitor').length, 1);
  assert.equal((await x.call(`/visitor/${id}/end`, { token, body: { requestId: 'f'.repeat(32), sendTranscript: true } })).status, 409);
  assert.equal((await x.call(`/visitor/${id}/endings/${body.requestId}/retry`, { token: 'f'.repeat(64), method: 'POST' })).status, 404);
  x.state.failType = null;
  await Promise.all([
    x.call(`/visitor/${id}/endings/${body.requestId}/retry`, { token, method: 'POST' }),
    x.call(`/visitor/${id}/endings/${body.requestId}/retry`, { token, method: 'POST' }),
  ]);
  await x.drain();
  state = await x.call(url, { token });
  assert.equal(state.headers.get('x-support-admin-email'), 'sent');
  assert.equal(x.state.emails.filter(email => email.type === 'transcript-visitor').length, 1);
  assert.equal(x.state.emails.filter(email => email.type === 'transcript-admin').length, 2);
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
  let canConfirm = false;
  let deleted = 0;
  const context = {
    document: { getElementById: get, createElement: element, hidden: false },
    getToken: () => 'token',
    refreshSelectionNotifications: async () => {},
    confirm: () => canConfirm,
    setInterval(callback) { interval = callback; }, crypto: require('node:crypto').webcrypto, Uint8Array, console,
    api: async (url, options) => {
      if (options?.method === 'DELETE') { deleted++; conversations = []; return { success: true }; }
      if (url.endsWith('/read')) { readCount++; return {}; }
      if (url.endsWith('/messages')) return {
        conversation: { visitor_name: 'Lan', contact: 'email' },
        messages: [{ id: 1, sender: 'visitor', body: 'Xin chào', email_status: 'sent' }],
        canDelete: true,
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
  assert.equal(get('supportDeleteConversation').hidden, false);
  await get('supportDeleteConversation').listeners.click();
  assert.equal(deleted, 0);
  canConfirm = true;
  await get('supportDeleteConversation').listeners.click();
  assert.equal(deleted, 1);
  assert.equal(get('supportThreadEmpty').hidden, false);
  assert.equal(get('supportReplyForm').hidden, true);
  assert.equal(get('supportDeleteConversation').hidden, true);
});

test('visitor can start a new conversation after the previous one is deleted', async () => {
  function element() {
    return {
      hidden: false, value: '', textContent: '', listeners: {},
      addEventListener(name, callback) { this.listeners[name] = callback; },
      setAttribute() {}, replaceChildren() {}, appendChild() {}, focus() {},
    };
  }
  const saved = new Map([
    ['albumonline_support_conversation', JSON.stringify({ id: 'a'.repeat(32), token: 'b'.repeat(64) })],
    ['albumonline_support_read', '5'],
  ]);
  const localStorage = {
    getItem: key => saved.get(key) || null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key),
  };
  const panel = element(), toggle = element(), close = element(), badge = element();
  const messages = element(), status = element(), fields = element(), send = element();
  const ending = element(), endingStatus = element(), endingActions = element();
  const endSummary = element(), endSilent = element(), transcriptRetry = element();
  fields.hidden = true;
  const form = element();
  form.elements = { name: element(), contact: element(), message: element() };
  form.querySelector = selector => selector === 'button' ? send : fields;
  const root = element();
  const children = {
    '.support-panel': panel, '.support-toggle': toggle, '.support-close': close,
    '.support-badge': badge, '.support-messages': messages, form, '.support-status': status,
    '.support-ending': ending, '.support-ending-status': endingStatus, '.support-ending-actions': endingActions,
    '.support-end-summary': endSummary, '.support-end-silent': endSilent, '.support-transcript-retry': transcriptRetry,
  };
  root.querySelector = selector => children[selector];
  const requests = [];
  let closed = false;
  let endingId = '';
  const context = {
    document: { createElement: () => root, body: { appendChild() {} }, addEventListener() {}, hidden: false },
    localStorage, crypto: require('node:crypto').webcrypto, Uint8Array, console, setInterval() {},
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (options.method === 'POST' && url.endsWith('/end')) {
        closed = true;
        endingId = JSON.parse(options.body).requestId;
        return { ok: true, json: async () => ({ visitorStatus: 'skipped', adminStatus: 'skipped' }) };
      }
      if (options.method === 'POST') {
        closed = false;
        return { ok: true, json: async () => ({ emailStatus: 'pending' }) };
      }
      if (url.includes('a'.repeat(32))) return { ok: false, status: 404, json: async () => ({ error: 'Không tìm thấy hội thoại' }) };
      return { ok: true, headers: { get: name => ({
        'X-Support-Closed': String(closed), 'X-Support-Ending': endingId,
        'X-Support-Visitor-Email': 'skipped', 'X-Support-Admin-Email': 'skipped',
      })[name] || null }, json: async () => [] };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/support.js'), 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved.has('albumonline_support_conversation'), false);
  assert.equal(fields.hidden, false);
  assert.equal(form.elements.contact.required, true);
  assert.match(status.textContent, /hội thoại|Hội thoại/);
  form.elements.contact.value = 'visitor@example.test';
  form.elements.message.value = 'Tin nhắn mới';
  await form.listeners.submit({ preventDefault() {} });
  assert.equal(requests.filter(request => request.options.method === 'POST').length, 1);
  assert.notEqual(JSON.parse(saved.get('albumonline_support_conversation')).id, 'a'.repeat(32));
  await new Promise(resolve => setImmediate(resolve));
  await endSilent.listeners.click();
  assert.equal(JSON.parse(requests.at(-2).options.body).sendTranscript, false);
  assert.equal(endingActions.hidden, true);
  assert.match(endingStatus.textContent, /đã kết thúc/);
  form.elements.message.value = 'Tiếp tục';
  await form.listeners.submit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(endingActions.hidden, false);
  await endSummary.listeners.click();
  assert.equal(JSON.parse(requests.at(-2).options.body).sendTranscript, true);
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
