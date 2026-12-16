let fs;try{fs=require('original-fs');}catch{fs=require('node:fs');}
const path = require('node:path');
const {noLinks}=require('./update-blocks.cjs');
function confirmSetup(transaction,journal){
  const file=path.join(transaction,'journal.json');
  noLinks(file);noLinks(file+'.tmp');
  fs.writeFileSync(file+'.tmp',JSON.stringify({...journal,phase:'confirmed'}),{mode:0o600});fs.renameSync(file+'.tmp',file);
}
function settleSetup(transaction,root,version,build){
  const lock=path.join(transaction,'setup.lock'),file=path.join(transaction,'journal.json');
  let fd;
  try{
    noLinks(file);noLinks(lock);
    // Windows refuses this open while the guard holds FileShare.None.
    fd=fs.openSync(lock,'a');
    const journal=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    if(!sameRoot(journal,root)||journal.kind!=='setup'||journal.version!==version||journal.build!==build)return false;
    if(journal.phase==='confirmed')return true;
    if(journal.phase!=='awaiting-startup')return false;
    confirmSetup(transaction,journal);
    return true;
  }catch(error){
    if(!['ENOENT','EBUSY','EPERM','EACCES'].includes(error.code))throw error;
    return false;
  }finally{if(fd!==undefined)fs.closeSync(fd);}
}
function sameRoot(journal,root){
  return typeof journal.root==='string'&&path.resolve(journal.root).toLowerCase()===path.resolve(root).toLowerCase();
}
function confirmPortableStartup(root, version) {
  const identity=require('./update-identity.cjs').parseUpdateKey(version);
  if (!identity) throw Error('无效的启动确认版本');
  const directory = path.join(root, 'data/updates/transactions');
  const confirming=[];
  const replaced=new Map();
  noLinks(directory);
  if (!fs.existsSync(directory)) return confirming;
  for (const entry of fs.readdirSync(directory, {withFileTypes:true})) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
    const transaction = path.join(directory, entry.name);
    let journal;
    try { journal = JSON.parse(fs.readFileSync(path.join(transaction, 'journal.json'), 'utf8').replace(/^\uFEFF/,'')); } catch { continue; }
    if (!sameRoot(journal,root)) continue;
    if(journal.kind==='setup'&&journal.build!==undefined&&journal.build!==identity.build)continue;
    if (['applied','awaiting-startup','confirmed'].includes(journal.phase) && journal.version === version) {
      if(journal.kind==='setup'&&journal.phase==='applied'){
        fs.writeFileSync(path.join(transaction,'confirmed'),version,{mode:0o600});
        // Close the handoff race if the guard settled after our first read.
        try{journal=JSON.parse(fs.readFileSync(path.join(transaction,'journal.json'),'utf8'));}catch{confirming.push(entry.name);continue;}
        if(!['awaiting-startup','confirmed'].includes(journal.phase)){confirming.push(entry.name);continue;}
      }
      if(journal.kind==='setup'){
        if(journal.phase==='awaiting-startup'&&!settleSetup(transaction,root,version,journal.build))continue;
      }else if(journal.phase!=='confirmed'){
        fs.writeFileSync(path.join(transaction, 'confirmed'), version, {mode:0o600});confirming.push(entry.name);
        continue;
      }
      // Earlier hotfix installers only linked same-version setups.
      const previous=journal.legacyVersion??(journal.kind==='setup'&&identity.build>1?identity.version:null);
      if(typeof previous==='string'&&/^\d+\.\d+\.\d+$/.test(previous)&&Array.isArray(journal.legacySetups))
        for(const id of journal.legacySetups)replaced.set(id,previous);
    }
  }
  // Retire a legacy build-less receipt only after its replacement has
  // successfully started and the installer can no longer roll back.
  for(const [id,previous] of replaced){
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))continue;
    settleSetup(path.join(directory,id),root,previous,undefined);
  }
  return confirming;
}
// The old updater writes the inventory only after accepting the new app's
// startup confirmation. Never publish a pending or rolled-back version.
async function syncInstalledVersion(root, installed, confirming, run = require('node:util').promisify(require('node:child_process').execFile)) {
  const inventory = path.join(root, 'data/updates/installed-files.json');
  const {version} = require('./update-identity.cjs').parseUpdateKey(installed);
  for (let attempt = 0; ; attempt++) {
    require('./update-blocks.cjs').noLinks(inventory);
    const raw = await fs.promises.readFile(inventory, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (raw && JSON.parse(raw.replace(/^\uFEFF/, '')).version === installed) break;
    if (!confirming.length || attempt >= 20) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await run(require('./windows-helper.cjs').windowsHelper(), ['sync-installed-version', version], {windowsHide:true, timeout:5000});
}
module.exports = {confirmPortableStartup, syncInstalledVersion};
