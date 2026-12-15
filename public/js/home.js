function createHomeIcon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('ui-icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `/css/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

let homeSlideshowTimer;
let homeSlideshowGeneration = 0;

function loadHomeImage(image, album, onFailure) {
  let fallback = album.cover_fallback;
  image.onerror = () => {
    if (fallback && fallback !== image.src) {
      image.src = fallback;
      fallback = null;
    } else {
      onFailure();
    }
  };
  image.src = album.cover_photo;
}

function canLoadHomeCover(album) {
  if (!album.cover_photo) return Promise.resolve(false);
  return new Promise(resolve => {
    const image = new Image();
    const timeout = setTimeout(() => finish(false), 8000);
    function finish(loaded) {
      clearTimeout(timeout);
      image.onload = null;
      image.onerror = null;
      resolve(loaded);
    }
    image.onload = () => finish(true);
    loadHomeImage(image, album, () => finish(false));
  });
}

function setHomePreview(frameId, album) {
  const frame = document.getElementById(frameId);
  if (!frame) return;
  const image = frame.querySelector('img');
  const placeholder = frame.querySelector('.home-art-placeholder');
  if (!image || !placeholder) return;
  if (!album?.cover_photo) {
    image.hidden = true;
    placeholder.hidden = false;
    return;
  }
  image.alt = album.title || '';
  image.loading = frameId === 'homePreviewMain' ? 'eager' : 'lazy';
  loadHomeImage(image, album, () => {
    image.hidden = true;
    placeholder.hidden = false;
  });
  image.hidden = false;
  placeholder.hidden = true;
  if (typeof image.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    image.animate(
      [{ opacity: 0, transform: 'scale(1.06)' }, { opacity: 1, transform: 'scale(1)' }],
      { duration: 850, easing: 'cubic-bezier(.22, 1, .36, 1)' },
    );
  }
}

async function startHomeSlideshow(albums) {
  const generation = ++homeSlideshowGeneration;
  clearInterval(homeSlideshowTimer);
  const toggle = document.getElementById('homeSlideshowToggle');
  toggle.hidden = true;
  const availability = await Promise.all(albums.map(canLoadHomeCover));
  if (generation !== homeSlideshowGeneration) return;
  const covers = albums.filter((album, index) => availability[index]);
  let current = 0;
  const render = () => {
    setHomePreview('homePreviewMain', covers[current]);
    setHomePreview('homePreviewBackOne', covers.length > 1 ? covers[(current + 1) % covers.length] : undefined);
    setHomePreview('homePreviewBackTwo', covers.length > 2 ? covers[(current + 2) % covers.length] : undefined);
    const name = document.getElementById('homeFeaturedName');
    const count = document.getElementById('homeFeaturedCount');
    const link = document.getElementById('homeFeaturedAlbum');
    const initial = document.getElementById('homeFeaturedInitial');
    const photo = covers[current];
    if (name) name.textContent = photo?.album_title || '';
    if (count) count.textContent = covers[current]
      ? `Album ảnh · ${covers[current].like_count || 0} lượt thích`
      : 'Ảnh nổi bật';
    if (initial) initial.textContent = Array.from(photo?.album_title?.trim() || 'A')[0].toLocaleUpperCase('vi');
    if (link) {
      link.hidden = !photo?.album_id;
      if (photo?.album_id) link.href = `/album/${encodeURIComponent(photo.album_id)}`;
    }
  };
  render();
  if (covers.length < 2) return;

  let playing = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const updateToggle = () => {
    toggle.setAttribute('aria-label', playing ? 'Tạm dừng chuyển ảnh' : 'Bắt đầu chuyển ảnh');
    toggle.querySelector('use').setAttribute('href', `/css/icons.svg#${playing ? 'pause' : 'play'}`);
  };
  toggle.onclick = () => {
    playing = !playing;
    updateToggle();
  };
  updateToggle();
  toggle.hidden = false;
  homeSlideshowTimer = setInterval(() => {
    if (!playing || document.hidden) return;
    current = (current + 1) % covers.length;
    render();
  }, 5000);
}

function formatHomeAlbumDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('vi-VN', { day: 'numeric', month: 'short' }).format(date);
}

function createHomeAlbumCard(album, index) {
  const card = document.createElement('a');
  card.className = 'home-album-card';
  card.href = `/album/${encodeURIComponent(album.id)}`;
  card.setAttribute('aria-label', `Xem album ${album.title || 'Album'}`);

  const unavailable = document.createElement('p');
  unavailable.className = 'home-cover-unavailable';
  unavailable.textContent = 'Không tải được ảnh bìa từ Google Drive';
  unavailable.hidden = Boolean(album.cover_photo);

  if (album.cover_photo || Number(album.photo_count) > 0) {
    const image = document.createElement('img');
    image.alt = '';
    image.loading = index < 2 ? 'eager' : 'lazy';
    image.decoding = 'async';
    const recover = async () => {
      image.hidden = true;
      unavailable.hidden = false;
      unavailable.textContent = 'Đang tìm ảnh bìa...';
      try {
        const photos = await api(`/api/albums/${encodeURIComponent(album.id)}/cover-candidates`);
        const url = await findAccessibleAlbumCover(photos);
        if (url) {
          image.onerror = () => {
            image.hidden = true;
            unavailable.hidden = false;
            unavailable.textContent = 'Không tải được ảnh bìa từ Google Drive';
          };
          image.src = url;
          image.hidden = false;
          unavailable.hidden = true;
          return;
        }
      } catch (error) {
        console.error('Không thể tìm ảnh bìa album:', error);
      }
      unavailable.textContent = 'Không tải được ảnh bìa từ Google Drive';
    };
    if (album.cover_photo) loadHomeImage(image, album, recover);
    else recover();
    card.append(image);
  }

  const copy = document.createElement('div');
  copy.className = 'home-album-card-copy';
  const kicker = document.createElement('p');
  kicker.className = 'home-album-card-kicker';
  kicker.textContent = index === 0 ? 'Album mới nhất' : 'Album công khai';
  const title = document.createElement('h3');
  title.textContent = album.title || 'Album ảnh';
  const meta = document.createElement('div');
  meta.className = 'home-album-card-meta';

  const photoCount = document.createElement('span');
  photoCount.append(createHomeIcon('image'), document.createTextNode(`${Number(album.photo_count) || 0} ảnh`));
  meta.append(photoCount);

  const date = formatHomeAlbumDate(album.created_at);
  if (date) {
    const dateLabel = document.createElement('span');
    dateLabel.append(createHomeIcon('calendar'), document.createTextNode(date));
    meta.append(dateLabel);
  }

  copy.append(kicker, title, meta, unavailable);
  card.append(copy);
  return card;
}

async function loadLatestAlbums() {
  const grid = document.getElementById('latestAlbumsGrid');
  if (!grid) return;
  grid.replaceChildren();
  const loading = document.createElement('p');
  loading.className = 'home-albums-state';
  loading.setAttribute('role', 'status');
  loading.textContent = 'Đang tải album...';
  grid.append(loading);

  try {
    const response = await fetch('/api/albums/public');
    if (!response.ok) throw new Error(`Tải album thất bại (${response.status})`);
    const albums = await response.json();
    if (!Array.isArray(albums)) throw new Error('Dữ liệu album không hợp lệ');

    grid.replaceChildren();
    if (albums.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'home-albums-state';
      empty.textContent = 'Chưa có album công khai nào. Hãy tạo album đầu tiên của bạn nhé!';
      grid.append(empty);
      return;
    }

    albums.slice(0, 5).forEach((album, index) => grid.append(createHomeAlbumCard(album, index)));
  } catch (error) {
    console.error('Không thể tải album công khai:', error);
    grid.replaceChildren();
    const message = document.createElement('p');
    message.className = 'home-albums-state';
    message.setAttribute('role', 'alert');
    message.append(document.createTextNode('Chưa thể tải album công khai. '));
    const retry = document.createElement('button');
    retry.className = 'home-retry-button';
    retry.type = 'button';
    retry.textContent = 'Thử lại';
    retry.addEventListener('click', loadLatestAlbums);
    message.append(retry);
    grid.append(message);
  }
}

async function loadFeaturedPhotos() {
  try {
    const response = await fetch('/api/albums/featured-photos');
    if (!response.ok) throw new Error(`Tải ảnh nổi bật thất bại (${response.status})`);
    const photos = await response.json();
    if (!Array.isArray(photos)) throw new Error('Dữ liệu ảnh nổi bật không hợp lệ');
    setHomePreview('homePreviewMain', photos[0]);
    setHomePreview('homePreviewBackOne', photos[1]);
    setHomePreview('homePreviewBackTwo', photos[2]);
    await startHomeSlideshow(photos);
  } catch (error) {
    console.error('Không thể tải ảnh nổi bật:', error);
    const count = document.getElementById('homeFeaturedCount');
    if (count) count.textContent = 'Không thể tải ảnh nổi bật';
  }
}

document.addEventListener('DOMContentLoaded', loadLatestAlbums);
document.addEventListener('DOMContentLoaded', loadFeaturedPhotos);
