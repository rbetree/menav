'use strict';
/* 管理台共享核心：单一状态来源、API 封装、提示、弹窗与表单字段。 */
(function (ns) {
  /* ---------- 全局状态 ---------- */
  ns.state = { pages: [] }; // /api/state 返回的站点模型
  ns.stateEtag = null;
  ns.modalEtag = null;
  ns.mutationPending = false;

  /* ---------- 图标(内联 SVG,不依赖任何网络字体/图标库) ---------- */
  const ICON = {
    loader:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" opacity=".28"/><path d="M21 12a9 9 0 0 0-9-9"/></svg>',
    alert:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4 3 20h18L12 4Z"/><path d="M12 10v4.5"/><path d="M12 17.4h.01"/></svg>',
    cloudOff:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 4 16 16"/><path d="M8.6 18H7a4 4 0 0 1-.7-7.9"/><path d="M9.9 6.3A5.5 5.5 0 0 1 18 11h1a3.5 3.5 0 0 1 2.2 6.2"/></svg>',
    folder:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h7A1.5 1.5 0 0 1 19 10v7a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 3 17V7.5Z"/></svg>',
    layers:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 21 8l-9 5-9-5 9-5Z"/><path d="m3 13.5 9 5 9-5"/></svg>',
    search:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.2"/><path d="m20 20-3.6-3.6"/></svg>',
    info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 7.8h.01"/></svg>',
    sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.6v2M12 19.4v2M4.7 4.7l1.4 1.4M17.9 17.9l1.4 1.4M2.6 12h2M19.4 12h2M4.7 19.3 6.1 17.9M17.9 6.1l1.4-1.4"/></svg>',
    moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.8A8.6 8.6 0 0 1 9.2 3.5a8.7 8.7 0 1 0 11.3 11.3Z"/></svg>',
    arrowUp:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V6"/><path d="m6.5 11.5 5.5-5.5 5.5 5.5"/></svg>',
    arrowDown:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v13"/><path d="m6.5 12.5 5.5 5.5 5.5-5.5"/></svg>',
  };
  ns.ICON = ICON;

  /* ---------- 小工具 ---------- */
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(msg, kind = 'info') {
    const box = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' is-' + kind : '');
    if (kind === 'error') el.setAttribute('role', 'alert');
    const text = document.createElement('span');
    text.className = 'toast-text';
    text.textContent = msg;
    el.appendChild(text);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close';
    close.setAttribute('aria-label', '关闭提示');
    close.textContent = '×';
    el.appendChild(close);
    box.appendChild(el);
    // 文案越长停留越久,避免长提示读不完。
    const duration = Math.min(3000 + msg.length * 70, 9000);
    const timer = setTimeout(dismiss, duration);
    close.addEventListener(
      'click',
      () => {
        clearTimeout(timer);
        dismiss();
      },
      { once: true }
    );
    // 淡出后再移除,避免提示突然消失
    function dismiss() {
      if (el.classList.contains('is-leaving')) return;
      el.classList.add('is-leaving');
      setTimeout(() => el.remove(), 240);
    }
  }

  function showStatus(kind, text, opts) {
    const el = document.getElementById('status');
    const icon = el.querySelector('.status-icon');
    const txt = el.querySelector('.status-text');
    el.className = 'status-notice is-' + kind;
    const icons = {
      loading: ICON.loader,
      error: ICON.alert,
      empty: ICON.folder,
      offline: ICON.cloudOff,
    };
    icon.innerHTML = icons[kind] || ICON.info;
    txt.textContent = text;
    // 错误/脱机态附「重试」入口,替代只让用户手动刷新
    const retryBtn = el.querySelector('.status-retry');
    if (retryBtn) retryBtn.remove();
    if (opts && typeof opts.retry === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm status-retry';
      btn.textContent = '重试';
      btn.addEventListener('click', opts.retry);
      el.appendChild(btn);
    }
    el.hidden = false;
    // 仅整屏加载态才清空树;错误态保留旧内容便于对照。
    if (kind === 'loading') document.getElementById('tree-root').innerHTML = '';
  }

  function hideStatus() {
    document.getElementById('status').hidden = true;
  }

  /* ---------- API 封装 ---------- */
  /* 404 意味着该条目已被删除或不存在(常见于编辑窗口打开期间数据被其他端改动),统一提示并刷新 */
  function isNotFound(r) {
    return !r.ok && !r.auth && r.status === 404;
  }

  async function api(method, path, body, etagOverride) {
    const opts = { method, credentials: 'include', headers: {} };
    // /api/rebuild 不参与内容版本校验，带 force=1 查询串时也一样。
    const mutation = method !== 'GET' && path.split('?')[0] !== '/api/rebuild';
    if (mutation && ns.mutationPending)
      return { ok: false, status: 409, error: 'busy', detail: '请等待当前保存完成' };
    if (mutation) {
      const etag = etagOverride || ns.modalEtag || ns.stateEtag;
      if (!etag)
        return {
          ok: false,
          status: 409,
          error: 'revision_conflict',
          detail: '请先刷新数据后再编辑',
        };
      opts.headers['If-Match'] = etag;
      ns.mutationPending = true;
    }
    try {
      if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
      }
      let res;
      try {
        res = await fetch(path, opts);
      } catch {
        return { ok: false, auth: false, status: 0, error: 'network' };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, auth: true, status: res.status, error: 'auth' };
      }
      // 仅认证重定向属于会话失效；普通 HTML 500 保留服务故障语义。
      const contentType = res.headers.get('content-type') || '';
      if (res.redirected && /\/cdn-cgi\/access\/|\.cloudflareaccess\.com/.test(res.url)) {
        return { ok: false, auth: true, status: res.status, error: 'auth' };
      }
      if (!contentType.includes('application/json')) {
        return {
          ok: false,
          auth: false,
          status: res.status,
          error: 'invalid_response',
          detail: '服务返回异常响应（HTTP ' + res.status + '），请稍后重试',
        };
      }
      let data = null;
      try {
        data = await res.json();
      } catch {
        return {
          ok: false,
          status: res.status,
          error: 'invalid_json',
          detail: '服务器响应格式无效',
        };
      }
      if (!res.ok || (data && data.ok === false)) {
        return {
          ok: false,
          auth: false,
          status: res.status,
          error: (data && data.error) || 'HTTP ' + res.status,
          detail: data ? data.detail : undefined,
          count: data ? data.count : undefined,
        };
      }
      // B1:裸数组响应(如 /api/state 返回 PageNode[])不得被 `...(data||{})` 摊平成索引对象
      const etag = res.headers.get('etag');
      if (Array.isArray(data)) return { ok: true, status: res.status, data, etag };
      return {
        ok: true,
        status: res.status,
        data: data ? data.data : undefined,
        ...(data || {}),
        etag,
      };
    } finally {
      if (mutation) ns.mutationPending = false;
    }
  }

  function authErr(r) {
    if (r.auth) return '需登录(Cloudflare Access),请刷新页面重新验证。';
    if (r.status === 0) return '无法连接服务器,请检查网络。';
    return '';
  }

  /* 写操作统一的错误呈现:404 → 提示并刷新;409 级联等特殊分支由调用方先行处理 */
  function writeErr(r) {
    if (r.auth || r.status === 0) return authErr(r);
    if (r.error === 'busy') return '请等待当前保存完成';
    if (r.error === 'revision_conflict')
      return '内容已在其他窗口更新。可在弹窗内点「载入最新并重试」保留输入后重新保存。';
    if (r.error === 'unsupported_media_type') return '请求格式不被接受，请刷新页面后重试。';
    if (r.error === 'payload_too_large') return '数据过大，请缩减后重试。';
    if (r.status === 404) {
      setTimeout(() => ns.loadState && ns.loadState(), 1200);
      return '该条目不存在或已被删除，即将刷新';
    }
    if (typeof r.detail === 'string') return r.detail;
    return r.error ? '保存失败:' + r.error : '保存失败:未知错误';
  }

  function setFormError(msg, opts) {
    const el = document.getElementById('form-error');
    el.textContent = msg;
    el.hidden = !msg;
    const old = el.querySelector('.conflict-retry');
    if (old) old.remove();
    // 并发冲突时提供就地恢复:拉取最新版本并刷新 ETag,保留已填字段后再提交。
    if (msg && /已在其他窗口更新/.test(msg)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm conflict-retry';
      btn.textContent = '载入最新并重试';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const r = await api('GET', '/api/state');
        if (r.ok) {
          ns.state.pages = Array.isArray(r.data) ? r.data : [];
          ns.stateEtag = r.etag;
          ns.modalEtag = r.etag;
          if (opts && typeof opts.onReload === 'function') {
            const ok = await opts.onReload(r);
            if (ok === false) {
              btn.disabled = false;
              return;
            }
          }
          setFormError('');
        } else {
          btn.disabled = false;
          toast(writeErr(r), 'error');
        }
      });
      el.appendChild(btn);
    }
  }

  /* M11:提交期间禁用按钮 + data-pending 拦截,防双击重复提交 */
  async function submitWithGuard(form, fn) {
    const btn = form.querySelector('button[type="submit"]');
    if (form.dataset.pending) return;
    const origLabel = btn ? btn.textContent : '';
    form.dataset.pending = '1';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '保存中…';
    }
    try {
      await fn();
    } finally {
      form.dataset.pending = '';
      if (btn) {
        btn.disabled = false;
        btn.textContent = origLabel;
      }
    }
  }

  /* 规范化站点 URL:缺协议时自动补 https://,减少最常见输入错误 */
  function normalizeUrl(value) {
    const v = String(value || '').trim();
    if (!v) return v;
    if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return v; // 已有协议
    return 'https://' + v.replace(/^\/+/, '');
  }

  /* ---------- 弹窗 ---------- */
  const modalOverlay = document.getElementById('modal-overlay');
  const modalTitle = document.getElementById('modal-title');
  const modalContent = document.getElementById('modal-content');
  let previousFocus;

  function openModal(title, html) {
    if (!modalOverlay.classList.contains('open')) previousFocus = document.activeElement;
    ns.modalEtag = ns.stateEtag;
    modalTitle.textContent = title;
    modalContent.innerHTML = html;
    modalOverlay.classList.add('open');
    document.querySelector('.admin-shell').inert = true;
    document.addEventListener('keydown', modalEsc);
    (
      modalContent.querySelector('input:not([type="hidden"]), select, textarea, button') ||
      modalOverlay.querySelector('.modal-close')
    ).focus();
  }

  function closeModal() {
    ns.modalEtag = null;
    modalOverlay.classList.remove('open');
    document.querySelector('.admin-shell').inert = false;
    document.removeEventListener('keydown', modalEsc);
    if (previousFocus?.isConnected) previousFocus.focus();
  }

  function modalEsc(e) {
    if (e.key === 'Escape') closeModal();
    if (e.key === 'Tab') {
      const focusable = [
        ...modalOverlay.querySelectorAll('button, input, select, textarea, a[href]'),
      ].filter((node) => !node.disabled && node.getClientRects().length);
      const first = focusable[0];
      const last = focusable.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  /* 表单字段辅助 */
  function formFieldClass(wide) {
    return 'form-field' + (wide ? ' form-field--wide' : '');
  }

  function textField(name, label, value, placeholder, hint, wide) {
    return (
      '<div class="' +
      formFieldClass(wide) +
      '"><label for="f-' +
      name +
      '">' +
      label +
      '</label><input id="f-' +
      name +
      '" name="' +
      name +
      '" type="text" value="' +
      esc(value || '') +
      '" placeholder="' +
      esc(placeholder || '') +
      '">' +
      (hint ? '<div class="field-hint">' + hint + '</div>' : '') +
      '</div>'
    );
  }

  function switchField(name, label, checked, wide) {
    return (
      '<div class="form-field form-switch' +
      (wide ? ' form-field--wide' : '') +
      '"><input id="f-' +
      name +
      '" name="' +
      name +
      '" type="checkbox"' +
      (checked ? ' checked' : '') +
      '><label for="f-' +
      name +
      '"><span class="switch-track" aria-hidden="true"></span><span>' +
      label +
      '</span></label></div>'
    );
  }

  function textareaField(name, label, value, placeholder, hint, wide) {
    return (
      '<div class="' +
      formFieldClass(wide) +
      '"><label for="f-' +
      name +
      '">' +
      label +
      '</label><textarea id="f-' +
      name +
      '" name="' +
      name +
      '" rows="3" placeholder="' +
      esc(placeholder || '') +
      '">' +
      esc(value || '') +
      '</textarea>' +
      (hint ? '<div class="field-hint">' + hint + '</div>' : '') +
      '</div>'
    );
  }

  function selectField(name, label, options, selected, hint, wide) {
    const opts = options
      .map(
        (o) =>
          '<option value="' +
          esc(o.value) +
          '"' +
          (String(o.value) === String(selected) ? ' selected' : '') +
          '>' +
          esc(o.label) +
          '</option>'
      )
      .join('');
    return (
      '<div class="' +
      formFieldClass(wide) +
      '"><label for="f-' +
      name +
      '">' +
      label +
      '</label><select id="f-' +
      name +
      '" name="' +
      name +
      '">' +
      opts +
      '</select>' +
      (hint ? '<div class="field-hint">' + hint + '</div>' : '') +
      '</div>'
    );
  }

  function checkField(name, label, checked, wide) {
    return (
      '<div class="form-field form-check' +
      (wide ? ' form-field--wide' : '') +
      '"><input id="f-' +
      name +
      '" name="' +
      name +
      '" type="checkbox"' +
      (checked ? ' checked' : '') +
      '><label for="f-' +
      name +
      '">' +
      label +
      '</label></div>'
    );
  }

  function formActions(okText) {
    return (
      '<div class="form-error" id="form-error" hidden></div>' +
      '<div class="form-actions">' +
      '<button type="button" class="btn" data-action="modal-close">取消</button>' +
      '<button type="submit" class="btn btn-primary">' +
      (okText || '保存') +
      '</button>' +
      '</div>'
    );
  }

  /* ---------- 图标选择 ---------- */
  const iconPicker = new MenavIconPicker({
    sources: [
      { label: '实心', url: './icons/fa6-solid.json' },
      { label: '常规', url: './icons/fa6-regular.json' },
      { label: '品牌', url: './icons/fa6-brands.json' },
    ],
  });
  ns.iconPicker = iconPicker;

  function iconField(name, label, value, placeholder, hint) {
    return (
      '<div class="form-field form-field--wide"><label for="f-' +
      name +
      '">' +
      label +
      '</label><div class="icon-input-row">' +
      '<span class="icon-input-preview" id="preview-' +
      name +
      '" aria-hidden="true"></span>' +
      '<input id="f-' +
      name +
      '" name="' +
      name +
      '" type="text" value="' +
      esc(value || '') +
      '" placeholder="' +
      esc(placeholder || 'fas fa-link') +
      '">' +
      '<button type="button" class="btn" data-icon-pick="' +
      name +
      '">选择图标</button>' +
      '</div>' +
      (hint ? '<div class="field-hint">' + hint + '</div>' : '') +
      '</div>'
    );
  }

  /* 预览随输入即时更新；只有真的用到图标时才加载字体 */
  function bindIconField(name) {
    const input = document.getElementById('f-' + name);
    const preview = document.getElementById('preview-' + name);
    const button = document.querySelector('[data-icon-pick="' + name + '"]');
    const sync = () => {
      const value = input.value.trim();
      preview.innerHTML = value ? '<i class="' + esc(value) + '"></i>' : '<span>—</span>';
      if (value) iconPicker.preload();
    };
    input.addEventListener('input', sync);
    button.addEventListener('click', () => iconPicker.open(input, { title: '选择图标' }));
    sync();
  }

  Object.assign(ns, {
    esc,
    toast,
    showStatus,
    hideStatus,
    isNotFound,
    api,
    authErr,
    writeErr,
    setFormError,
    submitWithGuard,
    normalizeUrl,
    openModal,
    closeModal,
    formFieldClass,
    textField,
    switchField,
    textareaField,
    selectField,
    checkField,
    formActions,
    iconField,
    bindIconField,
  });
})((window.MenavAdmin = window.MenavAdmin || {}));
