function listCaptureSources(o, displays) {
  const sources = [];
  for (const [type, inputType, key] of [['screen', 'monitor_capture', 'monitor_id'], ['window', 'window_capture', 'window']]) {
    const input = o.InputFactory.create(inputType, `enumerate-${type}-${Date.now()}`);
    try {
      const property = input.properties.get(key) || (type === 'screen' && input.properties.get('monitor'));
      if (!property) continue;
      for (const item of property.details.items) {
        if (item.enabled === false || item.value === '' || item.value === 'Auto') continue;
        let name = item.name;
        let displayId;
        if (type === 'screen') {
          // OBS's labels contain DPI-scaled desktop coordinates, not capture pixels.
          const match = name.match(/(\d+)x(\d+)\s*@\s*(-?\d+),\s*(-?\d+)/);
          const display = match && displays.find(d => d.bounds.x === Number(match[3]) && d.bounds.y === Number(match[4])
            && d.size.width === Number(match[1]) && d.size.height === Number(match[2]));
          if(display)displayId=String(display.id);
          if (display) name = name.replace(`${match[1]}x${match[2]}`, `${Math.round(display.size.width * display.scaleFactor)}×${Math.round(display.size.height * display.scaleFactor)} 像素`);
          else name = name.replace(/:\s*\d+x\d+\s*@\s*-?\d+,\s*-?\d+/, '');
        }
        sources.push({ id: item.value, type, name, ...(displayId ? {displayId} : {}) });
      }
    } finally { input.release(); }
  }
  return sources;
}
function attachCapturePreviews(sources, previews, quality = 75) {
  const windows=previews.filter(p=>p.id.startsWith('window:')),screens=previews.filter(p=>p.id.startsWith('screen:'));
  return sources.map(source=>{
    let candidates;
    if(source.type==='screen')candidates=source.displayId?screens.filter(p=>p.display_id===source.displayId):screens.length===1?screens:[];
    else {
      const byHwnd=source.hwnd?windows.filter(p=>p.id===`window:${source.hwnd}:0`):[];
      if(byHwnd.length===1){
        candidates=byHwnd;
      }else{
        const title=String(source.name).replace(/^\[[^\]]+\]:\s*/,''),selector=typeof source.id==='string'?source.id.split(':')[0]:'';
        candidates=windows.filter(p=>p.name===title||p.name===selector);
        // OBS selectors and Chromium IDs are different. An ambiguous title must not show another window's content.
        if(sources.filter(s=>s.type==='window'&&String(s.name).replace(/^\[[^\]]+\]:\s*/,'')===title).length>1)candidates=[];
      }
    }
    if(candidates.length!==1)return source;
    try {const image=candidates[0].thumbnail;if(image&&!image.isEmpty())return {...source,thumbnail:`data:image/jpeg;base64,${image.toJPEG(quality).toString('base64')}`};}catch{}
    return source;
  });
}
// Chromium screen indices are not DXGI output indices. Resolve by display
// identity and physical bounds so a missing monitor never selects another one.
function desktopSources(items, displays, physicalBounds) {
  return items.flatMap(item => {
    const window = /^window:(\d+):/.exec(item.id);
    if (window) {
      const hwnd = Number(window[1]);
      return hwnd > 0 && Number.isSafeInteger(hwnd) ? [{type:'window',id:item.id,name:item.name,hwnd}] : [];
    }
    const display = displays.find(d => String(d.id) === item.display_id);
    if (!display || !item.id.startsWith('screen:')) return [];
    const {x,y,width,height} = physicalBounds(display.bounds);
    return [{type:'screen',id:'bounds:' + [x,y,width,height].join(','),displayId:item.display_id,name:item.name}];
  });
}
module.exports = { listCaptureSources, attachCapturePreviews, desktopSources };
