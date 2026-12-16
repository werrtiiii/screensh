let fs;try{fs=require('original-fs');}catch{fs=require('node:fs');}
const path=require('node:path');
const {compareUpdateKeys,parseUpdateKey}=require('./update-identity.cjs');
const {noLinks,parseManifest,digest,MAX_MANIFEST}=require('./update-blocks.cjs');
function packageVersion(name){const key=name?.match(/^(?:temp-)?ScreenSh-([\d.]+(?:-b\d+)?)-(?:Setup\.exe(?:\.blockmap)?|Update\.(?:zip|json))$/)?.[1];return parseUpdateKey(key)?key:null;}
async function unlinkOwned(file){
  noLinks(path.dirname(file));
  const stat=await fs.promises.lstat(file).catch(error=>{if(error.code!=='ENOENT')throw error;});
  if(!stat?.isFile()||stat.isSymbolicLink())return false;
  await fs.promises.unlink(file).catch(error=>{if(error.code!=='ENOENT')throw error;});return true;
}
function assertTree(directory){
  noLinks(directory);const stat=fs.lstatSync(directory,{throwIfNoEntry:false});if(!stat)return;
  if(!stat.isDirectory())throw Error('Invalid update cleanup directory');
  for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
    if(entry.isSymbolicLink())throw Error('Linked update cleanup entry');
    if(entry.isDirectory())assertTree(path.join(directory,entry.name));
    else if(!entry.isFile())throw Error('Unsupported update cleanup entry');
  }
}
async function removeTree(directory){assertTree(directory);await fs.promises.rm(directory,{recursive:true,force:true});}
async function cleanupIncrementalCache(cache,currentVersion,keepStages=new Set(),target=null){
  const directory=path.join(cache,'incremental');noLinks(directory);
  if(!fs.existsSync(directory))return;
  for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
    if(keepStages.has(entry.name))continue;
    const match=entry.name.match(/^([\d.]+(?:-b\d+)?)-([a-f0-9]{64})$/);
    if(!entry.isDirectory()||entry.isSymbolicLink()||!parseUpdateKey(match?.[1]))continue;
    // Hotfixes can reuse a stage named after their base version.
    if(target?compareUpdateKeys(match[1],parseUpdateKey(target).version)>=0:compareUpdateKeys(match[1],currentVersion)>0)continue;
    const stage=path.join(directory,entry.name),manifest=path.join(stage,'manifest.json');noLinks(manifest);
    const stat=fs.statSync(manifest,{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.size>MAX_MANIFEST)continue;
    try{const raw=fs.readFileSync(manifest);parseManifest(raw,match[1]);if(digest(raw)!==match[2])continue;}catch{continue;}
    // Hold the handle through removal so the native worker cannot acquire
    // FileShare.None between probing the stage and deleting its payload.
    const lock=path.join(stage,'in-use.lock');noLinks(lock);
    let fd;
    try{fd=fs.openSync(lock,'a');}catch{continue;}
    try{await removeTree(stage);}finally{fs.closeSync(fd);}
  }
}
async function cleanupTransactions(root,currentVersion,skip=[]){
  const directory=path.join(root,'data/updates/transactions'),report={removed:[],deferred:[]};
  noLinks(directory);if(!fs.existsSync(directory))return report;
  for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
    if(!entry.isDirectory()||entry.isSymbolicLink()||!/^[a-f0-9-]{36}$/.test(entry.name)||skip.includes(entry.name))continue;
    try{
      const transaction=path.join(directory,entry.name),file=path.join(transaction,'journal.json');noLinks(file);
      const journal=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
      if(!['confirmed','rolled-back'].includes(journal.phase)||!parseUpdateKey(journal.version)||compareUpdateKeys(journal.version,currentVersion)>0||path.resolve(journal.root).toLowerCase()!==path.resolve(root).toLowerCase())continue;
      // Never retry or discard an applying/applied transaction: it may still
      // belong to the live update worker or be needed for manual recovery.
      for(const name of ['backup','new'])await removeTree(path.join(transaction,name));
      report.removed.push(entry.name);
    }catch{report.deferred.push(entry.name);}
  }
  return report;
}
async function cleanupFallbackStages(root,currentVersion,{temp=path.join(process.env.LOCALAPPDATA||require('node:os').tmpdir(),'Temp'),now=Date.now()}={}){
  const receipts=path.join(root,'data/updates/fallback-stages');noLinks(receipts);if(!fs.existsSync(receipts))return;
  for(const entry of fs.readdirSync(receipts,{withFileTypes:true})){
    if(!entry.isFile()||!/^ScreenSh-fallback-[a-f0-9-]{36}\.json$/.test(entry.name))continue;
    try{
      const file=path.join(receipts,entry.name);noLinks(file);if(fs.statSync(file).size>8192)continue;
      const record=JSON.parse(fs.readFileSync(file,'utf8')),stage=path.resolve(record.stage);
      if(path.resolve(record.root).toLowerCase()!==path.resolve(root).toLowerCase()||path.dirname(stage).toLowerCase()!==path.resolve(temp).toLowerCase()||path.basename(stage)+'.json'!==entry.name||!/^\d+\.\d+\.\d+$/.test(record.version))continue;
      noLinks(stage);
      const cancelled=fs.existsSync(path.join(stage,'fallback.cancel'))&&Number.isFinite(record.created)&&now-record.created>180000;
      if(!cancelled&&compareUpdateKeys(record.version,currentVersion)>0)continue;
      // Keep the cancellation marker while the executable is still mapped by
      // Windows; otherwise a delayed installer could miss cancellation.
      await unlinkOwned(path.join(stage,'setup.exe'));
      await removeTree(stage);await fs.promises.unlink(file);
    }catch{/* An installer still using the directory is retried after a later healthy startup. */}
  }
}
const uuid='[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const installName=new RegExp('^install-'+uuid+'$'),updateName=new RegExp('^ScreenSh-update-'+uuid+'$');
function alive(pid){
  if(!Number.isSafeInteger(pid)||pid<=0)return true;
  try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}
}
async function cleanupUpdateTemps(root,{temp=path.join(process.env.LOCALAPPDATA||require('node:os').tmpdir(),'Temp'),now=Date.now()}={}){
  const local=path.join(root,'data/temp');
  for(const parent of [local,temp]){
    noLinks(parent);
    if(!fs.existsSync(parent))continue;
    for(const entry of await fs.promises.readdir(parent,{withFileTypes:true})){
      const job=parent===local&&installName.test(entry.name);
      const stage=parent===temp&&updateName.test(entry.name);
      const bootstrap=parent===temp&&/^ScreenSh-bootstrap-([1-9]\d{0,9})\.tmp$/.exec(entry.name);
      if(!entry.isDirectory()||entry.isSymbolicLink()||!(job||stage||bootstrap))continue;
      try{
        const dir=path.join(parent,entry.name);noLinks(dir);
        const cutoff=now-86400000;
        if(fs.statSync(dir).mtimeMs>cutoff)continue;
        const files=fs.readdirSync(dir,{withFileTypes:true});
        const allowed=job?['owner.json','job.json','ready','startup.log','portable-result.json','portable-state.json']:
          stage?['owner.json','screensh-updater.exe']:['updater.exe','bootstrap-result.json'];
        if(files.some(f=>!f.isFile()||f.isSymbolicLink()||!allowed.includes(f.name)||fs.statSync(path.join(dir,f.name)).mtimeMs>cutoff))continue;
        if(bootstrap&&alive(Number(bootstrap[1])))continue;
        if(files.length){
          const read=name=>JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
          if(bootstrap){
            if(!Number.isInteger(read('bootstrap-result.json').exitCode))continue;
          }else{
            const owner=read('owner.json');
            if(alive(owner.pid)||(job?read('job.json').root!==root:owner.stage!==dir))continue;
          }
          // Windows refuses to unlink a mapped executable. Try it first.
          if(!job)await unlinkOwned(path.join(dir,stage?'screensh-updater.exe':'updater.exe'));
          for(const f of files)if(!f.name.endsWith('.exe'))await unlinkOwned(path.join(dir,f.name));
        }
        await fs.promises.rmdir(dir);
      }catch{/* Unknown ownership or a live updater. Retry on a later startup. */}
    }
  }
}
module.exports={packageVersion,unlinkOwned,removeTree,cleanupIncrementalCache,cleanupTransactions,cleanupFallbackStages,cleanupUpdateTemps};
