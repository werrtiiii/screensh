const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {clearLegacyCache, pruneFirewallBackups} = require('../main/storage-cleanup.cjs');
const {createEasyTierFirewall} = require('../main/easytier-firewall.cjs');

async function fixture(t, names = []) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'screensh-prune-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  for (const name of names) await fs.writeFile(path.join(dir,name),'backup');
  return dir;
}
const pair = id => ['json','wfw'].map(ext => '20261116-133634-'+id.repeat(32)+'.'+ext);
const old = pair('b'), latest = pair('a');

test('startup keeps the newest complete pair, unrelated files and directories', async t => {
  const dir = await fixture(t,[...old,...latest,...['notes.json','manual.wfw',pair('c')[1]]]);
  await fs.utimes(path.join(dir,old[1]),1,1);
  await fs.mkdir(path.join(dir,pair('d')[0]));
  await pruneFirewallBackups(dir,assert.fail);
  assert.deepEqual((await fs.readdir(dir)).sort(),[...latest,'notes.json','manual.wfw',pair('d')[0]].sort());
});

test('a completed helper export wins even if the clock went backwards', async t => {
  const dir = await fixture(t,[...old,...latest]);
  await fs.utimes(path.join(dir,latest[1]),1,1);
  const result = {backup:path.join(dir,latest[1])};
  const firewall = createEasyTierFirewall({installRoot:dir,backupDirectory:dir,platform:'win32',
    execute:(_exe,_args,_options,done) => done(null,JSON.stringify(result)),warn:assert.fail});
  assert.deepEqual(await firewall.cleanup(),result);
  assert.deepEqual((await fs.readdir(dir)).sort(),latest);
});

test('failed deletions are logged and retried without losing the latest backup', async t => {
  const dir = await fixture(t,[...old,...latest]);
  const warnings = [], unlink = fs.unlink;
  t.mock.method(fs,'unlink',file => {
    if (path.basename(file) === old[0]) throw Error('locked');
    return unlink(file);
  });
  await pruneFirewallBackups(dir,message => warnings.push(message),latest[1]);
  assert.deepEqual(warnings,['locked']);
  assert.deepEqual((await fs.readdir(dir)).sort(),[...latest,old[0]]);
  t.mock.restoreAll();
  await pruneFirewallBackups(dir,assert.fail);
  assert.deepEqual((await fs.readdir(dir)).sort(),latest);
});

test('legacy HTTP cache clearing retries after failure and skips subsequent launches', async t => {
  const profile = await fixture(t), warnings = [];
  let calls = 0;
  const session = {async clearCache(){ if (++calls === 1) throw Error('busy'); }};
  for (let i=0;i<3;i++) await clearLegacyCache(profile,session,message => warnings.push(message));
  assert.deepEqual(warnings,['busy']);
  assert.equal(calls,2);
});

test('custom update requests use the same session as electron-updater', t => {
  const executor = require('electron-updater/out/electronHttpExecutor');
  const options = {headers:{Range:'bytes=0-63'}};
  t.mock.method(executor,'getNetSession',() => ({fetch:(...args) => args}));
  const url = new URL('https://example.org/update');
  assert.deepEqual(require('../main/update-fetch.cjs')(url,options),[url.href,options]);
});
