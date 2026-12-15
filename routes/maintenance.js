const express = require('express');
const crypto = require('crypto');
const db = require('../db/database');
const { runEmptyAlbumCleanup } = require('../services/emptyAlbumCleanup');
const router = express.Router();

router.get('/empty-albums', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ error: 'Chưa cấu hình bảo mật cho tác vụ dọn album' });
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(req.get('Authorization') || '');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    return res.status(401).json({ error: 'Không có quyền chạy tác vụ này' });
  }
  try {
    const result = await runEmptyAlbumCleanup(db);
    console.log('Empty album cleanup:', result);
    res.status(result.failed || result.deferred ? 503 : 200).json(result);
  } catch (error) {
    console.error('Empty album cleanup error:', error);
    res.status(500).json({ error: 'Không thể kiểm tra album trống' });
  }
});

module.exports = router;
