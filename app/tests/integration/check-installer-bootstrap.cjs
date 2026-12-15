// Exercise the bootstrap with both NSIS shell contexts, without installing ScreenSh.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const app=path.resolve(__dirname,'../..'),base=path.join(app,'.runtime-probe','bootstrap-context-'+crypto.randomUUID());fs.mkdirSync(base,{recursive:true});
const macro=path.join(app,'build/installer-data.nsh');let compiler;
async function run(context){
 const root=path.join(base,context+" 安装 ' &"),setup=path.join(base,context+'.exe'),source=path.join(base,context+'.nsi');fs.mkdirSync(path.join(root,'data'),{recursive:true});fs.writeFileSync(path.join(root,'data/profile'),'keep-profile');fs.writeFileSync(path.join(root,'data/chat'),'keep-chat');
 fs.writeFileSync(source,'\ufeff'+`Unicode true
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!define BUILD_RESOURCES_DIR "${path.join(app,'build')}"
!include "${macro}"
Name "ScreenSh bootstrap context fixture"
OutFile "${setup}"
RequestExecutionLevel user
SilentInstall silent
Function .onInit
 SetShellVarContext ${context}
 !insertmacro preInit
 # Model electron-builder's single-instance guard between the two hooks.
 System::Call 'kernel32::CreateMutexW(p 0, i 1, w "${crypto.randomUUID()}")p.r0?e'
 Pop $1
 \${If} $1 == 183
   SetErrorLevel 9
   Quit
 \${EndIf}
 # As in initMultiUser, resolve a default only after the mutex.
 \${If} $INSTDIR == ""
   StrCpy $INSTDIR "${root}"
 \${EndIf}
 !insertmacro customInit
FunctionEnd
Section
 FileOpen $0 "$INSTDIR\\data\\bootstrap-stage.txt" w
 FileWriteUTF16LE $0 "$EXEDIR"
 FileClose $0
 IfFileExists "$INSTDIR\\data\\fail" 0 +3
   SetErrorLevel 2
   Quit
SectionEnd
`);
 cp.execFileSync(compiler.path,['/V2',source],{windowsHide:true,env:{...process.env,...compiler.env},stdio:'pipe'});
 const options={windowsHide:true,windowsVerbatimArguments:true,timeout:6000,env:{...process.env,Path:'',PATH:'',ComSpec:path.join(base,'missing-shell.exe'),PSHOME:path.join(base,'missing-interpreter')}};
 const args=context==='current'?['/S','/D='+root]:['/S'];
 cp.execFileSync(setup,args,options);
 const receipt=path.join(root,'data/bootstrap-stage.txt');
 const stage=fs.readFileSync(receipt,'utf16le').replace(/^\uFEFF/,'');assert.equal(path.dirname(stage).toLowerCase(),path.join(process.env.LOCALAPPDATA,'Temp').toLowerCase());assert.match(path.basename(stage),/^ScreenSh-bootstrap-\d+\.tmp$/);
 assert.equal(fs.existsSync(path.join(stage,'native-error.log')),false);assert.equal(fs.readFileSync(path.join(root,'data/profile'),'utf8'),'keep-profile');assert.equal(fs.readFileSync(path.join(root,'data/chat'),'utf8'),'keep-chat');
 const result=JSON.parse(fs.readFileSync(path.join(stage,'bootstrap-result.json'),'utf8'));
 assert.equal(result.exitCode,0);
 assert.equal(result.root,context==='current'?root:'');
 fs.writeFileSync(path.join(root,'data/fail'),'');
 const failed=cp.spawnSync(setup,args,options);
 assert.ifError(failed.error);
 assert.equal(failed.status,2,'outer /S must return the staged installer failure');
 console.log('INSTALLER_BOOTSTRAP_CONTEXT_OK '+context);
}
(async()=>{compiler=await require('app-builder-lib/out/toolsets/windows').getMakeNsisPath();await run('current');await run('all');console.log('FIXTURE '+base);})().catch(error=>{console.error(error.stack);process.exitCode=1;});
