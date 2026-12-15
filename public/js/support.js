(() => {
  const key = 'albumonline_support_conversation';
  const pendingKey = 'albumonline_support_pending';
  const pendingEndKey = 'albumonline_support_pending_end';
  const readKey = 'albumonline_support_read';
  const root = document.createElement('div');
  root.className = 'support-widget';
  root.innerHTML = `
    <button class="support-toggle" type="button" aria-expanded="false" aria-controls="supportPanel">
      <span aria-hidden="true">✉</span> Hỗ trợ <span class="support-badge" hidden></span>
    </button>
    <section class="support-panel" id="supportPanel" aria-label="Góp ý và hỗ trợ" hidden>
      <header><strong>Góp ý & hỗ trợ</strong><button class="support-close" type="button" aria-label="Đóng">×</button></header>
      <p class="support-description">Tin đầu tiên sẽ thông báo cho superadmin; phản hồi của quản trị viên được gửi đến email của bạn. Khi hoàn tất, bạn có thể nhận bản tổng hợp qua email hoặc kết thúc mà không gửi email.</p>
      <div class="support-messages" aria-live="polite"></div>
      <form class="support-form">
        <div class="support-contact">
          <label>Tên (không bắt buộc)<input name="name" maxlength="120" autocomplete="name"></label>
          <label>Email để nhận phản hồi<input name="contact" type="email" maxlength="120" autocomplete="email" required></label>
        </div>
        <label>Tin nhắn<textarea name="message" maxlength="2000" rows="3" required></textarea></label>
        <p class="support-status" role="status"></p>
        <button type="submit">Gửi tin nhắn</button>
      </form>
      <div class="support-ending" hidden>
        <p class="support-ending-status" role="status"></p>
        <div class="support-ending-actions">
          <button type="button" class="support-end-summary">Kết thúc và gửi tổng hợp</button>
          <button type="button" class="support-end-silent">Kết thúc không gửi email</button>
        </div>
        <button type="button" class="support-transcript-retry" hidden>Gửi lại email tổng hợp</button>
      </div>
    </section>`;
  document.body.appendChild(root);
  const panel = root.querySelector('.support-panel');
  const toggle = root.querySelector('.support-toggle');
  const close = root.querySelector('.support-close');
  const badge = root.querySelector('.support-badge');
  const messages = root.querySelector('.support-messages');
  const form = root.querySelector('form');
  const status = root.querySelector('.support-status');
  const send = form.querySelector('button');
  const fields = form.querySelector('.support-contact');
  const ending = root.querySelector('.support-ending');
  const endingStatus = root.querySelector('.support-ending-status');
  const endingActions = root.querySelector('.support-ending-actions');
  const endSummary = root.querySelector('.support-end-summary');
  const endSilent = root.querySelector('.support-end-silent');
  const transcriptRetry = root.querySelector('.support-transcript-retry');
  let busy = false;
  let loading = false;
  let latestEnding = null;

  function randomHex(bytes) {
    const data = new Uint8Array(bytes);
    crypto.getRandomValues(data);
    return Array.from(data, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function getConversation() {
    const value = localStorage.getItem(key);
    if (!value) return null;
    try {
      const saved = JSON.parse(value);
      if (/^[a-f0-9]{32}$/.test(saved.id) && /^[a-f0-9]{64}$/.test(saved.token)) return saved;
      throw new Error('Dữ liệu hội thoại không hợp lệ');
    } catch (error) {
      console.error('Không thể đọc hội thoại hỗ trợ:', error);
      status.textContent = 'Không thể đọc hội thoại đã lưu trên trình duyệt.';
      return null;
    }
  }

  async function request(conversation, options = {}, endpoint = 'messages') {
    const response = await fetch(`/api/support/visitor/${encodeURIComponent(conversation.id)}/${endpoint}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'X-Support-Token': conversation.token },
    });
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.error || 'Không thể kết nối hỗ trợ');
      error.status = response.status;
      throw error;
    }
    if (endpoint === 'messages' && (!options.method || options.method === 'GET')) {
      const needsEmail = response.headers.get('X-Support-Email-Required') === 'true';
      fields.hidden = !needsEmail;
      form.elements.contact.required = needsEmail;
      if (needsEmail) status.textContent = 'Vui lòng bổ sung email để nhận phản hồi từ quản trị viên.';
      const closed = response.headers.get('X-Support-Closed') === 'true';
      const endingId = response.headers.get('X-Support-Ending');
      const visitorStatus = response.headers.get('X-Support-Visitor-Email');
      const adminStatus = response.headers.get('X-Support-Admin-Email');
      latestEnding = endingId;
      ending.hidden = false;
      endingActions.hidden = closed;
      const stale = recipient => {
        const state = response.headers.get(`X-Support-${recipient}-Email`);
        const attempt = response.headers.get(`X-Support-${recipient}-Attempt`);
        return state === 'failed' || (state === 'pending' && Date.now() - Date.parse(attempt) > 120000);
      };
      transcriptRetry.hidden = !endingId || !(stale('Visitor') || stale('Admin'));
      const sent = visitorStatus === 'sent' && adminStatus === 'sent';
      const failed = visitorStatus === 'failed' || adminStatus === 'failed';
      const pending = visitorStatus === 'pending' || adminStatus === 'pending';
      endingStatus.textContent = (closed ? 'Hội thoại đã kết thúc. Gửi tin nhắn để tiếp tục. ' : '')
        + (sent ? 'Đã gửi email tổng hợp cho khách và superadmin.' : failed ? 'Email tổng hợp chưa gửi được đầy đủ; bạn có thể thử lại.' : pending ? 'Email tổng hợp đang được xử lý.' : '');
    }
    return data;
  }

  async function refresh() {
    const conversation = getConversation();
    if (!conversation || loading) return;
    loading = true;
    try {
      const rows = await request(conversation);
      const latestReply = rows.reduce((id, row) => row.sender === 'admin' ? Math.max(id, Number(row.id)) : id, 0);
      const unread = latestReply > Number(localStorage.getItem(readKey) || 0);
      badge.hidden = !unread || !panel.hidden;
      if (!panel.hidden) {
        localStorage.setItem(readKey, String(latestReply));
        messages.replaceChildren();
        rows.forEach(row => {
          const item = document.createElement('p');
          item.className = `support-message ${row.sender === 'admin' ? 'support-reply' : 'support-visitor'}`;
          item.textContent = row.body;
          messages.appendChild(item);
        });
        messages.scrollTop = messages.scrollHeight;
      }
    } catch (error) {
      const current = getConversation();
      if (error.status === 404 && !busy && current?.id === conversation.id && current.token === conversation.token) {
        localStorage.removeItem(key);
        localStorage.removeItem(pendingKey);
        localStorage.removeItem(pendingEndKey);
        localStorage.removeItem(readKey);
        fields.hidden = false;
        form.elements.contact.required = true;
        messages.replaceChildren();
        badge.hidden = true;
        ending.hidden = true;
        latestEnding = null;
        status.textContent = 'Hội thoại trước không còn tồn tại. Vui lòng gửi tin nhắn mới.';
        return;
      }
      console.error('Không thể tải hội thoại hỗ trợ:', error);
      if (!panel.hidden) status.textContent = error.message;
    } finally {
      loading = false;
    }
  }

  function setOpen(open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      void refresh();
      form.elements.message.focus();
    } else {
      toggle.focus();
    }
  }
  toggle.addEventListener('click', () => setOpen(panel.hidden));
  close.addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !panel.hidden) setOpen(false);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const message = form.elements.message.value.trim();
    if (!message) return;
    busy = true;
    send.disabled = true;
    status.textContent = 'Đang gửi...';
    try {
      let conversation = getConversation();
      if (!conversation) {
        conversation = { id: randomHex(16), token: randomHex(32) };
        localStorage.setItem(key, JSON.stringify(conversation));
      }
      let pending = JSON.parse(localStorage.getItem(pendingKey) || 'null');
      if (!pending || pending.message !== message || pending.id !== conversation.id) {
        pending = { id: conversation.id, requestId: randomHex(16), message };
        localStorage.setItem(pendingKey, JSON.stringify(pending));
      }
      const result = await request(conversation, {
        method: 'POST',
        body: JSON.stringify({
          requestId: pending.requestId, message,
          name: form.elements.name.value, contact: form.elements.contact.value,
        }),
      });

      async function endConversation(sendTranscript) {
        const conversation = getConversation();
        if (!conversation || busy) return;
        busy = true;
        endSummary.disabled = true;
        endSilent.disabled = true;
        status.textContent = 'Đang kết thúc hội thoại...';
        try {
          let pending = JSON.parse(localStorage.getItem(pendingEndKey) || 'null');
          if (!pending || pending.id !== conversation.id || pending.sendTranscript !== sendTranscript) {
            pending = { id: conversation.id, requestId: randomHex(16), sendTranscript };
            localStorage.setItem(pendingEndKey, JSON.stringify(pending));
          }
          await request(conversation, { method: 'POST', body: JSON.stringify({ requestId: pending.requestId, sendTranscript }) }, 'end');
          localStorage.removeItem(pendingEndKey);
          status.textContent = sendTranscript ? 'Đã kết thúc; email tổng hợp đang được xử lý.' : 'Đã kết thúc, không gửi email tổng hợp.';
          await refresh();
        } catch (error) {
          status.textContent = error.message || 'Không thể kết thúc hội thoại.';
          if (error.status === 409) {
            localStorage.removeItem(pendingEndKey);
            await refresh();
          }
        } finally {
          busy = false;
          endSummary.disabled = false;
          endSilent.disabled = false;
        }
      }
      endSummary.addEventListener('click', () => endConversation(true));
      endSilent.addEventListener('click', () => endConversation(false));
      transcriptRetry.addEventListener('click', async () => {
        const conversation = getConversation();
        if (!conversation || !latestEnding || busy) return;
        busy = true;
        transcriptRetry.disabled = true;
        try {
          await request(conversation, { method: 'POST' }, `endings/${encodeURIComponent(latestEnding)}/retry`);
          status.textContent = 'Đang gửi lại email tổng hợp chưa thành công.';
          await refresh();
        } catch (error) {
          status.textContent = error.message || 'Không thể gửi lại email tổng hợp.';
        } finally {
          busy = false;
          transcriptRetry.disabled = false;
        }
      });
      localStorage.removeItem(pendingKey);
      form.elements.message.value = '';
      fields.hidden = true;
      form.elements.contact.required = false;
      status.textContent = result.emailStatus === 'failed'
        ? 'Tin nhắn đã lưu, nhưng email thông báo chưa gửi được. Quản trị viên vẫn có thể xem trong ứng dụng.'
        : result.emailStatus === 'pending' ? 'Đã gửi tin nhắn, email thông báo đang được xử lý.' : 'Đã gửi tin nhắn.';
      refresh();
    } catch (error) {
      if (error.status === 400 && fields.hidden) {
        fields.hidden = false;
        form.elements.contact.required = true;
      }
      status.textContent = error.message || 'Không thể gửi tin nhắn. Vui lòng thử lại.';
    } finally {
      busy = false;
      send.disabled = false;
    }
  });
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 30000);
})();
