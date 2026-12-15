const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createEmailService(senderName, { superAdmin = true, reject = false } = {}) {
  const messages = [];
  const settings = {
    smtp_host: 'smtp.example.test',
    smtp_port: '587',
    smtp_user: 'sender@example.test',
    smtp_pass: 'test',
    smtp_from: senderName,
  };
  const db = {
    prepare(sql) {
      return {
        all: async () => sql.includes('FROM settings')
          ? Object.entries(settings).map(([key, value]) => ({ key, value }))
          : [{ email: 'admin@example.test' }],
        get: async email => superAdmin ? { email } : undefined,
      };
    },
  };
  const nodemailer = { createTransport: () => ({ sendMail: async message => {
    messages.push(message);
    return reject ? { accepted: [], rejected: [message.to] } : { accepted: [message.to], rejected: [] };
  } }) };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../services/emailService.js'), 'utf8'), {
    require: name => {
      if (name === 'nodemailer') return nodemailer;
      if (name === '../db/database') return db;
      if (name === '../config/superAdmin') return require('../config/superAdmin');
      if (name === './supportEmail') return require('../services/supportEmail');
      throw new Error(`Unexpected dependency: ${name}`);
    }, module, process, console,
  });

  return { service: module.exports, messages };
}

test('email branding replaces the old default and keeps custom sender names', async () => {
  for (const [configured, expected] of [
    ['', 'Album Photo Studio'],
    ['AlbumOnline', 'Album Photo Studio'],
    ['Custom Studio', 'Custom Studio'],
  ]) {
    const { service, messages } = createEmailService(configured);
    await service.sendResetOTP('recipient@example.test', '123456');
    await service.sendTestEmail('recipient@example.test');
    await service.sendRegistrationUserEmail({ username: 'test', email: 'recipient@example.test' });
    await service.sendRegistrationAdminEmail({ username: 'test', email: 'recipient@example.test' });
    assert.equal(messages.length, 4);
    for (const message of messages) {
      assert.equal(message.from, `"${expected}" <sender@example.test>`);
      assert.match(message.subject, /Album Photo Studio/);
      assert.doesNotMatch(message.html, /AlbumOnline|Album NSG/);
    }
  }
});

test('support emails target only the intended recipient and contain the message', async () => {
  const { service, messages } = createEmailService('');
  await service.sendSupportAdminEmail({ visitorName: 'Lan', contact: 'visitor@example.test', message: 'Cần hỗ trợ', createdAt: '2026-01-01' });
  assert.equal(messages[0].to, require('../config/superAdmin'));
  assert.match(messages[0].text, /Cần hỗ trợ/);
  assert.match(messages[0].text, /visitor@example.test/);
  await service.sendSupportReplyEmail({ visitorName: 'Lan', contact: 'visitor@example.test', message: 'Đã xử lý' });
  assert.equal(messages[1].to.address, 'visitor@example.test');
  assert.match(messages[1].text, /Đã xử lý/);
  await assert.rejects(service.sendSupportReplyEmail({ contact: 'bad,other@example.test', message: 'x' }));
  assert.equal(messages.length, 2);
});

test('support email reports missing superadmin and SMTP rejection', async () => {
  await assert.rejects(createEmailService('', { superAdmin: false }).service.sendSupportAdminEmail({ message: 'x' }));
  const service = createEmailService('', { reject: true }).service;
  await assert.rejects(service.sendSupportAdminEmail({ message: 'x' }));
  await assert.rejects(service.sendSupportReplyEmail({ contact: 'visitor@example.test', message: 'x' }));
});

test('all email templates use the shared design and escape user content', async () => {
  const { service, messages } = createEmailService('');
  const unsafe = '<img src=x onerror=alert(1)>';
  await service.sendRegistrationUserEmail({ username: unsafe, email: 'visitor@example.test', displayName: unsafe });
  await service.sendSupportAdminEmail({ visitorName: unsafe, contact: 'visitor@example.test', message: unsafe, createdAt: '2026-01-01' });
  await service.sendSupportReplyEmail({ visitorName: unsafe, contact: 'visitor@example.test', message: unsafe });
  await service.sendSupportTranscriptEmail({ recipient: 'visitor', visitorName: unsafe, contact: 'visitor@example.test',
    messages: [{ sender: 'visitor', body: unsafe, created_at: '2026-01-01' }] });
  await service.sendSupportTranscriptEmail({ recipient: 'admin', visitorName: 'Lan', contact: 'visitor@example.test', messages: [] });
  assert.equal(messages[3].to.address, 'visitor@example.test');
  assert.equal(messages[4].to, require('../config/superAdmin'));
  for (const message of messages) {
    assert.match(message.html, /ALBUM PHOTO STUDIO/);
    assert.match(message.html, /#1d4ed8/);
    assert.doesNotMatch(message.html, /<img src=x/);
  }
  assert.match(messages[1].html, /&lt;img/);
  assert.match(messages[1].text, /<img/);
});
