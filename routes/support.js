const express = require('express');
const crypto = require('crypto');
const { waitUntil } = require('@vercel/functions');
const db = require('../db/database');
const { requireAuth } = require('../middleware/auth');
const { sendSupportAdminEmail, sendSupportReplyEmail, sendSupportTranscriptEmail } = require('../services/emailService');
const { isValidSupportEmail } = require('../services/supportEmail');
const superAdminEmail = require('../config/superAdmin');

const router = express.Router();
const idPattern = /^[a-f0-9]{32}$/;
const tokenPattern = /^[a-f0-9]{64}$/;
let rateCleanupMinute = null;

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function adminOnly(req, res, next) {
  try {
    const user = await db.prepare('SELECT role, email FROM users WHERE id = ?').get(req.user.id);
    if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Chỉ quản trị viên mới được truy cập' });
    req.supportAdmin = user;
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
  return validConversationToken(conversation, token) ? conversation : null;
}

function validConversationToken(conversation, token) {
  const expected = Buffer.from(conversation.token_hash, 'hex');
  const actual = Buffer.from(tokenHash(token), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

async function sendEmailForMessage(messageId, attemptedAt) {
  try {
    const message = await db.prepare(`
      SELECT m.body, m.sender, m.created_at, c.visitor_name, c.contact
      FROM support_messages m JOIN support_conversations c ON c.id = m.conversation_id
      WHERE m.id = ?
    `).get(messageId);
    if (!message) throw new Error('Không tìm thấy tin nhắn hỗ trợ');
    const payload = {
      visitorName: message.visitor_name,
      contact: message.contact,
      message: message.body,
      createdAt: message.created_at,
    };
    if (message.sender === 'visitor') await sendSupportAdminEmail(payload);
    else if (message.sender === 'admin') await sendSupportReplyEmail(payload);
    else throw new Error('Loại tin nhắn không hợp lệ');
    await db.prepare("UPDATE support_messages SET email_status = 'sent' WHERE id = ? AND email_attempted_at = ?").run(messageId, attemptedAt);
    return 'sent';
  } catch (err) {
    console.error('Support notification email error:', err.message);
    await db.prepare("UPDATE support_messages SET email_status = 'failed' WHERE id = ? AND email_attempted_at = ?").run(messageId, attemptedAt);
    return 'failed';
  }
}

function dispatchEmail(messageId, attemptedAt) {
  waitUntil(sendEmailForMessage(messageId, attemptedAt).catch(err => {
    console.error('Could not update support email status:', err);
  }));
}

function dispatchTranscript(endingId, recipient, attemptedAt) {
  const statusColumn = recipient === 'visitor' ? 'visitor_status' : 'admin_status';
  const attemptColumn = recipient === 'visitor' ? 'visitor_attempted_at' : 'admin_attempted_at';
  const job = (async () => {
    try {
      const ending = await db.prepare(`
        SELECT e.conversation_id, e.last_message_id, c.visitor_name, c.contact
        FROM support_conversation_endings e JOIN support_conversations c ON c.id = e.conversation_id
        WHERE e.id = ?
      `).get(endingId);
      if (!ending) throw new Error('Không tìm thấy hội thoại đã kết thúc');
      const messages = await db.prepare(`
        SELECT sender, body, created_at FROM support_messages
        WHERE conversation_id = ? AND id <= ? ORDER BY id
      `).all(ending.conversation_id, ending.last_message_id);
      await sendSupportTranscriptEmail({ recipient, visitorName: ending.visitor_name, contact: ending.contact, messages });
      await db.prepare(`UPDATE support_conversation_endings SET ${statusColumn} = 'sent' WHERE id = ? AND ${attemptColumn} = ?`).run(endingId, attemptedAt);
    } catch (err) {
      console.error('Support transcript email error:', err.message);
      await db.prepare(`UPDATE support_conversation_endings SET ${statusColumn} = 'failed' WHERE id = ? AND ${attemptColumn} = ?`).run(endingId, attemptedAt);
    }
  })();
  waitUntil(job.catch(err => console.error('Could not update transcript email status:', err)));
}

router.get('/visitor/:id/messages', async (req, res) => {
  try {
    const conversation = await visitorConversation(req);
    if (!conversation) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    res.set('X-Support-Email-Required', String(!isValidSupportEmail(conversation.contact)));
    const messages = await db.prepare(`
      SELECT id, sender, body, created_at FROM support_messages WHERE conversation_id = ? ORDER BY id
    `).all(req.params.id);
    const ending = await db.prepare(`
      SELECT request_id, last_message_id, visitor_status, admin_status, visitor_attempted_at, admin_attempted_at
      FROM support_conversation_endings WHERE conversation_id = ? ORDER BY id DESC LIMIT 1
    `).get(req.params.id);
    const closed = !!ending && (!messages.length || Number(messages.at(-1).id) <= Number(ending.last_message_id));
    res.set('X-Support-Closed', String(closed));
    if (ending) {
      res.set('X-Support-Ending', ending.request_id);
      res.set('X-Support-Visitor-Email', ending.visitor_status);
      res.set('X-Support-Admin-Email', ending.admin_status);
      res.set('X-Support-Visitor-Attempt', ending.visitor_attempted_at || '');
      res.set('X-Support-Admin-Attempt', ending.admin_attempted_at || '');
    }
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
    if (rateCleanupMinute !== minute) {
      await db.prepare('DELETE FROM support_rate_limits WHERE minute < ?').run(minute - 2);
      rateCleanupMinute = minute;
    }
    const rate = await db.prepare(`
      INSERT INTO support_rate_limits (key, minute, count) VALUES (?, ?, 1)
      ON CONFLICT (key, minute) DO UPDATE SET count = support_rate_limits.count + 1 RETURNING count
    `).get(source, minute);
    if (Number(rate.count) > 60) return res.status(429).json({ error: 'Quá nhiều yêu cầu, vui lòng thử lại sau' });

    const suppliedEmail = contact.trim().toLowerCase();
    const existingConversation = await db.prepare('SELECT * FROM support_conversations WHERE id = ?').get(req.params.id);
    if (existingConversation && !validConversationToken(existingConversation, token)) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    if ((!existingConversation || !isValidSupportEmail(existingConversation.contact)) && !isValidSupportEmail(suppliedEmail)) {
      return res.status(400).json({ error: 'Vui lòng cung cấp email hợp lệ để nhận phản hồi' });
    }
    let conversation = existingConversation;
    if (!conversation) {
      conversation = await db.prepare(`
        INSERT INTO support_conversations (id, token_hash, visitor_name, contact, created_at, first_notification_request_id)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING *
      `).get(req.params.id, tokenHash(token), name.trim(), suppliedEmail, new Date().toISOString(), requestId);
      if (!conversation) conversation = await visitorConversation(req);
    }
    if (!conversation) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    if (!isValidSupportEmail(conversation.contact)) {
      await db.prepare('UPDATE support_conversations SET contact = ? WHERE id = ? AND token_hash = ? AND contact = ?')
        .run(suppliedEmail, req.params.id, tokenHash(token), conversation.contact);
      conversation = await visitorConversation(req);
      if (!conversation || !isValidSupportEmail(conversation.contact)) {
        return res.status(409).json({ error: 'Không thể cập nhật email, vui lòng thử lại' });
      }
    }

    const existing = await db.prepare('SELECT id, conversation_id, sender, email_status FROM support_messages WHERE request_id = ?').get(requestId);
    if (existing) {
      if (existing.conversation_id !== req.params.id || existing.sender !== 'visitor') return res.status(409).json({ error: 'Mã tin nhắn đã được sử dụng' });
      return res.json({ id: existing.id, emailStatus: existing.email_status });
    }
    const recent = await db.prepare(`
      SELECT COUNT(*) AS count FROM support_messages WHERE conversation_id = ? AND sender = 'visitor' AND created_at >= ?
    `).get(req.params.id, new Date(Date.now() - 60000).toISOString());
    if (Number(recent.count) >= 6) return res.status(429).json({ error: 'Bạn gửi quá nhanh, vui lòng thử lại sau' });
    const now = new Date().toISOString();
    const notify = conversation.first_notification_request_id === requestId;
    const inserted = await db.prepare(`
      INSERT INTO support_messages (request_id, conversation_id, sender, body, created_at, email_status, email_attempted_at)
      VALUES (?, ?, 'visitor', ?, ?, ?, ?) ON CONFLICT (request_id) DO NOTHING RETURNING id
    `).get(requestId, req.params.id, message.trim(), now, notify ? 'pending' : 'not_required', notify ? now : null);
    if (inserted) {
      if (notify) dispatchEmail(inserted.id, now);
      return res.json({ id: inserted.id, emailStatus: notify ? 'pending' : 'not_required' });
    }
    const saved = await db.prepare('SELECT id, conversation_id, sender, email_status FROM support_messages WHERE request_id = ?').get(requestId);
    if (!saved || saved.conversation_id !== req.params.id || saved.sender !== 'visitor') return res.status(409).json({ error: 'Mã tin nhắn đã được sử dụng' });
    res.json({ id: saved.id, emailStatus: saved.email_status });
  } catch (err) {
    console.error('Send support message error:', err);
    res.status(500).json({ error: 'Không thể gửi tin nhắn hỗ trợ' });
  }
});

router.post('/visitor/:id/end', async (req, res) => {
  try {
    const conversation = await visitorConversation(req);
    if (!conversation) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    const { requestId, sendTranscript } = req.body || {};
    if (!idPattern.test(requestId || '') || typeof sendTranscript !== 'boolean') return res.status(400).json({ error: 'Yêu cầu không hợp lệ' });
    if (sendTranscript && !isValidSupportEmail(conversation.contact)) return res.status(400).json({ error: 'Vui lòng cung cấp email hợp lệ trước khi gửi bản tổng hợp' });
    const now = new Date().toISOString();
    const state = sendTranscript ? 'pending' : 'skipped';
    const inserted = await db.prepare(`
      INSERT INTO support_conversation_endings
        (request_id, conversation_id, last_message_id, created_at, send_transcript, visitor_status, admin_status, visitor_attempted_at, admin_attempted_at)
      SELECT ?, ?, MAX(id), ?, ?, ?, ?, ?, ? FROM support_messages WHERE conversation_id = ?
      HAVING COUNT(*) > 0
      ON CONFLICT DO NOTHING RETURNING id, visitor_status, admin_status
    `).get(requestId, req.params.id, now, sendTranscript ? 1 : 0, state, state, sendTranscript ? now : null, sendTranscript ? now : null, req.params.id);
    if (inserted) {
      if (sendTranscript) {
        dispatchTranscript(inserted.id, 'visitor', now);
        dispatchTranscript(inserted.id, 'admin', now);
      }
      return res.json({ visitorStatus: inserted.visitor_status, adminStatus: inserted.admin_status });
    }
    const existing = await db.prepare(`
      SELECT conversation_id, send_transcript, visitor_status, admin_status
      FROM support_conversation_endings WHERE request_id = ?
    `).get(requestId);
    if (!existing || existing.conversation_id !== req.params.id || Number(existing.send_transcript) !== Number(sendTranscript)) {
      return res.status(409).json({ error: 'Hội thoại đã kết thúc; hãy gửi tin nhắn mới để tiếp tục' });
    }
    res.json({ visitorStatus: existing.visitor_status, adminStatus: existing.admin_status });
  } catch (err) {
    console.error('End support conversation error:', err);
    res.status(500).json({ error: 'Không thể kết thúc hội thoại' });
  }
});

router.post('/visitor/:id/endings/:requestId/retry', async (req, res) => {
  try {
    if (!await visitorConversation(req)) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    const ending = await db.prepare(`
      SELECT id, send_transcript FROM support_conversation_endings WHERE request_id = ? AND conversation_id = ?
    `).get(req.params.requestId, req.params.id);
    if (!ending || !ending.send_transcript) return res.status(404).json({ error: 'Không tìm thấy bản tổng hợp' });
    const now = new Date().toISOString();
    const staleBefore = new Date(Date.now() - 120000).toISOString();
    for (const recipient of ['visitor', 'admin']) {
      const statusColumn = recipient === 'visitor' ? 'visitor_status' : 'admin_status';
      const attemptColumn = recipient === 'visitor' ? 'visitor_attempted_at' : 'admin_attempted_at';
      const claimed = await db.prepare(`
        UPDATE support_conversation_endings SET ${statusColumn} = 'pending', ${attemptColumn} = ?
        WHERE id = ? AND (${statusColumn} = 'failed' OR
          (${statusColumn} = 'pending' AND COALESCE(${attemptColumn}, created_at) < ?)) RETURNING id
      `).get(now, ending.id, staleBefore);
      if (claimed) dispatchTranscript(ending.id, recipient, now);
    }
    const current = await db.prepare('SELECT visitor_status, admin_status FROM support_conversation_endings WHERE id = ?').get(ending.id);
    if (!current) return res.status(404).json({ error: 'Không tìm thấy bản tổng hợp' });
    res.json({ visitorStatus: current.visitor_status, adminStatus: current.admin_status });
  } catch (err) {
    console.error('Retry support transcript error:', err);
    res.status(500).json({ error: 'Không thể gửi lại bản tổng hợp' });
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
      SELECT id, sender, body, created_at, email_status, email_attempted_at FROM support_messages WHERE conversation_id = ? ORDER BY id
    `).all(req.params.id);
    res.json({ conversation, messages, canDelete: req.supportAdmin.email === superAdminEmail });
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
    const conversation = await db.prepare('SELECT id, contact FROM support_conversations WHERE id = ?').get(req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    if (!isValidSupportEmail(conversation.contact)) return res.status(400).json({ error: 'Khách hàng chưa cung cấp email hợp lệ để nhận phản hồi' });
    const now = new Date().toISOString();
    const inserted = await db.prepare(`
      INSERT INTO support_messages (request_id, conversation_id, sender, body, created_at, email_status, email_attempted_at)
      VALUES (?, ?, 'admin', ?, ?, 'pending', ?) ON CONFLICT (request_id) DO NOTHING RETURNING id
    `).get(requestId, req.params.id, message.trim(), now, now);
    if (inserted) {
      dispatchEmail(inserted.id, now);
      return res.json({ id: inserted.id, emailStatus: 'pending' });
    }
    const saved = await db.prepare('SELECT id, conversation_id, sender, email_status FROM support_messages WHERE request_id = ?').get(requestId);
    if (!saved || saved.conversation_id !== req.params.id || saved.sender !== 'admin') return res.status(409).json({ error: 'Mã tin nhắn đã được sử dụng' });
    res.json({ id: saved.id, emailStatus: saved.email_status });
  } catch (err) {
    console.error('Reply to support error:', err);
    res.status(500).json({ error: 'Không thể gửi câu trả lời' });
  }
});

router.post('/admin/messages/:id/retry-email', requireAuth, adminOnly, async (req, res) => {
  try {
    const message = await db.prepare('SELECT id, email_status FROM support_messages WHERE id = ?').get(req.params.id);
    if (!message) return res.status(404).json({ error: 'Không tìm thấy tin nhắn' });
    if (message.email_status === 'sent') return res.json({ emailStatus: 'sent' });
    if (message.email_status === 'not_required') return res.status(409).json({ error: 'Tin nhắn này không có email thông báo cần gửi lại' });
    const now = new Date().toISOString();
    const staleBefore = new Date(Date.now() - 120000).toISOString();
    const claimed = await db.prepare(`
      UPDATE support_messages SET email_status = 'pending', email_attempted_at = ?
      WHERE id = ? AND (email_status = 'failed' OR
        (email_status = 'pending' AND COALESCE(email_attempted_at, created_at) < ?)) RETURNING id
    `).get(now, message.id, staleBefore);
    if (claimed) {
      dispatchEmail(claimed.id, now);
      return res.json({ emailStatus: 'pending' });
    }
    const current = await db.prepare('SELECT email_status FROM support_messages WHERE id = ?').get(message.id);
    if (!current) return res.status(404).json({ error: 'Không tìm thấy tin nhắn' });
    if (!['sent', 'pending'].includes(current.email_status)) {
      return res.status(409).json({ error: 'Không thể gửi lại email cho tin nhắn này' });
    }
    res.json({ emailStatus: current.email_status });
  } catch (err) {
    console.error('Retry support notification error:', err);
    res.status(500).json({ error: 'Không thể gửi lại email thông báo' });
  }
});

router.delete('/admin/conversations/:id/messages/:messageId', requireAuth, adminOnly, async (req, res) => {
  try {
    if (req.supportAdmin.email !== superAdminEmail) return res.status(403).json({ error: 'Chỉ superadmin mới được xóa tin nhắn' });
    const deleted = await db.prepare(`
      DELETE FROM support_messages WHERE id = ? AND conversation_id = ? AND sender = 'visitor' RETURNING id
    `).get(req.params.messageId, req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Không tìm thấy tin nhắn của khách hàng' });
    res.json({ success: true });
  } catch (err) {
    console.error('Delete support message error:', err);
    res.status(500).json({ error: 'Không thể xóa tin nhắn' });
  }
});

router.delete('/admin/conversations/:id', requireAuth, adminOnly, async (req, res) => {
  try {
    if (req.supportAdmin.email !== superAdminEmail) return res.status(403).json({ error: 'Chỉ superadmin mới được xóa hội thoại' });
    const deleted = await db.prepare('DELETE FROM support_conversations WHERE id = ? RETURNING id').get(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    res.json({ success: true });
  } catch (err) {
    console.error('Delete support conversation error:', err);
    res.status(500).json({ error: 'Không thể xóa hội thoại' });
  }
});

module.exports = router;
