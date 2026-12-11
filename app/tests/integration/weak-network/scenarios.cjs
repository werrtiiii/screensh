// Link profiles. Caps are shares of the configured video bitrate and apply to
// everything on the wire (video, FEC and headers), like a real uplink.
// Times are seconds from the start of the measured window.
const clean = { label:'无损' };
const lossy = pct => ({ label:`丢包 ${pct}%`, loss:pct / 100 });
const capped = pct => ({ label:`限速 ${pct}%`, cap:pct / 100 });

const scenarios = {
  'baseline': { title:'无损基线', viewers:[clean] },
  'loss-1': { title:'随机丢包 1%', viewers:[lossy(1)] },
  'loss-3': { title:'随机丢包 3%', viewers:[lossy(3)] },
  'loss-8': { title:'随机丢包 8%', viewers:[lossy(8)] },
  'burst': { title:'每 1.2 秒全丢一次，依次 50/100/200 ms', viewers:[{ label:'突发丢包', burst:{ everySec:1.2, ms:[50, 100, 200] } }] },
  'cap-110': { title:'带宽上限为设定码率的 110%，够视频但不够加上冗余', viewers:[capped(110)] },
  'cap-70': { title:'带宽上限为设定码率的 70%', viewers:[capped(70)] },
  'cap-40': { title:'带宽上限为设定码率的 40%', viewers:[capped(40)] },
  'cap-drop': { title:'第 2–6 秒降到 40%，随后恢复', duration:16,
    viewers:[{ label:'中途限速', capSteps:[{ at:2, cap:0.4 }, { at:6 }] }] },
  'jitter': { title:'延迟抖动 0–60 ms，保持顺序', viewers:[{ label:'抖动', jitterMs:60 }] },
  'jitter-reorder': { title:'延迟抖动 0–30 ms，包会乱序', viewers:[{ label:'抖动乱序', jitterMs:30, reorder:true }] },
  'two-clean': { title:'双观众对照，都无损', viewers:[clean, clean] },
  'two-loss': { title:'双观众，无损 + 丢包 8%', viewers:[clean, lossy(8)] },
  'two-cap': { title:'双观众，无损 + 限速 40%', viewers:[clean, capped(40)] },
};

// The default run, within half a minute. Jitter is lossless, so it also catches false loss reports.
const quick = ['jitter', 'loss-3', 'cap-70'];

module.exports = { scenarios, quick };
