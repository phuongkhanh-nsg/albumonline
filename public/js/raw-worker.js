import { init, FlashRaw } from '/api/raw-assets/browser.js';

self.onmessage = async event => {
  try {
    await init({ threads: false, jpegxl: 'never' });
    const raw = await FlashRaw.open(event.data);
    try {
      const frame = await raw.decode({ output: 'rgba8', demosaic: 'half-size' });
      const pixels = frame.data.slice();
      self.postMessage({ width: frame.width, height: frame.height, pixels }, [pixels.buffer]);
    } finally {
      raw.close();
    }
  } catch (error) {
    self.postMessage({ error: error.message || 'Không thể giải mã ảnh RAW' });
  }
};
