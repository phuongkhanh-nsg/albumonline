const express = require('express');
const crypto = require('crypto');
const db = require('../db/database');
const { requireAuth } = require('../middleware/auth');
const { sendSupportAdminEmail } = require('../services/emailService');

const router = express.Router();
const idPattern = /^[a-f0-9]{32}$/;
const tokenPattern = /^[a-f0-9]{64}$/;

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function adminOnly(req, res, next) {
  try {
    const user = await db.prepare('SELECT role FROM users WHERE id = ?').get(req.user.id);
    if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Chỉ quản trị viên mới được truy cập' });
    next();
  } catch (err) {
    console.error('Support admin authorization error:', err);
    res.status(500).json({ error: 'Không thể xác thực quyền quản trị' });
  }
}

async function visitorConversation(req) {
  const token = req.get('X-Support-Token') || '';
  if (!idPattern.test(req.params.id) || !tokenPattern.test(token)) return null;
  const conversation = await db.prepare('SELECT * FROM support_conversations WHERE id = ?').get(req.params.id);
  if (!conversation) return null;
  const expected = Buffer.from(conversation.token_hash, 'hex');
  const actual = Buffer.from(tokenHash(token), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual) ? conversation : null;
}

async function sendEmailForMessage(messageId) {
  try {
    await sendSupportAdminEmail();
    await db.prepare("UPDATE support_messages SET email_status = 'sent' WHERE id = ?").run(messageId);
    return 'sent';
  } catch (err) {
    console.error('Support notification email error:', err.message);
    await db.prepare("UPDATE support_messages SET email_status = 'failed' WHERE id = ?").run(messageId);
    return 'failed';
  }
}

router.get('/visitor/:id/messages', async (req, res) => {
  try {
    if (!await visitorConversation(req)) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    const messages = await db.prepare(`
      SELECT id, sender, body, created_at FROM support_messages WHERE conversation_id = ? ORDER BY id
    `).all(req.params.id);
    res.json(messages);
  } catch (err) {
    console.error('Get support messages error:', err);
    res.status(500).json({ error: 'Không thể tải tin nhắn hỗ trợ' });
  }
});

router.post('/visitor/:id/messages', async (req, res) => {
  try {
    const token = req.get('X-Support-Token') || '';
    const { requestId, message, name = '', contact = '' } = req.body || {};
    if (!idPattern.test(req.params.id) || !tokenPattern.test(token) || !idPattern.test(requestId || '') ||
        typeof message !== 'string' || !message.trim() || message.length > 2000 ||
        typeof name !== 'string' || name.length > 120 || typeof contact !== 'string' || contact.length > 120) {
      return res.status(400).json({ error: 'Thông tin góp ý không hợp lệ' });
    }

    const minute = Math.floor(Date.now() / 60000);
    const source = crypto.createHash('sha256').update(`${req.ip || 'unknown'}:${minute}`).digest('hex');
    await db.prepare('DELETE FROM support_rate_limits WHERE minute < ?').run(minute - 2);
    const rate = await db.prepare(`
      INSERT INTO support_rate_limits (key, minute, count) VALUES (?, ?, 1)
      ON CONFLICT (key, minute) DO UPDATE SET count = support_rate_limits.count + 1 RETURNING count
    `).get(source, minute);
    if (Number(rate.count) > 60) return res.status(429).json({ error: 'Quá nhiều yêu cầu, vui lòng thử lại sau' });

    await db.prepare(`
      INSERT INTO support_conversations (id, token_hash, visitor_name, contact, created_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING
    `).run(req.params.id, tokenHash(token), name.trim(), contact.trim(), new Date().toISOString());
    if (!await visitorConversation(req)) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });

    const existing = await db.prepare('SELECT id, conversation_id, email_status FROM support_messages WHERE request_id = ?').get(requestId);
    if (existing) {
      if (existing.conversation_id !== req.params.id) return res.status(409).json({ error: 'Mã tin nhắn đã được sử dụng' });
      return res.json({ id: existing.id, emailStatus: existing.email_status });
    }
    const recent = await db.prepare(`
      SELECT COUNT(*) AS count FROM support_messages WHERE conversation_id = ? AND sender = 'visitor' AND created_at >= ?
    `).get(req.params.id, new Date(Date.now() - 60000).toISOString());
    if (Number(recent.count) >= 6) return res.status(429).json({ error: 'Bạn gửi quá nhanh, vui lòng thử lại sau' });
    const inserted = await db.prepare(`
      INSERT INTO support_messages (request_id, conversation_id, sender, body, created_at, email_status)
      VALUES (?, ?, 'visitor', ?, ?, 'pending') ON CONFLICT (request_id) DO NOTHING
    `).run(requestId, req.params.id, message.trim(), new Date().toISOString());
    const saved = await db.prepare('SELECT id, conversation_id, email_status FROM support_messages WHERE request_id = ?').get(requestId);
    if (!saved || saved.conversation_id !== req.params.id) return res.status(409).json({ error: 'Mã tin nhắn đã được sử dụng' });
    const wasInserted = (inserted.changes ?? inserted.rowCount) > 0;
    const emailStatus = wasInserted ? await sendEmailForMessage(saved.id) : saved.email_status;
    res.json({ id: saved.id, emailStatus });
  } catch (err) {
    console.error('Send support message error:', err);
    res.status(500).json({ error: 'Không thể gửi tin nhắn hỗ trợ' });
  }
});

router.get('/admin/unread', requireAuth, adminOnly, async (req, res) => {
  try {
    const row = await db.prepare(`
      SELECT COUNT(*) AS count FROM support_messages m
      LEFT JOIN support_admin_reads r ON r.conversation_id = m.conversation_id AND r.admin_id = ?
      WHERE m.sender = 'visitor' AND m.id > COALESCE(r.last_message_id, 0)
    `).get(req.user.id);
    res.json({ count: Number(row.count) });
  } catch (err) {
    console.error('Get support notifications error:', err);
    res.status(500).json({ error: 'Không thể tải thông báo hỗ trợ' });
  }
});

router.get('/admin/conversations', requireAuth, adminOnly, async (req, res) => {
  try {
    const rows = await db.prepare(`
      SELECT c.id, c.visitor_name, c.contact, c.created_at,
        MAX(m.id) AS last_message_id, MAX(m.created_at) AS last_message_at,
        SUM(CASE WHEN m.sender = 'visitor' AND m.id > COALESCE(r.last_message_id, 0) THEN 1 ELSE 0 END) AS unread_count
      FROM support_conversations c JOIN support_messages m ON m.conversation_id = c.id
      LEFT JOIN support_admin_reads r ON r.conversation_id = c.id AND r.admin_id = ?
      GROUP BY c.id, c.visitor_name, c.contact, c.created_at ORDER BY MAX(m.id) DESC
    `).all(req.user.id);
    res.json(rows.map(row => ({ ...row, unread_count: Number(row.unread_count) })));
  } catch (err) {
    console.error('Get support conversations error:', err);
    res.status(500).json({ error: 'Không thể tải danh sách hỗ trợ' });
  }
});

router.get('/admin/conversations/:id/messages', requireAuth, adminOnly, async (req, res) => {
  try {
    const conversation = await db.prepare('SELECT id, visitor_name, contact FROM support_conversations WHERE id = ?').get(req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    const messages = await db.prepare(`
      SELECT id, sender, body, created_at, email_status FROM support_messages WHERE conversation_id = ? ORDER BY id
    `).all(req.params.id);
    res.json({ conversation, messages });
  } catch (err) {
    console.error('Get admin support messages error:', err);
    res.status(500).json({ error: 'Không thể tải hội thoại' });
  }
});

router.post('/admin/conversations/:id/read', requireAuth, adminOnly, async (req, res) => {
  try {
    const lastId = Number(req.body?.lastMessageId);
    if (!Number.isSafeInteger(lastId) || lastId < 1) return res.status(400).json({ error: 'Mã tin nhắn không hợp lệ' });
    const message = await db.prepare('SELECT id FROM support_messages WHERE id = ? AND conversation_id = ?').get(lastId, req.params.id);
    if (!message) return res.status(404).json({ error: 'Không tìm thấy tin nhắn' });
    await db.prepare(`
      INSERT INTO support_admin_reads (conversation_id, admin_id, last_message_id) VALUES (?, ?, ?)
      ON CONFLICT (conversation_id, admin_id) DO UPDATE SET last_message_id =
        CASE WHEN support_admin_reads.last_message_id > excluded.last_message_id
          THEN support_admin_reads.last_message_id ELSE excluded.last_message_id END
    `).run(req.params.id, req.user.id, lastId);
    res.json({ success: true });
  } catch (err) {
    console.error('Mark support read error:', err);
    res.status(500).json({ error: 'Không thể đánh dấu đã đọc' });
  }
});

router.post('/admin/conversations/:id/messages', requireAuth, adminOnly, async (req, res) => {
  try {
    const { requestId, message } = req.body || {};
    if (!idPattern.test(requestId || '') || typeof message !== 'string' || !message.trim() || message.length > 2000) {
      return res.status(400).json({ error: 'Tin nhắn không hợp lệ' });
    }
    const conversation = await db.prepare('SELECT id FROM support_conversations WHERE id = ?').get(req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    await db.prepare(`
      INSERT INTO support_messages (request_id, conversation_id, sender, body, created_at)
      VALUES (?, ?, 'admin', ?, ?) ON CONFLICT (request_id) DO NOTHING
    `).run(requestId, req.params.id, message.trim(), new Date().toISOString());
    const saved = await db.prepare('SELECT id, conversation_id FROM support_messages WHERE request_id = ?').get(requestId);
    if (!saved || saved.conversation_id !== req.params.id) return res.status(409).json({ error: 'Mã tin nhắn đã được sử dụng' });
    res.json({ id: saved.id });
  } catch (err) {
    console.error('Reply to support error:', err);
    res.status(500).json({ error: 'Không thể gửi câu trả lời' });
  }
});

router.post('/admin/messages/:id/retry-email', requireAuth, adminOnly, async (req, res) => {
  try {
    const message = await db.prepare("SELECT id, email_status FROM support_messages WHERE id = ? AND sender = 'visitor'").get(req.params.id);
    if (!message) return res.status(404).json({ error: 'Không tìm thấy tin nhắn' });
    if (message.email_status === 'sent') return res.json({ emailStatus: 'sent' });
    res.json({ emailStatus: await sendEmailForMessage(message.id) });
  } catch (err) {
    console.error('Retry support notification error:', err);
    res.status(500).json({ error: 'Không thể gửi lại email thông báo' });
  }
});

module.exports = router;
