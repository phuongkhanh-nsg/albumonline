const nodemailer = require('nodemailer');
const db = require('../db/database');
const superAdminEmail = require('../config/superAdmin');
const { isValidSupportEmail } = require('./supportEmail');

// Cached transporter and settings for speed
let cachedTransporter = null;
let cachedSettings = null;
let cachedSettingsHash = null;

// Get SMTP settings from database (cached)
async function getSmtpSettings() {
  if (cachedSettings) return cachedSettings;
  // Single query to get all settings at once
  const rows = await db.prepare("SELECT key, value FROM settings WHERE key IN ('smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_from')").all();
  const settings = {};
  for (const row of (rows || [])) {
    settings[row.key] = row.value;
  }
  cachedSettings = settings;
  return settings;
}

// Save SMTP settings to database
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
  // Invalidate all caches when settings change
  cachedTransporter = null;
  cachedSettings = null;
  cachedSettingsHash = null;
}

// Get transporter + settings in one call (fast, cached)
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
      auth: {
        user: settings.smtp_user,
        pass: settings.smtp_pass,
      },
    });
    cachedSettingsHash = hash;
  }

  const fromName = !settings.smtp_from || settings.smtp_from === 'AlbumOnline'
    ? 'Album Photo Studio'
    : settings.smtp_from;
  const from = `"${fromName}" <${settings.smtp_user}>`;
  return { transporter: cachedTransporter, from };
}

// Send password reset OTP
async function sendResetOTP(email, otp) {
  const { transporter, from } = await getMailer();
  await transporter.sendMail({
    from, to: email,
    subject: '🔑 Mã OTP đặt lại mật khẩu - Album Photo Studio',
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #1a1a2e; color: #e2e8f0; border-radius: 16px; overflow: hidden; border: 1px solid #2d3748;">
        <div style="background: linear-gradient(135deg, #e53e3e, #ff6b6b); padding: 24px; text-align: center;">
          <h1 style="margin: 0; font-size: 24px; color: #fff;">📸 Album Photo Studio</h1>
          <p style="margin: 8px 0 0; color: rgba(255,255,255,0.9); font-size: 14px;">Đặt lại mật khẩu</p>
        </div>
        <div style="padding: 32px 24px;">
          <p style="margin: 0 0 16px; font-size: 15px;">Xin chào,</p>
          <p style="margin: 0 0 24px; font-size: 15px;">Bạn đã yêu cầu đặt lại mật khẩu. Mã OTP của bạn là:</p>
          <div style="background: #16213e; border-radius: 12px; padding: 20px; text-align: center; margin-bottom: 24px; border: 1px solid #2d3748;">
            <span style="font-size: 36px; font-weight: 800; letter-spacing: 8px; color: #ff6b6b;">${otp}</span>
          </div>
          <p style="margin: 0 0 8px; font-size: 13px; color: #a0aec0;">⏰ Mã OTP có hiệu lực trong <strong style="color: #ed8936;">10 phút</strong>.</p>
          <p style="margin: 0; font-size: 13px; color: #a0aec0;">Nếu bạn không yêu cầu đặt lại mật khẩu, vui lòng bỏ qua email này.</p>
        </div>
        <div style="padding: 16px 24px; background: rgba(0,0,0,0.2); text-align: center; font-size: 12px; color: #718096;">
          © ${new Date().getFullYear()} Album Photo Studio — Chia sẻ Album ảnh từ Google Drive
        </div>
      </div>
    `,
  });
}

// Send test email
async function sendTestEmail(toEmail) {
  const { transporter, from } = await getMailer();
  await transporter.sendMail({
    from, to: toEmail,
    subject: '✅ Test Email - Album Photo Studio',
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #1a1a2e; color: #e2e8f0; border-radius: 16px; overflow: hidden; border: 1px solid #2d3748;">
        <div style="background: linear-gradient(135deg, #48bb78, #38a169); padding: 24px; text-align: center;">
          <h1 style="margin: 0; font-size: 24px; color: #fff;">✅ Email Test Thành Công!</h1>
        </div>
        <div style="padding: 32px 24px; text-align: center;">
          <p style="font-size: 16px;">Cấu hình SMTP đã hoạt động tốt.</p>
          <p style="font-size: 14px; color: #a0aec0;">Bạn có thể sử dụng tính năng quên mật khẩu qua email.</p>
        </div>
      </div>
    `,
  });
}

// Send registration success email to user
async function sendRegistrationUserEmail({ username, email, displayName, siteUrl }) {
  const { transporter, from } = await getMailer();
  const now = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  const loginUrl = siteUrl ? `${siteUrl}/login` : '/login';

  await transporter.sendMail({
    from, to: email,
    subject: '🎉 Chào mừng bạn đến với Album Photo Studio!',
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #1a1a2e; color: #e2e8f0; border-radius: 16px; overflow: hidden; border: 1px solid #2d3748;">
        <div style="background: linear-gradient(135deg, #6366f1, #8b5cf6); padding: 28px; text-align: center;">
          <h1 style="margin: 0; font-size: 24px; color: #fff;">📸 Album Photo Studio</h1>
          <p style="margin: 8px 0 0; color: rgba(255,255,255,0.9); font-size: 14px;">Đăng ký tài khoản thành công!</p>
        </div>
        <div style="padding: 32px 24px;">
          <p style="margin: 0 0 16px; font-size: 15px;">Xin chào <strong style="color: #a78bfa;">${displayName || username}</strong>,</p>
          <p style="margin: 0 0 24px; font-size: 15px;">Tài khoản của bạn đã được tạo thành công. Dưới đây là thông tin tài khoản:</p>
          <div style="background: #16213e; border-radius: 12px; padding: 20px; margin-bottom: 24px; border: 1px solid #2d3748;">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; font-size: 13px; color: #a0aec0; width: 120px;">👤 Tên đăng nhập</td>
                <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #e2e8f0;">${username}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; font-size: 13px; color: #a0aec0;">📧 Email</td>
                <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #e2e8f0;">${email}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; font-size: 13px; color: #a0aec0;">🏷️ Tên hiển thị</td>
                <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #e2e8f0;">${displayName || username}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; font-size: 13px; color: #a0aec0;">📅 Ngày đăng ký</td>
                <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #e2e8f0;">${now}</td>
              </tr>
            </table>
          </div>
          <div style="text-align: center; margin-bottom: 24px;">
            <a href="${loginUrl}" style="display: inline-block; padding: 12px 32px; background: linear-gradient(135deg, #6366f1, #8b5cf6); color: #fff; font-size: 15px; font-weight: 700; text-decoration: none; border-radius: 8px; letter-spacing: 0.5px;">🔑 Đăng nhập ngay</a>
          </div>
          <p style="margin: 0 0 8px; font-size: 13px; color: #a0aec0;">Hoặc truy cập link: <a href="${loginUrl}" style="color: #a78bfa; text-decoration: underline;">${loginUrl}</a></p>
          <p style="margin: 0; font-size: 13px; color: #718096;">Nếu bạn không thực hiện đăng ký này, vui lòng liên hệ quản trị viên.</p>
        </div>
        <div style="padding: 16px 24px; background: rgba(0,0,0,0.2); text-align: center; font-size: 12px; color: #718096;">
          © ${new Date().getFullYear()} Album Photo Studio — Chia sẻ Album ảnh từ Google Drive
        </div>
      </div>
    `,
  });
}

// Send registration notification email to all admins
async function sendRegistrationAdminEmail({ username, email, displayName }) {
  const { transporter, from } = await getMailer();
  const now = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });

  // Get all admin emails
  const admins = await db.prepare("SELECT email FROM users WHERE role = 'admin' AND email IS NOT NULL").all();
  if (!admins || admins.length === 0) return;

  const adminEmails = admins.map(a => a.email).filter(Boolean);
  if (adminEmails.length === 0) return;

  await transporter.sendMail({
    from, to: adminEmails.join(', '),
    subject: `👤 Thành viên mới đăng ký: ${username} - Album Photo Studio`,
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #1a1a2e; color: #e2e8f0; border-radius: 16px; overflow: hidden; border: 1px solid #2d3748;">
        <div style="background: linear-gradient(135deg, #ed8936, #dd6b20); padding: 28px; text-align: center;">
          <h1 style="margin: 0; font-size: 24px; color: #fff;">📸 Album Photo Studio</h1>
          <p style="margin: 8px 0 0; color: rgba(255,255,255,0.9); font-size: 14px;">Thông báo thành viên mới</p>
        </div>
        <div style="padding: 32px 24px;">
          <p style="margin: 0 0 16px; font-size: 15px;">Xin chào Admin,</p>
          <p style="margin: 0 0 24px; font-size: 15px;">Có một thành viên mới vừa đăng ký tài khoản trên hệ thống:</p>
          <div style="background: #16213e; border-radius: 12px; padding: 20px; margin-bottom: 24px; border: 1px solid #2d3748;">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; font-size: 13px; color: #a0aec0; width: 120px;">👤 Tên đăng nhập</td>
                <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #e2e8f0;">${username}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; font-size: 13px; color: #a0aec0;">📧 Email</td>
                <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #e2e8f0;">${email}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; font-size: 13px; color: #a0aec0;">🏷️ Tên hiển thị</td>
                <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #e2e8f0;">${displayName || username}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; font-size: 13px; color: #a0aec0;">📅 Thời gian</td>
                <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #e2e8f0;">${now}</td>
              </tr>
            </table>
          </div>
          <p style="margin: 0; font-size: 13px; color: #a0aec0;">Bạn có thể quản lý thành viên tại trang <strong style="color: #ed8936;">Admin Users</strong>.</p>
        </div>
        <div style="padding: 16px 24px; background: rgba(0,0,0,0.2); text-align: center; font-size: 12px; color: #718096;">
          © ${new Date().getFullYear()} Album Photo Studio — Chia sẻ Album ảnh từ Google Drive
        </div>
      </div>
    `,
  });
}

async function sendSupportAdminEmail({ visitorName, contact, message, createdAt }) {
  const superAdmin = await db.prepare("SELECT email FROM users WHERE email = ? AND role = 'admin'").get(superAdminEmail);
  if (!superAdmin) throw new Error('Không tìm thấy tài khoản superadmin để nhận thông báo');
  const { transporter, from } = await getMailer();
  const siteUrl = (process.env.APP_URL || 'https://album-nsg.vercel.app').trim().replace(/\/+$/, '');
  const result = await transporter.sendMail({
    from, to: superAdmin.email,
    subject: 'Có tin nhắn hỗ trợ mới - Album Photo Studio',
    text: [
      `Người gửi: ${visitorName || 'Khách'}`,
      `Liên hệ: ${contact || 'Không cung cấp'}`,
      `Thời gian: ${createdAt}`,
      '',
      'Nội dung tin nhắn:',
      message,
      '',
      `Xem và trả lời: ${siteUrl}/admin-support`,
    ].join('\n'),
  });
  if (!result.accepted?.length || result.rejected?.length) throw new Error('Email superadmin không được chấp nhận');
}

async function sendSupportReplyEmail({ visitorName, contact, message }) {
  if (!isValidSupportEmail(contact)) throw new Error('Khách hàng chưa cung cấp email hợp lệ');
  const { transporter, from } = await getMailer();
  const siteUrl = (process.env.APP_URL || 'https://album-nsg.vercel.app').trim().replace(/\/+$/, '');
  const result = await transporter.sendMail({
    from, to: { address: contact },
    subject: 'Phản hồi hỗ trợ - Album Photo Studio',
    text: [
      `Xin chào ${visitorName || 'bạn'},`,
      '',
      'Quản trị viên đã phản hồi tin nhắn của bạn:',
      message,
      '',
      `Xem hội thoại trên trình duyệt đã gửi tin nhắn: ${siteUrl}/`,
    ].join('\n'),
  });
  if (!result.accepted?.length || result.rejected?.length) throw new Error('Email khách hàng không được chấp nhận');
}

module.exports = { getSmtpSettings, saveSmtpSettings, sendResetOTP, sendTestEmail, sendRegistrationUserEmail, sendRegistrationAdminEmail, sendSupportAdminEmail, sendSupportReplyEmail };
