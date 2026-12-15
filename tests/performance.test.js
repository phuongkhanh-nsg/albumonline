const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

test('album listing does not repeat cover queries for empty albums', async () => {
  const handlers = {};
  const queries = [];
  const albums = [
    { id: 'empty', photo_count: 0, cover_photo: null },
    { id: 'covered', photo_count: 1, cover_photo: 'cover.jpg' },
  ];
  const router = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    router[method] = (route, ...callbacks) => { handlers[`${method} ${route}`] = callbacks.at(-1); };
  }
  const modules = {
    express: { Router: () => router },
    'node-fetch': () => {},
    archiver: () => {},
    crypto: {},
    '../db/database': {
      prepare(sql) {
        queries.push(sql);
        return { all: async () => albums };
      },
    },
    '../services/driveService': {},
    '../services/albumLock': require('../services/albumLock'),
    '../services/albumAccess': require('../services/albumAccess'),
    '../middleware/auth': { optionalAuth: () => {}, requireAuth: () => {} },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'routes/albums.js'), 'utf8'), {
    require: name => modules[name], module, console, process,
  });

  for (const user of [{ id: 'owner' }, null]) {
    queries.length = 0;
    let result;
    await handlers['get /']({ user }, { json: value => { result = value; } });
    assert.equal(queries.length, 1);
    assert.equal(result, albums);
    assert.equal(result[0].cover_photo, null);
    assert.equal(result[1].cover_photo, 'cover.jpg');
  }
});

test('public album listing returns only safe display fields for active password-free albums', async () => {
  const handlers = {};
  const getRoutes = [];
  let query = '';
  let params;
  const albums = [
    { id: 'public', title: 'Album cưới', created_at: '2026-12-15', view_count: 7, photo_count: '4', cover_photo: 'https://example.test/cover.jpg' },
  ];
  let queryResult = albums;
  const router = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    router[method] = (route, ...callbacks) => {
      if (method === 'get') getRoutes.push(route);
      handlers[`${method} ${route}`] = callbacks.at(-1);
    };
  }
  const modules = {
    express: { Router: () => router },
    'node-fetch': () => {},
    archiver: () => {},
    crypto: {},
    '../db/database': {
      prepare(sql) {
        query = sql;
        return { all: async (...values) => { params = values; return queryResult; } };
      },
    },
    '../services/driveService': {},
    '../services/albumLock': require('../services/albumLock'),
    '../services/albumAccess': require('../services/albumAccess'),
    '../middleware/auth': { optionalAuth: () => {}, requireAuth: () => {} },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'routes/albums.js'), 'utf8'), {
    require: name => modules[name], module, console, process,
  });

  let result;
  await handlers['get /public']({}, { json: value => { result = value; } });

  assert.ok(getRoutes.indexOf('/public') < getRoutes.indexOf('/:id'));
  assert.match(query, /a\.password IS NULL OR a\.password = ''/);
  assert.match(query, /a\.expires_at IS NULL OR a\.expires_at > \?/);
  assert.match(query, /ORDER BY a\.created_at DESC\s+LIMIT 5/);
  assert.doesNotMatch(query, /a\.drive_link|a\.password,/);
  assert.equal((query.match(/\?/g) || []).length, 1);
  assert.equal(params.length, 1);
  assert.equal(result[0].photo_count, 4);
  assert.equal(result[0].view_count, 7);
  assert.equal(result[0].cover_photo, albums[0].cover_photo);
  assert.equal(result[0].cover_fallback, null);

  const sqlite = new (require('better-sqlite3'))(':memory:');
  try {
    sqlite.exec(`
      CREATE TABLE albums (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, view_count INTEGER, password TEXT, expires_at TEXT, drive_link TEXT);
      CREATE TABLE photos (id TEXT PRIMARY KEY, album_id TEXT, thumbnail_url TEXT, drive_file_id TEXT, sort_order INTEGER);
    `);
    const insert = sqlite.prepare('INSERT INTO albums VALUES (?, ?, ?, 0, ?, ?, ?)');
    for (let i = 1; i <= 7; i++) {
      insert.run(`album-${i}`, `Album ${i}`, `2026-01-0${i}`, null, null, 'private-drive-link');
    }
    insert.run('protected', 'Protected', '9999-01-01', 'secret', null, 'private-drive-link');
    insert.run('expired', 'Expired', '9999-01-01', null, '2000-01-01T00:00:00.000Z', 'private-drive-link');
    sqlite.prepare('INSERT INTO photos VALUES (?, ?, ?, ?, ?)').run('photo', 'album-7', '', 'drive-id', 0);

    const rows = sqlite.prepare(query).all(params[0]);
    assert.deepEqual(rows.map(row => row.id), ['album-7', 'album-6', 'album-5', 'album-4', 'album-3']);
    assert.equal(rows[0].photo_count, 1);
    queryResult = rows;
    await handlers['get /public']({}, { json: value => { result = value; } });
    assert.match(result[0].cover_photo, /drive-id/);
    assert.equal(result[0].cover_fallback, null);
    assert.equal(result[1].cover_photo, null);
    assert.equal(result[0].cover_drive_file_id, undefined);
    assert.equal(result[0].password, undefined);
    assert.equal(result[0].drive_link, undefined);
    sqlite.prepare('UPDATE photos SET thumbnail_url = ? WHERE id = ?').run('https://example.test/cover.jpg', 'photo');
    queryResult = sqlite.prepare(query).all(params[0]);
    await handlers['get /public']({}, { json: value => { result = value; } });
    assert.equal(result[0].cover_photo, 'https://example.test/cover.jpg');
    assert.match(result[0].cover_fallback, /drive-id/);
  } finally {
    sqlite.close();
  }
});

test('production album pages reuse the template and fetch metadata in one query', async () => {
  const handlers = {};
  let reads = 0;
  let queries = 0;
  let album = { id: 'a', title: 'Album cưới', cover_drive_file_id: 'photo' };
  const app = {
    use() {},
    get(route, handler) { handlers[route] = handler; },
  };
  const express = Object.assign(() => app, {
    json: () => () => {},
    urlencoded: () => () => {},
    static: () => () => {},
  });
  const db = {
    ready: Promise.resolve(),
    prepare() {
      queries++;
      return { get: async () => album };
    },
  };
  const modules = {
    dotenv: { config() {} },
    express,
    path,
    'fs/promises': { readFile: async () => { reads++; return '<head></head>'; } },
    './db/database': db,
    './routes/auth': {},
    './routes/albums': {},
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'server.js'), 'utf8'), {
    require: name => modules[name], module, console,
    process: { env: { NODE_ENV: 'production' } }, __dirname: root,
  });

  for (let i = 0; i < 2; i++) {
    let html;
    await handlers['/album/:id'](
      { params: { id: 'a' }, protocol: 'https', get: () => 'example.test' },
      { send: value => { html = value; } },
    );
    assert.match(html, /Album cưới/);
    assert.match(html, /thumbnail\?id=photo/);
  }
  album = { id: 'a', title: 'Album trống', cover_drive_file_id: null };
  let html;
  await handlers['/album/:id'](
    { params: { id: 'a' }, protocol: 'https', get: () => 'example.test' },
    { send: value => { html = value; } },
  );
  assert.match(html, /Album trống/);
  assert.doesNotMatch(html, /og:image/);

  album = null;
  let file;
  await handlers['/album/:id'](
    { params: { id: 'missing' }, protocol: 'https', get: () => 'example.test' },
    { sendFile: value => { file = value; } },
  );
  assert.equal(file, path.join(root, 'public', 'album.html'));
  assert.equal(reads, 1);
  assert.equal(queries, 4);
});
