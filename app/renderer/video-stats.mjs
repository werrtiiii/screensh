const finite = value => Number.isFinite(value);
function counterDelta(current, previous, key) {
  return current && previous?.id === current.id && current.timestamp > previous.timestamp &&
    finite(current[key]) && finite(previous[key]) && current[key] >= previous[key]
    ? current[key] - previous[key] : null;
}
function meanBufferMs(current, previous, key) {
  const duration = counterDelta(current, previous, key);
  const count = counterDelta(current, previous, 'jitterBufferEmittedCount');
  return duration !== null && count > 0 ? 1000 * duration / count : null;
}
export function sampleVideoStats(report, previous, diagnostics) {
  const entries = [...report.values()];
  const video = entries.find(s => s.type === 'inbound-rtp' && s.kind === 'video');
  if (!video) return { snapshot: null, rows: [['状态', '等待视频数据…']] };
  const audio = entries.find(s => s.type === 'inbound-rtp' && s.kind === 'audio');
  const same = previous?.id === video.id && video.timestamp > previous.timestamp;
  const delta = key => counterDelta(video, previous, key);
  const elapsed = same ? (video.timestamp - previous.timestamp) / 1000 : null;
  const perSecond = key => delta(key) === null ? null : delta(key) / elapsed;
  const meanMs = (total, count) => delta(total) !== null && delta(count) > 0 ? 1000 * delta(total) / delta(count) : null;
  const format = (value, unit, digits = 1) => finite(value) ? `${value.toFixed(digits)} ${unit}` : '—';
  const transport = report.get(video.transportId);
  const pair = report.get(transport?.selectedCandidatePairId);
  const codec = report.get(video.codecId)||entries.find(row=>row.type==='codec'&&video.payloadType!==undefined&&row.payloadType===video.payloadType);
  const received = delta('packetsReceived'), lost = delta('packetsLost');
  const fps = perSecond('framesDecoded');
  const kbps = perSecond('bytesReceived') === null ? null : perSecond('bytesReceived') * 8 / 1000;
  const rtt = finite(pair?.currentRoundTripTime) ? pair.currentRoundTripTime * 1000 : null;
  const buffer = meanMs('jitterBufferDelay', 'jitterBufferEmittedCount');
  const decode = meanMs('totalDecodeTime', 'framesDecoded');
  const jitter = finite(video.jitter) ? video.jitter * 1000 : null;
  const loss = received !== null && lost !== null && received + lost > 0 ? lost / (received + lost) * 100 : null;
  const stalled = fps === 0;
  // Capture, encoding and display scanout are not measured by inbound WebRTC
  // stats. Report the measured receiving stages instead of inventing a total.
  const receiving = !stalled && [buffer, decode].every(finite) ? buffer + decode : null;
  const targetBuffer = meanBufferMs(video, previous, 'jitterBufferTargetDelay');
  const minimumBuffer = meanBufferMs(video, previous, 'jitterBufferMinimumDelay');
  const audioBuffer = meanBufferMs(audio, previous?.audio, 'jitterBufferDelay');
  const audioTarget = meanBufferMs(audio, previous?.audio, 'jitterBufferTargetDelay');
  const audioMinimum = meanBufferMs(audio, previous?.audio, 'jitterBufferMinimumDelay');
  const audioDiscarded = counterDelta(audio, previous?.audio, 'packetsDiscarded');
  const avOffset = finite(audio?.estimatedPlayoutTimestamp) && finite(video.estimatedPlayoutTimestamp)
    ? audio.estimatedPlayoutTimestamp - video.estimatedPlayoutTimestamp : null;
  return { snapshot: { ...video, audio: audio && { ...audio } }, rows: [
    ['接收缓冲与解码', stalled ? '本秒无解码帧' : format(receiving, 'ms'), stalled || receiving >= 100],
    ['实际分辨率', video.frameWidth && video.frameHeight ? `${video.frameWidth} × ${video.frameHeight}` : '—'],
    ['解码帧率', format(fps, 'FPS'), finite(fps) && fps < 10],
    ['视频接收码率', format(kbps, 'kbps', 0), kbps === 0],
    ['网络往返 RTT', format(rtt, 'ms'), rtt >= 150],
    ['接收缓冲耗时', delta('jitterBufferEmittedCount') === 0 ? '本秒无输出帧' : format(buffer, 'ms'), delta('jitterBufferEmittedCount') === 0 || buffer >= 100],
    ['接收目标缓冲', format(targetBuffer, 'ms')],
    ['视频最低缓冲', format(minimumBuffer, 'ms')],
    ...(audio ? [
      ['音频接收缓冲', format(audioBuffer, 'ms')],
      ['音频目标缓冲', format(audioTarget, 'ms')],
      ['音频最低缓冲', format(audioMinimum, 'ms')],
      ['音频缓冲丢弃（区间）', format(audioDiscarded, '包', 0)],
      ['音画播放时间差', format(avOffset, 'ms')],
    ] : []),
    ['平均解码耗时', stalled ? '本秒无解码帧' : format(decode, 'ms'), stalled || decode >= 33],
    ['网络抖动', format(jitter, 'ms'), jitter >= 30],
    ['区间丢包率', format(loss, '%'), loss >= 2],
    ['累计丢帧', format(video.framesDropped, '帧', 0), delta('framesDropped') > 0],
    ['接收完整帧', format(video.framesReceived,'帧',0)],
    ['已解码帧', format(video.framesDecoded,'帧',0)],
    ['已解码关键帧', format(video.keyFramesDecoded,'帧',0)],
    ['关键帧请求数', format(video.pliCount,'次',0)],
    ['视频编码', codec?.mimeType || '—'],
    ['实际解码器', video.decoderImplementation || '当前浏览器未报告'],
    ...(diagnostics ? [
      ['系统硬件解码', diagnostics.hardwareDecodeAvailable ? '可用（实际使用以解码器为准）' : '不可用'],
      ...(diagnostics.publisher ? [['本机推流编码器', diagnostics.publisher.encoder], ['本机推流丢帧', format(diagnostics.publisher.droppedFrames, '帧', 0)]] : []),
      ...(diagnostics.udp?.some(row=>finite(row.queueDelayMs)) ? [
        ['本机媒体排队', format(Math.max(...diagnostics.udp.map(row=>row.queueDelayMs||0)), 'ms')],
        ['本机媒体过载丢包', format(diagnostics.udp.reduce((total,row)=>total+(row.dropped||0),0), '包', 0)],
      ] : []),
    ] : []),
  ] };
}

export function attachVideoStats(container, pc, getNativeRows) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'video-debug-button'; button.textContent = '?';
  button.title = '观看诊断信息'; button.setAttribute('aria-label', '观看诊断信息');
  button.setAttribute('aria-expanded', 'false'); button.setAttribute('aria-controls', 'videoDebugPanel');
  const panel = document.createElement('div');
  panel.id = 'videoDebugPanel'; panel.className = 'video-debug-panel hidden';
  panel.setAttribute('role', 'region'); panel.setAttribute('aria-label', '观看诊断信息');
  container.append(button, panel);
  let timer, previous, disposed = false, generation = 0, pending = false;
  let summaryEl = null, summaryTextEl = null;
  const rowNodes = [];
  function syncMarquee(box, textEl) {
    if (!box || !textEl) return;
    const hovered = box.matches(':hover') || !!box.parentElement?.matches(':hover');
    const contentWidth = hovered ? textEl.scrollWidth : box.scrollWidth;
    const overflow = Math.ceil(contentWidth - box.clientWidth);
    if (overflow > 1) {
      box.classList.add('is-overflow');
      box.style.setProperty('--marquee-distance', `-${overflow}px`);
      box.style.setProperty('--marquee-duration', `${Math.max(2.6, Math.min(12, overflow / 35 + 1.6)).toFixed(2)}s`);
    } else {
      box.classList.remove('is-overflow');
      box.style.removeProperty('--marquee-distance');
      box.style.removeProperty('--marquee-duration');
    }
  }
  function buildSummary(rows) {
    const map = new Map(rows.map(([k, v]) => [k, String(v ?? '')]));
    const rttRaw = map.get('平均网络延迟') || map.get('网络往返 RTT') || '';
    const rtt = rttRaw ? rttRaw.split('（')[0].trim() : '';
    const buf = map.get('视频接收缓冲') || map.get('接收缓冲与解码');
    const fps = map.get('渲染帧率') || map.get('呈现帧率') || map.get('解码帧率');
    const rawCodec = map.get('视频流') || map.get('视频编码') || '';
    const codec = /av0?1/i.test(rawCodec) ? 'AV1'
      : /h\.?264|avc/i.test(rawCodec) ? 'H.264'
      : /hevc|h\.?265|hvc/i.test(rawCodec) ? 'HEVC'
      : rawCodec.replace(/^video\//i, '');
    const lossRaw = map.get('网络丢帧率') || map.get('RTP 丢包 / NACK') || map.get('区间丢包率') || '';
    let lossText = '';
    if (lossRaw.includes('/')) {
      const lost = parseInt(lossRaw.split('/')[0], 10);
      if (Number.isFinite(lost)) lossText = `${lost}丢包`;
    } else if (lossRaw && lossRaw !== '—') {
      lossText = map.has('网络丢帧率') ? `丢帧 ${lossRaw}` : `丢包 ${lossRaw}`;
    }
    const latency = rtt && rtt !== '—' && rtt !== '0.0 ms' ? rtt : (buf && buf !== '—' ? buf : rtt);
    const parts = [
      latency && latency !== '—' ? latency.replace(/\s+ms$/i, 'ms') : '',
      fps && /\d/.test(fps) ? fps.replace(/\s+FPS$/i, 'fps') : '',
      codec && codec !== '—' && !codec.includes('等待') ? codec : '',
      lossText,
    ].filter(Boolean);
    return parts.join(' · ');
  }
  function render(rows) {
    const summaryText = buildSummary(rows);
    if (summaryText) {
      if (!summaryEl) {
        summaryEl = document.createElement('div');
        summaryEl.className = 'video-debug-summary';
        summaryTextEl = document.createElement('span');
        summaryTextEl.className = 'video-debug-val-text';
        summaryEl.append(summaryTextEl);
        summaryEl.addEventListener('mouseenter', () => syncMarquee(summaryEl, summaryTextEl));
        panel.prepend(summaryEl);
      }
      if (summaryTextEl.textContent !== summaryText) summaryTextEl.textContent = summaryText;
      syncMarquee(summaryEl, summaryTextEl);
    } else if (summaryEl) {
      summaryEl.remove();
      summaryEl = null;
      summaryTextEl = null;
    }

    while (rowNodes.length > rows.length) {
      rowNodes.pop().row.remove();
    }
    for (let i = 0; i < rows.length; i++) {
      const [label, value, abnormal] = rows[i];
      let entry = rowNodes[i];
      if (!entry) {
        const row = document.createElement('div');
        row.className = 'video-debug-row';
        const name = document.createElement('span');
        const data = document.createElement('strong');
        data.className = 'video-debug-val';
        const text = document.createElement('span');
        text.className = 'video-debug-val-text';
        data.append(text);
        row.append(name, data);
        row.addEventListener('mouseenter', () => syncMarquee(data, text));
        panel.append(row);
        entry = { row, name, data, text };
        rowNodes.push(entry);
      }
      entry.row.classList.toggle('is-abnormal', !!abnormal);
      if (entry.name.textContent !== label) entry.name.textContent = label;
      const valText = abnormal ? `⚠ ${value}` : String(value ?? '');
      if (entry.text.textContent !== valText) entry.text.textContent = valText;
      syncMarquee(entry.data, entry.text);
    }
    requestAnimationFrame(() => {
      if (disposed || panel.classList.contains('hidden')) return;
      if (summaryEl && summaryTextEl) syncMarquee(summaryEl, summaryTextEl);
      for (const entry of rowNodes) syncMarquee(entry.data, entry.text);
    });
  }
  async function refresh(token) {
    if (pending || disposed) return;
    pending = true;
    try {
      const rows=getNativeRows?.();
      if(rows){render(rows);return;}
      const [report, diagnostics] = await Promise.all([pc.getStats(),
        Promise.resolve(globalThis.window?.electronAPI?.getVideoDiagnostics?.()).catch(()=>null)]);
      if (disposed || generation !== token) return;
      const result = sampleVideoStats(report, previous, diagnostics); previous = result.snapshot; render(result.rows);
    } catch {
      if (!disposed && generation === token) render([['状态', '统计暂不可用']]);
    } finally { pending = false; }
  }
  button.onclick = () => {
    const open = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !open); button.setAttribute('aria-expanded', String(open));
    clearInterval(timer); previous = null; const token = ++generation;
    if (open) { render([['状态', '正在采样…']]); void refresh(token); timer = setInterval(() => void refresh(token), 1000); }
  };
  return () => { disposed = true; generation++; clearInterval(timer); button.remove(); panel.remove(); };
}
