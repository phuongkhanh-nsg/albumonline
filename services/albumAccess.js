const crypto = require('crypto');

function signature(album, expires) {
  const secret = process.env.JWT_SECRET || 'albumonline_default_secret_change_me';
  return crypto.createHmac('sha256', secret)
    .update(`album-download\0${album.id}\0${album.password}\0${expires}`)
    .digest('base64url');
}

function issueAlbumAccess(album) {
  const expires = Math.floor(Date.now() / 1000) + 7 * 86400;
  return `${expires}.${signature(album, expires)}`;
}

function verifyAlbumAccess(album, token) {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return false;
  const expires = Number(parts[0]);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expires) || expires <= now || expires > now + 7 * 86400) return false;
  const actual = Buffer.from(parts[1]);
  const expected = Buffer.from(signature(album, expires));
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

async function mayDownloadAlbum(db, req, album) {
  if (!album.password || verifyAlbumAccess(album, req.get('X-Album-Access'))) return true;
  if (req.user?.role === 'admin') {
    const user = await db.prepare('SELECT role FROM users WHERE id = ?').get(req.user.id);
    return user?.role === 'admin';
  }
  return false;
}

module.exports = { issueAlbumAccess, verifyAlbumAccess, mayDownloadAlbum };
