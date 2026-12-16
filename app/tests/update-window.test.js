const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {createUpdateWindow}=require('../main/update-window.cjs');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  const handlers=new Map(),windows=[],installs=[],errors=[];let finishes=[],cancelCalls=0,cancelDrain=Promise.resolve();
  class Window extends EventEmitter{
    constructor(){super();this.webContents=new EventEmitter();this.webContents.send=()=>{};windows.push(this);}
    isDestroyed(){return this.destroyed===true;}show(){}destroy(){this.destroyed=true;this.emit('closed');}loadFile(){return Promise.resolve();}
  }
  const updates={get:()=>({}),prepareUpdate:()=>new Promise(resolve=>finishes.push(resolve)),cancel:()=>{cancelCalls++;return cancelDrain;},reportFailure:error=>errors.push(error)};
  const controller=createUpdateWindow({BrowserWindow:Window,ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},updates,enter(){},quit(){},install:async window=>installs.push(window)});
  return {controller,updates,windows,handlers,finishes,installs,errors,get cancelCalls(){return cancelCalls;},setDrain(value){cancelDrain=value;}};
}
test('startup waits for confirmation before checking, including native retry',async()=>{
  for(const retry of [false,true]){
    const f=fixture();let finish,request;
    f.updates.confirmStartup=()=>new Promise(resolve=>{finish=resolve;});
    f.updates.prepareUpdate=async options=>{request=options;return {enter:true};};
    f.controller.open(false,retry);f.windows[0].webContents.emit('did-finish-load');await tick();
    assert.equal(request,undefined);finish();await tick();
    assert.deepEqual(request,{automatic:!retry,retry});
  }
});
test('closing a manual updater cancels and never installs or reports a late failure',async()=>{
  const f=fixture();f.controller.open(true);f.windows[0].webContents.emit('did-finish-load');await tick();
  assert.equal(f.handlers.get('updater-close')({sender:f.windows[0].webContents}),true);assert.equal(f.cancelCalls,1);
  f.finishes[0]({install:true});await tick();assert.equal(f.installs.length,0);assert.equal(f.errors.length,0);
});
test('a reopened window waits for cancellation drain and ignores the old completion',async()=>{
  const f=fixture();let drain;f.setDrain(new Promise(resolve=>{drain=resolve;}));
  f.controller.open(true);f.windows[0].webContents.emit('did-finish-load');await tick();f.handlers.get('updater-close')({sender:f.windows[0].webContents});
  f.controller.open(true);f.windows[1].webContents.emit('did-finish-load');await tick();assert.equal(f.finishes.length,1);
  f.finishes[0]({install:true});drain();await tick();assert.equal(f.installs.length,0);assert.equal(f.finishes.length,2);
  f.finishes[1]({install:true});await tick();assert.deepEqual(f.installs,[f.windows[1]]);
});
test('once installer handoff begins, closing is blocked until it finishes',async()=>{
  let finishInstall,quitting=false;
  // The exposed install promise lasts across a real independent-window handoff.
  const handlers=new Map(),windows=[];class Window extends EventEmitter{constructor(){super();this.webContents=new EventEmitter();this.webContents.send=()=>{};windows.push(this);}show(){}isDestroyed(){return false;}loadFile(){return Promise.resolve();}}
  const controller=createUpdateWindow({BrowserWindow:Window,ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},updates:{get:()=>({}),prepareUpdate:async()=>({install:true}),cancel:()=>assert.fail('handoff must not be cancelled'),reportFailure:()=>assert.fail('handoff failed')},enter(){},quit(){},canQuit:()=>quitting,install:()=>new Promise(resolve=>{finishInstall=resolve;})});
  controller.open(true);windows[0].webContents.emit('did-finish-load');await tick();assert.equal(handlers.get('updater-close')({sender:windows[0].webContents}),false);
  let blocked=false;windows[0].emit('close',{preventDefault:()=>{blocked=true;}});assert.equal(blocked,true);
  quitting=true;blocked=false;windows[0].emit('close',{preventDefault:()=>{blocked=true;}});assert.equal(blocked,false,'installer handoff must permit the parent application to quit');
  finishInstall();await tick();
});
test('entering the app during download cancels the update and never installs',async()=>{
  const handlers=new Map(),windows=[],installs=[];let finishes=[],cancelCalls=0,entered=0;
  class Window extends EventEmitter{
    constructor(){super();this.webContents=new EventEmitter();this.webContents.send=()=>{};windows.push(this);}
    isDestroyed(){return this.destroyed===true;}show(){}destroy(){this.destroyed=true;this.emit('closed');}loadFile(){return Promise.resolve();}
  }
  const controller=createUpdateWindow({BrowserWindow:Window,ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},updates:{get:()=>({}),prepareUpdate:()=>new Promise(resolve=>finishes.push(resolve)),cancel:()=>{cancelCalls++;return Promise.resolve();},reportFailure(){}},enter(){entered++;},quit(){},install:async window=>installs.push(window)});
  controller.open(false);windows[0].webContents.emit('did-finish-load');await tick();
  handlers.get('updater-enter')({sender:windows[0].webContents});
  assert.equal(cancelCalls,1);assert.equal(entered,1);assert.equal(windows[0].destroyed,true);
  finishes[0]({install:true});await tick();assert.equal(installs.length,0);
});
test('entering the app is rejected once installer handoff has begun',async()=>{
  let finishInstall,entered=0;
  const handlers=new Map(),windows=[];
  class Window extends EventEmitter{constructor(){super();this.webContents=new EventEmitter();this.webContents.send=()=>{};windows.push(this);}show(){}isDestroyed(){return false;}destroy(){this.destroyed=true;}loadFile(){return Promise.resolve();}}
  const controller=createUpdateWindow({BrowserWindow:Window,ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},updates:{get:()=>({}),prepareUpdate:async()=>({install:true}),cancel:()=>assert.fail('handoff must not be cancelled'),reportFailure:()=>assert.fail('handoff failed')},enter(){entered++;},quit(){},install:()=>new Promise(resolve=>{finishInstall=resolve;})});
  controller.open(false);windows[0].webContents.emit('did-finish-load');await tick();
  assert.throws(()=>handlers.get('updater-enter')({sender:windows[0].webContents}),/正在安装更新/);
  assert.equal(entered,0);
  finishInstall();await tick();
});
