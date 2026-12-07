import { state, $ } from './shared.js';
import { getConnectedServerUrl, socket } from './signaling.js';
import { getActiveShareConfig } from './media.js';
import { toast } from './toast.js';

let currentSession = null;
let viewerCount = 0;

function resolveBaseUrl(publicUrl) {
  const raw = (publicUrl || getConnectedServerUrl() || '').trim();
  return raw.replace(/\/+$/, '');
}

function updateButtonBadge() {
  const btn = $('#btnWebShare');
  if (!btn) return;
  if (!currentSession) {
    btn.textContent = '分享链接';
    btn.classList.remove('active');
    return;
  }
  btn.textContent = viewerCount > 0 ? `分享中 (${viewerCount})` : '分享中';
  btn.classList.add('active');
}

function renderDialog() {
  const urlEl = $('#webShareUrl');
  const statusEl = $('#webShareStatus');
  const passwordEl = $('#webSharePassword');
  const emptyBox = $('#webShareEmptyState');
  const activeBox = $('#webShareActiveState');
  if (!emptyBox || !activeBox) return;

  const active = !!currentSession;
  emptyBox.classList.toggle('hidden', active);
  activeBox.classList.toggle('hidden', !active);
  if (!active) {
    if (statusEl) statusEl.textContent = '';
    if (passwordEl) passwordEl.value = '';
    updateButtonBadge();
    return;
  }

  const base = resolveBaseUrl(currentSession.publicUrl);
  const shownPath = currentSession.displayPath || currentSession.path;
  if (urlEl) urlEl.value = base ? `${base}${shownPath}` : shownPath;
  if (statusEl) {
    const pwText = currentSession.hasPassword ? '已设密码' : '无密码';
    statusEl.textContent = `网页观看 ${viewerCount} 人 · ${pwText}`;
  }
  updateButtonBadge();
}

export function resetWebShare() {
  currentSession = null;
  viewerCount = 0;
  $('#webShareDialog')?.classList.add('hidden');
  void window.electronAPI?.stopWebShareWhip?.().catch(() => {});
  renderDialog();
}

export function initWebShareUI(request) {
  const btnOpen = $('#btnWebShare');
  const dialog = $('#webShareDialog');
  const btnClose = $('#btnCloseWebShare');
  const btnCreate = $('#btnCreateWebShare');
  const btnCopy = $('#btnCopyWebShare');
  const btnSavePw = $('#btnSaveWebSharePassword');
  const btnClearPw = $('#btnClearWebSharePassword');
  const btnRevoke = $('#btnRevokeWebShare');
  const pwInput = $('#webSharePassword');
  const createPwInput = $('#webShareCreatePassword');
  const errorEl = $('#webShareError');
  if (!btnOpen || !dialog) return;

  let busy = false;
  const setBusy = value => {
    busy = value;
    for (const el of [btnCreate, btnCopy, btnSavePw, btnClearPw, btnRevoke]) {
      if (el) el.disabled = value;
    }
    if (btnCreate) btnCreate.textContent = value ? '生成中…' : '生成链接';
  };

  async function ensureWhipIfNeeded(session) {
    if (session?.mode !== 'bridge') return;
    const serverOrigin = resolveBaseUrl('');
    if (!serverOrigin) throw Error('未获取到当前服务器地址，无法建立网页转发流');
    await window.electronAPI.startWebShareWhip({
      whipUrl: `${serverOrigin}${session.whipPath}`,
      token: session.whipToken,
      config: getActiveShareConfig(),
    });
  }

  async function createShare({ password } = {}) {
    if (busy) return;
    setBusy(true);
    if (errorEl) errorEl.textContent = '';
    try {
      const session = await request('create-web-share', { password });
      try {
        await ensureWhipIfNeeded(session);
      } catch (whipErr) {
        await request('revoke-web-share').catch(() => {});
        throw whipErr;
      }
      currentSession = session;
      viewerCount = session.viewers || 0;
      if (pwInput) pwInput.value = '';
      if (createPwInput) createPwInput.value = '';
      renderDialog();
      toast('已生成链接');
    } catch (err) {
      const msg = (err.message || '生成分享链接失败').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
      if (errorEl) errorEl.textContent = msg;
      toast(msg, 'error');
    } finally {
      setBusy(false);
    }
  }

  btnOpen.addEventListener('click', async () => {
    if (!state.isSharing) return;
    if (errorEl) errorEl.textContent = '';
    dialog.classList.remove('hidden');
    if (!currentSession) {
      try {
        const res = await request('get-web-share');
        if (res?.session) {
          currentSession = res.session;
          viewerCount = res.session.viewers || 0;
        }
      } catch {}
    }
    renderDialog();
  });

  btnClose?.addEventListener('click', () => dialog.classList.add('hidden'));
  dialog.addEventListener('click', ev => { if (ev.target === dialog) dialog.classList.add('hidden'); });
  btnCreate?.addEventListener('click', () => createShare({ password: createPwInput?.value || '' }));

  btnCopy?.addEventListener('click', async () => {
    const text = $('#webShareUrl')?.value;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast('链接已复制');
    } catch {
      $('#webShareUrl')?.select();
      document.execCommand?.('copy');
      toast('链接已复制');
    }
  });

  async function updatePassword(password) {
    if (busy || !currentSession) return;
    setBusy(true);
    if (errorEl) errorEl.textContent = '';
    try {
      const session = await request('update-web-share', { password });
      currentSession = session;
      if (pwInput) pwInput.value = '';
      renderDialog();
      toast(password ? '密码已更新' : '密码已清除');
    } catch (err) {
      if (errorEl) errorEl.textContent = err.message || '更新密码失败';
    } finally {
      setBusy(false);
    }
  }

  btnSavePw?.addEventListener('click', () => updatePassword(pwInput?.value || ''));
  btnClearPw?.addEventListener('click', () => updatePassword(''));

  btnRevoke?.addEventListener('click', async () => {
    if (busy) return;
    setBusy(true);
    if (errorEl) errorEl.textContent = '';
    try {
      await window.electronAPI.stopWebShareWhip().catch(() => {});
      await request('revoke-web-share');
      currentSession = null;
      viewerCount = 0;
      renderDialog();
      toast('已停止分享');
    } catch (err) {
      if (errorEl) errorEl.textContent = err.message || '关闭分享失败';
    } finally {
      setBusy(false);
    }
  });

  window.electronAPI?.onWebShareWhipEnded?.(({ message } = {}) => {
    if (!currentSession || currentSession.mode !== 'bridge') return;
    void request('revoke-web-share').catch(() => {});
    currentSession = null;
    viewerCount = 0;
    renderDialog();
    if (message) toast(`网页分享推流已停止：${message}`, 'error');
  });

  document.addEventListener('screensh-share-stopped', resetWebShare);
  document.addEventListener('screensh-web-share-viewers', ev => {
    const detail = ev.detail;
    if (!currentSession || detail?.shareId !== currentSession.shareId) return;
    viewerCount = detail.count || 0;
    renderDialog();
  });
  document.addEventListener('screensh-web-share-updated', ev => {
    if (ev.detail === null) {
      resetWebShare();
    }
  });
  document.addEventListener('screensh-web-share-keyframe', ev => {
    if (currentSession?.mode !== 'bridge' || ev.detail?.shareId !== currentSession.shareId) return;
    void window.electronAPI?.requestWebShareKeyframe?.().catch(() => {});
  });
}
