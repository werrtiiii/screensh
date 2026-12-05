const $=id=>document.getElementById(id);
document.documentElement.dataset.theme=localStorage.getItem('app-theme')==='dark'?'dark':'light';
function formatBytes(bytes){
  const n=Number(bytes);
  if(!Number.isFinite(n)||n<0)return '0 B';
  if(n<1024)return `${Math.round(n)} B`;
  if(n<1024*1024)return `${Math.round(n/1024)} KB`;
  if(n<1024*1024*1024)return `${(n/(1024*1024)).toFixed(1)} MB`;
  return `${(n/(1024*1024*1024)).toFixed(2)} GB`;
}
function render(state){
  const titles={idle:'准备更新',checking:'正在检查更新',available:'发现更新',downloading:'正在下载',ready:'下载完成',installing:'正在安装',current:'已是最新版本',error:'更新未完成'};
  $('title').textContent=titles[state.status]||'正在更新';
  $('version').textContent=state.currentVersion?`当前版本 ${state.currentVersion}`:'';
  $('detail').textContent=state.status==='error'?(state.message||'请重试') : state.status==='available'?(state.version||'') : '';
  const downloading=state.status==='downloading',percent=Math.max(0,Math.min(100,state.percent||0));
  if(downloading)$('progress').value=percent;else $('progress').removeAttribute('value');
  if(downloading){
    const pct=`${Math.round(percent)}%`;
    const sizeText=state.total>0?`${formatBytes(state.transferred||0)} / ${formatBytes(state.total)}`:(state.transferred>0?formatBytes(state.transferred):'');
    $('amountProgress').textContent=sizeText?`${pct} · ${sizeText}`:pct;
    $('amountSpeed').textContent=state.bytesPerSecond>0?`${formatBytes(state.bytesPerSecond)}/s`:'';
  }else{
    $('amountProgress').textContent='';
    $('amountSpeed').textContent='';
  }
  const canCancel=['idle','checking','available','downloading'].includes(state.status);
  const canEnter=canCancel||['error','current'].includes(state.status);
  $('enter').hidden=!canEnter;
  $('enter').textContent=canCancel?'取消更新并进入':'进入软件';
  $('retry').hidden=state.status!=='error';
}
window.updater.onState(render);window.updater.state().then(render);
$('close').onclick=()=>window.updater.close();$('enter').onclick=()=>window.updater.enter();$('retry').onclick=()=>window.updater.retry();
