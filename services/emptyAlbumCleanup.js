const crypto = require('crypto');
const fetch = require('node-fetch');
const { refreshAccessToken } = require('./driveService');
const { acquireAlbumLock, releaseAlbumLock } = require('./albumLock');

const DAY = 24 * 60 * 60 * 1000;

async function driveFolderHasFiles(db, album) {
  const owner = album.user_id
    ? await db.prepare('SELECT google_access_token, google_refresh_token FROM users WHERE id = ?').get(album.user_id)
    : null;
  let token = owner?.google_access_token;
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!token && !apiKey) throw new Error('Không có thông tin truy cập Google Drive');

  async function getJson(url) {
    const request = async () => {
      const requestUrl = new URL(url);
      if (!token) requestUrl.searchParams.set('key', apiKey);
      const response = await fetch(requestUrl.toString(), {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        timeout: 8000,
      });
      return response;
    };
    let response = await request();
    if ((response.status === 401 || response.status === 403) && token && owner?.google_refresh_token) {
      token = await refreshAccessToken(owner.google_refresh_token);
      await db.prepare('UPDATE users SET google_access_token = ? WHERE id = ?').run(token, album.user_id);
      response = await request();
    }
    if (!response.ok) throw new Error(`Google Drive trả về ${response.status}`);
    return response.json();
  }

  const folderUrl = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(album.drive_folder_id)}`);
  folderUrl.search = new URLSearchParams({
    fields: 'id,mimeType,trashed,capabilities(canListChildren)', supportsAllDrives: 'true',
  }).toString();
  const folder = await getJson(folderUrl);
  if (folder.id !== album.drive_folder_id || folder.mimeType !== 'application/vnd.google-apps.folder'
    || folder.trashed || folder.capabilities?.canListChildren !== true) {
    throw new Error('Không thể xác minh quyền xem thư mục Google Drive');
  }

  const listUrl = new URL('https://www.googleapis.com/drive/v3/files');
  listUrl.search = new URLSearchParams({
    q: `'${album.drive_folder_id}' in parents and trashed = false`,
    fields: 'files(id),incompleteSearch',
    pageSize: '1',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  }).toString();
  const data = await getJson(listUrl);
  if (!Array.isArray(data.files) || data.incompleteSearch === true) {
    throw new Error('Danh sách Google Drive không đầy đủ');
  }
  return data.files.length > 0;
}

async function runEmptyAlbumCleanup(db, { probe = album => driveFolderHasFiles(db, album), clock = () => new Date() } = {}) {
  const albums = await db.prepare(`
    SELECT a.id FROM albums a LEFT JOIN album_empty_checks c ON c.album_id = a.id
    ORDER BY CASE WHEN c.last_checked IS NULL THEN 0 ELSE 1 END, c.last_checked, a.id
  `).all();
  const result = { checked: 0, deleted: 0, protected: 0, failed: 0, deferred: 0 };
  const deadline = Date.now() + 230000;

  async function check(id) {
    let token;
    try {
      token = await acquireAlbumLock(db, id);
      if (!token) { result.deferred++; return; }
      const album = await db.prepare('SELECT id, user_id, drive_folder_id FROM albums WHERE id = ?').get(id);
      if (!album) return;
      const now = clock();
      const timestamp = now.toISOString();
      const previous = await db.prepare('SELECT * FROM album_empty_checks WHERE album_id = ?').get(id);
      const save = (since, snapshot) => db.prepare(`
        INSERT INTO album_empty_checks (album_id, folder_id, empty_since, last_checked, photo_snapshot)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (album_id) DO UPDATE SET folder_id = excluded.folder_id,
          empty_since = excluded.empty_since, last_checked = excluded.last_checked, photo_snapshot = excluded.photo_snapshot
      `).run(id, album.drive_folder_id, since, timestamp, snapshot);

      try {
        if (await probe(album)) {
          await save(null, null);
          result.checked++;
          return;
        }
        const photos = await db.prepare('SELECT id, drive_file_id FROM photos WHERE album_id = ? ORDER BY id').all(id);
        const snapshot = crypto.createHash('sha256').update(JSON.stringify(photos)).digest('hex');
        const gap = previous ? now.getTime() - Date.parse(previous.last_checked) : Infinity;
        const continuous = previous?.empty_since && previous.folder_id === album.drive_folder_id
          && previous.photo_snapshot === snapshot && gap >= 0 && gap <= 36 * 60 * 60 * 1000;
        const since = continuous ? previous.empty_since : timestamp;
        await save(since, snapshot);
        result.checked++;
        if (now.getTime() - Date.parse(since) < 15 * DAY) return;

        if (await probe(album)) {
          await save(null, null);
          return;
        }
        const deleted = await db.prepare(`
          DELETE FROM albums WHERE id = ? AND drive_folder_id = ?
            AND EXISTS (SELECT 1 FROM album_refresh_locks WHERE album_id = ? AND token = ?)
            AND NOT EXISTS (SELECT 1 FROM photos WHERE album_id = ?)
            AND NOT EXISTS (SELECT 1 FROM selection_submissions WHERE album_id = ?)
            AND NOT EXISTS (SELECT 1 FROM selections WHERE album_id = ?)
            AND NOT EXISTS (SELECT 1 FROM photo_likes WHERE album_id = ?)
          RETURNING id
        `).get(id, album.drive_folder_id, id, token, id, id, id, id);
        if (deleted) result.deleted++;
        else result.protected++;
      } catch (error) {
        await save(null, null);
        result.failed++;
        console.error(`Empty album check failed for ${id}:`, error.message);
      }
    } finally {
      if (token) await releaseAlbumLock(db, id, token);
    }
  }

  for (let i = 0; i < albums.length; i += 5) {
    if (Date.now() >= deadline) {
      result.deferred += albums.length - i;
      break;
    }
    await Promise.all(albums.slice(i, i + 5).map(album => check(album.id)));
  }
  return result;
}

module.exports = { runEmptyAlbumCleanup, driveFolderHasFiles };
