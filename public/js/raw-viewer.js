window.RawViewer = (() => {
  const chunkSize = 3500000;
  const maxBytes = 200000000;
  let active;
  let imageUrl;

  function cancel() {
    if (active) {
      active.abort.abort();
      if (active.worker) active.worker.terminate();
      active = null;
    }
    if (imageUrl) {
      URL.revokeObjectURL(imageUrl);
      imageUrl = null;
    }
  }

  async function loadBytes(albumId, photoId, signal) {
    let bytes;
    let start = 0;
    while (!bytes || start < bytes.length) {
      const end = start + chunkSize - 1;
      const response = await fetch(`/api/albums/${encodeURIComponent(albumId)}/raw/${encodeURIComponent(photoId)}`, {
        headers: {
          Range: `bytes=${start}-${end}`,
          'X-Album-Access': sessionStorage.getItem(`album_verified_${albumId}`) || '',
          ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
        }, signal,
      });
      if (response.status !== 206) {
        const error = await response.json();
        throw new Error(error.error || 'Không thể tải RAW gốc');
      }
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
      if (!range || Number(range[1]) !== start || Number(range[2]) < start || Number(range[2]) > end) throw new Error('Dữ liệu RAW không hợp lệ');
      const total = Number(range[3]);
      if (!Number.isSafeInteger(total) || total < 1 || total > maxBytes) throw new Error('Tệp RAW vượt giới hạn 200 MB');
      if (!bytes) bytes = new Uint8Array(total);
      if (bytes.length !== total) throw new Error('Kích thước RAW đã thay đổi');
      const chunk = new Uint8Array(await response.arrayBuffer());
      if (chunk.length !== Number(range[2]) - start + 1 || start + chunk.length > total) {
        throw new Error('Dữ liệu RAW không đầy đủ');
      }
      bytes.set(chunk, start);
      start += chunk.length;
    }
    return bytes;
  }

  function decode(bytes, job) {
    return new Promise((resolve, reject) => {
      const worker = new Worker('/js/raw-worker.js', { type: 'module' });
      job.worker = worker;
      job.abort.signal.addEventListener('abort', () => reject(new DOMException('Đã hủy', 'AbortError')), { once: true });
      worker.onerror = () => reject(new Error('Không thể tải bộ giải mã RAW'));
      worker.onmessage = ({ data }) => {
        if (data.error) reject(new Error(data.error));
        else resolve(data);
      };
      worker.postMessage(bytes.buffer, [bytes.buffer]);
    });
  }

  async function show(albumId, photo, image, status) {
    cancel();
    const job = { abort: new AbortController(), worker: null };
    active = job;
    status.hidden = false;
    status.textContent = 'Đang tải và giải mã RAW gốc...';
    try {
      const bytes = await loadBytes(albumId, photo.id, job.abort.signal);
      let blob;
      if (bytes[0] === 0xff && bytes[1] === 0xd8) {
        blob = new Blob([bytes], { type: 'image/jpeg' });
      } else {
        const frame = await decode(bytes, job);
        const canvas = document.createElement('canvas');
        canvas.width = frame.width;
        canvas.height = frame.height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Trình duyệt không hỗ trợ hiển thị RAW');
        context.putImageData(new ImageData(new Uint8ClampedArray(frame.pixels), frame.width, frame.height), 0, 0);
        blob = await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('Không thể tạo ảnh xem RAW')), 'image/jpeg', 0.9));
      }
      if (active !== job || job.abort.signal.aborted) return;
      imageUrl = URL.createObjectURL(blob);
      image.src = imageUrl;
      image.hidden = false;
      image.style.display = '';
      status.hidden = true;
    } catch (error) {
      if (error.name !== 'AbortError' && active === job) {
        console.error('RAW viewing error:', error);
        status.textContent = error.message || 'Không thể hiển thị RAW';
      }
    } finally {
      if (job.worker) job.worker.terminate();
      if (active === job) active = null;
    }
  }

  return { show, cancel };
})();
