const crypto = require('crypto');

async function acquireAlbumLock(db, albumId) {
  const now = new Date();
  const token = crypto.randomUUID();
  const lock = await db.prepare(`
    INSERT INTO album_refresh_locks (album_id, token, expires_at) VALUES (?, ?, ?)
    ON CONFLICT (album_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
    WHERE album_refresh_locks.expires_at < ? RETURNING token
  `).get(albumId, token, new Date(now.getTime() + 10 * 60 * 1000).toISOString(), now.toISOString());
  return lock ? token : null;
}

async function releaseAlbumLock(db, albumId, token) {
  await db.prepare('DELETE FROM album_refresh_locks WHERE album_id = ? AND token = ?').run(albumId, token);
}

module.exports = { acquireAlbumLock, releaseAlbumLock };
