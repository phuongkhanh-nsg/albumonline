const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createDatabase(initPg) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../db/database.js'), 'utf8'), {
    module,
    require: name => {
      assert.equal(name, './pg');
      return { pgDb: {}, initPg };
    },
    process: { env: { DATABASE_URL: 'postgres://test' } },
    console: { warn() {}, error() {} },
    setTimeout: callback => callback(),
  });
  return module.exports;
}

test('database initialization shares work and retries transient connection errors', async () => {
  let attempts = 0;
  const db = createDatabase(async () => {
    attempts++;
    if (attempts < 3) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
  });
  const first = db.ready;
  assert.equal(first, db.ready);
  await first;
  await db.ready;
  assert.equal(attempts, 3);
});

test('failed initialization is surfaced and can be retried on a later request', async () => {
  let attempts = 0;
  const db = createDatabase(async () => {
    attempts++;
    if (attempts <= 3) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
  });
  await assert.rejects(db.ready, /connection reset/);
  await db.ready;
  assert.equal(attempts, 4);
});

test('API checks database readiness again after an initialization failure', async () => {
  let attempts = 0;
  const db = createDatabase(async () => {
    if (++attempts === 1) throw new Error('initialization failed');
  });
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../api/index.js'), 'utf8'), {
    module,
    require: name => name === '../db/database' ? db : (req, res) => res.status(200).json({ ok: true }),
    console: { error() {} },
  });
  const response = () => ({ status(code) { this.code = code; return this; }, json(value) { this.body = value; } });
  const first = response();
  await module.exports({}, first);
  assert.equal(first.code, 500);
  const second = response();
  await module.exports({}, second);
  assert.equal(second.code, 200);
});
