(() => {
  const list = document.getElementById('supportConversations');
  const thread = document.getElementById('supportThreadMessages');
  const emptyThread = document.getElementById('supportThreadEmpty');
  const count = document.getElementById('supportConversationCount');
  const title = document.getElementById('supportThreadTitle');
  const contact = document.getElementById('supportThreadContact');
  const form = document.getElementById('supportReplyForm');
  const status = document.getElementById('adminSupportStatus');
  let selected = null;
  let busy = false;
  let requestId = null;
  let pendingText = '';

  function randomId() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function loadList() {
    try {
      const conversations = await api('/api/support/admin/conversations');
      count.textContent = conversations.length;
      list.replaceChildren();
      if (!conversations.length) {
        const empty = document.createElement('div');
        empty.className = 'support-list-empty';
        empty.innerHTML = '<span class="support-empty-icon" aria-hidden="true"><svg class="ui-icon"><use href="/css/icons.svg#mail"></use></svg></span><strong>Chưa có hội thoại</strong><p>Tin nhắn mới sẽ xuất hiện tại đây.</p>';
        list.appendChild(empty);
      }
      conversations.forEach(conversation => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'support-conversation';
        button.setAttribute('aria-pressed', String(conversation.id === selected));
        const avatar = document.createElement('span');
        avatar.className = 'support-conversation-avatar';
        avatar.setAttribute('aria-hidden', 'true');
        avatar.textContent = (conversation.visitor_name || 'K').trim().charAt(0).toUpperCase() || 'K';
        const details = document.createElement('span');
        details.className = 'support-conversation-details';
        const name = document.createElement('strong');
        name.textContent = conversation.visitor_name || 'Khách';
        const state = document.createElement('span');
        state.className = 'support-conversation-state';
        state.textContent = conversation.unread_count ? `${conversation.unread_count} tin mới` : 'Đã đọc';
        details.append(name, state);
        button.append(avatar, details);
        button.addEventListener('click', () => {
          selected = conversation.id;
          title.textContent = conversation.visitor_name || 'Khách';
          contact.textContent = 'Đang tải hội thoại...';
          emptyThread.hidden = true;
          thread.hidden = false;
          thread.textContent = 'Đang tải tin nhắn...';
          form.hidden = true;
          loadThread();
          loadList();
        });
        list.appendChild(button);
      });
    } catch (error) {
      status.textContent = error.message;
      if (!list.children.length || list.querySelector('.support-list-loading')) {
        list.textContent = 'Không thể tải danh sách hội thoại.';
      }
    }
  }

  async function loadThread() {
    if (!selected) return;
    const id = selected;
    try {
      const data = await api(`/api/support/admin/conversations/${encodeURIComponent(id)}/messages`);
      if (id !== selected) return;
      title.textContent = data.conversation.visitor_name || 'Khách';
      contact.textContent = data.conversation.contact ? `Liên hệ: ${data.conversation.contact}` : 'Không có thông tin liên hệ';
      emptyThread.hidden = true;
      thread.hidden = false;
      thread.replaceChildren();
      data.messages.forEach(message => {
        const item = document.createElement('div');
        item.className = `support-message ${message.sender === 'admin' ? 'support-reply' : 'support-visitor'}`;
        const text = document.createElement('p');
        text.textContent = message.body;
        item.appendChild(text);
        if (message.sender === 'visitor' && message.email_status !== 'sent') {
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.textContent = 'Email chưa gửi được — thử lại';
          retry.addEventListener('click', async () => {
            retry.disabled = true;
            try {
              const result = await api(`/api/support/admin/messages/${encodeURIComponent(message.id)}/retry-email`, { method: 'POST' });
              status.textContent = result.emailStatus === 'sent' ? 'Đã gửi lại email thông báo.' : 'Không gửi được email; kiểm tra cấu hình SMTP.';
              await loadThread();
            } catch (error) {
              status.textContent = error.message;
              retry.disabled = false;
            }
          });
          item.appendChild(retry);
        }
        thread.appendChild(item);
      });
      form.hidden = false;
      const last = data.messages.at(-1);
      if (last) {
        await api(`/api/support/admin/conversations/${encodeURIComponent(id)}/read`, {
          method: 'POST', body: JSON.stringify({ lastMessageId: last.id }),
        });
        await refreshSelectionNotifications();
        await loadList();
      }
    } catch (error) {
      status.textContent = error.message;
    }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const input = document.getElementById('supportReply');
    const message = input.value.trim();
    if (!selected || !message || busy) return;
    busy = true;
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      if (!requestId || pendingText !== message) {
        requestId = randomId();
        pendingText = message;
      }
      await api(`/api/support/admin/conversations/${encodeURIComponent(selected)}/messages`, {
        method: 'POST', body: JSON.stringify({ requestId, message }),
      });
      input.value = '';
      requestId = null;
      status.textContent = 'Đã gửi trả lời.';
      await loadThread();
      await loadList();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      button.disabled = false;
    }
  });
  if (!getToken()) {
    status.textContent = 'Vui lòng đăng nhập bằng tài khoản quản trị viên.';
    list.textContent = 'Đăng nhập để xem danh sách hội thoại.';
  } else {
    loadList();
    setInterval(() => {
      if (!document.hidden) {
        loadList();
        loadThread();
      }
    }, 30000);
  }
})();
