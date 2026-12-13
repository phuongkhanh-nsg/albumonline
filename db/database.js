// Resolve DATABASE_URL (Vercel Neon uses prefixed env vars)
const DATABASE_URL = process.env.DATABASE_URL
  || process.env.albumonline_DATABASE_URL
  || process.env.POSTGRES_URL
  || process.env.albumonline_POSTGRES_URL;

let db;
let initPromise;
let initialize;

if (DATABASE_URL) {
  // Make it available for pg.js
  process.env.DATABASE_URL = DATABASE_URL;
  const { pgDb, initPg } = require('./pg');
  db = pgDb;
  initialize = initPg;
} else {
  // Local dev only - better-sqlite3 is NOT installed on Vercel
  try {
    db = require('better-sqlite3') && require('./sqlite');
    initPromise = Promise.resolve();
  } catch (e) {
    const msg = 'No DATABASE_URL and SQLite not available: ' + e.message;
    console.error(msg);
    throw new Error(msg);
  }
}

async function initializeDatabase() {
  for (let attempt = 0; ; attempt++) {
    try {
      await initialize();
      return;
    } catch (err) {
      if (attempt >= 2 || !['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE'].includes(err.code)) throw err;
      console.warn('Database connection interrupted during initialization; retrying:', err.message);
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
}

function getReady() {
  if (!initPromise) {
    initPromise = initializeDatabase().catch(err => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

module.exports = db;
Object.defineProperty(module.exports, 'ready', { get: getReady });
