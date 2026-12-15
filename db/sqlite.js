const Database = require('better-sqlite3');
const path = require('path');

const db = new Database(path.join(__dirname, '..', 'albumonline.db'));

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    display_name TEXT,
    google_id TEXT UNIQUE,
    google_access_token TEXT,
    google_refresh_token TEXT,
    avatar_url TEXT,
    role TEXT NOT NULL DEFAULT 'user',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS albums (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    drive_folder_id TEXT NOT NULL,
    drive_link TEXT NOT NULL,
    password TEXT,
    max_selections INTEGER DEFAULT 0,
    allow_download INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME,
    view_count INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    album_id TEXT NOT NULL,
    drive_file_id TEXT NOT NULL,
    name TEXT NOT NULL,
    thumbnail_url TEXT,
    full_url TEXT,
    mime_type TEXT,
    width INTEGER,
    height INTEGER,
    sort_order INTEGER DEFAULT 0,
    FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS selections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    album_id TEXT NOT NULL,
    photo_id TEXT NOT NULL,
    client_name TEXT,
    client_id TEXT NOT NULL,
    selected_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE,
    FOREIGN KEY (photo_id) REFERENCES photos(id) ON DELETE CASCADE,
    UNIQUE(album_id, photo_id, client_id)
  );

  CREATE TABLE IF NOT EXISTS photo_likes (
    album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    PRIMARY KEY (album_id, photo_id, client_id)
  );
  CREATE INDEX IF NOT EXISTS photo_likes_photo_id_idx ON photo_likes(photo_id);

  CREATE TABLE IF NOT EXISTS album_refresh_locks (
    album_id TEXT PRIMARY KEY REFERENCES albums(id) ON DELETE CASCADE,
    token TEXT NOT NULL, expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS album_empty_checks (
    album_id TEXT PRIMARY KEY REFERENCES albums(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL, empty_since TEXT, last_checked TEXT NOT NULL, photo_snapshot TEXT
  );

  CREATE TABLE IF NOT EXISTS support_conversations (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, visitor_name TEXT NOT NULL DEFAULT '',
    contact TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS support_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE,
    sender TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL,
    email_status TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS support_messages_conversation_idx ON support_messages(conversation_id, id);
  CREATE TABLE IF NOT EXISTS support_conversation_endings (
    id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE,
    last_message_id INTEGER NOT NULL, created_at TEXT NOT NULL, send_transcript INTEGER NOT NULL,
    visitor_status TEXT NOT NULL, admin_status TEXT NOT NULL,
    visitor_attempted_at TEXT, admin_attempted_at TEXT,
    UNIQUE (conversation_id, last_message_id)
  );
  CREATE INDEX IF NOT EXISTS support_endings_conversation_idx ON support_conversation_endings(conversation_id, id);
  CREATE TABLE IF NOT EXISTS support_admin_reads (
    conversation_id TEXT NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE,
    admin_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_message_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (conversation_id, admin_id)
  );
  CREATE TABLE IF NOT EXISTS support_rate_limits (
    key TEXT NOT NULL, minute INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (key, minute)
  );

  CREATE TABLE IF NOT EXISTS selection_submissions (
    album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    photos TEXT NOT NULL,
    submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    read_at DATETIME,
    revision INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (album_id, client_id)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS password_resets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    otp TEXT NOT NULL,
    expires_at DATETIME NOT NULL,
    used INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

const submissionColumns = new Set(db.prepare('PRAGMA table_info(selection_submissions)').all().map(column => column.name));
const supportMessageColumns = new Set(db.prepare('PRAGMA table_info(support_messages)').all().map(column => column.name));
const supportConversationColumns = new Set(db.prepare('PRAGMA table_info(support_conversations)').all().map(column => column.name));
if (!supportConversationColumns.has('first_notification_request_id')) db.exec("ALTER TABLE support_conversations ADD COLUMN first_notification_request_id TEXT NOT NULL DEFAULT ''");
if (!supportMessageColumns.has('email_attempted_at')) db.exec('ALTER TABLE support_messages ADD COLUMN email_attempted_at TEXT');
if (!submissionColumns.has('read_at')) db.exec('ALTER TABLE selection_submissions ADD COLUMN read_at DATETIME');
if (!submissionColumns.has('revision')) db.exec('ALTER TABLE selection_submissions ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');

// Auto-create guest user "Khách" for unauthenticated albums
db.exec(`
  INSERT OR IGNORE INTO users (id, username, email, password_hash, display_name, role)
  VALUES ('guest_khach', 'khach', 'khach@albumonline.local', NULL, 'Khách', 'user');
`);

// Migrate existing orphaned albums (user_id IS NULL) to guest user
db.exec(`UPDATE albums SET user_id = 'guest_khach' WHERE user_id IS NULL;`);

// Wrap sync methods to return promises for unified API
const sqliteDb = {
  prepare(sql) {
    const stmt = db.prepare(sql);
    return {
      run: (...params) => Promise.resolve(stmt.run(...params)),
      get: (...params) => Promise.resolve(stmt.get(...params)),
      all: (...params) => Promise.resolve(stmt.all(...params)),
    };
  },
  transaction(fn) {
    const txn = db.transaction(fn);
    return (items) => Promise.resolve(txn(items));
  },
};

module.exports = sqliteDb;
