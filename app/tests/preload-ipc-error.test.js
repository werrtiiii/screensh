const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadPreload(relativePath, invokeImpl) {
  const exposed = new Map();
  const electron = {
    contextBridge: {
      exposeInMainWorld(name, api) {
        exposed.set(name, api);
      },
    },
    ipcRenderer: {
      invoke: invokeImpl,
      on() {},
      send() {},
      removeListener() {},
    },
    sharedTexture: null,
  };
  const filePath = path.resolve(__dirname, '..', relativePath);
  const source = fs.readFileSync(filePath, 'utf8');
  const context = vm.createContext({
    require: id => {
      if (id === 'electron') return electron;
      throw new Error(`Unexpected require in sandboxed preload: ${id}`);
    },
    process: { argv: [] },
    window: { postMessage() {} },
    Error,
    Object,
  });
  vm.runInContext(source, context, { filename: filePath });
  return exposed;
}

test('preload 统一去掉 Error invoking remote method 前缀并保留其他错误信息', async () => {
  let rejectWith;
  const exposed = loadPreload('preload.js', () => Promise.reject(rejectWith));
  const api = exposed.get('electronAPI');
  assert.ok(api);

  // 标准 Error 前缀
  const err1 = Object.assign(new Error("Error invoking remote method 'start-easytier': Error: EasyTier 无法创建虚拟网卡"), {
    code: 'ET_FAILED',
    cause: 'driver',
  });
  rejectWith = err1;
  await assert.rejects(api.startEasyTier('room', [], {}), error => {
    assert.equal(error.message, 'EasyTier 无法创建虚拟网卡');
    assert.equal(error.code, 'ET_FAILED');
    assert.equal(error.cause, 'driver');
    assert.equal(error.name, 'Error');
    assert.ok(error.stack);
    return true;
  });

  // 其他 *Error 类前缀（如 TypeError）
  rejectWith = new TypeError("Error invoking remote method 'test-easytier-peer': TypeError: 节点地址无效");
  await assert.rejects(api.testEasyTierPeer('127.0.0.1:11010'), error => {
    assert.equal(error.message, '节点地址无效');
    assert.equal(error.name, 'TypeError');
    return true;
  });

  // 无 Error: 子前缀的情况
  rejectWith = new Error("Error invoking remote method 'open-web-link': 仅支持 HTTP 或 HTTPS 网页地址");
  await assert.rejects(api.openWebLink('ftp://example.com'), error => {
    assert.equal(error.message, '仅支持 HTTP 或 HTTPS 网页地址');
    return true;
  });

  // 无前缀错误原样保留
  rejectWith = new Error('连接超时');
  await assert.rejects(api.checkForUpdate(), error => {
    assert.equal(error.message, '连接超时');
    return true;
  });

  // 去掉前缀后为空字符串时保留原文
  const emptyAfterStrip = "Error invoking remote method 'ping-member': Error: ";
  rejectWith = new Error(emptyAfterStrip);
  await assert.rejects(api.pingMember('10.144.1.2'), error => {
    assert.equal(error.message, emptyAfterStrip);
    return true;
  });

  // message 只读对象降级拷贝时保留属性
  const readonlyErr = { name: 'CustomError', code: 'E_RO', extra: 42, stack: 'stack-trace', cause: 'root' };
  Object.defineProperty(readonlyErr, 'message', {
    value: "Error invoking remote method 'start-sharing': Error: 共享初始化失败",
    writable: false,
    enumerable: false,
  });
  rejectWith = readonlyErr;
  await assert.rejects(api.startSharing({}), error => {
    assert.equal(error.message, '共享初始化失败');
    assert.equal(error.name, 'CustomError');
    assert.equal(error.code, 'E_RO');
    assert.equal(error.extra, 42);
    assert.equal(error.cause, 'root');
    assert.equal(error.stack, 'stack-trace');
    return true;
  });
});

test('update-preload 同样统一去掉 IPC 错误前缀', async () => {
  const err = Object.assign(new Error("Error invoking remote method 'updater-retry': Error: 下载失败，请检查网络"), {
    code: 'ERR_NET',
  });
  const exposed = loadPreload('main/update-preload.cjs', () => Promise.reject(err));
  const updater = exposed.get('updater');
  assert.ok(updater);

  await assert.rejects(updater.retry(), error => {
    assert.equal(error.message, '下载失败，请检查网络');
    assert.equal(error.code, 'ERR_NET');
    return true;
  });
});

test('preload 集中包装 invoke 且 renderer 不再重复清理 IPC 错误前缀', () => {
  for (const rel of ['preload.js', 'main/update-preload.cjs']) {
    const content = fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');
    const matches = content.match(/ipcRenderer\.invoke\s*\(/g) || [];
    assert.equal(matches.length, 1, `${rel} 中除包装 helper 外不应直接调用 ipcRenderer.invoke`);
  }
  const rendererDir = path.resolve(__dirname, '../renderer');
  for (const name of fs.readdirSync(rendererDir)) {
    if (!/\.(js|mjs)$/.test(name)) continue;
    const content = fs.readFileSync(path.join(rendererDir, name), 'utf8');
    assert.equal(/Error invoking remote method/.test(content), false, `renderer/${name} 不应保留重复前缀处理`);
  }
});
