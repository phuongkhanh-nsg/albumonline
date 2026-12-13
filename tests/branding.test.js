const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createEmailService(senderName) {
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
      };
    },
  };
  const nodemailer = { createTransport: () => ({ sendMail: async message => messages.push(message) }) };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../services/emailService.js'), 'utf8'), {
    require: name => name === 'nodemailer' ? nodemailer : db, module, process, console,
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
