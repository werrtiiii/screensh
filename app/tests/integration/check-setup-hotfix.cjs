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
(async()=>{
  const compiler=await require('app-builder-lib/out/toolsets/windows').getMakeNsisPath();
  fs.mkdirSync(path.join(legacy,'backup/0'),{recursive:true});
  const exe=path.join(root,'ScreenSh.exe'),cs=path.join(base,'fixture.cs');
  fs.writeFileSync(cs,'[assembly:System.Reflection.AssemblyProduct("ScreenSh")][assembly:System.Reflection.AssemblyVersion("9.0.0.0")]public class Fixture{public static void Main(){}}');
  cp.execFileSync(path.join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),['/nologo','/target:winexe','/out:'+exe,cs],options);
  fs.copyFileSync(exe,path.join(legacy,'backup/0/ScreenSh.exe'));
  fs.writeFileSync(path.join(base,'package.json'),JSON.stringify({screenshBuild:3,version:'9.0.0'},null,2));
  // Only this disposable HKCU key supplies the installed directory. The
  // launcher sees no /D, and the staged copy resolves it after preInit.
  fs.writeFileSync(source,'\ufeff'+`Unicode true
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!define PROJECT_DIR "${base}"
!define BUILD_RESOURCES_DIR "${path.join(app,'build')}"
!define INSTALL_REGISTRY_KEY "${key}"
!define UNINSTALL_REGISTRY_KEY "${key}\\Uninstall"
!define UNINSTALLER_OUT_FILE "${exe}"
!define VERSION "9.0.0"
!include "${path.join(app,'build/installer-data.nsh')}"
Name "Isolated hotfix"
OutFile "${setup}"
RequestExecutionLevel user
SilentInstall silent
Function .onInit
 !insertmacro preInit
 SetRegView 64
 ReadRegStr $INSTDIR HKCU "${key}" InstallLocation
 StrCmp $INSTDIR "${root}" +3
   SetErrorLevel 8
   Quit
 !insertmacro customInit
FunctionEnd
Section
 !insertmacro customCheckAppRunning
 FileOpen $1 "$INSTDIR\\build" w
 FileWrite $1 "3"
 FileClose $1
 !insertmacro customInstall
SectionEnd
`);
  cp.execFileSync(compiler.path,['/V2',source],{...options,env:{...process.env,...compiler.env}});
  try{
    cp.execFileSync(reg,['add','HKCU\\'+key,'/v','InstallLocation','/d',root,'/reg:64','/f'],options);
    const prior={kind:'setup',version:'9.0.0',root,phase:'rolling-back'};
    const writePrior=()=>fs.writeFileSync(path.join(legacy,'journal.json'),JSON.stringify(prior));
    writePrior();
    const blocked=cp.spawnSync(setup,['/S'],options);
    assert.ifError(blocked.error);assert.equal(blocked.status,2);
    assert.match(fs.readFileSync(path.join(root,'data/logs/installer-check.log'),'utf16le'),/prepare-setup: code=1; detail=An earlier update/);
    assert.ok(!fs.existsSync(path.join(root,'build')));
    prior.phase='awaiting-startup';writePrior();
    cp.execFileSync(setup,['/S'],options);
    assert.equal(fs.readFileSync(path.join(root,'build'),'utf8'),'3');
    const tx=fs.readdirSync(transactions).map(id=>path.join(transactions,id)).find(dir=>dir!==legacy);
    const deadline=Date.now()+3000;
    while(journal(tx).phase!=='awaiting-startup'){
      if(Date.now()>deadline)throw Error('Setup guard did not accept the base executable version');
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.equal(journal(tx).version,'9.0.0-b3');
    confirmPortableStartup(root,'9.0.0-b2');
    for(const dir of [legacy,tx]){
      assert.equal(journal(dir).phase,'awaiting-startup');
      assert.ok(fs.existsSync(path.join(dir,'backup/0/ScreenSh.exe')));
    }
    await cleanupTransactions(root,'9.0.0-b3',confirmPortableStartup(root,'9.0.0-b3'));
    for(const dir of [legacy,tx]){
      assert.equal(journal(dir).phase,'confirmed');
      assert.ok(!fs.existsSync(path.join(dir,'backup')));
    }
    console.log('SILENT_REGISTERED_HOTFIX_WITHOUT_D_OK');
  }finally{cp.spawnSync(reg,['delete','HKCU\\'+key,'/reg:64','/f'],options);}
})().catch(error=>{console.error(error);process.exitCode=1;});
