const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { runEmptyAlbumCleanup } = require('../services/emptyAlbumCleanup');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(`
    CREATE TABLE albums (id TEXT PRIMARY KEY, user_id TEXT, drive_folder_id TEXT NOT NULL);
    CREATE TABLE photos (id TEXT PRIMARY KEY, album_id TEXT REFERENCES albums(id) ON DELETE CASCADE, drive_file_id TEXT);
    CREATE TABLE selections (album_id TEXT REFERENCES albums(id) ON DELETE CASCADE);
    CREATE TABLE photo_likes (album_id TEXT REFERENCES albums(id) ON DELETE CASCADE);
    CREATE TABLE selection_submissions (album_id TEXT REFERENCES albums(id) ON DELETE CASCADE);
    CREATE TABLE album_refresh_locks (album_id TEXT PRIMARY KEY REFERENCES albums(id) ON DELETE CASCADE, token TEXT, expires_at TEXT);
    CREATE TABLE album_empty_checks (album_id TEXT PRIMARY KEY REFERENCES albums(id) ON DELETE CASCADE, folder_id TEXT, empty_since TEXT, last_checked TEXT, photo_snapshot TEXT);
    INSERT INTO albums VALUES ('a', NULL, 'folder');
  `);
  const db = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      return {
        get: async (...args) => stmt.get(...args),
        all: async (...args) => stmt.all(...args),
        run: async (...args) => stmt.run(...args),
      };
    },
  };
  let time = Date.parse('2026-01-01T02:00:00Z');
  let drive = 'empty';
  const scan = () => runEmptyAlbumCleanup(db, {
    clock: () => new Date(time),
    probe: async () => {
      if (drive === 'error') throw new Error('unavailable');
      return drive === 'nonempty';
    },
  });
  return {
    sqlite, scan,
    advance(days = 1) { time += days * DAY; },
    setDrive(value) { drive = value; },
    exists: () => !!sqlite.prepare('SELECT id FROM albums WHERE id = ?').get('a'),
  };
}

test('only deletes after 15 continuously verified empty days', async () => {
  const s = setup();
  try {
    for (let day = 0; day < 15; day++) {
      assert.equal((await s.scan()).deleted, 0);
      assert.equal(s.exists(), true);
      s.advance();
    }
    assert.equal((await s.scan()).deleted, 1);
    assert.equal(s.exists(), false);
  } finally { s.sqlite.close(); }
});

test('failed, missing, and nonempty checks reset the observation period', async () => {
  const s = setup();
  try {
    await s.scan();
    s.advance(2);
    await s.scan();
    s.advance();
    s.setDrive('error');
    assert.equal((await s.scan()).failed, 1);
    s.advance();
    s.setDrive('nonempty');
    await s.scan();
    s.advance();
    s.setDrive('empty');
    for (let day = 0; day < 15; day++) {
      await s.scan();
      s.advance();
    }
    assert.equal(s.exists(), true);
    assert.equal((await s.scan()).deleted, 1);
  } finally { s.sqlite.close(); }
});

test('newly indexed photos restart the clock and submitted selections are protected', async () => {
  const s = setup();
  try {
    await s.scan();
    s.advance();
    s.sqlite.prepare('INSERT INTO photos VALUES (?, ?, ?)').run('p', 'a', 'drive-file');
    for (let day = 0; day < 15; day++) {
      await s.scan();
      s.advance();
    }
    s.sqlite.prepare('INSERT INTO selection_submissions VALUES (?)').run('a');
    const result = await s.scan();
    assert.equal(result.deleted, 0);
    assert.equal(result.protected, 1);
    assert.equal(s.exists(), true);
  } finally { s.sqlite.close(); }
});

test('the final verification prevents deletion when files reappear', async () => {
  const s = setup();
  try {
    for (let day = 0; day < 15; day++) {
      await s.scan();
      s.advance();
    }
    let calls = 0;
    const db = {
      prepare(sql) {
        const stmt = s.sqlite.prepare(sql);
        return {
          get: async (...args) => stmt.get(...args),
          all: async (...args) => stmt.all(...args),
          run: async (...args) => stmt.run(...args),
        };
      },
    };
    const result = await runEmptyAlbumCleanup(db, {
      clock: () => new Date('2026-01-16T02:00:00Z'),
      probe: async () => ++calls === 2,
    });

    assert.equal(result.deleted, 0);
    assert.equal(s.exists(), true);
  } finally { s.sqlite.close(); }
});

test('Drive verification rejects inaccessible folders and incomplete listings', async () => {
  const responses = [];
  const module = { exports: {} };
  const modules = {
    crypto: require('node:crypto'),
    'node-fetch': async () => responses.shift(),
    './driveService': {},
    './albumLock': {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../services/emptyAlbumCleanup.js'), 'utf8'), {
    require: name => modules[name], module, process: { env: { GOOGLE_API_KEY: 'test-key' } }, URL, URLSearchParams, console,
  });
  const probe = () => module.exports.driveFolderHasFiles({}, { id: 'a', drive_folder_id: 'folder' });
  const response = data => ({ ok: true, json: async () => data });
  const folder = { id: 'folder', mimeType: 'application/vnd.google-apps.folder', capabilities: { canListChildren: true } };
  responses.push(response({ ...folder, capabilities: { canListChildren: false } }));
  await assert.rejects(probe(), /quyền xem/);
  responses.push(response(folder), response({ files: [], incompleteSearch: true }));
  await assert.rejects(probe(), /không đầy đủ/);
  responses.push(response(folder), { ok: false, status: 403 });
  await assert.rejects(probe(), /403/);
  responses.push(response(folder), response({ files: [] }));
  assert.equal(await probe(), false);
  responses.push(response(folder), response({ files: [{ id: 'file' }] }));
  assert.equal(await probe(), true);
});
