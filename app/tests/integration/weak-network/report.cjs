// Aggregates repeated runs into median (min–max) tables.
// node report.cjs <results.json> prints the summary of an earlier run again.
const { scenarios } = require('./scenarios.cjs');
const { mean, round } = require('./metrics.cjs');

const watching = [
  ['fps', '收到帧率'], ['stallCount', '卡顿次数'], ['stallLongestMs', '最长卡顿 ms'], ['stallTotalMs', '卡顿总长 ms'],
  ['latencyP50Ms', '延迟中位 ms'], ['latencyP95Ms', '延迟 P95 ms'], ['psnrDb', 'PSNR dB'], ['ssim', 'SSIM'],
];
const rates = [
  ['videoKbps', '视频码率'], ['encoderTargetKbps', '编码目标'], ['wireKbps', '发出总码率'], ['deliveredKbps', '送达总码率'],
  ['fecLevelPct', 'FEC 档位 %'], ['fecActualPct', '实际冗余 %'], ['discardedSuggestionKbps', '被忽略的建议码率'],
];
const losses = [
  ['proxyLossPct', '注入丢包 %'], ['proxyQueueDropPct', '排队丢包 %'], ['reportedLossPct', '接收端上报丢包 %'], ['framesDamaged', '受损帧'],
  ['framesRecovered', 'FEC 修复帧'], ['framesLost', '丢失帧'], ['repairPct', '受损帧救回 %'], ['framesSkippedAwaitingKey', '等关键帧丢弃'], ['keyframes', '关键帧'], ['keyframesUsablePct', '可还原关键帧 %'], ['otherFramesUsablePct', '可还原普通帧 %'],
];
const hidden = ['encodedFps', 'keyframeKB', 'idrRequests', 'queueDelayP95Ms', 'cappedOutMaxKbps', 'rttMs', 'reportedJitterMs'];

function middle(values) {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}
function spread(values) {
  const valid = values.filter(Number.isFinite);
  return valid.length ? { median:round(middle(valid), 4), min:Math.min(...valid), max:Math.max(...valid) } : null;
}
const text = s => !s ? '—' : s.min === s.max ? String(s.median) : `${s.median} (${s.min}–${s.max})`;

function summarize(report) {
  const c = report.config, rows = [];
  for (const name of new Set(report.results.map(r => r.scenario))) {
    const all = report.results.filter(r => r.scenario === name), used = all.filter(r => !r.discarded && r.viewers.length);
    scenarios[name].viewers.forEach((profile, i) => {
      const row = { scenario:name, title:scenarios[name].title, viewer:i + 1, label:profile.label, runs:used.length,
        retried:all.filter(r => r.discarded).length, problems:[...new Set(used.flatMap(r => r.problems))] };
      for (const key of [...watching, ...rates, ...losses].map(([key]) => key).concat(hidden)) row[key] = spread(used.map(r => r.viewers[i][key]));
      rows.push(row);
    });
  }
  const table = fields => [`| 场景 | 观众 | ${fields.map(([, title]) => title).join(' | ')} |`, `|---|---|${fields.map(() => '---:').join('|')}|`,
    ...rows.map(row => `| ${row.scenario} | ${row.label} | ${fields.map(([key]) => text(row[key])).join(' | ')} |`)].join('\n');
  const flagged = rows.filter(row => row.problems.length || row.runs < c.runs), loads = report.results.filter(r => r.load);
  const steps = report.results.filter(r => r.scenario === 'cap-drop' && !r.discarded && r.viewers.length);
  const fields = [['fps', '帧率'], ['latencyMs', '延迟 ms'], ['wireKbps', '发出 kbps'], ['videoKbps', '视频 kbps'], ['fecLevel', 'FEC 档位 %'], ['dropPct', '丢包 %'], ['keyframes', '关键帧']];
  const timeline = steps.length ? `\n## 中途降速的逐秒变化（各次中位数）\n\n| 秒 | ${fields.map(([, title]) => title).join(' | ')} |\n|${'---:|'.repeat(fields.length + 1)}\n` +
    steps[0].viewers[0].timeline.map(({ second }) => `| ${second} | ${fields.map(([key]) => {
      const values = steps.map(r => r.viewers[0].timeline[second]?.[key]).filter(Number.isFinite);
      return values.length ? round(middle(values)) : '—';
    }).join(' | ')} |`).join('\n') + '\n' : '';
  const markdown = `# 弱网测试汇总

版本 ${report.version} 构建 ${report.build}，测试开始于 ${report.startedAt}。${c.width}x${c.height}@${c.fps}，编码器 ${c.encoder}，设定码率 ${c.bitrateKbps} kbps，路径 ${c.path}，${c.dataFirst ? '**假设修复模式：代理把数据片重排到冗余片之前**，' : ''}单程延迟 ${c.oneWayDelayMs} ms，限速队列 ${c.queueMs} ms。每个场景 ${c.runs} 次，每次测 ${c.durationSec} 秒（cap-drop 时长见场景定义），种子 ${c.seed}。单元格为中位数（最小–最大），码率单位 kbps。

## 观看效果

${table(watching)}

## 码率与 FEC

${table(rates)}

## 丢包与恢复

${table(losses)}
${timeline}
## 数据可信度

整机 CPU 占用中位数 ${round(middle(loads.map(r => r.load.cpuPct)))}%，GPU 抽样均值 ${round(mean(loads.filter(r => r.load.gpuPct).map(r => r.load.gpuPct[0])))}%。因不合格而重测 ${report.results.filter(r => r.discarded).length} 次。
${flagged.length ? '\n需谨慎使用的场景：\n\n' + flagged.map(row => `- ${row.scenario}（${row.label}）：有效 ${row.runs} 次。${row.problems.join('；')}`).join('\n') : '\n每个场景的代理统计都与设定一致，没有被标记的场景。'}
`;
  return { json:{ ...report, results:undefined, rows }, markdown };
}

module.exports = { summarize };
if (require.main === module) console.log(summarize(JSON.parse(require('node:fs').readFileSync(process.argv[2]))).markdown);
