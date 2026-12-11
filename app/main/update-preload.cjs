const {contextBridge,ipcRenderer}=require('electron');
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+': (?:(?:[A-Za-z_$][\w$]*)?Error: )?/;
function cleanIpcError(error) {
  if (!error || typeof error !== 'object' || typeof error.message !== 'string') return error;
  const message = error.message.replace(IPC_ERROR_PREFIX, '');
  if (!message || message === error.message) return error;
  try {
    error.message = message;
    if (error.message === message) return error;
  } catch {}
  const copy = new Error(message, 'cause' in error ? { cause: error.cause } : undefined);
  copy.name = error.name;
  if (error.stack) copy.stack = error.stack;
  for (const key of Object.keys(error)) copy[key] = error[key];
  return copy;
}
const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args).catch(error => { throw cleanIpcError(error); });
contextBridge.exposeInMainWorld('updater',{
  state:()=>invoke('updater-state'),retry:()=>invoke('updater-retry'),
  enter:()=>invoke('updater-enter'),close:()=>invoke('updater-close'),
  onState:callback=>ipcRenderer.on('update-state',(_event,state)=>callback(state)),
});
