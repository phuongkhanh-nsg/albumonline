// Hiển thị menu admin nếu là admin
function showAdminMenuLink() {
  try {
    const token = getToken();
    if (!token) return;
    const base64Url = token.split('.')[1];
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const jsonPayload = decodeURIComponent(atob(base64).split('').map(function(c) {
      return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
    }).join(''));
    const payload = JSON.parse(jsonPayload);
    if (payload && payload.role === 'admin') {
      const adminMenu = document.getElementById('adminMenuLink');
      if (adminMenu) adminMenu.style.display = '';
      const adminSettings = document.getElementById('adminSettingsLink');
      if (adminSettings) adminSettings.style.display = '';
      if (!document.getElementById('adminSupportLink')) {
        const nav = document.getElementById('navbarLinks');
        if (nav) {
          const link = document.createElement('a');
          link.id = 'adminSupportLink';
          link.href = '/admin-support';
          link.textContent = 'Góp ý & hỗ trợ';
          if (window.location.pathname === '/admin-support') {
            link.classList.add('active');
            link.setAttribute('aria-current', 'page');
          }
          nav.appendChild(link);
        }
      }
    }
  } catch {}
}

document.addEventListener('DOMContentLoaded', showAdminMenuLink);

function iconHtml(name) {
  return `<svg class="ui-icon" aria-hidden="true"><use href="/css/icons.svg#${name}"></use></svg>`;
}

async function findAccessibleAlbumCover(photos) {
  const urls = [];
  for (const photo of photos.slice(0, 12)) {
    if (photo.thumbnail_url) urls.push(photo.thumbnail_url);
    if (photo.drive_file_id) urls.push(`https://drive.google.com/thumbnail?id=${encodeURIComponent(photo.drive_file_id)}&sz=w800`);
  }
  for (const url of new Set(urls)) {
    const loaded = await new Promise(resolve => {
      const image = new Image();
      const timer = setTimeout(() => finish(false), 5000);
      function finish(result) {
        clearTimeout(timer);
        image.onload = null;
        image.onerror = null;
        resolve(result);
      }
      image.onload = () => finish(true);
      image.onerror = () => finish(false);
      image.src = url;
    });
    if (loaded) return url;
  }
  return null;
}

async function recoverAlbumCover(image, albumId) {
  image.onerror = null;
  image.hidden = true;
  const placeholder = image.nextElementSibling;
  if (placeholder) {
    placeholder.hidden = false;
    const label = placeholder.querySelector('span');
    if (label) label.textContent = 'Đang tìm ảnh bìa...';
  }
  try {
    const photos = await api(`/api/albums/${encodeURIComponent(albumId)}/cover-candidates`);
    const url = await findAccessibleAlbumCover(photos);
    if (url) {
      image.onerror = () => {
        image.hidden = true;
        if (placeholder) placeholder.hidden = false;
      };
      image.src = url;
      image.hidden = false;
      if (placeholder) placeholder.hidden = true;
      return;
    }
  } catch (error) {
    console.error('Không thể tìm ảnh bìa album:', error);
  }
  const label = placeholder?.querySelector('span');
  if (label) label.textContent = 'Không tải được ảnh bìa từ Google Drive';
}

function setIconLabel(element, icon, label) {
  element.innerHTML = iconHtml(icon);
  element.appendChild(document.createTextNode(` ${label}`));
}

// Toast Notification System
function showToast(message, type = 'info') {
  let container = document.querySelector('.toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'toast-container';
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  const icons = { success: 'check', error: 'alert', info: 'info' };
  toast.innerHTML = `<span>${iconHtml(icons[type] || 'info')}</span><span>${message}</span>`;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.animation = 'slideIn 0.3s ease reverse';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}

// Client ID for tracking selections
function getClientId() {
  let clientId = localStorage.getItem('albumonline_client_id');
  if (!clientId) {
    clientId = 'client_' + Math.random().toString(36).substring(2, 15);
    localStorage.setItem('albumonline_client_id', clientId);
  }
  return clientId;
}

// Copy to clipboard
async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('Đã sao chép link!', 'success');
  } catch {
    const input = document.createElement('input');
    input.value = text;
    document.body.appendChild(input);
    input.select();
    document.execCommand('copy');
    document.body.removeChild(input);
    showToast('Đã sao chép link!', 'success');
  }
}

// Format date
function formatDate(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  return d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

// Auth helpers — use localStorage (shared across tabs) with inactivity timeout
const SESSION_TIMEOUT = 5 * 60 * 1000; // 5 minutes

function getToken() {
  const token = localStorage.getItem('albumonline_token');
  if (!token) return null;

  // Check if session has expired (browser was closed for > 5 minutes)
  const lastActivity = parseInt(localStorage.getItem('albumonline_last_activity') || '0');
  const closeTime = parseInt(localStorage.getItem('albumonline_close_time') || '0');

  if (closeTime > 0 && lastActivity > 0) {
    // Browser was closed, check how long it was closed
    const now = Date.now();
    const closedDuration = now - closeTime;
    if (closedDuration > SESSION_TIMEOUT) {
      // Session expired — auto logout
      removeToken();
      return null;
    }
  }

  // Update last activity
  localStorage.setItem('albumonline_last_activity', Date.now().toString());
  // Clear close time since browser is open
  localStorage.removeItem('albumonline_close_time');

  return token;
}

function setToken(token) {
  localStorage.setItem('albumonline_token', token);
  localStorage.setItem('albumonline_last_activity', Date.now().toString());
  localStorage.removeItem('albumonline_close_time');
}

function removeToken() {
  localStorage.removeItem('albumonline_token');
  localStorage.removeItem('albumonline_user');
  localStorage.removeItem('albumonline_last_activity');
  localStorage.removeItem('albumonline_close_time');
}

function getUser() {
  try {
    return JSON.parse(localStorage.getItem('albumonline_user'));
  } catch { return null; }
}

function setUser(user) {
  localStorage.setItem('albumonline_user', JSON.stringify(user));
}

function isLoggedIn() {
  return !!getToken();
}

function logout() {
  removeToken();
  window.location.href = '/';
}

// Record close time when browser/tab is about to close
window.addEventListener('beforeunload', () => {
  if (localStorage.getItem('albumonline_token')) {
    localStorage.setItem('albumonline_close_time', Date.now().toString());
  }
});

// API helper with auth
async function api(url, options = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(url, { headers, ...options });
  const data = await res.json();
  if (!res.ok) {
    if (res.status === 401 && token) {
      removeToken();
    }
    const errorMessage = typeof data.error === 'string' ? data.error : (data.message || 'Có lỗi xảy ra');
    const err = new Error(errorMessage);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// Update navbar auth state
function updateNavbar() {
  const navLinks = document.querySelector('.navbar-links');
  if (!navLinks) return;
  const user = getUser();
  const authHtml = user
    ? `<a href="/account" class="nav-user-info" title="Thông tin tài khoản">
         <svg class="nav-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>
         <span class="nav-username">${escapeHtmlUtil(user.displayName || user.username)}</span>
       </a>
       <a href="#" class="nav-logout-btn" onclick="logout(); return false;" title="Đăng xuất">
         <svg class="nav-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" y1="12" x2="9" y2="12"></line></svg>
         <span class="logout-text">Đăng xuất</span>
       </a>`
    : `<a href="/login" class="nav-login-btn">Đăng nhập</a>`;

  // Remove old auth links
  navLinks.querySelectorAll('.nav-auth').forEach(el => el.remove());
  const authContainer = document.createElement('div');
  authContainer.className = 'nav-auth';
  authContainer.innerHTML = authHtml;
  navLinks.appendChild(authContainer);
  if (user && getToken()) {
    const navbar = navLinks.closest('.navbar');
    navbar.querySelector('.nav-notifications')?.remove();
    const notifications = document.createElement('div');
    notifications.className = 'nav-notifications';
    notifications.innerHTML = `
      <button type="button" class="notification-toggle" aria-label="Thông báo" aria-expanded="false" aria-controls="notificationPanel" title="Thông báo">
        ${iconHtml('bell')}<span class="notification-badge" hidden></span>
      </button>
      <div class="notification-panel" id="notificationPanel" hidden>
        <strong>Thông báo</strong>
        <div class="notification-list" aria-live="polite">Đang tải thông báo...</div>
        <a href="/manage" class="notification-manage">Quản lý album</a>
      </div>`;
    navbar.appendChild(notifications);
    const toggle = notifications.querySelector('.notification-toggle');
    const panel = notifications.querySelector('.notification-panel');
    toggle.addEventListener('click', () => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
      if (!panel.hidden) refreshSelectionNotifications();
    });
    document.addEventListener('click', event => {
      if (!event.target.closest('.nav-notifications')) {
        panel.hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
      }
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !panel.hidden) {
        panel.hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
        toggle.focus();
      }
    });
    refreshSelectionNotifications();
    setInterval(() => {
      if (!document.hidden && getToken()) refreshSelectionNotifications();
    }, 30000);
  }
}

let notificationRequest = 0;

async function refreshSelectionNotifications() {
  const list = document.querySelector('.notification-list');
  const badge = document.querySelector('.notification-badge');
  const toggle = document.querySelector('.notification-toggle');
  if (!list || !badge || !toggle || !getToken()) return;
  const request = ++notificationRequest;
  try {
    const [albumResult, supportResult] = await Promise.allSettled([
      api('/api/albums/notifications'),
      document.getElementById('adminSupportLink') ? api('/api/support/admin/unread') : Promise.resolve({ count: 0 }),
    ]);
    if (request !== notificationRequest) return;
    const albums = albumResult.status === 'fulfilled' ? albumResult.value : [];
    const support = supportResult.status === 'fulfilled' ? supportResult.value : { count: 0 };
    const failed = albumResult.status === 'rejected' || supportResult.status === 'rejected';
    const count = albums.reduce((total, album) => total + Number(album.unread_count), 0) + Number(support.count);
    badge.hidden = count === 0 && !failed;
    badge.textContent = count ? (count > 99 ? '99+' : String(count)) : '!';
    toggle.setAttribute('aria-label', count ? `Thông báo, ${count} mục chưa đọc${failed ? ', một số thông báo chưa tải được' : ''}` : (failed ? 'Không thể tải thông báo' : 'Thông báo'));
    const selectionItems = albums.map(album => `
      <a href="/manage?submissions=${encodeURIComponent(album.id)}">
        <strong>${escapeHtmlUtil(album.title)}</strong>
        <span>${album.unread_count} danh sách ảnh mới</span>
      </a>
    `).join('');
    const supportItem = support.count ? `<a href="/admin-support"><strong>Góp ý và hỗ trợ</strong><span>${support.count} tin nhắn mới</span></a>` : '';
    list.innerHTML = selectionItems + supportItem + (failed ? '<p>Không thể tải một số thông báo. Hãy thử lại.</p>' : '') || '<p>Chưa có thông báo mới.</p>';
    if (albumResult.status === 'rejected') console.error('Không thể tải thông báo album:', albumResult.reason);
    if (supportResult.status === 'rejected') console.error('Không thể tải thông báo hỗ trợ:', supportResult.reason);
  } catch (err) {
    if (request !== notificationRequest) return;
    badge.hidden = false;
    badge.textContent = '!';
    toggle.setAttribute('aria-label', 'Không thể tải thông báo');
    list.textContent = 'Không thể tải thông báo. Hãy thử lại.';
    console.error('Không thể tải thông báo:', err);
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && getToken()) refreshSelectionNotifications();
});

function escapeHtmlUtil(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Navbar mobile toggle — shared across all pages
window.toggleNavbarMenu = function () {
  const links = document.getElementById('navbarLinks');
  const overlay = document.getElementById('navbarOverlay');
  if (!links) return;
  links.classList.toggle('show');
  if (overlay) overlay.classList.toggle('show');
  if (links.classList.contains('show')) {
    links.querySelectorAll('a').forEach(a => {
      a.addEventListener('click', closeNavbarMenu);
    });
  }
};
window.closeNavbarMenu = function () {
  const links = document.getElementById('navbarLinks');
  const overlay = document.getElementById('navbarOverlay');
  if (links) links.classList.remove('show');
  if (overlay) overlay.classList.remove('show');
};

// Shared escapeHtml utility
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Auto-update navbar on load
document.addEventListener('DOMContentLoaded', updateNavbar);

document.addEventListener('DOMContentLoaded', () => {
  const stylesheet = document.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '/css/support.css';
  document.head.appendChild(stylesheet);
  const script = document.createElement('script');
  script.src = '/js/support.js';
  script.onerror = () => console.error('Không thể tải chức năng hỗ trợ');
  document.body.appendChild(script);
});

// Scroll to Top Button — auto-inject on every page
document.addEventListener('DOMContentLoaded', function () {
  // Create button if not already present
  if (document.getElementById('scrollToTopBtn')) return;
  const btn = document.createElement('button');
  btn.id = 'scrollToTopBtn';
  btn.className = 'scroll-to-top';
  btn.setAttribute('aria-label', 'Lên đầu trang');
  btn.title = 'Lên đầu trang';
  btn.innerHTML = iconHtml('up');
  document.body.appendChild(btn);

  window.addEventListener('scroll', function () {
    btn.classList.toggle('visible', window.scrollY > 300);
  });
  btn.addEventListener('click', function () {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
});
