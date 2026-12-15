const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('submitted photos paginate independently of customers and export the complete selection', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/manage.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      style: {}, hidden: true, classList: { add() {}, remove() {}, contains() { return false; } },
      addEventListener() {}, querySelector: () => ({ focus() {} }),
    });

    return elements.get(id);
  };
  let exported;
  const submissions = [
    { selection_id: 'one', client_name: '<Lan>', submitted_at: '2026-01-01', photos: Array.from({ length: 25 }, (_, i) => ({ drive_file_id: `id${i}`, name: `ảnh${i}.jpg` })) },
    { selection_id: 'two', client_name: 'Nam', submitted_at: '2026-01-01', photos: [{ drive_file_id: 'last', name: 'last.jpg' }] },
  ];
  const context = {
    document: {
      getElementById: element, addEventListener() {}, activeElement: { focus() {} },
      createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} },
    },
    isLoggedIn: () => false,
    api: async () => submissions,
    refreshSelectionNotifications() {},
    formatDate: value => value,
    escapeHtml: value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    URL: { createObjectURL(blob) { exported = blob; return 'blob:test'; }, revokeObjectURL() {} },
    Blob, setTimeout() {},
  };
  vm.createContext(context);
  vm.runInContext(scripts.at(-1)[1], context);
  await context.openSubmissions('album');
  let content = element('submissionsContent').innerHTML;
  assert.match(content, /&lt;Lan&gt;/);
  assert.match(content, /Khách 1 \/ 2/);
  assert.match(content, /Trang 1 \/ 2/);
  assert.match(content, /ảnh23\.jpg/);
  assert.doesNotMatch(content, /ảnh24\.jpg/);
  context.changeSubmissionPhotoPage(1);
  assert.match(element('submissionsContent').innerHTML, /ảnh24\.jpg/);
  context.previewSubmissionPhoto(24);
  assert.match(element('submissionPreviewFrame').src, /id24\/preview$/);
  context.exportSubmissionNames();
  const names = await exported.text();
  assert.match(names, /ảnh0\.jpg/);
  assert.match(names, /ảnh24\.jpg/);
  context.changeSubmission(1);
  content = element('submissionsContent').innerHTML;
  assert.match(content, /Khách 2 \/ 2/);
  assert.match(content, /Trang 1 \/ 1/);
  assert.match(content, /last\.jpg/);
});

test('management paginates twelve albums and resets the page when filtering', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/manage.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      style: {}, value: id === 'filterStatus' ? 'all' : '',
      querySelectorAll: () => [], addEventListener() {},
    });
    return elements.get(id);
  };
  const context = {
    document: { getElementById: element, addEventListener() {} },
    isLoggedIn: () => false,
    escapeHtml: String,
    formatDate: String,
    window: { scrollTo() {} },
    fixture: Array.from({ length: 25 }, (_, i) => ({
      id: `id${i}`, title: i < 13 ? `Cưới ${i}` : `Khác ${i}`,
      photo_count: 0, view_count: 0, created_at: '2026-01-01',
    })),
  };
  vm.createContext(context);
  vm.runInContext(scripts.at(-1)[1], context);
  vm.runInContext('albumsData = fixture', context);
  context.renderAlbums();
  const count = () => (element('albumsList').innerHTML.match(/<article class="album-card">/g) || []).length;
  assert.equal(count(), 12);
  context.goToPage(2);
  assert.equal(count(), 12);
  context.goToPage(3);
  assert.equal(count(), 1);
  element('albumSearch').value = 'cuoi';
  context.filterAlbums();
  assert.equal(count(), 12);
  assert.equal(element('albumResultCount').textContent, '(13)');
  context.goToPage(2);
  assert.equal(count(), 1);
});
