const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup() {
  const handlers = {};
  const drafts = new Map();
  const saved = new Map();
  const requireAuth = () => {};
  const router = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    router[method] = (route, ...callbacks) => { handlers[`${method} ${route}`] = callbacks; };
  }
  const db = {
    prepare(sql) {
      return {
        get: async () => ({ id: 'album', user_id: 'owner', expires_at: null }),
        all: async (album, client) => {
          if (sql.includes('JOIN photos')) return drafts.get(client) || [];
          if (sql.includes('JOIN albums')) {
            const count = album === 'owner' ? [...saved.values()].filter(row => !row.read_at).length : 0;
            return count ? [{ id: 'album', title: 'Album', unread_count: String(count) }] : [];
          }
          if (sql.includes('selection_submissions')) return [...saved.values()];
          throw new Error(`Unexpected query: ${sql}`);
        },
        run: async (album, client, name, photos) => {
          if (sql.includes('UPDATE selection_submissions')) {
            const row = saved.get(client);
            if (row && row.revision === name) row.read_at = '2026-01-01';
          } else {
            const revision = (saved.get(client)?.revision || 0) + 1;
            saved.set(client, { client_id: client, client_name: name, photos, submitted_at: '2026-01-01', read_at: null, revision });
          }
        },
      };
    },
  };
  const modules = {
    express: { Router: () => router },
    'node-fetch': () => {},
    archiver: () => {},
    crypto: {},
    '../db/database': db,
    '../services/driveService': {},
    '../middleware/auth': { optionalAuth: () => {}, requireAuth },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/albums.js'), 'utf8'), {
    require: name => modules[name], module, console, process,
  });
  async function call(route, { body = {}, user } = {}) {
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    await handlers[route].at(-1)({ params: { id: 'album' }, body, user }, response);
    return response;
  }
  return { handlers, requireAuth, drafts, saved, call };
}

test('submissions are separate per device and only change when sent again', async () => {
  const { drafts, saved, call } = setup();
  drafts.set('device1', [{ drive_file_id: 'a', name: 'a.jpg' }]);
  drafts.set('device2', [{ drive_file_id: 'b', name: 'b.jpg' }]);
  const submit = (clientId, clientName) => call('post /:id/selection-submissions', { body: { clientId, clientName } });
  assert.equal((await submit('device1', ' Lan ')).statusCode, 200);
  assert.equal((await submit('device2', 'Nam')).statusCode, 200);
  drafts.set('device1', [{ drive_file_id: 'c', name: 'c.jpg' }]);
  assert.equal(JSON.parse(saved.get('device1').photos)[0].drive_file_id, 'a');
  await submit('device1', 'Lan');
  assert.equal(saved.size, 2);
  assert.equal(JSON.parse(saved.get('device1').photos)[0].drive_file_id, 'c');
  assert.equal(JSON.parse(saved.get('device2').photos)[0].drive_file_id, 'b');
  assert.equal(saved.get('device1').client_name, 'Lan');
});

test('notifications are scoped to the owner, marked read on viewing, and renewed on resubmission', async () => {
  const { handlers, requireAuth, drafts, call } = setup();
  drafts.set('device1', [{ drive_file_id: 'a', name: 'a.jpg' }]);
  const submit = () => call('post /:id/selection-submissions', { body: { clientId: 'device1', clientName: 'Lan' } });
  const notifications = user => call('get /notifications', { user });
  const owner = { id: 'owner', role: 'user' };
  await submit();
  assert.equal(handlers['get /notifications'][0], requireAuth);
  assert.equal((await notifications(owner)).body[0].unread_count, 1);
  assert.equal((await notifications({ id: 'other' })).body.length, 0);
  await call('get /:id/selection-submissions', { user: { id: 'admin', role: 'admin' } });
  assert.equal((await notifications(owner)).body[0].unread_count, 1);
  const viewed = await call('get /:id/selection-submissions', { user: owner });
  assert.equal(viewed.body[0].client_id, undefined);
  assert.equal((await notifications(owner)).body.length, 0);
  await submit();
  assert.equal((await notifications(owner)).body[0].unread_count, 1);
});

test('submitting requires a name and a nonempty selection; only owner or admin can view', async () => {
  const { handlers, requireAuth, drafts, call } = setup();
  const submit = body => call('post /:id/selection-submissions', { body });
  assert.equal((await submit({ clientId: 'device1', clientName: '  ' })).statusCode, 400);
  assert.equal((await submit({ clientId: 'device1', clientName: 'Lan' })).statusCode, 400);
  drafts.set('device1', [{ drive_file_id: 'a', name: 'a.jpg' }]);
  await submit({ clientId: 'device1', clientName: 'Lan' });
  const route = 'get /:id/selection-submissions';
  assert.equal(handlers[route][0], requireAuth);
  assert.equal((await call(route, { user: { id: 'other', role: 'user' } })).statusCode, 403);
  for (const user of [{ id: 'owner', role: 'user' }, { id: 'other', role: 'admin' }]) {
    const result = await call(route, { user });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body[0].photos[0].drive_file_id, 'a');
  }
});

test('refresh keeps photo IDs for unchanged Drive files and removes only missing files', async () => {
  const handlers = {};
  const router = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    router[method] = (route, ...callbacks) => { handlers[`${method} ${route}`] = callbacks.at(-1); };
  }
  const writes = [];
  const db = {
    prepare(sql) {
      return {
        get: async () => ({ id: 'album', user_id: null }),
        all: async () => [{ id: 'keep', drive_file_id: 'drive1' }, { id: 'remove', drive_file_id: 'drive2' }],
        run: async (...args) => { writes.push({ sql, args }); },
      };
    },
  };
  const modules = {
    express: { Router: () => router },
    'node-fetch': () => {},
    archiver: () => {},
    crypto: { randomUUID: () => 'new' },
    '../db/database': db,
    '../services/driveService': { listDriveImages: async () => [
      { id: 'drive1', name: 'updated.jpg' },
      { id: 'drive3', name: 'new.jpg' },
    ] },
    '../middleware/auth': { optionalAuth: () => {}, requireAuth: () => {} },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/albums.js'), 'utf8'), {
    require: name => modules[name], module, console, process,
  });
  let response;
  await handlers['post /:id/refresh']({ params: { id: 'album' } }, { json: value => { response = value; } });
  assert.equal(response.success, true);
  assert.deepEqual(writes.find(w => w.sql.includes('UPDATE photos')).args.slice(-2), ['keep', 'album']);
  assert.deepEqual(writes.find(w => w.sql.includes('INSERT INTO photos')).args.slice(0, 3), ['new', 'album', 'drive3']);
  assert.deepEqual(writes.find(w => w.sql.includes('DELETE FROM photos')).args, ['remove', 'album']);
});
