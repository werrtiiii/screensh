const { spawn } = require('child_process');

// Own only the process we started. A failed or cancelled start must never report ready.
class ManagedProcess {
  constructor(name, onExit = () => {}) { this.name = name; this.onExit = onExit; this.child = null; }
  start(exe, args, { cwd, ready, probe, probeInterval = 200, timeout = 15000, env = process.env, sensitiveValues=[] } = {}) {
    if (this.child) return Promise.reject(new Error(`${this.name} 已在运行或启动中`));
    this.output = '';
    return new Promise((resolve, reject) => {
      const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      let settled = false, readySucceeded = false, tail = '',rawOutput='';
      const clean = () => { clearTimeout(timer); clearInterval(poll); this.cancel = null; };
      const finish = error => {
        if (settled) return;
        settled = true; clean();
        if (error) { child.kill(); reject(error); } else { readySucceeded = true; resolve(); }
      };
      const timer = setTimeout(() => finish(new Error(`${this.name} 启动超时。${tail.slice(-400)}`)), timeout);
      let probing = false;
      const poll = probe ? setInterval(async () => {
        if (settled || probing) return;
        probing = true;
        try { if (await probe()) finish(); }
        catch (error) { finish(error); }
        finally { probing = false; }
      }, probeInterval) : null;
      this.cancel = () => finish(new Error(`${this.name} 启动已取消`));
      for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
        const text=data.toString();const secrets=sensitiveValues.filter(Boolean);
        const keep=readySucceeded?2000:16000,margin=secrets.reduce((n,v)=>Math.max(n,v.length*6),0);
        rawOutput=(rawOutput+text).slice(-(keep+margin));let safe=rawOutput;for(const value of secrets){safe=safe.split(value).join('[已隐藏]');safe=safe.split(JSON.stringify(value).slice(1,-1)).join('[已隐藏]');}safe=safe.slice(-keep);tail=safe.slice(-2000);this.output=safe;
        if(!secrets.length&&!readySucceeded)console.log(`[${this.name}] ${text.trim()}`);
        if (ready?.(tail)) finish();
      });
      child.once('error', error => finish(new Error(`${this.name}: ${error.message}`)));
      child.once('close', code => {
        const unexpected = this.child === child && !this.stopping;
        if (this.child === child) this.child = null;
        finish(new Error(`${this.name} 已退出 (${code})。${tail.slice(-400)}`));
        if (unexpected && readySucceeded) this.onExit(`${this.name} 已退出 (${code})`);
      });
    });
  }
  async waitForOutput(pattern, timeout = 10000) {
    const deadline = Date.now() + timeout;
    while (this.child && Date.now() < deadline) {
      if (pattern.test(this.output)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`${this.name} 媒体流未就绪`);
  }
  async stop() {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    this.cancel?.();
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${this.name} 未能退出`)), 5000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
        child.kill();
      });
    } finally { this.stopping = false; }
  }
}
module.exports = { ManagedProcess };
