const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('setup-only packaging leaves NSIS metadata untouched and rejects hotfixes',async t=>{
  const {packageUpdate}=require('../scripts/package-update.cjs');
  const dist=fs.mkdtempSync(path.join(os.tmpdir(),'setup-only-'));
  t.after(()=>fs.rmSync(dist,{recursive:true,force:true}));
  const latest=path.join(dist,'latest.yml'),args={version:'1.5.16',dist,setupOnly:true};
  fs.writeFileSync(latest,'version: 1.5.16\n');
  assert.equal(await packageUpdate(args),null);
  assert.deepEqual(fs.readdirSync(dist),['latest.yml']);
  assert.equal(fs.readFileSync(latest,'utf8'),'version: 1.5.16\n');
  await assert.rejects(packageUpdate({...args,build:2}),/build 1/);
  fs.appendFileSync(latest,'portable: {}\n');
  await assert.rejects(packageUpdate(args),/fresh NSIS/);
});
test('a build changes update identity only within its own version', () => {
  const { updateKey, compareUpdateKeys, parseUpdateKey } = require('../main/update-identity.cjs');
  assert.equal(updateKey({version:'1.5.9'}), '1.5.9');
  assert.equal(updateKey({version:'1.5.9',build:1}), '1.5.9');
  assert.equal(updateKey({version:'1.5.9',build:2}), '1.5.9-b2');
  assert.deepEqual(parseUpdateKey('1.5.9-b20'), {version:'1.5.9',build:20});
  assert.ok(compareUpdateKeys('1.5.9-b10','1.5.9-b2') > 0);
  assert.ok(compareUpdateKeys('1.5.9-b999','1.6.0') < 0);
  assert.equal(compareUpdateKeys('1.5.9','1.5.9'), 0);
  for (const key of ['1.5.9-b1','1.5.9-b02','1.5.9-b0','1.5.9-b9007199254740992','1.5.9-b2/../', '1.5.9+2']) assert.equal(parseUpdateKey(key), null);
});

test('hotfix packaging validates the embedded build, updates latest.yml screenshBuild, and emits legacy index only on demand', {skip:process.platform!=='win32'}, async t => {
  const { packageUpdate } = require('../scripts/package-update.cjs');
  const { parseManifest } = require('../main/update-blocks.cjs');
  const yaml = require('js-yaml');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'screensh-hotfix-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'unpacked'),dist=path.join(root,'dist'),app=path.join(root,'app');
  for(const folder of [path.join(source,'resources'),dist,app])fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(source,'ScreenSh.exe'),'fixture executable');
  fs.writeFileSync(path.join(app,'package.json'),JSON.stringify({version:'9.0.0',screenshBuild:2}));
  await require('@electron/asar').createPackage(app,path.join(source,'resources/app.asar'));
  const latest=path.join(dist,'latest.yml');
  fs.writeFileSync(latest,yaml.dump({version:'9.0.0',path:'ScreenSh-9.0.0-Setup.exe',sha512:'A'.repeat(86)+'=='}));
  const args={source,dist,version:'9.0.0'};
  await assert.rejects(packageUpdate({...args,build:3}),/does not match/);

  const baseZip=await packageUpdate({...args,build:2,emitLegacyHotfix:false});
  assert.equal(baseZip.url,'ScreenSh-9.0.0-Update.zip');
  assert.equal(fs.existsSync(path.join(dist,'ScreenSh-9.0.0-hotfix.json')),false);
  const parsedLatest=yaml.load(fs.readFileSync(latest,'utf8'));
  assert.equal(parsedLatest.version,'9.0.0');
  assert.equal(parsedLatest.build,undefined);
  assert.equal(parsedLatest.screenshBuild,2);
  assert.deepEqual(parsedLatest.portable,baseZip);
  const baseManifest=parseManifest(fs.readFileSync(path.join(dist,parsedLatest.incremental.url)),'9.0.0');
  assert.equal(baseManifest.pack.url,'ScreenSh-9.0.0-Blocks.bin');

  await packageUpdate({...args,build:2,emitLegacyHotfix:true});
  const index=JSON.parse(fs.readFileSync(path.join(dist,'ScreenSh-9.0.0-hotfix.json'),'utf8'));
  assert.equal(index.build,2);
  assert.equal(index.portable.url,'ScreenSh-9.0.0-b2-Update.zip');
  assert.equal(fs.statSync(path.join(dist,index.portable.url)).size,index.portable.size);
  const legacyManifest=parseManifest(fs.readFileSync(path.join(dist,index.incremental.url)),'9.0.0-b2');
  assert.equal(legacyManifest.pack.url,'ScreenSh-9.0.0-b2-Blocks.bin');
});
