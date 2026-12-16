const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {confirmPortableStartup}=require('../../main/portable-confirm.cjs');
const {cleanupTransactions}=require('../../main/update-cleanup.cjs');
const app=path.resolve(__dirname,'../..'),probe=path.join(app,'.runtime-probe');
fs.mkdirSync(probe,{recursive:true});
const base=fs.mkdtempSync(path.join(fs.realpathSync.native(probe),'setup-hotfix-'));
const root=path.join(base,'installed path'),key='Software\\ScreenShHotfixTest\\'+crypto.randomUUID();
const setup=path.join(base,'fixture.exe'),source=path.join(base,'fixture.nsi');
const transactions=path.join(root,'data/updates/transactions'),legacy=path.join(transactions,crypto.randomUUID());
const options={windowsHide:true,timeout:7000,encoding:'utf8'};
const reg=path.join(process.env.SystemRoot,'System32/reg.exe');
const journal=dir=>JSON.parse(fs.readFileSync(path.join(dir,'journal.json'),'utf8'));
async function run(crossVersion){
  const previous=crossVersion?'1.5.11':'9.0.0',version=crossVersion?'1.5.16':'9.0.0',build=crossVersion?1:3;
  const target=crossVersion?version:'9.0.0-b3';
  const args=crossVersion?['/S','--updated','--screensh-staged','/D='+root]:['/S'];
  const launchOptions={...options,windowsVerbatimArguments:crossVersion};
  const compiler=await require('app-builder-lib/out/toolsets/windows').getMakeNsisPath();
  fs.mkdirSync(path.join(legacy,'backup/0'),{recursive:true});
  const exe=path.join(root,'ScreenSh.exe'),cs=path.join(base,'fixture.cs');
  function compile(file,baseVersion){
    fs.writeFileSync(cs,`[assembly:System.Reflection.AssemblyProduct("ScreenSh")][assembly:System.Reflection.AssemblyVersion("${baseVersion}.0")]public class Fixture{public static void Main(){}}`);
    cp.execFileSync(path.join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),['/nologo','/target:winexe','/out:'+file,cs],options);
  }
  compile(exe,previous);
  const fresh=path.join(base,'fresh.exe');
  compile(fresh,version);
  fs.copyFileSync(exe,path.join(legacy,'backup/0/ScreenSh.exe'));
  fs.writeFileSync(path.join(base,'package.json'),JSON.stringify({screenshBuild:build,version},null,2));
  // Exercise both registered hotfix discovery and the old staged /D handoff.
  fs.writeFileSync(source,'\ufeff'+`Unicode true
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!define PROJECT_DIR "${base}"
!define BUILD_RESOURCES_DIR "${path.join(app,'build')}"
!define INSTALL_REGISTRY_KEY "${key}"
!define UNINSTALL_REGISTRY_KEY "${key}\\Uninstall"
!define UNINSTALLER_OUT_FILE "${exe}"
!define VERSION "${version}"
!include "${path.join(app,'build/installer-data.nsh')}"
Name "Isolated hotfix"
OutFile "${setup}"
RequestExecutionLevel user
SilentInstall silent
Function .onInit
 !insertmacro preInit
 SetRegView 64
 ${crossVersion?'':`ReadRegStr $INSTDIR HKCU "${key}" InstallLocation`}
 StrCmp $INSTDIR "${root}" +3
   SetErrorLevel 8
   Quit
 !insertmacro customInit
FunctionEnd
Section
 !insertmacro customCheckAppRunning
 FileOpen $1 "$INSTDIR\\build" w
 FileWrite $1 "${build}"
 FileClose $1
 SetOutPath "$INSTDIR"
 File /oname=ScreenSh.exe "${fresh}"
 !insertmacro customInstall
SectionEnd
`);
  cp.execFileSync(compiler.path,['/V2',source],{...options,env:{...process.env,...compiler.env}});
  try{
    cp.execFileSync(reg,['add','HKCU\\'+key,'/v','InstallLocation','/d',root,'/reg:64','/f'],options);
    const prior={kind:'setup',version:previous,root,phase:'rolling-back'};
    const writePrior=()=>fs.writeFileSync(path.join(legacy,'journal.json'),JSON.stringify(prior));
    writePrior();
    const blocked=cp.spawnSync(setup,args,launchOptions);
    assert.ifError(blocked.error);assert.equal(blocked.status,2);
    assert.match(fs.readFileSync(path.join(root,'data/logs/installer-check.log'),'utf16le'),/prepare-setup: code=1; detail=An earlier update/);
    assert.ok(!fs.existsSync(path.join(root,'build')));
    prior.phase='awaiting-startup';writePrior();
    const exact=path.join(transactions,crypto.randomUUID());
    if(crossVersion){
      const packed=path.join(base,'packed');
      fs.mkdirSync(packed);fs.mkdirSync(path.join(root,'resources'));
      fs.writeFileSync(path.join(packed,'package.json'),JSON.stringify({version:previous,screenshBuild:2}));
      cp.execFileSync(process.execPath,['-e',"require('@electron/asar').createPackage(process.argv[1],process.argv[2])",packed,path.join(root,'resources/app.asar')],{...options,cwd:app});
      for(const invalid of [{kind:'portable'},{version:'1.5.10'},{root:base},{build:1},{build:null},{version:previous+'-b3',build:3}]){
        fs.writeFileSync(path.join(legacy,'journal.json'),JSON.stringify({...prior,...invalid}));
        const result=cp.spawnSync(setup,args,launchOptions);
        assert.ifError(result.error);assert.equal(result.status,2,JSON.stringify(invalid));
      }
      writePrior();
      const fd=fs.openSync(path.join(legacy,'setup.lock'),'w');
      try{assert.equal(cp.spawnSync(setup,args,launchOptions).status,2);}finally{fs.closeSync(fd);}
      assert.ok(!fs.existsSync(path.join(root,'build')));
      fs.mkdirSync(exact);
      fs.writeFileSync(path.join(exact,'journal.json'),JSON.stringify({...prior,version:previous+'-b2',build:2}));
    }
    cp.execFileSync(setup,args,launchOptions);
    assert.equal(fs.readFileSync(path.join(root,'build'),'utf8'),String(build));
    if(crossVersion)assert.equal(journal(exact).phase,'confirmed');
    const tx=fs.readdirSync(transactions).map(id=>path.join(transactions,id)).find(dir=>dir!==legacy&&dir!==exact);
    const deadline=Date.now()+3000;
    while(journal(tx).phase!=='awaiting-startup'){
      if(Date.now()>deadline)throw Error('Setup guard did not accept the base executable version');
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.equal(journal(tx).version,target);
    confirmPortableStartup(root,'9.0.0-b2');
    for(const dir of [legacy,tx]){
      assert.equal(journal(dir).phase,'awaiting-startup');
      assert.ok(fs.existsSync(path.join(dir,'backup/0/ScreenSh.exe')));
    }
    await cleanupTransactions(root,target,confirmPortableStartup(root,target));
    for(const dir of [legacy,tx]){
      assert.equal(journal(dir).phase,'confirmed');
      assert.ok(!fs.existsSync(path.join(dir,'backup')));
    }
    console.log(crossVersion?'SILENT_STAGED_LEGACY_UPGRADE_OK':'SILENT_REGISTERED_HOTFIX_WITHOUT_D_OK');
  }finally{cp.spawnSync(reg,['delete','HKCU\\'+key,'/reg:64','/f'],options);}
}
run(process.argv.includes('--cross-version')).catch(error=>{console.error(error);process.exitCode=1;});
