const nodemailer = require('nodemailer');
const db = require('../db/database');
const superAdminEmail = require('../config/superAdmin');
const { isValidSupportEmail } = require('./supportEmail');

let cachedTransporter = null;
let cachedSettings = null;
let cachedSettingsHash = null;

async function getSmtpSettings() {
  if (cachedSettings) return cachedSettings;
  const rows = await db.prepare("SELECT key, value FROM settings WHERE key IN ('smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_from')").all();
  const settings = {};
  for (const row of (rows || [])) settings[row.key] = row.value;
  cachedSettings = settings;
  return settings;
}

async function saveSmtpSettings(settings) {
  const usePg = !!(process.env.DATABASE_URL || process.env.albumonline_DATABASE_URL || process.env.POSTGRES_URL);
  for (const [key, value] of Object.entries(settings)) {
    if (key.startsWith('smtp_')) {
      const insertSql = usePg
        ? 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value'
        : 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)';
      await db.prepare(insertSql).run(key, value || null);
    }
  }
  cachedTransporter = null;
  cachedSettings = null;
  cachedSettingsHash = null;
}

async function getMailer() {
  const settings = await getSmtpSettings();
  if (!settings.smtp_host || !settings.smtp_user || !settings.smtp_pass) {
    throw new Error('Chưa cấu hình email SMTP. Vui lòng liên hệ admin.');
  }
  const hash = settings.smtp_host + settings.smtp_port + settings.smtp_user + settings.smtp_pass;
  if (!cachedTransporter || cachedSettingsHash !== hash) {
    cachedTransporter = nodemailer.createTransport({
      host: settings.smtp_host,
      port: parseInt(settings.smtp_port) || 587,
      secure: parseInt(settings.smtp_port) === 465,
      pool: true,
      maxConnections: 5,
      maxMessages: 100,
      connectionTimeout: 20000,
      dnsTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 30000,
      auth: { user: settings.smtp_user, pass: settings.smtp_pass },
    });
    cachedSettingsHash = hash;
  }
  const fromName = !settings.smtp_from || settings.smtp_from === 'AlbumOnline' ? 'Album Photo Studio' : settings.smtp_from;
  return { transporter: cachedTransporter, from: `"${fromName}" <${settings.smtp_user}>` };
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function paragraph(text) {
  return `<p style="margin:0 0 16px;line-height:1.6;color:#334155;">${escapeHtml(text).replace(/\n/g, '<br>')}</p>`;
}

function card(content) {
  return `<div style="padding:18px 20px;margin:0 0 20px;background:#eff6ff;border:1px solid #dbeafe;border-radius:12px;line-height:1.6;color:#1e3a5f;overflow-wrap:anywhere;">${content}</div>`;
}

function button(url, label) {
  return `<p style="margin:24px 0;"><a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 22px;background:#1d4ed8;color:#fff;text-decoration:none;border-radius:9px;font-weight:700;">${escapeHtml(label)}</a></p>`;
}

function renderEmail(title, content) {
  return `<!doctype html><html lang="vi"><body style="margin:0;padding:24px 12px;background:#f3f7fd;font-family:Arial,sans-serif;font-size:15px;">
    <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #dbeafe;border-radius:16px;overflow:hidden;">
      <div style="padding:24px 28px;background:#1d4ed8;color:#fff;"><div style="font-size:13px;font-weight:700;letter-spacing:.04em;">ALBUM PHOTO STUDIO</div><h1 style="font-size:22px;line-height:1.3;margin:10px 0 0;">${escapeHtml(title)}</h1></div>
      <div style="padding:28px;">${content}</div>
      <div style="padding:18px 28px;background:#f8fbff;color:#64748b;font-size:12px;line-height:1.5;border-top:1px solid #e2e8f0;">© ${new Date().getFullYear()} Album Photo Studio · Chia sẻ khoảnh khắc của bạn</div>
    </div></body></html>`;
}

function siteUrl() {
  return (process.env.APP_URL || 'https://album-nsg.vercel.app').trim().replace(/\/+$/, '');
}

function details(rows) {
  return card(rows.map(([label, value]) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`).join(''));
}

async function sendResetOTP(email, otp) {
  const { transporter, from } = await getMailer();
  await transporter.sendMail({
    from, to: email, subject: '🔑 Mã OTP đặt lại mật khẩu - Album Photo Studio',
    text: `Mã OTP đặt lại mật khẩu của bạn: ${otp}\nMã có hiệu lực trong 10 phút. Nếu bạn không yêu cầu, hãy bỏ qua email này.`,
    html: renderEmail('Đặt lại mật khẩu', paragraph('Bạn đã yêu cầu đặt lại mật khẩu. Mã OTP của bạn là:')
      + card(`<strong style="font-size:30px;letter-spacing:6px;color:#1d4ed8;">${escapeHtml(otp)}</strong>`)
      + paragraph('Mã có hiệu lực trong 10 phút. Nếu bạn không yêu cầu, hãy bỏ qua email này.')),
  });
}

async function sendTestEmail(toEmail) {
  const { transporter, from } = await getMailer();
  await transporter.sendMail({
    from, to: toEmail, subject: '✅ Test Email - Album Photo Studio',
    text: 'Cấu hình SMTP đã hoạt động tốt. Bạn có thể sử dụng tính năng quên mật khẩu qua email.',
    html: renderEmail('Kiểm tra email thành công', paragraph('Cấu hình SMTP đã hoạt động tốt. Bạn có thể sử dụng tính năng quên mật khẩu qua email.')),
  });
}

async function sendRegistrationUserEmail({ username, email, displayName, siteUrl: configuredSiteUrl }) {
  const { transporter, from } = await getMailer();
  const now = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  const loginUrl = configuredSiteUrl ? `${configuredSiteUrl.replace(/\/+$/, '')}/login` : '/login';
  const rows = [['Tên đăng nhập', username], ['Email', email], ['Tên hiển thị', displayName || username], ['Ngày đăng ký', now]];
  await transporter.sendMail({
    from, to: email, subject: '🎉 Chào mừng bạn đến với Album Photo Studio!',
    text: `Xin chào ${displayName || username},\nTài khoản của bạn đã được tạo thành công.\n${rows.map(([label, value]) => `${label}: ${value}`).join('\n')}\nĐăng nhập: ${loginUrl}\nNếu bạn không đăng ký, vui lòng liên hệ quản trị viên.`,
    html: renderEmail('Đăng ký tài khoản thành công', paragraph(`Xin chào ${displayName || username},`)
      + paragraph('Tài khoản của bạn đã được tạo thành công.') + details(rows)
      + button(loginUrl, 'Đăng nhập ngay') + paragraph('Nếu bạn không đăng ký, vui lòng liên hệ quản trị viên.')),
  });
}

async function sendRegistrationAdminEmail({ username, email, displayName }) {
  const { transporter, from } = await getMailer();
  const now = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  const admins = await db.prepare("SELECT email FROM users WHERE role = 'admin' AND email IS NOT NULL").all();
  const adminEmails = (admins || []).map(admin => admin.email).filter(Boolean);
  if (!adminEmails.length) return;
  const rows = [['Tên đăng nhập', username], ['Email', email], ['Tên hiển thị', displayName || username], ['Thời gian', now]];
  await transporter.sendMail({
    from, to: adminEmails.join(', '), subject: `👤 Thành viên mới đăng ký: ${username} - Album Photo Studio`,
    text: `Có một thành viên mới đăng ký:\n${rows.map(([label, value]) => `${label}: ${value}`).join('\n')}`,
    html: renderEmail('Thành viên mới đăng ký', paragraph('Có một thành viên mới đăng ký tài khoản trên hệ thống.') + details(rows)),
  });
}

async function getSuperAdmin() {
  const admin = await db.prepare("SELECT email FROM users WHERE email = ? AND role = 'admin'").get(superAdminEmail);
  if (!admin) throw new Error('Không tìm thấy tài khoản superadmin để nhận thông báo');
  return admin.email;
}

async function sendSupportEmail(to, subject, text, html) {
  const { transporter, from } = await getMailer();
  const result = await transporter.sendMail({ from, to, subject, text, html });
  if (!result.accepted?.length || result.rejected?.length) throw new Error('Email hỗ trợ không được chấp nhận');
}

async function sendSupportAdminEmail({ visitorName, contact, message, createdAt }) {
  const recipient = await getSuperAdmin();
  const rows = [['Người gửi', visitorName || 'Khách'], ['Liên hệ', contact || 'Không cung cấp'], ['Thời gian', createdAt]];
  const url = `${siteUrl()}/admin-support`;
  await sendSupportEmail(recipient, 'Có tin nhắn hỗ trợ mới - Album Photo Studio',
    `${rows.map(([label, value]) => `${label}: ${value}`).join('\n')}\n\nNội dung tin nhắn:\n${message}\n\nXem và trả lời: ${url}`,
    renderEmail('Tin nhắn hỗ trợ mới', details(rows) + paragraph('Nội dung tin nhắn:') + card(escapeHtml(message).replace(/\n/g, '<br>')) + button(url, 'Xem và trả lời')));
}

async function sendSupportReplyEmail({ visitorName, contact, message }) {
  if (!isValidSupportEmail(contact)) throw new Error('Khách hàng chưa cung cấp email hợp lệ');
  const url = `${siteUrl()}/`;
  await sendSupportEmail({ address: contact }, 'Phản hồi hỗ trợ - Album Photo Studio',
    `Xin chào ${visitorName || 'bạn'},\n\nQuản trị viên đã phản hồi tin nhắn của bạn:\n${message}\n\nXem hội thoại trên trình duyệt đã gửi tin nhắn: ${url}`,
    renderEmail('Phản hồi hỗ trợ', paragraph(`Xin chào ${visitorName || 'bạn'},`)
      + paragraph('Quản trị viên đã phản hồi tin nhắn của bạn:') + card(escapeHtml(message).replace(/\n/g, '<br>'))
      + paragraph('Mở trang web trên trình duyệt bạn đã dùng để xem hội thoại.') + button(url, 'Mở trang hỗ trợ')));
}

async function sendSupportTranscriptEmail({ recipient, visitorName, contact, messages }) {
  if (!isValidSupportEmail(contact)) throw new Error('Khách hàng chưa cung cấp email hợp lệ');
  if (!['visitor', 'admin'].includes(recipient)) throw new Error('Người nhận email không hợp lệ');
  const to = recipient === 'admin' ? await getSuperAdmin() : { address: contact };
  const url = recipient === 'admin' ? `${siteUrl()}/admin-support` : `${siteUrl()}/`;
  const lines = messages.map(message => `${message.sender === 'admin' ? 'Quản trị viên' : visitorName || 'Khách'} (${message.created_at}):\n${message.body}`);
  const messageHtml = messages.map(message => card(`<strong>${escapeHtml(message.sender === 'admin' ? 'Quản trị viên' : visitorName || 'Khách')}</strong> <span style="font-size:12px;color:#64748b;">${escapeHtml(message.created_at)}</span><br>${escapeHtml(message.body).replace(/\n/g, '<br>')}`)).join('');
  await sendSupportEmail(to, 'Tổng hợp hội thoại hỗ trợ - Album Photo Studio',
    `Tổng hợp hội thoại hỗ trợ với ${visitorName || 'Khách'} (${contact}):\n\n${lines.join('\n\n')}\n\nXem hội thoại: ${url}`,
    renderEmail('Tổng hợp hội thoại hỗ trợ', paragraph(`Hội thoại với ${visitorName || 'Khách'} (${contact}):`) + messageHtml + button(url, 'Xem hội thoại')));
}

module.exports = { getSmtpSettings, saveSmtpSettings, sendResetOTP, sendTestEmail, sendRegistrationUserEmail, sendRegistrationAdminEmail, sendSupportAdminEmail, sendSupportReplyEmail, sendSupportTranscriptEmail };
