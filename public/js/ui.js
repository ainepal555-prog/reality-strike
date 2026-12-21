/* ═══════════════════════════════════════════════════════════
   Shared UI helpers: DOM, icons, toasts, modal stack
   ═══════════════════════════════════════════════════════════ */

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const SVG_OPEN = '<svg viewBox="0 0 24 24" aria-hidden="true">';
const ICONS = {
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7"/>',
  alert: '<path d="M12 4 3 20h18L12 4Z"/><path d="M12 10v4.5M12 17.2v.2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.8v.2"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4V4h11v1"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2"/>',
  share: '<circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="m8.2 10.8 7.6-4.5M8.2 13.2l7.6 4.5"/>',
  shield: '<path d="M12 3 4 6v6c0 4.6 3.4 8.2 8 9 4.6-.8 8-4.4 8-9V6l-8-3Z"/><path d="m8.5 12 2.3 2.3 4.7-4.8"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17" cy="9" r="2.4"/><path d="M16 14.2c2.8.4 5 2.8 5 5.8"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4V8Z"/><circle cx="12" cy="13" r="3.2"/>',
  cameraOff: '<path d="M4 8h3l2-3h6l2 3h3v11H4V8Z"/><path d="m4 4 16 16"/>',
  play: '<path d="M7 5v14l12-7L7 5Z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  flag: '<path d="M6 21V4M6 5h12l-3 4 3 4H6"/>',
  crown: '<path d="m4 8 4 3 4-6 4 6 4-3-2 11H6L4 8Z"/>',
  skull: '<path d="M12 3C7.6 3 4.5 6.2 4.5 10.4c0 2.6 1.2 4.3 3 5.6V19c0 1.1.9 2 2 2h5c1.1 0 2-.9 2-2v-3c1.8-1.3 3-3 3-5.6C19.5 6.2 16.4 3 12 3Z"/><circle cx="9.2" cy="11" r="1.5"/><circle cx="14.8" cy="11" r="1.5"/><path d="M12 13v2.5"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.4"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  reload: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/>',
  logout: '<path d="M10 5H5v14h5M14 8l4 4-4 4M18 12H9"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  lock: '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>',
  trophy: '<path d="M8 4h8v5a4 4 0 0 1-8 0V4ZM8 6H5v2a3 3 0 0 0 3 3M16 6h3v2a3 3 0 0 1-3 3M12 13v4M8.5 20h7M10 17h4v3h-4z"/>',
  swap: '<path d="M4 8h14l-3-3M20 16H6l3 3"/>',
  wave: '<path d="M4 12c2.5-6 5.5 6 8 0s5.5 6 8 0"/>',
  bolt: '<path d="M13 3 5 14h6l-1 7 8-11h-6l1-7Z"/>',
  arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
};

export function icon(name) {
  return SVG_OPEN + (ICONS[name] || ICONS.info) + '</svg>';
}

export function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Format milliseconds as M:SS (rounds up, never negative). */
export function fmtTime(ms) {
  const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function initialOf(name) {
  const char = String(name || '?').trim().charAt(0);
  return char ? char.toUpperCase() : '?';
}

/* ── Toasts ───────────────────────────────────────────────── */
const TOAST_META = {
  info: { icon: 'info', title: 'NOTICE' },
  success: { icon: 'check', title: 'CONFIRMED' },
  error: { icon: 'alert', title: 'ERROR' },
  warning: { icon: 'alert', title: 'WARNING' },
};

export function toast(message, { type = 'info', title, duration } = {}) {
  const root = $('#toast-root');
  if (!root) return;
  const meta = TOAST_META[type] || TOAST_META.info;
  while (root.children.length >= 4) root.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.innerHTML = `
    <span class="toast-icon">${icon(meta.icon)}</span>
    <div class="toast-content">
      ${title === null ? '' : `<span class="toast-title">${escapeHtml(title ?? meta.title)}</span>`}
      <span class="toast-message">${escapeHtml(message)}</span>
    </div>
    <button type="button" class="toast-close" aria-label="Dismiss notification">&times;</button>`;
  const remove = () => {
    if (el.classList.contains('is-leaving')) return;
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 260);
  };
  el.querySelector('.toast-close').addEventListener('click', remove);
  root.appendChild(el);
  const ms = duration ?? (type === 'error' ? 5600 : 4200);
  setTimeout(remove, ms);
}

/* ── Modal stack ──────────────────────────────────────────── */
const modalStack = [];
let modalSeq = 0;

document.addEventListener(
  'keydown',
  (event) => {
    if (event.key !== 'Escape' || !modalStack.length) return;
    const top = modalStack[modalStack.length - 1];
    if (!top.dismissible) return;
    event.preventDefault();
    event.stopPropagation();
    top.close('escape');
  },
  true,
);

export function hasOpenModal() {
  return modalStack.length > 0;
}

export function closeAllModals(reason = 'replaced') {
  for (const handle of [...modalStack].reverse()) handle.close(reason);
}

export function openModal({
  eyebrow = '',
  title = '',
  bodyHtml = '',
  footerHtml = '',
  dismissible = true,
  wide = false,
  className = '',
  onMount = null,
  onClose = null,
} = {}) {
  const root = $('#modal-root');
  modalSeq += 1;
  const titleId = `modal-title-${modalSeq}`;
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const modal = document.createElement('div');
  modal.className = `modal${wide ? ' modal-wide' : ''}${className ? ` ${className}` : ''}`;
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', titleId);
  modal.innerHTML = `
    <div class="modal-head">
      <div>
        ${eyebrow ? `<div class="eyebrow"><span class="eyebrow-line"></span>${eyebrow}</div>` : ''}
        <h2 class="modal-title" id="${titleId}">${title}</h2>
      </div>
      ${dismissible ? `<button type="button" class="modal-close" aria-label="Close dialog">${icon('x')}</button>` : ''}
    </div>
    <div class="modal-body">${bodyHtml}</div>
    ${footerHtml ? `<div class="modal-foot">${footerHtml}</div>` : ''}`;
  backdrop.appendChild(modal);
  root.appendChild(backdrop);
  document.body.classList.add('is-locked');

  let closed = false;
  let foot = modal.querySelector('.modal-foot');
  const body = modal.querySelector('.modal-body');

  const handle = {
    el: modal,
    backdrop,
    body,
    dismissible,
    setBody(html) {
      body.innerHTML = html;
    },
    setFoot(html) {
      if (!foot) {
        foot = document.createElement('div');
        foot.className = 'modal-foot';
        modal.appendChild(foot);
      }
      foot.innerHTML = html || '';
      foot.hidden = !html;
    },
    update({ title: nextTitle, eyebrow: nextEyebrow } = {}) {
      const titleEl = modal.querySelector('.modal-title');
      if (nextTitle != null && titleEl) titleEl.innerHTML = nextTitle;
      const eyebrowEl = modal.querySelector('.modal-head .eyebrow');
      if (nextEyebrow != null && eyebrowEl) {
        eyebrowEl.innerHTML = `<span class="eyebrow-line"></span>${nextEyebrow}`;
      }
    },
    close(reason = 'close') {
      if (closed) return;
      closed = true;
      const idx = modalStack.indexOf(handle);
      if (idx >= 0) modalStack.splice(idx, 1);
      backdrop.remove();
      if (!modalStack.length) document.body.classList.remove('is-locked');
      if (typeof onClose === 'function') onClose(reason);
    },
  };
  Object.defineProperty(handle, 'foot', { get: () => foot });

  if (dismissible) {
    modal.querySelector('.modal-close')?.addEventListener('click', () => handle.close('close'));
    backdrop.addEventListener('pointerdown', (event) => {
      if (event.target === backdrop) handle.close('backdrop');
    });
  }

  modalStack.push(handle);
  if (typeof onMount === 'function') onMount(handle);

  requestAnimationFrame(() => {
    if (closed) return;
    const target =
      modal.querySelector('[data-autofocus]') ||
      modal.querySelector('.modal-body input:not([type=hidden]), .modal-body select, .modal-body textarea') ||
      modal.querySelector('.modal-foot .btn-primary, .modal-foot .btn-danger, .modal-foot .btn') ||
      modal.querySelector('.modal-close');
    if (target) {
      try {
        target.focus({ preventScroll: true });
      } catch (_) {
        target.focus();
      }
    }
  });

  return handle;
}

export function confirmDialog({
  eyebrow = 'CONFIRM ACTION',
  title = 'ARE YOU SURE?',
  bodyHtml = '',
  confirmLabel = 'CONFIRM',
  cancelLabel = 'CANCEL',
  danger = false,
  wide = false,
} = {}) {
  return new Promise((resolve) => {
    let confirmed = false;
    openModal({
      eyebrow,
      title,
      bodyHtml,
      wide,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-modal-cancel>${escapeHtml(cancelLabel)}</button>
        <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-modal-confirm data-autofocus>${escapeHtml(confirmLabel)}</button>`,
      onMount(handle) {
        handle.foot.querySelector('[data-modal-cancel]').addEventListener('click', () => handle.close('cancel'));
        handle.foot.querySelector('[data-modal-confirm]').addEventListener('click', () => {
          confirmed = true;
          handle.close('confirm');
        });
      },
      onClose() {
        resolve(confirmed);
      },
    });
  });
}

export function setButtonLoading(button, loading) {
  if (!button) return;
  button.classList.toggle('is-loading', !!loading);
  button.disabled = !!loading;
  if (loading) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}
