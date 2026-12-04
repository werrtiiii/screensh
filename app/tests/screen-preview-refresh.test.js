const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const tick = () => new Promise(setImmediate);
const thumbnail = value => `data:image/png;base64,${value}`;

function picker(getScreens) {
  const nodes = new Map(), intervals = new Map();
  let nextInterval = 0;
  function element(tagName = 'div') {
    const classes = new Set();
    return {
      tagName, children: [], dataset: {}, hidden: false, src: '', textContent: '',
      classList: {
        add: name => classes.add(name), remove: name => classes.delete(name),
        contains: name => classes.has(name),
        toggle: (name, active) => active ? classes.add(name) : classes.delete(name),
      },
      append(child) { this.children.push(child); },
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      querySelector(selector) {
        return this.children.find(child => selector === 'img' ? child.tagName === 'img' : child.className === selector.slice(1) || child.classList.contains(selector.slice(1)))
          || this.children.map(child => child.querySelector(selector)).find(Boolean) || null;
      },
      querySelectorAll(selector) { return selector === '.screen-item' ? this.children.filter(child => child.className === 'screen-item') : []; },
      setAttribute() {}, removeAttribute() {}, focus() {}, dispatchEvent() {},
    };
  }
  const $ = selector => { if (!nodes.has(selector)) nodes.set(selector, element()); return nodes.get(selector); };
  $('#screenPicker').classList.add('hidden');
  $('#screenShareSettings').classList.add('hidden');
  const context = vm.createContext({
    state: { channelId: 'main', selectedSourceId: null, selectedSourceType: 'window' },
    $, $$: () => [], toast() {},
    document: { createElement: element, querySelectorAll: () => [], dispatchEvent() {} },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    window: { electronAPI: { getScreens } },
    setInterval(fn, ms) { const id = ++nextInterval; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    console,
  });
  const source = fs.readFileSync(path.join(__dirname, '../renderer/media.js'), 'utf8')
    .replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '').replace(/^export /gm, '');
  vm.runInContext(source + '\nglobalThis.pickerApi = { openScreenPicker, closeScreenPicker, selectScreenSourceTab, backToShareSource };', context);
  return { ...context.pickerApi, $, intervals, state: context.state };
}

test('picker refreshes its thumbnails every 2s without replacing a selected source', async () => {
  let previewCalls = 0;
  const source = { id: 'window-1', type: 'window', name: 'Editor' };
  const p = picker(async type => [type === 'window' ? { ...source, thumbnail: thumbnail(++previewCalls === 1 ? 'OLD' : 'NEW') } : source]);
  p.openScreenPicker();
  await tick();
  const list = p.$('#screenList'), item = list.children[0];
  item.onclick();
  assert.equal(previewCalls, 1);
  assert.equal(item.querySelector('img').src, thumbnail('OLD'));
  const interval = [...p.intervals.values()][0];
  assert.equal(interval.ms, 2000);
  interval.fn();
  await tick();
  assert.equal(previewCalls, 2, '2s timer re-fetches thumbnails');
  assert.equal(list.children[0], item);
  assert.equal(item.querySelector('img').src, thumbnail('NEW'));
  assert.equal(p.$('#shareSourceImage').src, thumbnail('NEW'));
  assert.equal(p.state.selectedSourceId, 'window-1');
  p.closeScreenPicker();
  assert.equal(p.intervals.size, 0);
});

test('picker skips overlapping thumbnail requests and ignores a result after closing', async () => {
  let resolve, calls = 0;
  const pending = new Promise(yes => { resolve = yes; });
  const source = { id: 'window-1', type: 'window', name: 'Editor' };
  const p = picker(type => {
    if (type !== 'window') return Promise.resolve([source]);
    return ++calls === 1 ? Promise.resolve([{ ...source, thumbnail: thumbnail('OLD') }]) : pending;
  });
  p.openScreenPicker();
  await tick();
  const item = p.$('#screenList').children[0];
  p.backToShareSource();
  p.backToShareSource();
  assert.equal(calls, 2);
  p.closeScreenPicker();
  resolve([{ id: 'window-1', type: 'window', name: 'Editor', thumbnail: thumbnail('LATE') }]);
  await tick();
  assert.equal(item.querySelector('img').src, thumbnail('OLD'));
});

test('picker updates opened, renamed and closed windows while preserving selection and scroll', async () => {
  let sources = [{ id: 'one', type: 'window', name: 'Editor', thumbnail: thumbnail('A') }];
  const p = picker(async type => type === 'window' ? sources : sources.map(({ thumbnail, ...source }) => source));
  p.openScreenPicker();
  await tick();
  const list = p.$('#screenList'), selected = list.children[0];
  selected.onclick();
  list.scrollTop = 42;
  sources = [{ id: 'one', type: 'window', name: 'Editor 2', thumbnail: thumbnail('B') },
    { id: 'two', type: 'window', name: 'Browser', thumbnail: thumbnail('C') }];
  [...p.intervals.values()][0].fn();
  await tick();
  assert.deepEqual(list.children.map(item => item.title), ['Editor 2', 'Browser']);
  assert.equal(list.scrollTop, 42);
  assert.equal(p.state.selectedSourceId, 'one');
  assert.equal(p.$('#shareSourceName').textContent, 'Editor 2');
  sources = [{ id: 'two', type: 'window', name: 'Browser', thumbnail: thumbnail('D') }];
  [...p.intervals.values()][0].fn();
  await tick();
  assert.deepEqual(list.children.map(item => item.title), ['Browser']);
  assert.equal(p.state.selectedSourceId, null);
  assert.equal(p.$('#btnConfirmShare').classList.contains('hidden'), true);
  p.closeScreenPicker();
});

test('picker clears a stale thumbnail when a refreshed preview no longer has an image', async () => {
  let sources = [{ id: 'one', type: 'window', name: 'Editor', thumbnail: thumbnail('OLD') }];
  const p = picker(async type => type === 'window' ? sources : sources.map(({ thumbnail, ...source }) => source));
  p.openScreenPicker();
  await tick();
  const item = p.$('#screenList').children[0];
  item.onclick();
  sources = [{ id: 'one', type: 'window', name: 'Editor' }];
  p.backToShareSource();
  await tick();
  assert.equal(item.querySelector('img'), null);
  assert.equal(p.$('#shareSourceImage').hidden, true);
  p.closeScreenPicker();
});

test('a slow window preview does not block source list updates or screen previews', async () => {
  let resolveWindow;
  const windowPreview = new Promise(resolve => { resolveWindow = resolve; });
  const editor = { id: 'window-1', type: 'window', name: 'Editor' };
  const monitor = { id: 'screen-1', type: 'screen', name: 'Monitor' };
  let sources = [editor, monitor];
  const p = picker(async type => {
    if (type === 'window') return windowPreview;
    if (type === 'screen') return [{ ...monitor, thumbnail: thumbnail('MONITOR') }];
    return sources;
  });
  p.openScreenPicker();
  await tick();
  assert.equal(p.$('#screenList').children[0].title, 'Editor');
  sources = [{ ...editor, name: 'Renamed' }, monitor];
  [...p.intervals.values()][0].fn();
  await tick();
  assert.equal(p.$('#screenList').children[0].title, 'Renamed');
  p.selectScreenSourceTab('screen');
  await tick();
  assert.equal(p.$('#screenList').children[0].querySelector('img').src, thumbnail('MONITOR'));
  resolveWindow([{ ...editor, thumbnail: thumbnail('OLD') }]);
  await tick();
  p.selectScreenSourceTab('window');
  assert.equal(p.$('#screenList').children[0].querySelector('img'), null);
  p.closeScreenPicker();
});
