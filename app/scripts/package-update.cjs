const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{execFileSync}=require('node:child_process');
const {updateKey}=require('../main/update-identity.cjs');
async function hash(file,algorithm,encoding){const digest=crypto.createHash(algorithm);for await(const chunk of fs.createReadStream(file))digest.update(chunk);return digest.digest(encoding);}
async function emitUpdateVariant({source,dist,targetVersion,files}){
  const manifest={schemaVersion:1,version:targetVersion,files},job=path.join(dist,`portable-build-${targetVersion}.json`);
  const filename=`ScreenSh-${targetVersion}-Update.zip`,archive=path.join(dist,filename),stage=archive+'.new';
  fs.writeFileSync(job,JSON.stringify({source,archive:stage,manifest}));
  try{
    const powershell=path.join(process.env.SystemRoot||'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
    execFileSync(powershell,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'package-update.ps1'),'-JobFile',job],{stdio:'inherit',windowsHide:true});
    fs.renameSync(stage,archive);
  }finally{fs.unlinkSync(job);}
  const portable={url:filename,size:fs.statSync(archive).size,sha512:await hash(archive,'sha512','base64')};
  const incremental=await require('./package-blocks.cjs').packageBlocks({source,dist,version:targetVersion,files});
  return {portable,incremental};
}
async function packageUpdate({source,dist,version:baseVersion,build=1,setupOnly=process.env.SCREENSH_SETUP_ONLY==='true',emitLegacyHotfix=process.env.SCREENSH_EMIT_LEGACY_HOTFIX==='true'||process.env.SCREENSH_EMIT_LEGACY_HOTFIX==='1'}){
  const version=updateKey({version:baseVersion,build});
  if(setupOnly){
    if(build!==1)throw Error('Setup-only releases require build 1');
    const info=require('js-yaml').load(fs.readFileSync(path.join(dist,'latest.yml'),'utf8'));
    if(info.version!==version||info.portable||info.incremental||info.screenshBuild)throw Error('Expected a fresh NSIS manifest');
    return null;
  }
  if(build>1){
    const packed=JSON.parse(require('@electron/asar').extractFile(path.join(source,'resources/app.asar'),'package.json').toString('utf8'));
    if(packed.version!==baseVersion||packed.screenshBuild!==build)throw Error('Packaged application build does not match the hotfix');
  }
  const files=[];
  async function visit(directory){
    for(const entry of fs.readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      const full=path.join(directory,entry.name),relative=path.relative(source,full).split(path.sep).join('/');
      if(entry.isSymbolicLink()||/^data(?:\/|$)/i.test(relative)||/^uninstall/i.test(relative))throw Error('Protected or linked file in update payload: '+relative);
      if(entry.isDirectory())await visit(full);
      else if(entry.isFile())files.push({path:relative,size:fs.statSync(full).size,sha256:await hash(full,'sha256','hex')});
      else throw Error('Unsupported update entry');
    }
  }
  await visit(source);
  if(!files.some(file=>file.path==='ScreenSh.exe')||!files.some(file=>file.path==='resources/app.asar'))throw Error('Incomplete Windows application');
  fs.mkdirSync(dist,{recursive:true});
  const baseArtifacts=await emitUpdateVariant({source,dist,targetVersion:baseVersion,files});
  const yaml=require('js-yaml'),latest=path.join(dist,'latest.yml'),info=yaml.load(fs.readFileSync(latest,'utf8'));
  if(info.version!==baseVersion)throw Error('Setup and portable versions differ');
  // Keep files/path/sha512 unchanged for already installed NSIS-only clients.
  info.portable=baseArtifacts.portable;
  info.incremental=baseArtifacts.incremental;
  if(build>1)info.screenshBuild=build;
  else delete info.screenshBuild;
  fs.writeFileSync(latest,yaml.dump(info,{lineWidth:-1}));
  if(build>1&&emitLegacyHotfix){
    const legacyArtifacts=await emitUpdateVariant({source,dist,targetVersion:version,files});
    const index=path.join(dist,`ScreenSh-${baseVersion}-hotfix.json`);
    fs.writeFileSync(index,JSON.stringify({schemaVersion:1,version:baseVersion,build,portable:legacyArtifacts.portable,incremental:legacyArtifacts.incremental},null,2));
  }
  return baseArtifacts.portable;
}
if(require.main===module){const root=path.resolve(__dirname,'..'),{version,screenshBuild}=require('../package.json');packageUpdate({source:path.join(root,'dist/win-unpacked'),dist:path.join(root,'dist'),version,build:screenshBuild}).then(artifact=>console.log(artifact?'PORTABLE_UPDATE_PACKAGED '+artifact.url:'SETUP_ONLY')).catch(error=>{console.error(error);process.exitCode=1;});}
module.exports={packageUpdate};
