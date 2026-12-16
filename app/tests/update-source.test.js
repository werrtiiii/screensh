const {test}=require('node:test'),assert=require('node:assert/strict');
const {CancellationError}=require('builder-util-runtime');
const {createUpdateSource}=require('../main/update-source.cjs');
const info={version:'1.5.4',tag:'1.5.4',files:[{url:'ScreenSh-1.5.4-Setup.exe',size:2000,sha512:'A'.repeat(86)+'=='}]};
function fixture(settings={enabled:true,source:'https://gh-proxy.com'},fetchFile){
  const source=createUpdateSource({repository:'werrtiiii/screensh'},fetchFile,{getAcceleration:()=>settings,keys:[pair.publicKey]});let provider;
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


const crypto=require('node:crypto');
const pair=crypto.generateKeyPairSync('ed25519'),other=crypto.generateKeyPairSync('ed25519');
const {manifestMessage}=require('../main/update-signature.cjs');
const index={schemaVersion:1,version:info.version,build:2,
  portable:{...info.files[0],url:'ScreenSh-1.5.4-b2-Update.zip'},
  incremental:{...info.files[0],url:'ScreenSh-1.5.4-b2-Update.json'}};

function metadata({proxy=false,hotfix=false,fault,proxyFault=fault,stable=info,build=1,tag=info.version}={}){
  const urls=[];
  const f=fixture({enabled:proxy,source:'https://gh-proxy.com'},async url=>{
    const href=String(url),viaProxy=href.startsWith('https://gh-proxy.com/');
    urls.push(href);
    const name=url.pathname.split('/').pop().replace(/\.sig$/,'');
    const isIndex=name.endsWith('.json');
    if(isIndex===hotfix){
      if(fault==='cancel')throw new CancellationError();
      if(fault==='offline'||fault==='proxy offline'&&viaProxy)throw Error(viaProxy?'proxy offline':'direct offline');
    }
    if(name==='latest')return new Response(JSON.stringify({tag_name:tag}));
    const issue=isIndex===hotfix?(viaProxy?proxyFault:fault):null;
    const value=isIndex?index:stable;
    const bytes=Buffer.from(JSON.stringify(issue==='wrong version'?{...value,version:'9.0.0'}:value));
    if(!href.endsWith('.sig'))return new Response(issue==='tampered'?Buffer.concat([bytes,Buffer.from(' ')]):bytes);
    if(issue==='missing')return new Response('',{status:404});
    const message=manifestMessage(issue==='replay'?'1.5.3':info.version,name,bytes);
    return new Response(crypto.sign(null,message,issue==='wrong key'?other.privateKey:pair.privateKey));
  });
  if(hotfix){f.client.currentVersion={version:info.version};f.client.currentBuild=build;}
  return {...f,urls};
}
for(const proxy of [true,false])for(const hotfix of [true,false]){
  const label=(proxy?'proxy':'GitHub')+' '+(hotfix?'hotfix':'latest.yml');
  test(label+' verifies exact bytes on the same route',async()=>{
    const f=metadata({proxy,hotfix,tag:'v1.5.4'});
    const result=await f.provider.getLatestVersion();
    assert.equal(f.client.allowDowngrade,false);
    assert.equal(f.client.disableDifferentialDownload,true);
    assert.equal(result.version,info.version);
    assert.equal(result.build??1,hotfix?2:1);
    assert.equal(f.urls.length,hotfix?5:3);
    assert.ok(f.urls.every(url=>url.startsWith('https://gh-proxy.com/')===proxy));
    for(let i=1;i<f.urls.length;i+=2)assert.equal(f.urls[i+1],f.urls[i]+'.sig');
    if(hotfix)for(const artifact of [result.portable,result.incremental])
      assert.equal(f.provider.resolveFiles({...result,files:[artifact]})[0].url.href,'https://github.com/werrtiiii/screensh/releases/download/v1.5.4/'+artifact.url);
  });
  for(const fault of ['tampered','missing','wrong key','replay','wrong version']){
    test(label+' rejects '+fault,async()=>{
      const f=metadata({proxy,hotfix,fault});
      await assert.rejects(f.provider.getLatestVersion(),{code:'ERR_UPDATE_SIGNATURE'});
    });
  }
  test(label+' stops on cancellation',async()=>{
    const f=metadata({proxy,hotfix,fault:'cancel'});
    await assert.rejects(f.provider.getLatestVersion(),CancellationError);
    assert.equal(f.urls.length,hotfix?4:1);
  });
}
for(const hotfix of [true,false])test('offline proxy retries verified GitHub metadata, hotfix='+hotfix,async()=>{
  const f=metadata({proxy:true,hotfix,fault:'proxy offline'});
  assert.equal((await f.provider.getLatestVersion()).build??1,hotfix?2:1);
  assert.ok(f.urls.at(-1).startsWith('https://github.com/'));
});
test('both routes offline reports direct error',async()=>{
  const f=metadata({proxy:true,fault:'offline'});
  await assert.rejects(f.provider.getLatestVersion(),/direct offline/);
  assert.equal(f.urls.length,2);
});
test('same or older hotfix cannot promote an installed build',async()=>{
  const f=metadata({hotfix:true,build:3});
  assert.deepEqual(await f.provider.getLatestVersion(),info);
});
test('screenshBuild promotes same-version update without hotfix request',async()=>{
  const f=metadata({hotfix:true,stable:{...info,screenshBuild:2}});
  assert.equal((await f.provider.getLatestVersion()).build,2);
  assert.equal(f.urls.length,3);
});
test('release signing requires a trusted key and preserves both manifests',t=>{
  const {signUpdate}=require('../scripts/sign-update.cjs');
  const fs=require('node:fs'),path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'nook-sign-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const files={'latest.yml':require('js-yaml').dump(info),'ScreenSh-1.5.4-hotfix.json':JSON.stringify(index)};
  for(const [name,data] of Object.entries(files))fs.writeFileSync(path.join(dir,name),data);
  const pem=pair.privateKey.export({type:'pkcs8',format:'pem'});
  assert.throws(()=>signUpdate(dir,info.version,''),/UPDATE_SIGNING_KEY/);
  assert.throws(()=>signUpdate(dir,info.version,pem),/not trusted/);
  signUpdate(dir,info.version,pem,[pair.publicKey]);
  for(const [name,data] of Object.entries(files)){
    const file=path.join(dir,name);
    assert.equal(fs.readFileSync(file,'utf8'),data);
    assert.ok(crypto.verify(null,manifestMessage(info.version,name,Buffer.from(data)),pair.publicKey,fs.readFileSync(file+'.sig')));
  }
});

test('signed malformed artifact descriptors cannot trigger a download',async()=>{
  for(const stable of [{...info,portable:{url:'wrong.zip'}},{...info,files:[]}]){
    const f=metadata({proxy:true,stable});
    await assert.rejects(f.provider.getLatestVersion());
    assert.ok(f.urls.at(-1).startsWith('https://github.com/'));
  }
});
test('unavailable optional hotfix leaves the verified base manifest intact',async()=>{
  const f=metadata({hotfix:true,fault:'offline'});
  assert.deepEqual(await f.provider.getLatestVersion(),info);
});

test('invalid proxy manifests or signatures retry both files directly on GitHub',async()=>{
  for(const hotfix of [false,true])for(const proxyFault of ['tampered','missing','wrong key','replay','wrong version']){
    const f=metadata({proxy:true,hotfix,proxyFault});
    const result=await f.provider.getLatestVersion();
    assert.equal(result.build??1,hotfix?2:1);
    const name=hotfix?'ScreenSh-1.5.4-hotfix.json':'latest.yml';
    const url='https://github.com/werrtiiii/screensh/releases/download/1.5.4/'+name;
    const proxyUrl='https://gh-proxy.com/'+url;
    assert.deepEqual(f.urls.filter(u=>u.includes(name)),[proxyUrl,proxyUrl+'.sig',url,url+'.sig']);
  }
});
