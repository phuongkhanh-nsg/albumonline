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
