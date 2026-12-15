const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');

function setup() {
  const database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  database.exec(`
    CREATE TABLE albums (id TEXT PRIMARY KEY, expires_at TEXT, password TEXT, title TEXT, created_at TEXT);
    CREATE TABLE photos (id TEXT PRIMARY KEY, album_id TEXT NOT NULL REFERENCES albums(id), name TEXT,
      thumbnail_url TEXT, drive_file_id TEXT, mime_type TEXT, sort_order INTEGER);
    CREATE TABLE photo_likes (
      album_id TEXT NOT NULL REFERENCES albums(id),
      photo_id TEXT NOT NULL REFERENCES photos(id),
      client_id TEXT NOT NULL,
      PRIMARY KEY (album_id, photo_id, client_id)
    );
    CREATE TABLE selections (album_id TEXT, photo_id TEXT, client_id TEXT);
    INSERT INTO albums (id, expires_at, title, created_at) VALUES
      ('a', NULL, 'Album A', '2020-01-01'), ('other', NULL, 'Album B', '2021-01-01'),
      ('expired', '2000-01-01', 'Expired', '2022-01-01');
    INSERT INTO photos (id, album_id, name, mime_type, sort_order) VALUES
      ('p', 'a', 'p.jpg', 'image/jpeg', 0), ('other-photo', 'other', 'other.jpg', 'image/jpeg', 0);
    INSERT INTO selections VALUES ('a', 'p', 'one');
  `);
  const handlers = {};
  const router = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    router[method] = (route, ...callbacks) => { handlers[`${method} ${route}`] = callbacks.at(-1); };
  }
  const modules = {
    express: { Router: () => router },
    'node-fetch': require('node-fetch'),
    archiver: require('archiver'),
    crypto: require('node:crypto'),
    '../db/database': database,
    '../services/driveService': {},
    '../services/albumLock': require('../services/albumLock'),
    '../services/albumAccess': require('../services/albumAccess'),
    '../middleware/auth': { optionalAuth() {}, requireAuth() {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/albums.js'), 'utf8'), {
    require: name => modules[name], module: { exports: {} }, console, process,
  });
  async function call(method, id, body = {}, query = {}) {
    const response = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; },
    };
    await handlers[`${method} /:id/likes`]({ params: { id }, body, query }, response);
    return response;
  }
  return { database, call, handlers };
}

test('likes are independent, per browser, idempotent and publicly counted', async () => {
  const { database, call } = setup();
  const like = (clientId, liked) => call('post', 'a', { photoId: 'p', clientId, liked });
  assert.equal((await like('one', true)).body.count, 1);
  assert.equal((await like('one', true)).body.count, 1);
  assert.equal((await like('two', true)).body.count, 2);
  const other = await call('get', 'a', {}, { clientId: 'three' });
  assert.equal(other.body[0].count, 2);
  assert.equal(other.body[0].liked, false);
  assert.equal(Object.hasOwn(other.body[0], 'client_id'), false);
  assert.equal((await like('one', false)).body.count, 1);
  const two = await call('get', 'a', {}, { clientId: 'two' });
  assert.equal(two.body[0].liked, true);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM selections').get().count, 1);
  database.close();
});

test('featured photos rank public likes, fill to ten, and exclude private, expired, and video media', async () => {
  const { database, handlers } = setup();
  database.exec(`
    INSERT INTO albums VALUES ('private', NULL, 'secret', 'Private', '9999-01-01');
    INSERT INTO photos (id, album_id, name, mime_type, sort_order) VALUES
      ('private-photo', 'private', 'private.jpg', 'image/jpeg', 0),
      ('expired-photo', 'expired', 'expired.jpg', 'image/jpeg', 0),
      ('video', 'other', 'video.mp4', 'video/mp4', 0);
    INSERT INTO photo_likes VALUES ('private', 'private-photo', 'one'), ('expired', 'expired-photo', 'one'),
      ('a', 'p', 'one'), ('a', 'p', 'two'), ('other', 'other-photo', 'one');
  `);
  const insert = database.prepare('INSERT INTO photos (id, album_id, name, mime_type, sort_order) VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < 12; i++) insert.run(`extra${i}`, 'other', `extra${i}.jpg`, 'image/jpeg', i + 1);
  let result;
  await handlers['get /featured-photos']({}, { json(value) { result = value; } });
  assert.equal(result.length, 10);
  assert.equal(result[0].id, 'p');
  assert.equal(result[0].like_count, 2);
  assert.equal(result[0].album_title, 'Album A');
  assert.equal(result[1].id, 'other-photo');
  assert.ok(result.slice(2).every(photo => photo.like_count === 0));
  assert.ok(result.every(photo => !['private-photo', 'expired-photo', 'video'].includes(photo.id)));
  database.close();
});

test('likes reject invalid input, photos from other albums and expired albums', async () => {
  const { database, call } = setup();
  assert.equal((await call('get', 'a')).statusCode, 400);
  assert.equal((await call('get', 'missing', {}, { clientId: 'one' })).statusCode, 404);
  assert.equal((await call('get', 'expired', {}, { clientId: 'one' })).statusCode, 410);
  assert.equal((await call('post', 'a', { photoId: 'p', clientId: 'one', liked: 'true' })).statusCode, 400);
  assert.equal((await call('post', 'a', { photoId: 'other-photo', clientId: 'one', liked: true })).statusCode, 404);
  assert.equal((await call('post', 'expired', { photoId: 'p', clientId: 'one', liked: true })).statusCode, 410);
  database.close();
});
