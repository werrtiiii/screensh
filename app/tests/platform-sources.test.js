const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createPlatformSourceLister, mapRawCaptureSources } = require('../main/platform-sources.cjs');

test('mapRawCaptureSources pairs physical monitor coordinates with Electron display IDs and preserves window hwnds and thumbnails', () => {
  const raw = [
    { id: 'mon-1', type: 'screen', name: 'Generic PnP Monitor', x: 0, y: 0, width: 2560, height: 1440, thumbnail: 'data:image/jpeg;base64,AAA' },
    { id: 'Code:Chrome_WidgetWin_1:Code.exe', type: 'window', name: '[Code.exe]: Code', hwnd: 65552, thumbnail: 'data:image/jpeg;base64,BBB' },
  ];
  const displays = [{ id: 101, bounds: { x: 0, y: 0 }, size: { width: 2560, height: 1440 }, scaleFactor: 1 }];
  const mapped = mapRawCaptureSources(raw, displays);
  assert.deepEqual(mapped, [
    { id: 'mon-1', type: 'screen', name: 'Generic PnP Monitor (2560×1440 像素)', displayId: '101', thumbnail: 'data:image/jpeg;base64,AAA' },
    { id: 'Code:Chrome_WidgetWin_1:Code.exe', type: 'window', name: '[Code.exe]: Code', hwnd: 65552, thumbnail: 'data:image/jpeg;base64,BBB' },
  ]);
});

test('platform source lister warms up and reuses a single persistent helper process across list and preview requests', { skip: process.platform !== 'win32' }, async () => {
  const helper = path.resolve(__dirname, '../res/screensh-platform.exe');
  let spawns = 0;
  const realSpawn = require('node:child_process').spawn;
  const lister = createPlatformSourceLister({
    helperPath: () => helper,
    spawnProcess: (...args) => { spawns++; return realSpawn(...args); },
    idleMs: 5000,
  });
  try {
    await lister.warmup();
    const [first, winPreviews] = await Promise.all([lister.list([]), lister.previews('window', [])]);
    const second = await lister.list([]);
    assert.equal(spawns, 1, 'daemon process is spawned once and reused across queued commands');
    assert.equal(Array.isArray(first) && Array.isArray(winPreviews) && Array.isArray(second), true);
    assert.equal(first.some(s => s.type === 'screen'), true);
  } finally {
    lister.close();
  }
});
