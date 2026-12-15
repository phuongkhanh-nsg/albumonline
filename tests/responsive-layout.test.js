const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function readPublicFile(relativePath) {
  return fs.readFileSync(path.join(__dirname, '../public', relativePath), 'utf8');
}

test('home navigation stays collapsible until the desktop navbar breakpoint', () => {
  const homeCss = readPublicFile('css/home.css');
  const sharedCss = readPublicFile('css/style.css');

  assert.match(sharedCss, /@media\s*\(max-width:\s*1200px\)/);
  assert.match(homeCss, /@media\s*\(min-width:\s*1201px\)/);
});

test('six OTP inputs can shrink to fit narrow screens', () => {
  const adminCss = readPublicFile('css/admin.css');

  assert.match(adminCss, /\.otp-inputs\s*\{[^}]*width:\s*100%/s);
  assert.match(adminCss, /\.otp-inputs input\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;/s);
});

test('support conversation header can wrap its delete action on mobile', () => {
  const supportCss = readPublicFile('css/support.css');
  const supportHtml = readPublicFile('admin-support.html');
  const mobileRules = supportCss.slice(supportCss.indexOf('@media (max-width: 650px)'));

  assert.match(mobileRules, /\.support-thread-header\s*\{\s*flex-wrap:\s*wrap/);
  assert.match(supportHtml, /<div class="support-thread-copy">[\s\S]*?supportThreadTitle/);
});
