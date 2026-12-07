const {test}=require('node:test'),assert=require('node:assert/strict');
const {CancellationError}=require('builder-util-runtime');
const {createUpdateSource}=require('../main/update-source.cjs');
const info={version:'1.5.4',tag:'1.5.4',files:[{url:'ScreenSh-1.5.4-Setup.exe',size:2000,sha512:'A'.repeat(86)+'=='}]};
function fixture(settings={enabled:true,source:'https://gh-proxy.com'},fetchFile){
  const source=createUpdateSource({repository:'werrtiiii/screensh'},fetchFile,{getAcceleration:()=>settings});let provider;
  const client={currentVersion:{version:'1.5.3'},setFeedURL:config=>{provider=new config.updateProvider(config,client,{executor:{},platform:'win32'});}};
  source.configure(client);return {source,client,provider};
}
test('downloads use the selected acceleration source first, then direct GitHub',async()=>{
  const f=fixture(),urls=[];f.client.downloadUpdate=async()=>{const url=f.provider.resolveFiles(info)[0].url.href;urls.push(url);if(url.startsWith('https://gh-proxy.com/'))throw Error('offline');return 'ok';};
  assert.equal(await f.source.download(f.client),'ok');assert.equal(urls.length,2);assert.ok(urls[0].startsWith('https://gh-proxy.com/https://github.com/'));assert.ok(urls[1].startsWith('https://github.com/werrtiiii/screensh/'));
});
test('disabled acceleration never contacts a proxy, cancellation never retries',async()=>{
  for(const [settings,error] of [[{enabled:false,source:'https://gh-proxy.com'},Error('offline')],[{enabled:true,source:'https://gh-proxy.com'},new CancellationError()]]){
    const f=fixture(settings);let calls=0;f.client.downloadUpdate=async()=>{calls++;throw error;};await assert.rejects(f.source.download(f.client));assert.equal(calls,1);
  }
});
test('disabled acceleration fetches official metadata without any proxy request',async t=>{
  const {GitHubProvider}=require('electron-updater/out/providers/GitHubProvider');t.mock.method(GitHubProvider.prototype,'getLatestVersion',async()=>info);
  const f=fixture({enabled:false,source:'https://gh-proxy.com'},()=>assert.fail('no extra requests'));assert.deepEqual(await f.provider.getLatestVersion(),info);
});
test('metadata uses the selected proxy first and invalid proxy metadata falls back to official GitHub',async t=>{
  let direct=0;const {GitHubProvider}=require('electron-updater/out/providers/GitHubProvider');t.mock.method(GitHubProvider.prototype,'getLatestVersion',async()=>{direct++;return info;});
  const requests=[],f=fixture(undefined,async url=>{requests.push(String(url));return new Response(requests.length===1?JSON.stringify({tag_name:'1.5.4'}):require('js-yaml').dump(info));});
  const result=await f.provider.getLatestVersion();assert.equal(result.version,'1.5.4');assert.equal(result.files[0].sha512,info.files[0].sha512);assert.equal(direct,0);assert.equal(requests.length,2);assert.ok(requests.every(url=>url.startsWith('https://gh-proxy.com/https://')));
  for(const value of [{...info,version:'9.0.0'},{...info,portable:{url:'wrong.zip'}}]){
    const bad=fixture(undefined,async url=>new Response(String(url).includes('api.github.com')?JSON.stringify({tag_name:'1.5.4'}):require('js-yaml').dump(value)));assert.deepEqual(await bad.provider.getLatestVersion(),info);
  }
  assert.equal(direct,2);
});

test('successful downloads use a custom proxy for every update artifact without a direct retry',async()=>{
  const f=fixture({enabled:true,source:'custom',customUrl:'https://proxy.example/prefix'});let calls=0;
  f.client.downloadUpdate=async()=>{
    calls++;
    for(const suffix of ['Setup.exe','Update.zip','Update.json','Blocks.bin']){
      const artifact={...info.files[0],url:'ScreenSh-1.5.4-'+suffix};
      assert.equal(f.provider.resolveFiles({...info,files:[artifact]})[0].url.href,'https://proxy.example/prefix/https://github.com/werrtiiii/screensh/releases/download/1.5.4/'+artifact.url);
    }
    const url=f.provider.resolveFiles(info)[0].url;
    assert.ok(f.provider.getBlockMapFiles(url,'1.5.3','1.5.4').every(file=>file.href.startsWith('https://proxy.example/prefix/https://github.com/')));
    return 'ok';
  };
  assert.equal(await f.source.download(f.client),'ok');assert.equal(calls,1);
});

test('preference changes apply on the next download and clear the previous proxy route',async()=>{
  const settings={enabled:true,source:'https://gh-proxy.com'},f=fixture(settings),urls=[];
  f.client.downloadUpdate=async()=>{urls.push(f.provider.resolveFiles(info)[0].url.href);return 'ok';};
  await f.source.download(f.client);settings.enabled=false;await f.source.download(f.client);
  assert.ok(urls[0].startsWith('https://gh-proxy.com/'));assert.ok(urls[1].startsWith('https://github.com/'));
});

test('unavailable proxy metadata falls back to direct GitHub; cancellation never retries',async t=>{
  let direct=0;const {GitHubProvider}=require('electron-updater/out/providers/GitHubProvider');t.mock.method(GitHubProvider.prototype,'getLatestVersion',async()=>{direct++;return info;});
  const f=fixture(undefined,async()=>{throw Error('proxy offline');});assert.deepEqual(await f.provider.getLatestVersion(),info);assert.equal(direct,1);
  const cancelled=fixture(undefined,async()=>{throw new CancellationError();});await assert.rejects(cancelled.provider.getLatestVersion(),CancellationError);assert.equal(direct,1);
});

test('failure of both metadata routes reports the direct error after the proxy attempt',async t=>{
  const order=[],{GitHubProvider}=require('electron-updater/out/providers/GitHubProvider');t.mock.method(GitHubProvider.prototype,'getLatestVersion',async()=>{order.push('direct');throw Error('direct offline');});
  const f=fixture(undefined,async()=>{order.push('proxy');throw Error('proxy offline');});
  await assert.rejects(f.provider.getLatestVersion(),/direct offline/);assert.deepEqual(order,['proxy','direct']);
});
test('metadata cancellation reaches the direct provider executor and stops proxy fallback',async()=>{
  const {CancellationToken}=require('builder-util-runtime'),token=new CancellationToken(),f=fixture({enabled:false,source:'https://gh-proxy.com'});
  f.client.updateCancellationToken=token;
  f.provider.executor.request=async(_options,cancellation)=>{assert.equal(cancellation,token);return 'direct';};
  assert.equal(await f.provider.httpRequest(new URL('https://github.com/werrtiiii/screensh/releases.atom')),'direct');
});

test('same-version updates resolve all artifacts on the existing formal release',async t=>{
  let stable=info;
  const {GitHubProvider}=require('electron-updater/out/providers/GitHubProvider');
  t.mock.method(GitHubProvider.prototype,'getLatestVersion',async()=>stable);
  const urls=[];
  let index={schemaVersion:1,version:'1.5.4',build:2,
    portable:{...info.files[0],url:'ScreenSh-1.5.4-b2-Update.zip'},
    incremental:{...info.files[0],url:'ScreenSh-1.5.4-b2-Update.json'}};
  const f=fixture({enabled:false},async url=>{urls.push(String(url));return new Response(JSON.stringify(index));});
  f.client.currentVersion={version:'1.5.4'};f.client.currentBuild=1;
  const found=await f.provider.getLatestVersion();
  assert.equal(found.version,'1.5.4');assert.equal(found.build,2);
  assert.deepEqual(urls,['https://github.com/werrtiiii/screensh/releases/download/1.5.4/ScreenSh-1.5.4-hotfix.json']);
  assert.equal(f.provider.resolveFiles(found)[0].url.href,'https://github.com/werrtiiii/screensh/releases/download/1.5.4/ScreenSh-1.5.4-b2-Update.zip');
  assert.equal(f.provider.resolveFiles({...found,files:[found.incremental]})[0].url.href,'https://github.com/werrtiiii/screensh/releases/download/1.5.4/ScreenSh-1.5.4-b2-Update.json');
  stable={...info,tag:'v1.5.4'};urls.length=0;
  assert.equal((await f.provider.getLatestVersion()).tag,'v1.5.4');
  assert.deepEqual(urls,['https://github.com/werrtiiii/screensh/releases/download/v1.5.4/ScreenSh-1.5.4-hotfix.json']);
  stable=info;
  f.client.currentBuild=2;assert.deepEqual(await f.provider.getLatestVersion(),info);
  const unavailable=fixture({enabled:false},async()=>new Response('',{status:404}));
  unavailable.client.currentVersion={version:'1.5.4'};unavailable.client.currentBuild=1;
  assert.deepEqual(await unavailable.provider.getLatestVersion(),info);
  index={...index,build:3};assert.deepEqual(await f.provider.getLatestVersion(),info,'reject mismatching asset names');
  stable={...info,version:'1.5.5'};urls.length=0;assert.deepEqual(await f.provider.getLatestVersion(),stable);assert.equal(urls.length,0);
});

test('latest.yml screenshBuild promotes same-version update without fetching hotfix.json', async t => {
  const sameBuildInfo = {
    ...info,
    screenshBuild: 2,
    portable: { ...info.files[0], url: 'ScreenSh-1.5.4-Update.zip' },
    incremental: { ...info.files[0], url: 'ScreenSh-1.5.4-Update.json' },
  };
  const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider');
  t.mock.method(GitHubProvider.prototype, 'getLatestVersion', async () => ({ ...sameBuildInfo }));
  const urls = [];
  const f = fixture({ enabled: false }, async url => { urls.push(String(url)); return new Response('', { status: 404 }); });
  f.client.currentVersion = { version: '1.5.4' };
  f.client.currentBuild = 1;
  const found = await f.provider.getLatestVersion();
  assert.equal(found.version, '1.5.4');
  assert.equal(found.build, 2);
  assert.equal(urls.length, 0);
  assert.equal(f.provider.resolveFiles({ ...found, files: [found.portable] })[0].url.href, 'https://github.com/werrtiiii/screensh/releases/download/1.5.4/ScreenSh-1.5.4-Update.zip');
  assert.equal(f.provider.resolveFiles({ ...found, files: [found.incremental] })[0].url.href, 'https://github.com/werrtiiii/screensh/releases/download/1.5.4/ScreenSh-1.5.4-Update.json');
});

test('hotfix.json uses selected acceleration proxy first, falls back to direct GitHub on invalid/failed proxy, and stops on cancellation', async t => {
  const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider');
  t.mock.method(GitHubProvider.prototype, 'getLatestVersion', async () => info);
  const hotfixIndex = {
    schemaVersion: 1,
    version: '1.5.4',
    build: 2,
    portable: { ...info.files[0], url: 'ScreenSh-1.5.4-b2-Update.zip' },
    incremental: { ...info.files[0], url: 'ScreenSh-1.5.4-b2-Update.json' },
  };

  // 1. Proxy succeeds for hotfix.json without hitting direct GitHub
  const proxyUrls = [];
  const f1 = fixture(undefined, async url => {
    const href = String(url);
    proxyUrls.push(href);
    if (href.includes('api.github.com/')) return new Response(JSON.stringify({ tag_name: '1.5.4' }));
    if (href.endsWith('/latest.yml')) return new Response(require('js-yaml').dump(info));
    return new Response(JSON.stringify(hotfixIndex));
  });
  f1.client.currentVersion = { version: '1.5.4' };
  f1.client.currentBuild = 1;
  const found1 = await f1.provider.getLatestVersion();
  assert.equal(found1.build, 2);
  assert.equal(proxyUrls.at(-1), 'https://gh-proxy.com/https://github.com/werrtiiii/screensh/releases/download/1.5.4/ScreenSh-1.5.4-hotfix.json');
  assert.equal(proxyUrls.some(u => u.startsWith('https://github.com/')), false);

  // 2. Proxy hotfix.json fails/invalid -> falls back to direct GitHub hotfix.json
  const fallbackUrls = [];
  const f2 = fixture(undefined, async url => {
    const href = String(url);
    fallbackUrls.push(href);
    if (href.includes('api.github.com/')) return new Response(JSON.stringify({ tag_name: '1.5.4' }));
    if (href.endsWith('/latest.yml')) return new Response(require('js-yaml').dump(info));
    if (href.startsWith('https://gh-proxy.com/')) return new Response(JSON.stringify({ ...hotfixIndex, version: '9.9.9' }));
    return new Response(JSON.stringify(hotfixIndex));
  });
  f2.client.currentVersion = { version: '1.5.4' };
  f2.client.currentBuild = 1;
  const found2 = await f2.provider.getLatestVersion();
  assert.equal(found2.build, 2);
  assert.deepEqual(fallbackUrls.slice(-2), [
    'https://gh-proxy.com/https://github.com/werrtiiii/screensh/releases/download/1.5.4/ScreenSh-1.5.4-hotfix.json',
    'https://github.com/werrtiiii/screensh/releases/download/1.5.4/ScreenSh-1.5.4-hotfix.json',
  ]);

  // 3. Cancellation on proxy hotfix.json never falls back to direct GitHub
  const cancelUrls = [];
  const f3 = fixture(undefined, async url => {
    const href = String(url);
    cancelUrls.push(href);
    if (href.includes('api.github.com/')) return new Response(JSON.stringify({ tag_name: '1.5.4' }));
    if (href.endsWith('/latest.yml')) return new Response(require('js-yaml').dump(info));
    throw new CancellationError();
  });
  f3.client.currentVersion = { version: '1.5.4' };
  f3.client.currentBuild = 1;
  await assert.rejects(f3.provider.getLatestVersion(), CancellationError);
  assert.equal(cancelUrls.length, 3);
});
