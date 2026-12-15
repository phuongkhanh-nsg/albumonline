require('dotenv').config();
const express = require('express');
const path = require('path');
const { readFile } = require('fs/promises');
const database = require('./db/database');

const app = express();
if (process.env.VERCEL) app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const albumHtmlPath = path.join(__dirname, 'public', 'album.html');
let albumHtmlPromise;

function getAlbumHtml() {
  if (process.env.NODE_ENV !== 'production') return readFile(albumHtmlPath, 'utf8');
  if (!albumHtmlPromise) {
    albumHtmlPromise = readFile(albumHtmlPath, 'utf8').catch(err => {
      albumHtmlPromise = null;
      throw err;
    });
  }
  return albumHtmlPromise;
}

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const rawAssetNames = new Set([
  'browser.js', 'core.js', 'threads.js', 'errors.js', 'flashraw_bindgen.js',
  'flashraw.wasm', 'flashraw_simd.wasm',
]);
const rawAssets = new Map();
app.get('/api/raw-assets/:name', async (req, res) => {
  const name = req.params.name;
  if (!rawAssetNames.has(name)) return res.status(404).json({ error: 'Không tìm thấy tài nguyên RAW' });
  try {
    if (!rawAssets.has(name)) {
      const location = path.join(path.dirname(require.resolve('flashraw/package.json')), 'dist', name);
      const data = await readFile(location);
      rawAssets.set(name, name.endsWith('.wasm') ? require('zlib').gzipSync(data) : data);
    }
    res.set('Cache-Control', 'public, max-age=86400');
    if (name.endsWith('.wasm')) {
      res.set('Content-Encoding', 'gzip');
      res.type('application/wasm');
    } else {
      res.type('application/javascript');
    }
    res.send(rawAssets.get(name));
  } catch (error) {
    console.error('RAW decoder asset error:', error);
    res.status(500).json({ error: 'Không thể tải bộ giải mã RAW' });
  }
});

// API Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/albums', require('./routes/albums'));
app.use('/api/support', require('./routes/support'));
app.use('/api/maintenance', require('./routes/maintenance'));

// Page routes - Album with dynamic OG tags
app.get('/album/:id', async (req, res) => {
  try {
    const db = require('./db/database');
    const [albumHtml, album] = await Promise.all([
      getAlbumHtml(),
      db.prepare(`
        SELECT a.id, a.title,
          (SELECT drive_file_id FROM photos WHERE album_id = a.id ORDER BY sort_order LIMIT 1) AS cover_drive_file_id
        FROM albums a WHERE a.id = ?
      `).get(req.params.id),
    ]);
    
    if (album) {
      const ogImage = album.cover_drive_file_id != null
        ? `https://drive.google.com/thumbnail?id=${album.cover_drive_file_id}&sz=w800`
        : '';
      const ogTitle = album.title || 'Album Photo Studio';
      const ogDesc = `📸 Album ảnh: ${ogTitle} - Xem và chọn ảnh trực tuyến`;
      
      const ogTags = `
  <meta property="og:type" content="website">
  <meta property="og:title" content="${ogTitle.replace(/"/g, '&quot;')}">
  <meta property="og:description" content="${ogDesc.replace(/"/g, '&quot;')}">
  ${ogImage ? `<meta property="og:image" content="${ogImage}">
  <meta property="og:image:width" content="800">
  <meta property="og:image:height" content="600">` : ''}
  <meta property="og:url" content="${req.protocol}://${req.get('host')}/album/${album.id}">`;
      
      const injectedHtml = albumHtml.replace('</head>', ogTags + '\n</head>');
      return res.send(injectedHtml);
    }
    
    res.sendFile(path.join(__dirname, 'public', 'album.html'));
  } catch (err) {
    console.error('Album page error:', err);
    res.sendFile(path.join(__dirname, 'public', 'album.html'));
  }
});

app.get('/create', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'create.html'));
});

app.get('/manage', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'manage.html'));
});

app.get('/admin-support', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin-support.html'));
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/register', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'register.html'));
});

app.get('/account', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'account.html'));
});

app.get('/admin-users', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin-users.html'));
});

app.get('/forgot-password', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'forgot-password.html'));
});

app.get('/admin-settings', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin-settings.html'));
});

// Local development
if (process.env.NODE_ENV !== 'production') {
  database.ready.then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`🎵 Album Photo Studio đang chạy tại http://localhost:${PORT}`);
    });
  }).catch(err => {
    console.error('Database init failed:', err);
    process.exit(1);
  });
}

// Export for Vercel serverless
module.exports = app;
