// Finds which display an external OBS shows in an HDR share. HDR desktops are captured at their
// absolute luminance, so viewers need that display's SDR white level to restore its brightness.
// Every request here only reads OBS state.
const MAX_SCENE_DEPTH = 4;

async function profileValue(client, category, name) {
  const result = await client.call('GetProfileParameter', { parameterCategory:category, parameterName:name });
  return result.parameterValue ?? result.defaultParameterValue;
}

async function captureItems(client, sceneName, isGroup = false, depth = 0, seen = new Set()) {
  if (depth >= MAX_SCENE_DEPTH || seen.has(sceneName)) return [];
  seen.add(sceneName);
  const { sceneItems } = await client.call(isGroup ? 'GetGroupSceneItemList' : 'GetSceneItemList', { sceneName });
  const found = [];
  for (const item of Array.isArray(sceneItems) ? sceneItems : []) {
    if (!item?.sceneItemEnabled || typeof item.sourceName !== 'string') continue;
    const area = Math.abs((item.sceneItemTransform?.width || 0) * (item.sceneItemTransform?.height || 0));
    if (item.inputKind === 'monitor_capture') found.push({ name:item.sourceName, area });
    else if (item.isGroup || item.sourceType === 'OBS_SOURCE_TYPE_SCENE') {
      const nested = await captureItems(client, item.sourceName, !!item.isGroup, depth + 1, seen);
      // A nested capture can never show more than the scene item that contains it.
      for (const entry of nested) found.push({ ...entry, area:Math.min(entry.area, area || entry.area) });
    }
  }
  return found;
}

// Returns null for SDR shares, otherwise { monitorId, sdrWhite }. monitorId '' with sdrWhite 0
// means unknown: the viewer keeps its default reference white.
async function readObsHdrReference(client) {
  if (!/^2100(PQ|HLG)$/.test(await profileValue(client, 'Video', 'ColorSpace') || '')) return null;
  const level = Number(await profileValue(client, 'Video', 'SdrWhiteLevel'));
  const obsWhite = Number.isInteger(level) && level >= 80 && level <= 1000 ? level : 0;
  const { currentProgramSceneName } = await client.call('GetCurrentProgramScene');
  // With several displays in one scene, the largest one on the canvas decides.
  const [largest] = (await captureItems(client, currentProgramSceneName)).sort((a, b) => b.area - a.area);
  if (!largest) return { monitorId:'', sdrWhite:0 };
  const { inputSettings } = await client.call('GetInputSettings', { inputName:largest.name });
  if (inputSettings?.force_sdr) return { monitorId:'', sdrWhite:obsWhite };
  const monitorId = inputSettings?.monitor_id;
  if (typeof monitorId !== 'string' || !monitorId || monitorId.length > 512) return { monitorId:'', sdrWhite:0 };
  return { monitorId, sdrWhite:obsWhite };
}

// Reports the reference now and whenever the scene changes. Failures never affect the share.
function watchObsHdrReference(client, onReference, interval = 2000) {
  let timer, stopped = false, last;
  async function poll() {
    try {
      const reference = await readObsHdrReference(client);
      if (stopped || !reference) return; // The color space cannot change while OBS is streaming.
      const key = JSON.stringify(reference);
      if (key !== last) { last = key; onReference(reference); }
    } catch {}
    if (stopped) return;
    timer = setTimeout(poll, interval);
    timer.unref?.();
  }
  void poll();
  return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { readObsHdrReference, watchObsHdrReference };
