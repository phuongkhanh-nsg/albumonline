const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup(reducedMotion = false) {
  const timers = new Map();
  let nextTimer = 0;
  const frames = {};
  for (const id of ['homePreviewMain', 'homePreviewBackOne', 'homePreviewBackTwo']) {
    const image = {};
    const placeholder = {};
    frames[id] = { image, placeholder, querySelector: selector => selector === 'img' ? image : placeholder };
  }
  const icon = { setAttribute(name, value) { this[name] = value; } };
  const toggle = {
    hidden: true,
    setAttribute(name, value) { this[name] = value; },
    querySelector: () => icon,
  };
  const featured = {
    homeFeaturedAlbum: {},
    homeFeaturedInitial: {},
    homeFeaturedName: {},
    homeFeaturedCount: {},
  };
  const document = {
    hidden: false,
    addEventListener() {},
    getElementById: id => id === 'homeSlideshowToggle' ? toggle : (featured[id] || frames[id]),
  };
  class Image {
    set src(value) {
      this.value = value;
      queueMicrotask(() => {
        if (value.startsWith('good:')) this.onload?.();
        else this.onerror?.();
      });
    }
    get src() { return this.value; }
  }
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/home.js'), 'utf8') +
    '\nmodule.exports = { canLoadHomeCover, startHomeSlideshow };', {
    module, document, Image, window: { matchMedia: () => ({ matches: reducedMotion }) },
    setTimeout: () => 1, clearTimeout() {},
    setInterval: callback => { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearInterval: id => timers.delete(id),
  });
  return { ...module.exports, frames, toggle, timers, document, featured };
}

test('slideshow skips unavailable covers, rotates and can be paused', async () => {
  const ui = setup();
  const albums = [
    { title: 'First', cover_photo: 'good:first' },
    { title: 'Unavailable', cover_photo: 'bad:one', cover_fallback: 'bad:two' },
    { title: 'Fallback', cover_photo: 'bad:primary', cover_fallback: 'good:fallback' },
  ];
  await ui.startHomeSlideshow(albums);
  assert.equal(ui.frames.homePreviewMain.image.alt, 'First');
  assert.equal(ui.frames.homePreviewBackOne.image.alt, 'Fallback');
  assert.equal(ui.frames.homePreviewBackTwo.placeholder.hidden, false);
  assert.equal(ui.toggle.hidden, false);
  const tick = [...ui.timers.values()][0];
  tick();
  assert.equal(ui.frames.homePreviewMain.image.alt, 'Fallback');
  ui.toggle.onclick();
  assert.equal(ui.toggle['aria-label'], 'Bắt đầu chuyển ảnh');
  tick();
  assert.equal(ui.frames.homePreviewMain.image.alt, 'Fallback');
  ui.toggle.onclick();
  ui.document.hidden = true;
  tick();
  assert.equal(ui.frames.homePreviewMain.image.alt, 'Fallback');
  ui.document.hidden = false;
  tick();
  assert.equal(ui.frames.homePreviewMain.image.alt, 'First');
});

test('slideshow cycles through all ten photos and identifies the source album', async () => {
  const ui = setup();
  const photos = Array.from({ length: 10 }, (_, i) => ({
    title: `Photo ${i}`, cover_photo: `good:${i}`, album_title: `Album ${i}`,
    album_id: `album ${i}`, like_count: 10 - i,
  }));
  await ui.startHomeSlideshow(photos);
  assert.equal(ui.featured.homeFeaturedName.textContent, 'Album 0');
  assert.equal(ui.featured.homeFeaturedAlbum.href, '/album/album%200');
  assert.equal(ui.featured.homeFeaturedInitial.textContent, 'A');
  assert.match(ui.featured.homeFeaturedCount.textContent, /10 lượt thích/);
  const tick = [...ui.timers.values()][0];
  for (let i = 0; i < 9; i++) tick();
  assert.equal(ui.frames.homePreviewMain.image.alt, 'Photo 9');
  assert.equal(ui.featured.homeFeaturedName.textContent, 'Album 9');
  tick();
  assert.equal(ui.frames.homePreviewMain.image.alt, 'Photo 0');
});

test('reduced motion starts paused and one usable cover does not start a timer', async () => {
  const ui = setup(true);
  const albums = [{ title: 'A', cover_photo: 'good:a' }, { title: 'B', cover_photo: 'good:b' }];
  await ui.startHomeSlideshow(albums);
  assert.equal(ui.toggle['aria-label'], 'Bắt đầu chuyển ảnh');
  [...ui.timers.values()][0]();
  assert.equal(ui.frames.homePreviewMain.image.alt, 'A');
  await ui.startHomeSlideshow([albums[0], { title: 'Missing', cover_photo: 'bad:missing' }]);
  assert.equal(ui.toggle.hidden, true);
  assert.equal(ui.timers.size, 0);
});
