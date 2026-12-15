const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup() {
  const handlers = {};
  const router = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    router[method] = (route, ...callbacks) => { handlers[`${method} ${route}`] = callbacks.at(-1); };
  }
  const state = {
    album: { id: 'album', allow_download: 1, expires_at: null },
    photo: { name: 'image.CR3', drive_file_id: 'file123' },
    upstreamStatus: 206,
    upstreamType: 'application/octet-stream',
    requested: 0,
  };
  const modules = {
    express: { Router: () => router },
    'node-fetch': async (url, options) => {
      state.requested++;
      assert.match(url, /id=file123/);
      assert.equal(options.headers.Range, 'bytes=0-3');
      return {
        status: state.upstreamStatus,
        headers: { get: key => key === 'content-range' ? 'bytes 0-3/8' : state.upstreamType },
        body: { destroy() {} },
        buffer: async () => Buffer.from('abcd'),
      };
    },
    archiver: require('archiver'), crypto: require('node:crypto'),
    '../db/database': {
      prepare(sql) {
        return { get: async () => sql.includes('FROM albums') ? state.album : state.photo };
      },
    },
    '../services/driveService': {},
    '../services/albumLock': require('../services/albumLock'),
    '../services/albumAccess': require('../services/albumAccess'),
    '../middleware/auth': { optionalAuth() {}, requireAuth() {} },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/albums.js'), 'utf8'), {
    require: name => modules[name], module, console, process,
  });
  async function call(range = 'bytes=0-3', accessToken = '') {
    const res = {
      statusCode: 200, headers: {},
      status(code) { this.statusCode = code; return this; },
      json(value) { this.data = value; return this; },
      set(name, value) { this.headers[name] = value; return this; },
      type() { return this; },
      send(value) { this.data = value; return this; },
    };
    await handlers['get /:id/raw/:photoId']({
      params: { id: 'album', photoId: 'photo' }, get: name => name === 'Range' ? range : accessToken,
    }, res);
    return res;
  }
  return { state, call };
}

test('RAW segment access enforces album permissions and validates Drive responses', async () => {
  const { state, call } = setup();
  assert.equal((await call('bytes=0-9999999')).statusCode, 416);
  state.album.allow_download = 0;
  assert.equal((await call()).statusCode, 403);
  assert.equal(state.requested, 0);
  state.album.allow_download = 1;
  state.album.expires_at = '2000-01-01';
  assert.equal((await call()).statusCode, 410);
  state.album.expires_at = null;
  state.photo.name = 'normal.jpg';
  assert.equal((await call()).statusCode, 404);
  state.photo.name = 'image.CR3';
  state.upstreamStatus = 403;
  assert.equal((await call()).statusCode, 502);
  state.upstreamStatus = 206;
  state.upstreamType = 'text/html';
  assert.equal((await call()).statusCode, 502);
  state.upstreamType = 'application/octet-stream';
  const ok = await call();
  assert.equal(ok.statusCode, 206);
  assert.equal(ok.headers['Content-Range'], 'bytes 0-3/8');
  assert.equal(ok.data.toString(), 'abcd');
  state.album.password = 'secret';
  assert.equal((await call()).statusCode, 403);
  const token = require('../services/albumAccess').issueAlbumAccess(state.album);
  assert.equal((await call('bytes=0-3', token)).statusCode, 206);
  state.album.password = 'changed';
  assert.equal((await call('bytes=0-3', token)).statusCode, 403);
});
