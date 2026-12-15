

const express = require('express');
const router = express.Router();
const fetch = require('node-fetch');
const archiver = require('archiver');
const crypto = require('crypto');
const db = require('../db/database');
const { extractFolderId, listDriveImages } = require('../services/driveService');
const { optionalAuth, requireAuth } = require('../middleware/auth');
const { acquireAlbumLock, releaseAlbumLock } = require('../services/albumLock');
const { issueAlbumAccess, mayDownloadAlbum } = require('../services/albumAccess');

async function streamOriginalPhotos(photos, res, filename) {
  let archive;
  try {
    const usedNames = new Set();
    for (const [index, photo] of photos.entries()) {
      const response = await fetch(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(photo.drive_file_id)}`);
      if (!response.ok || /text\/html/i.test(response.headers.get('content-type') || '')) {
        response.body?.destroy();
        throw new Error(`Không thể tải ảnh ${photo.name || photo.drive_file_id} từ Google Drive`);
      }
      if (!archive) {
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        archive = archiver('zip', { zlib: { level: 1 } });
        archive.on('error', error => res.destroy(error));
        archive.pipe(res);
      }
      const originalName = String(photo.name || `anh-${index + 1}`).replace(/[\\/\x00-\x1f]/g, '_');
      let name = originalName;
      let suffix = 2;
      while (usedNames.has(name)) name = `${suffix++}-${originalName}`;
      usedNames.add(name);
      await new Promise((resolve, reject) => {
        const onError = error => { archive.off('entry', onEntry); reject(error); };
        const onEntry = () => { response.body.off('error', onError); archive.off('error', onError); resolve(); };
        response.body.once('error', onError);
        archive.once('error', onError);
        archive.once('entry', onEntry);
        archive.append(response.body, { name });
      });
    }
    await archive.finalize();
  } catch (error) {
    if (archive) archive.abort();
    throw error;
  }
}


// Cập nhật thông tin album (mật khẩu, thời gian chia sẻ)
router.put('/:id', requireAuth, async (req, res) => {
  try {
    const album = await db.prepare('SELECT * FROM albums WHERE id = ?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album không tồn tại' });
    if (album.user_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'Không có quyền chỉnh sửa album này' });

    const { title, password, expiresAt } = req.body;
    let updateFields = [];
    let params = [];
    if (typeof title !== 'undefined' && title.trim()) {
      updateFields.push('title = ?');
      params.push(title.trim());
    }
    if (typeof password !== 'undefined') {
      updateFields.push('password = ?');
      params.push(password || null);
    }
    if (typeof expiresAt !== 'undefined') {
      updateFields.push('expires_at = ?');
      params.push(expiresAt ? new Date(expiresAt).toISOString() : null);
    }
    if (updateFields.length === 0) return res.json({ success: true });
    params.push(req.params.id);
    await db.prepare(`UPDATE albums SET ${updateFields.join(', ')} WHERE id = ?`).run(...params);
    res.json({ success: true });
  } catch (err) {
    console.error('Update album error:', err);
    res.status(500).json({ error: 'Có lỗi khi cập nhật album' });
  }
});

router.post('/:id/download-zip', optionalAuth, async (req, res) => {
  try {
    const { photoIds } = req.body || {};

    // Validate photoIds: chỉ nhận id là chuỗi không rỗng, loại bỏ phần tử không hợp lệ
    const validIds = Array.isArray(photoIds) ? photoIds.filter(id => typeof id === 'string' && id.trim().length > 0) : [];
    if (validIds.length === 0) {
      return res.status(400).json({ error: 'Danh sách ảnh không hợp lệ' });
    }
    const album = await db.prepare('SELECT * FROM albums WHERE id = ?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album không tồn tại' });
    if (album.expires_at && new Date(album.expires_at) < new Date()) return res.status(410).json({ error: 'Album đã hết hạn' });
    if (!album.allow_download) return res.status(403).json({ error: 'Album không cho phép tải ảnh' });
    if (!await mayDownloadAlbum(db, req, album)) return res.status(403).json({ error: 'Vui lòng nhập mật khẩu album để tải ảnh gốc' });
    const placeholders = validIds.map(() => '?').join(',');
    const photos = await db.prepare('SELECT * FROM photos WHERE album_id = ? AND id IN (' + placeholders + ') ORDER BY sort_order').all(req.params.id, ...validIds);
    if (!photos.length) return res.status(404).json({ error: 'Không tìm thấy ảnh' });

    await streamOriginalPhotos(photos, res, `album_${album.id}_photos.zip`);
  } catch (err) {
    console.error('Download zip error:', err);
    if (res.headersSent) return res.destroy(err);
    res.status(502).json({ error: 'Không thể tải đầy đủ ảnh gốc từ Google Drive. Hãy kiểm tra quyền truy cập và thử lại.' });
  }
});


// Create a new album
router.post('/', optionalAuth, async (req, res) => {
  try {
    const { title, driveLink, password, maxSelections, allowDownload, expiresInDays, expiresAt } = req.body;

    if (!title || !driveLink) {
      return res.status(400).json({ error: 'Tiêu đề và link Google Drive là bắt buộc' });
    }

    const folderId = extractFolderId(driveLink);
    if (!folderId) {
      return res.status(400).json({ error: 'Link Google Drive không hợp lệ' });
    }

    const albumId = crypto.randomUUID().substring(0, 8);
    const userId = req.user ? req.user.id : 'guest_khach';
    let computedExpiresAt = null;
    if (expiresAt) {
      computedExpiresAt = new Date(expiresAt).toISOString();
    } else if (expiresInDays) {
      computedExpiresAt = new Date(Date.now() + expiresInDays * 86400000).toISOString();
    }

    await db.prepare(`
      INSERT INTO albums (id, user_id, title, drive_folder_id, drive_link, password, max_selections, allow_download, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(albumId, userId, title, folderId, driveLink, password || null, maxSelections || 0, allowDownload !== false ? 1 : 0, computedExpiresAt);

    // Try to fetch images from Drive
    const apiKey = process.env.GOOGLE_API_KEY;
    let accessToken = null;
    if (userId) {
      const owner = await db.prepare('SELECT google_access_token, google_refresh_token FROM users WHERE id = ?').get(userId);
      if (owner && owner.google_access_token) {
        accessToken = owner.google_access_token;
        // Try to refresh if we have a refresh token
        if (owner.google_refresh_token) {
          try {
            const { refreshAccessToken } = require('../services/driveService');
            const newToken = await refreshAccessToken(owner.google_refresh_token);
            accessToken = newToken;
            await db.prepare('UPDATE users SET google_access_token = ? WHERE id = ?').run(newToken, userId);
          } catch (e) {
            console.log('Token refresh failed, using existing token:', e.message);
          }
        }
      }
    }
    try {
      const images = await listDriveImages(folderId, { accessToken, apiKey });
      const insertPhoto = db.prepare(`
        INSERT INTO photos (id, album_id, drive_file_id, name, thumbnail_url, full_url, mime_type, width, height, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const [index, photo] of images.entries()) {
        await insertPhoto.run(
          crypto.randomUUID(), albumId, photo.id, photo.name,
          photo.thumbnailUrl, photo.fullUrl, photo.mimeType,
          photo.width, photo.height, index
        );
      }
    } catch (err) {
      console.log('Could not fetch Drive images:', err.message);
    }

    res.json({ success: true, albumId, shareLink: `/album/${albumId}` });
  } catch (err) {
    console.error('Error creating album:', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi tạo album' });
  }
});

router.get('/public', async (req, res) => {
  try {
    const albums = await db.prepare(`
      SELECT a.id, a.title, a.created_at, a.view_count, COUNT(p.id) AS photo_count,
        (SELECT cover.thumbnail_url FROM photos cover WHERE cover.album_id = a.id ORDER BY cover.sort_order LIMIT 1) AS cover_photo,
        (SELECT cover.drive_file_id FROM photos cover WHERE cover.album_id = a.id ORDER BY cover.sort_order LIMIT 1) AS cover_drive_file_id
      FROM albums a LEFT JOIN photos p ON a.id = p.album_id
      WHERE (a.password IS NULL OR a.password = '')
        AND (a.expires_at IS NULL OR a.expires_at > ?)
      GROUP BY a.id
      ORDER BY a.created_at DESC
      LIMIT 5
    `).all(new Date().toISOString());
    res.json(albums.map(({ cover_drive_file_id, ...album }) => {
      const coverFallback = cover_drive_file_id
        ? `https://drive.google.com/thumbnail?id=${encodeURIComponent(cover_drive_file_id)}&sz=w800`
        : null;
      return {
        ...album,
        cover_photo: album.cover_photo || coverFallback,
        cover_fallback: album.cover_photo ? coverFallback : null,
        photo_count: Number(album.photo_count),
        view_count: Number(album.view_count || 0),
      };
    }));
  } catch (err) {
    console.error('Get public albums error:', err);
    res.status(500).json({ error: 'Không thể tải album công khai' });
  }
});

router.get('/featured-photos', async (req, res) => {
  try {
    const photos = await db.prepare(`
      SELECT p.id, p.name, p.album_id, p.thumbnail_url, p.drive_file_id,
        a.title AS album_title, COALESCE(l.like_count, 0) AS like_count
      FROM photos p
      JOIN albums a ON a.id = p.album_id
      LEFT JOIN (SELECT photo_id, COUNT(*) AS like_count FROM photo_likes GROUP BY photo_id) l ON l.photo_id = p.id
      WHERE (a.password IS NULL OR a.password = '')
        AND (a.expires_at IS NULL OR a.expires_at > ?)
        AND p.mime_type LIKE 'image/%'
      ORDER BY COALESCE(l.like_count, 0) DESC, a.created_at DESC, p.sort_order ASC, p.id ASC
      LIMIT 10
    `).all(new Date().toISOString());
    res.json(photos.map(photo => {
      const fallback = photo.drive_file_id
        ? `https://drive.google.com/thumbnail?id=${encodeURIComponent(photo.drive_file_id)}&sz=w800`
        : null;
      return {
        id: photo.id,
        album_id: photo.album_id,
        title: photo.name,
        album_title: photo.album_title,
        like_count: Number(photo.like_count),
        cover_photo: photo.thumbnail_url || fallback,
        cover_fallback: photo.thumbnail_url ? fallback : null,
      };
    }));
  } catch (err) {
    console.error('Get featured photos error:', err);
    res.status(500).json({ error: 'Không thể tải ảnh nổi bật' });
  }
});

router.get('/:id/raw/:photoId', optionalAuth, async (req, res) => {
  try {
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.get('Range') || '');
    if (!match) return res.status(416).json({ error: 'Phạm vi tải RAW không hợp lệ' });
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start + 1 > 3500000) {
      return res.status(416).json({ error: 'Phạm vi tải RAW quá lớn' });
    }
    const album = await db.prepare('SELECT id, password, allow_download, expires_at FROM albums WHERE id = ?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album không tồn tại' });
    if (album.expires_at && new Date(album.expires_at) < new Date()) return res.status(410).json({ error: 'Album đã hết hạn' });
    if (!album.allow_download) return res.status(403).json({ error: 'Album không cho phép tải RAW gốc' });
    if (!await mayDownloadAlbum(db, req, album)) return res.status(403).json({ error: 'Vui lòng nhập mật khẩu album để xem ảnh gốc' });
    const photo = await db.prepare('SELECT name, drive_file_id FROM photos WHERE id = ? AND album_id = ?')
      .get(req.params.photoId, req.params.id);
    if (!photo || !/\.(cr3|cr2|nef|arw|dng)$/i.test(photo.name || '') || !/^[a-zA-Z0-9_-]+$/.test(photo.drive_file_id || '')) {
      return res.status(404).json({ error: 'Không tìm thấy ảnh RAW' });
    }
    const url = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(photo.drive_file_id)}`;
    const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, size: 3500000, timeout: 30000 });
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
    const type = response.headers.get('content-type') || '';
    if (response.status !== 206 || !range || Number(range[1]) !== start ||
        Number(range[2]) > end || /text\/html/i.test(type)) {
      if (response.body) response.body.destroy();
      return res.status(502).json({ error: 'Google Drive không cho phép tải RAW gốc. Hãy kiểm tra quyền chia sẻ.' });
    }
    const body = await response.buffer();
    if (body.length !== Number(range[2]) - start + 1) {
      return res.status(502).json({ error: 'Dữ liệu RAW từ Google Drive không đầy đủ' });
    }
    res.set('Content-Range', response.headers.get('content-range'));
    res.set('Accept-Ranges', 'bytes');
    res.set('Cache-Control', 'private, no-store');
    res.type('application/octet-stream').status(206).send(body);
  } catch (err) {
    console.error('Download RAW segment error:', err);
    res.status(502).json({ error: 'Không thể tải RAW từ Google Drive' });
  }
});

router.get('/notifications', requireAuth, async (req, res) => {
  try {
    const albums = await db.prepare(`
      SELECT a.id, a.title, COUNT(*) AS unread_count, MAX(s.submitted_at) AS latest_at
      FROM selection_submissions s JOIN albums a ON a.id = s.album_id
      WHERE a.user_id = ? AND s.read_at IS NULL
      GROUP BY a.id, a.title ORDER BY latest_at DESC
    `).all(req.user.id);
    res.json(albums.map(album => ({ ...album, unread_count: Number(album.unread_count) })));
  } catch (err) {
    console.error('Get selection notifications error:', err);
    res.status(500).json({ error: 'Không thể tải thông báo' });
  }
});

router.get('/:id/cover-candidates', optionalAuth, async (req, res) => {
  try {
    const album = await db.prepare('SELECT user_id, password, expires_at FROM albums WHERE id = ?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album không tồn tại' });
    const isOwner = req.user && req.user.id === album.user_id;
    let isAdmin = false;
    if (req.user && req.user.role === 'admin') {
      const currentUser = await db.prepare('SELECT role FROM users WHERE id = ?').get(req.user.id);
      isAdmin = currentUser?.role === 'admin';
    }
    if ((album.password || (album.expires_at && new Date(album.expires_at) < new Date())) && !isOwner && !isAdmin) {
      return res.status(403).json({ error: 'Không thể xem ảnh bìa của album này' });
    }
    const photos = await db.prepare(`
      SELECT thumbnail_url, drive_file_id FROM photos
      WHERE album_id = ? ORDER BY sort_order, id LIMIT 12
    `).all(req.params.id);
    res.json(photos.map(photo => ({
      thumbnail_url: photo.thumbnail_url,
      drive_file_id: photo.drive_file_id,
    })));
  } catch (error) {
    console.error('Get album cover candidates error:', error);
    res.status(500).json({ error: 'Không thể tìm ảnh bìa album' });
  }
});

// Get album info
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const album = await db.prepare('SELECT a.*, u.display_name AS owner_name FROM albums a LEFT JOIN users u ON a.user_id = u.id WHERE a.id = ?').get(req.params.id);
    if (!album) {
      return res.status(404).json({ error: 'Album không tồn tại' });
    }

    if (album.expires_at && new Date(album.expires_at) < new Date()) {
      return res.status(410).json({ error: 'Album đã hết hạn', expired: true, expires_at: album.expires_at });
    }

    await db.prepare('UPDATE albums SET view_count = view_count + 1 WHERE id = ?').run(req.params.id);

    const photos = await db.prepare('SELECT * FROM photos WHERE album_id = ? ORDER BY sort_order').all(req.params.id);

    // Admin hoặc chủ album có thể bypass mật khẩu
    const isAdmin = req.user && req.user.role === 'admin';

    res.json({
      ...album,
      password: album.password ? true : false,
      bypassPassword: isAdmin ? true : false,
      photos,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Có lỗi xảy ra' });
  }
});

// Verify album password
router.post('/:id/verify', async (req, res) => {
  try {
    const album = await db.prepare('SELECT id, password FROM albums WHERE id = ?').get(req.params.id);
    if (!album) {
      return res.status(404).json({ error: 'Album không tồn tại' });
    }
    if (!album.password || album.password === req.body.password) {
      return res.json({ success: true, accessToken: album.password ? issueAlbumAccess(album) : null });
    }
    res.status(401).json({ error: 'Mật khẩu không đúng' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Có lỗi xảy ra' });
  }
});

// Refresh album photos from Drive
router.post('/:id/refresh', async (req, res) => {
  let lockToken;
  try {
    const album = await db.prepare('SELECT * FROM albums WHERE id = ?').get(req.params.id);
    if (!album) {
      return res.status(404).json({ error: 'Album không tồn tại' });
    }
    if (album.expires_at && new Date(album.expires_at) < new Date()) {
      return res.status(410).json({ error: 'Album đã hết hạn' });
    }

    lockToken = await acquireAlbumLock(db, album.id);
    if (!lockToken) return res.status(409).json({ error: 'Album đang được làm mới, vui lòng thử lại sau' });

    const apiKey = process.env.GOOGLE_API_KEY;
    let accessToken = null;
    if (album.user_id) {
      const owner = await db.prepare('SELECT google_access_token, google_refresh_token FROM users WHERE id = ?').get(album.user_id);
      if (owner && owner.google_access_token) {
        accessToken = owner.google_access_token;
        if (owner.google_refresh_token) {
          try {
            const { refreshAccessToken } = require('../services/driveService');
            const newToken = await refreshAccessToken(owner.google_refresh_token);
            accessToken = newToken;
            await db.prepare('UPDATE users SET google_access_token = ? WHERE id = ?').run(newToken, album.user_id);
          } catch (e) {
            console.log('Token refresh failed:', e.message);
          }
        }
      }
    }
    // listDriveImages now handles no-auth case with public folder fallback

    const images = await listDriveImages(album.drive_folder_id, { accessToken, apiKey });

    const existingPhotos = await db.prepare('SELECT id, drive_file_id FROM photos WHERE album_id = ?').all(album.id);
    const existingByDriveId = new Map(existingPhotos.map(photo => [photo.drive_file_id, photo]));
    const retainedIds = new Set();

    const insertPhoto = db.prepare(`
      INSERT INTO photos (id, album_id, drive_file_id, name, thumbnail_url, full_url, mime_type, width, height, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updatePhoto = db.prepare(`
      UPDATE photos SET name = ?, thumbnail_url = ?, full_url = ?, mime_type = ?, width = ?, height = ?, sort_order = ?
      WHERE id = ? AND album_id = ?
    `);

    for (const [index, photo] of images.entries()) {
      const existing = existingByDriveId.get(photo.id);
      if (existing) {
        retainedIds.add(existing.id);
        if (images.complete === true) {
          await updatePhoto.run(photo.name, photo.thumbnailUrl, photo.fullUrl, photo.mimeType,
            photo.width, photo.height, index, existing.id, album.id);
        }
      } else if (images.complete === true || photo.nameVerified === true) {
        await insertPhoto.run(
          crypto.randomUUID(), album.id, photo.id, photo.name,
          photo.thumbnailUrl, photo.fullUrl, photo.mimeType,
          photo.width, photo.height, index
        );
      }
    }

    if (!req.body?.addOnly && images.complete === true) {
      for (const photo of existingPhotos) {
        if (!retainedIds.has(photo.id)) {
          await db.prepare('DELETE FROM photos WHERE id = ? AND album_id = ?').run(photo.id, album.id);
        }
      }
    }

    const photos = await db.prepare('SELECT * FROM photos WHERE album_id = ? ORDER BY sort_order').all(album.id);
    res.json({ success: true, count: images.length, photos, complete: images.complete === true });
  } catch (err) {
    console.error('Error refreshing album:', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi làm mới album' });
  } finally {
    if (lockToken) {
      try {
        await releaseAlbumLock(db, req.params.id, lockToken);
      } catch (err) {
        console.error('Error releasing album refresh lock:', err);
      }
    }
  }
});

// Select/Deselect photos
router.post('/:id/select', async (req, res) => {
  try {
    const { photoId, clientId, clientName, selected } = req.body;
    const albumId = req.params.id;

    const album = await db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId);
    if (!album) {
      return res.status(404).json({ error: 'Album không tồn tại' });
    }

    if (selected) {
      if (album.max_selections > 0) {
        const count = await db.prepare('SELECT COUNT(*) as count FROM selections WHERE album_id = ? AND client_id = ?')
          .get(albumId, clientId);
        if (count.count >= album.max_selections) {
          return res.status(400).json({ error: `Bạn chỉ được chọn tối đa ${album.max_selections} ảnh` });
        }
      }

      const usePg = !!(process.env.DATABASE_URL || process.env.albumonline_DATABASE_URL || process.env.POSTGRES_URL);
      const insertSql = usePg
        ? 'INSERT INTO selections (album_id, photo_id, client_id, client_name) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'
        : 'INSERT OR IGNORE INTO selections (album_id, photo_id, client_id, client_name) VALUES (?, ?, ?, ?)';
      await db.prepare(insertSql).run(albumId, photoId, clientId, clientName || 'Khách');
    } else {
      await db.prepare('DELETE FROM selections WHERE album_id = ? AND photo_id = ? AND client_id = ?')
        .run(albumId, photoId, clientId);
    }

    const rows = await db.prepare('SELECT photo_id FROM selections WHERE album_id = ? AND client_id = ?')
      .all(albumId, clientId);
    const selections = rows.map(s => s.photo_id);

    res.json({ success: true, selections });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Có lỗi xảy ra' });
  }
});

// Get selections for an album
router.get('/:id/selections', async (req, res) => {
  try {
    const { clientId } = req.query;
    const albumId = req.params.id;

    const rows = await db.prepare('SELECT photo_id FROM selections WHERE album_id = ? AND client_id = ?')
      .all(albumId, clientId || '');
    const selections = rows.map(s => s.photo_id);

    res.json({ mySelections: selections });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Có lỗi xảy ra' });
  }
});

router.get('/:id/likes', async (req, res) => {
  try {
    const { clientId } = req.query;
    if (typeof clientId !== 'string' || !clientId.trim() || clientId.length > 200) {
      return res.status(400).json({ error: 'Định danh người xem không hợp lệ' });
    }
    const album = await db.prepare('SELECT id, expires_at FROM albums WHERE id = ?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album không tồn tại' });
    if (album.expires_at && new Date(album.expires_at) < new Date()) {
      return res.status(410).json({ error: 'Album đã hết hạn' });
    }
    const rows = await db.prepare(`
      SELECT photo_id, COUNT(*) AS like_count,
        MAX(CASE WHEN client_id = ? THEN 1 ELSE 0 END) AS liked
      FROM photo_likes WHERE album_id = ? GROUP BY photo_id
    `).all(clientId, req.params.id);
    res.json(rows.map(row => ({ photo_id: row.photo_id, count: Number(row.like_count), liked: Boolean(Number(row.liked)) })));
  } catch (err) {
    console.error('Get photo likes error:', err);
    res.status(500).json({ error: 'Không thể tải lượt thích' });
  }
});

router.post('/:id/likes', async (req, res) => {
  try {
    const { photoId, clientId, liked } = req.body || {};
    if (typeof photoId !== 'string' || !photoId.trim() || photoId.length > 200 ||
        typeof clientId !== 'string' || !clientId.trim() || clientId.length > 200 || typeof liked !== 'boolean') {
      return res.status(400).json({ error: 'Thông tin lượt thích không hợp lệ' });
    }
    const album = await db.prepare('SELECT id, expires_at FROM albums WHERE id = ?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album không tồn tại' });
    if (album.expires_at && new Date(album.expires_at) < new Date()) {
      return res.status(410).json({ error: 'Album đã hết hạn' });
    }
    const photo = await db.prepare('SELECT id FROM photos WHERE id = ? AND album_id = ?').get(photoId, req.params.id);
    if (!photo) return res.status(404).json({ error: 'Ảnh không tồn tại trong album' });
    if (liked) {
      await db.prepare(`
        INSERT INTO photo_likes (album_id, photo_id, client_id)
        VALUES (?, ?, ?) ON CONFLICT (album_id, photo_id, client_id) DO NOTHING
      `).run(req.params.id, photoId, clientId);
    } else {
      await db.prepare('DELETE FROM photo_likes WHERE album_id = ? AND photo_id = ? AND client_id = ?')
        .run(req.params.id, photoId, clientId);
    }
    const result = await db.prepare(`
      SELECT COUNT(*) AS like_count, MAX(CASE WHEN client_id = ? THEN 1 ELSE 0 END) AS liked
      FROM photo_likes WHERE album_id = ? AND photo_id = ?
    `).get(clientId, req.params.id, photoId);
    res.json({ photo_id: photoId, count: Number(result.like_count), liked: Boolean(Number(result.liked)) });
  } catch (err) {
    console.error('Update photo like error:', err);
    res.status(500).json({ error: 'Không thể cập nhật lượt thích' });
  }
});

router.post('/:id/selection-submissions', async (req, res) => {
  try {
    const { clientId, clientName } = req.body;
    if (typeof clientId !== 'string' || !clientId.trim() || clientId.length > 200 ||
        typeof clientName !== 'string' || !clientName.trim() || clientName.trim().length > 120) {
      return res.status(400).json({ error: 'Vui lòng nhập tên của bạn (tối đa 120 ký tự)' });
    }

    const album = await db.prepare('SELECT id, expires_at FROM albums WHERE id = ?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album không tồn tại' });
    if (album.expires_at && new Date(album.expires_at) < new Date()) {
      return res.status(410).json({ error: 'Album đã hết hạn' });
    }

    const photos = await db.prepare(`
      SELECT p.drive_file_id, p.name
      FROM selections s JOIN photos p ON p.id = s.photo_id AND p.album_id = s.album_id
      WHERE s.album_id = ? AND s.client_id = ?
      ORDER BY p.sort_order
    `).all(req.params.id, clientId);
    if (!photos.length) return res.status(400).json({ error: 'Vui lòng chọn ít nhất một ảnh' });

    await db.prepare(`
      INSERT INTO selection_submissions (album_id, client_id, client_name, photos, submitted_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT (album_id, client_id) DO UPDATE SET
        client_name = excluded.client_name, photos = excluded.photos, submitted_at = CURRENT_TIMESTAMP,
        read_at = NULL, revision = selection_submissions.revision + 1
    `).run(req.params.id, clientId, clientName.trim(), JSON.stringify(photos));
    res.json({ success: true, count: photos.length });
  } catch (err) {
    console.error('Submit selections error:', err);
    res.status(500).json({ error: 'Không thể gửi danh sách ảnh' });
  }
});

router.get('/:id/selection-submissions', requireAuth, async (req, res) => {
  try {
    const album = await db.prepare('SELECT user_id FROM albums WHERE id = ?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album không tồn tại' });
    if (album.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Không có quyền xem danh sách này' });
    }
    const rows = await db.prepare(`
      SELECT client_id, client_name, photos, submitted_at, read_at, revision FROM selection_submissions
      WHERE album_id = ? ORDER BY submitted_at DESC
    `).all(req.params.id);
    const submissions = rows.map(row => ({
      selection_id: crypto.createHash('sha256').update(`${req.params.id}\0${row.client_id}\0${row.revision}`).digest('hex'),
      client_name: row.client_name, photos: JSON.parse(row.photos), submitted_at: row.submitted_at,
    }));
    for (const row of rows) {
      if (album.user_id === req.user.id && !row.read_at) {
        await db.prepare(`
          UPDATE selection_submissions SET read_at = CURRENT_TIMESTAMP
          WHERE album_id = ? AND client_id = ? AND revision = ? AND read_at IS NULL
        `).run(req.params.id, row.client_id, row.revision);
      }
    }
    res.json(submissions);
  } catch (err) {
    console.error('Get submitted selections error:', err);
    res.status(500).json({ error: 'Không thể tải danh sách ảnh đã gửi' });
  }
});

router.post('/:id/selection-submissions/:selectionId/download', requireAuth, async (req, res) => {
  try {
    const album = await db.prepare('SELECT user_id FROM albums WHERE id = ?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album không tồn tại' });
    if (album.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Không có quyền tải danh sách này' });
    }
    const rows = await db.prepare('SELECT client_id, photos, revision FROM selection_submissions WHERE album_id = ?').all(req.params.id);
    const row = rows.find(item =>
      crypto.createHash('sha256').update(`${req.params.id}\0${item.client_id}\0${item.revision}`).digest('hex') === req.params.selectionId
    );
    if (!row) return res.status(404).json({ error: 'Danh sách đã thay đổi hoặc không còn tồn tại. Vui lòng mở lại danh sách.' });
    const photos = JSON.parse(row.photos);
    if (!photos.length) return res.status(400).json({ error: 'Danh sách không có ảnh' });

    await streamOriginalPhotos(photos, res, 'anh-khach-chon.zip');
  } catch (err) {
    console.error('Download submitted selections error:', err);
    if (res.headersSent) return res.destroy(err);
    res.status(502).json({ error: 'Không thể tải đầy đủ ảnh gốc từ Google Drive. Hãy kiểm tra quyền truy cập và thử lại.' });
  }
});

// Delete album
router.delete('/:id', async (req, res) => {
  try {
    await db.prepare('DELETE FROM selections WHERE album_id = ?').run(req.params.id);
    await db.prepare('DELETE FROM photos WHERE album_id = ?').run(req.params.id);
    await db.prepare('DELETE FROM albums WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Có lỗi xảy ra' });
  }
});

// List albums (filter by user if authenticated)
router.get('/', optionalAuth, async (req, res) => {
  try {
    let albums;
    if (req.user) {
      albums = await db.prepare(`
        SELECT a.*, COUNT(p.id) as photo_count,
          (SELECT thumbnail_url FROM photos WHERE album_id = a.id ORDER BY sort_order LIMIT 1) as cover_photo
        FROM albums a LEFT JOIN photos p ON a.id = p.album_id
        WHERE a.user_id = ?
        GROUP BY a.id
        ORDER BY a.created_at DESC
      `).all(req.user.id);
    } else {
      albums = await db.prepare(`
        SELECT a.*, COUNT(p.id) as photo_count,
          (SELECT thumbnail_url FROM photos WHERE album_id = a.id ORDER BY sort_order LIMIT 1) as cover_photo
        FROM albums a LEFT JOIN photos p ON a.id = p.album_id
        WHERE a.user_id = 'guest_khach'
        GROUP BY a.id
        ORDER BY a.created_at DESC
      `).all();
    }
    res.json(albums);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Có lỗi xảy ra' });
  }
});

module.exports = router;
