const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { windowsHelper } = require('./windows-helper.cjs');

function mapRawCaptureSources(raw, displays = []) {
  if (!Array.isArray(raw)) throw Error('无效的共享源列表');
  return raw.map(item => {
    const thumbnail = typeof item.thumbnail === 'string' && item.thumbnail.startsWith('data:image/') ? { thumbnail: item.thumbnail } : {};
    if (item.type === 'screen') {
      const display = displays.find(d =>
        (Math.round(d.bounds.x * d.scaleFactor) === item.x && Math.round(d.bounds.y * d.scaleFactor) === item.y) ||
        (d.bounds.x === item.x && d.bounds.y === item.y) ||
        (Math.round(d.size.width * d.scaleFactor) === item.width && Math.round(d.size.height * d.scaleFactor) === item.height)
      ) || (displays.length === 1 ? displays[0] : null);
      const name = `${item.name} (${item.width}×${item.height} 像素)`;
      return { id: item.id, type: 'screen', name, ...(display ? { displayId: String(display.id) } : {}), ...thumbnail };
    }
    return { id: item.id, type: 'window', name: item.name, ...(item.hwnd ? { hwnd: item.hwnd } : {}), ...thumbnail };
  });
}

function createPlatformSourceLister({
  helperPath = () => windowsHelper('screensh-platform.exe'),
  spawnProcess = spawn,
  idleMs = 60000,
  timeoutMs = 2500,
} = {}) {
  let child = null;
  let buffer = '';
  let active = null;
  const queue = [];
  let idleTimer = null;

  function cleanup(error) {
    clearTimeout(idleTimer);
    idleTimer = null;
    const proc = child;
    child = null;
    buffer = '';
    if (proc) {
      try { proc.stdin?.end(); } catch {}
      try { proc.kill(); } catch {}
    }
    const err = error || Error('枚举共享源辅助进程已退出');
    if (active) {
      const current = active;
      active = null;
      clearTimeout(current.timer);
      current.reject(err);
    }
    while (queue.length) queue.shift().reject(err);
  }

  function scheduleIdle() {
    clearTimeout(idleTimer);
    if (!idleMs || !child || active || queue.length) return;
    idleTimer = setTimeout(() => cleanup(), idleMs);
    idleTimer.unref?.();
  }

  function flushNext() {
    if (active || !queue.length) {
      scheduleIdle();
      return;
    }
    let proc;
    try { proc = ensureChild(); }
    catch (err) { cleanup(err); return; }
    const next = queue.shift();
    const timer = setTimeout(() => cleanup(Error('轻量枚举共享源超时')), next.timeoutMs);
    timer.unref?.();
    active = { ...next, timer };
    proc.stdin.write(next.command + '\n', err => {
      if (err && active === next) cleanup(err);
    });
  }

  function ensureChild() {
    if (child && child.exitCode === null && !child.killed) return child;
    const exe = helperPath();
    if (process.platform !== 'win32' || !fs.existsSync(exe)) {
      throw Error('轻量枚举辅助组件不可用');
    }
    const proc = spawnProcess(exe, ['list-sources-daemon'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    proc.unref?.();
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      if (child !== proc) return;
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!active) continue;
        const current = active;
        active = null;
        clearTimeout(current.timer);
        try {
          current.resolve(JSON.parse(line.replace(/^\uFEFF/, '')));
        } catch (err) {
          current.reject(err);
        }
        flushNext();
      }
    });
    proc.once('error', err => { if (child === proc) cleanup(err); });
    proc.once('exit', () => { if (child === proc) cleanup(Error('枚举共享源辅助进程已退出')); });
    child = proc;
    return proc;
  }

  function request(command, reqTimeoutMs = timeoutMs) {
    const existing = [active, ...queue].find(entry => entry && entry.command === command);
    if (existing) return existing.promise;
    clearTimeout(idleTimer);
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    queue.push({ command, timeoutMs: reqTimeoutMs, resolve, reject, promise });
    flushNext();
    return promise;
  }

  async function warmup() {
    await request('warmup', 5000);
  }

  async function list(displays = []) {
    const raw = await request('list', timeoutMs);
    return mapRawCaptureSources(raw, displays);
  }

  async function previews(type, displays = []) {
    if (type !== 'window' && type !== 'screen') throw Error('无效的共享预览类型');
    const raw = await request(`previews:${type}`, timeoutMs);
    return mapRawCaptureSources(raw, displays);
  }

  return { warmup, list, previews, close: () => cleanup() };
}

module.exports = { createPlatformSourceLister, mapRawCaptureSources };
