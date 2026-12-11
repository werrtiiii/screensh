// Pure calculations over recorded frames, packets and luma planes.
const { BAR } = require('./wire.cjs');
const STALL_MS = 100;
// BweBitrateHub lowers the encoder to these shares of the configured bitrate as FEC rises.
const FEC_BY_RATE = [[100, 20], [92, 25], [78, 35], [65, 45], [50, 60], [40, 80]];

const sum = values => values.reduce((total, value) => total + value, 0);
const mean = values => values.length ? sum(values) / values.length : null;
function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}
// Gaps between successive new pictures, including the silent edges of the window.
function stalls(times, from, to) {
  const points = [from, ...times.filter(t => t > from && t < to), to], gaps = [];
  for (let i = 1; i < points.length; i++) if (points[i] - points[i - 1] > STALL_MS) gaps.push(points[i] - points[i - 1]);
  return { count:gaps.length, longestMs:gaps.length ? Math.max(...gaps) : 0, totalMs:sum(gaps) };
}
function fecLevel(effectiveKbps, configuredKbps) {
  const share = effectiveKbps * 100 / configuredKbps;
  return FEC_BY_RATE.reduce((best, row) => Math.abs(row[0] - share) < Math.abs(best[0] - share) ? row : best)[1];
}
// Port of udpSuggestedKbps(): what the discarded estimator would have asked for.
function replaySuggestion(feedback, target) {
  let current = target, congested = 0, cleanWindows = 0;
  return feedback.map(f => {
    const bad = f.congested || f.framesDropped || f.lossPermille >= 25 || f.jitterMs >= 25 || f.rttMs !== 0xffff && f.rttMs >= 180;
    congested = bad ? Math.min(congested + 1, 10) : 0;
    if (bad) {
      cleanWindows = 0;
      if (congested >= 2) current = Math.max(Math.trunc(target * 40 / 100), Math.trunc(current * 85 / 100));
    } else if (f.hasSamples && f.lossPermille === 0 && f.jitterMs < 15 && f.rttMs < 120) {
      if (++cleanWindows >= 2) { cleanWindows = 0; current = Math.min(target, current + Math.max(50, Math.trunc(current / 12))); }
    } else cleanWindows = 0;
    return { t:f.t, kbps:current = Math.min(current, target) };
  });
}
// Luma PSNR and 8x8-window SSIM below the tick bar.
function compareLuma(a, b, width, height) {
  let squares = 0, ssim = 0, blocks = 0;
  for (let y = BAR.height; y + 8 <= height; y += 8) for (let x = 0; x + 8 <= width; x += 8) {
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let row = 0; row < 8; row++) for (let i = (y + row) * width + x, end = i + 8; i < end; i++) {
      const p = a[i], q = b[i];
      sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q;
    }
    squares += saa + sbb - 2 * sab;
    const ma = sa / 64, mb = sb / 64, va = saa / 64 - ma * ma, vb = sbb / 64 - mb * mb, cov = sab / 64 - ma * mb;
    ssim += (2 * ma * mb + 6.5025) * (2 * cov + 58.5225) / ((ma * ma + mb * mb + 6.5025) * (va + vb + 58.5225));
    blocks++;
  }
  const mse = squares / (blocks * 64);
  return { psnr:mse ? 10 * Math.log10(255 * 255 / mse) : 99, ssim:ssim / blocks };
}
const round = (value, digits = 1) => value === null || value === undefined || !Number.isFinite(value) ? null : Number(value.toFixed(digits));

function analyzeViewer({ profile, link, pictures, drawn, quality, statsBefore, statsAfter, senderStats, window:[from, to], configuredKbps }) {
  const inside = t => t >= from && t < to, seconds = (to - from) / 1000;
  const wire = link.frames.filter(f => inside(f.t)).sort((a, b) => a.t - b.t);
  const seen = new Set(), fresh = [];
  let damaged = 0, total = 0;
  for (const p of pictures) {
    const isNew = p.tick !== null && !seen.has(p.tick);
    if (isNew) seen.add(p.tick);
    if (!inside(p.t)) continue;
    total++;
    if (p.tick === null) damaged++;
    else if (isNew) fresh.push(p);
  }
  const latency = fresh.filter(p => drawn.has(p.tick)).map(p => p.t - drawn.get(p.tick));
  const delta = key => (statsAfter[key] ?? 0) - (statsBefore[key] ?? 0);
  const packets = sum(wire.map(f => f.packets)), lossDrops = sum(wire.map(f => f.loss)), queueDrops = sum(wire.map(f => f.queue));
  const sent = senderStats.filter(s => inside(s.t));
  const feedback = link.feedback.filter(f => inside(f.t) && !f.dropped);
  const suggestion = replaySuggestion(link.feedback.filter(f => !f.dropped), configuredKbps).filter(s => inside(s.t));
  const bySecond = link.seconds.filter(s => s.t >= from && s.t + 1000 <= to);
  const timeline = Array.from({ length:Math.floor(seconds) }, (_, i) => {
    const a = from + i * 1000, b = a + 1000, part = wire.filter(f => f.t >= a && f.t < b);
    const pics = fresh.filter(p => p.t >= a && p.t < b), stat = senderStats.findLast(s => s.t < b);
    return { second:i, fps:pics.length,
      latencyMs:round(quantile(pics.filter(p => drawn.has(p.tick)).map(p => p.t - drawn.get(p.tick)), .5)),
      wireKbps:Math.round(sum(part.map(f => f.bytes)) * 8 / 1000), videoKbps:Math.round(sum(part.map(f => f.size)) * 8 / 1000),
      fecLevel:stat ? fecLevel(stat.kbps, configuredKbps) : null,
      dropPct:round(100 * sum(part.map(f => f.loss + f.queue)) / Math.max(1, sum(part.map(f => f.packets)))),
      keyframes:part.filter(f => f.key).length };
  });
  const stall = stalls(fresh.map(p => p.t), from, to);
  const result = {
    label:profile.label,
    fps:round(fresh.length / seconds),
    stallCount:stall.count, stallLongestMs:Math.round(stall.longestMs), stallTotalMs:Math.round(stall.totalMs),
    latencyP50Ms:round(quantile(latency, .5)), latencyP95Ms:round(quantile(latency, .95)),
    videoKbps:Math.round(sum(wire.map(f => f.size)) * 8 / 1000 / seconds),
    encoderTargetKbps:Math.round(mean(sent.map(s => s.kbps)) ?? 0),
    wireKbps:Math.round(sum(wire.map(f => f.bytes)) * 8 / 1000 / seconds),
    deliveredKbps:Math.round(mean(bySecond.map(s => s.out * 8 / 1000)) ?? 0),
    fecLevelPct:round(mean(sent.map(s => fecLevel(s.kbps, configuredKbps)))),
    fecActualPct:round(100 * sum(wire.map(f => f.parity)) / Math.max(1, sum(wire.map(f => f.data)))),
    proxyLossPct:round(100 * lossDrops / Math.max(1, packets), 2), proxyQueueDropPct:round(100 * queueDrops / Math.max(1, packets), 2),
    queueDelayP95Ms:round(quantile(link.queueDelays.filter(([t]) => inside(t)).map(([, d]) => d), .95)),
    reportedLossPct:round(100 * delta('rawPacketsLost') / Math.max(1, delta('rawPacketsExpected')), 2),
    framesSent:wire.length,
    // Frames that lost data on the link, then what the receiver made of them.
    framesDamaged:wire.filter(f => f.lostData).length, framesRecovered:delta('framesRecoveredByFec'), framesLost:delta('webrtcFramesDropped'),
    framesSkippedAwaitingKey:Math.max(0, delta('received') - delta('webrtcFramesDecoded')),
    keyframes:wire.filter(f => f.key).length, keyframeKB:round(mean(wire.filter(f => f.key).map(f => f.size / 1000))),
    idrRequests:link.control.filter(([t]) => inside(t)).length,
    psnrDb:round(mean(quality.map(q => q.psnr)), 2), ssim:round(mean(quality.map(q => q.ssim)), 4), qualitySamples:quality.length,
    rttMs:round(mean(feedback.filter(f => f.rttMs !== 0xffff).map(f => f.rttMs))), reportedJitterMs:round(mean(feedback.map(f => f.jitterMs))),
    discardedSuggestionKbps:Math.round(mean(suggestion.map(s => s.kbps)) ?? configuredKbps),
  };
  // Share of frames that kept enough shards to be rebuilt, keyframes against the rest.
  const usable = frames => frames.length ? round(100 * frames.filter(f => f.packets - f.loss - f.queue >= f.data).length / frames.length) : null;
  result.keyframesUsablePct = usable(wire.filter(f => f.key));
  result.otherFramesUsablePct = usable(wire.filter(f => !f.key));
  // framesRecovered also counts frames finished early from parity while their data was still arriving.
  result.repairPct = result.framesDamaged ? round(100 * Math.max(0, 1 - result.framesLost / result.framesDamaged)) : null;
  // Confirm that the proxy really produced the requested conditions.
  const problems = [], expected = (profile.loss ?? 0) * 100;
  const tolerance = Math.max(.3, 400 * Math.sqrt(expected / 100 * (1 - expected / 100) / Math.max(1, packets)));
  if (!profile.burst && Math.abs(result.proxyLossPct - expected) > tolerance) problems.push(`实际丢包 ${result.proxyLossPct}% 偏离设定 ${expected}%`);
  if (profile.burst && !lossDrops) problems.push('突发丢包未触发');
  const caps = profile.capKbps ? [[0, Infinity, profile.capKbps]] :
    (profile.capSteps ?? []).map((step, i, all) => [step.at, all[i + 1]?.at ?? Infinity, step.capKbps]).filter(([, , cap]) => cap);
  for (const [a, b, cap] of caps) {
    const limited = bySecond.filter(s => s.t - from >= (a + 1) * 1000 && s.t + 1000 - from <= b * 1000).map(s => s.out * 8 / 1000);
    result.cappedOutMaxKbps = Math.round(Math.max(...limited));
    if (result.cappedOutMaxKbps > cap * 1.05) problems.push(`限速后仍有 ${result.cappedOutMaxKbps} kbps，上限 ${cap}`);
  }
  if (!caps.length && queueDrops) problems.push('无限速场景出现排队丢包');
  // Encoder output is independent of the network, so a shortfall means local load spoiled the run.
  const first = sent[0], last = sent.at(-1);
  result.encodedFps = first && last !== first ? round((last.encoded - first.encoded) * 1000 / (last.t - first.t)) : null;
  if (!(result.encodedFps >= 57)) problems.push(`编码端只有 ${result.encodedFps} FPS，受本机负载影响`);
  if (damaged > total * .02) problems.push(`${damaged}/${total} 帧无法识别帧号`);
  return { ...result, problems, timeline };
}

module.exports = { analyzeViewer, stalls, quantile, mean, round, replaySuggestion, compareLuma, fecLevel, STALL_MS };
