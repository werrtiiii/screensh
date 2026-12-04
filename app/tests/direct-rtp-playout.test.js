const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createContext, runInContext } = require('node:vm');
const { EventEmitter } = require('node:events');
const { createDirectRtp } = require('../main/direct-rtp-playout.cjs');
const { createDirectPlayoutPort } = require('../main/direct-playout-port.cjs');

const offer = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n';
function packet(pt, seq, stamp, bytes, marker = true) {
  const header = Buffer.alloc(12);
  header[0] = 0x80; header[1] = pt | (marker ? 128 : 0);
  header.writeUInt16BE(seq, 2); header.writeUInt32BE(stamp, 4); header.writeUInt32BE(42, 8);
  return Buffer.concat([header, Buffer.from(bytes)]);
}
const h264Parameters = [0x67,0x42,0xc0,0x2a,0x68,0xce,0x3c,0x80];
function seedH264(push, firstSeq, stamp) {
  push('video', packet(96,firstSeq,stamp,h264Parameters.slice(0,4)), 990);
  push('video', packet(96,(firstSeq+1)&65535,stamp+1,h264Parameters.slice(4)), 991);
}
test('H264 carries separate SPS/PPS into the first IDR and subsequent recovery IDRs', () => {
  const units = [];
  const rtp = createDirectRtp(offer, { emit: unit => units.push(unit) });
  rtp.push('video', packet(96, 1, 100, [0x65, 1]));
  assert.equal(rtp.videoBytesReceived, packet(96, 1, 100, [0x65, 1]).length);
  assert.equal(units.length, 0, 'an IDR without decoder parameters is not restartable');
  rtp.push('video', packet(96, 2, 200, [0x67, 0x42, 0xc0, 0x2a]));
  rtp.push('video', packet(96, 3, 300, [0x68, 0xce, 0x3c, 0x80]));
  rtp.push('video', packet(96, 4, 400, [0x65, 2]));
  rtp.push('video', packet(96, 5, 500, [0x65, 3]));
  assert.equal(units.length, 2);
  assert.ok(units.every(unit => unit.key && unit.codec === 'avc1.42c02a'));
  assert.deepEqual([...units[1].data], [0,0,0,1,0x67,0x42,0xc0,0x2a,0,0,0,1,0x68,0xce,0x3c,0x80,0,0,0,1,0x65,3]);
  rtp.push('video', packet(96, 6, 600, [0x09,0x10], false));
  rtp.push('video', packet(96, 7, 600, [0x65,4]));
  assert.deepEqual([...units[2].data.subarray(0,11)], [0,0,0,1,0x09,0x10,0,0,0,1,0x67]);
});
test('brief renderer backpressure preserves deltas, while sustained congestion waits for a keyframe',()=>{
  const sent=[];
  let keyframes=0;
  const port=Object.assign(new EventEmitter(),{start(){},close(){},postMessage:unit=>sent.push(unit)});
  const playback=createDirectPlayoutPort(port,offer,()=>keyframes++);
  seedH264(playback.packet,65534,0);
  for(let i=0;i<4;i++)playback.packet('video',packet(96,i,100+i*1500,[i===0?0x65:0x41,1]),1000+i*17);
  assert.equal(sent.length,3);
  assert.equal(keyframes,0);
  port.emit('message',{data:'video'});
  assert.equal(sent.length,4);
  assert.equal(sent.at(-1).reset,false);
  for(let i=4;i<=7;i++)playback.packet('video',packet(96,i,i*1500,[0x41,1]),1000+i*17);
  assert.equal(keyframes,1);
  port.emit('message',{data:'video'});
  playback.packet('video',packet(96,8,8*1500,[0x41,1]),1136);
  assert.equal(sent.length,4);
  playback.packet('video',packet(96,9,9*1500,[0x65,1]),1153);
  assert.equal(sent.at(-1).reset,true);
});

test('AV1 keeps decoder references and draws consecutive fresh frames on consecutive refreshes',async()=>{
  let now=1000,decodes=0,resets=0,decoder,draw;
  class AudioContext {
    audioWorklet={addModule:async()=>{}};
    createGain(){return {gain:{},connect:()=>({connect(){}})};}
    resume(){return Promise.resolve();}
    close(){return Promise.resolve();}
  }
  const runtime=createContext({
    AudioContext,AudioWorkletNode:class {port={};connect(){return {connect(){}};}disconnect(){}},
    AudioDecoder:class { close(){} },
    VideoDecoder:class {
      decodeQueueSize=0;
      constructor({output}){decoder=this;this.output=output;}
      configure(){}
      decode(){decodes++;}
      reset(){resets++;}
      close(){}
    },
    EncodedVideoChunk:class {},requestAnimationFrame:callback=>{draw=callback;return 0;},cancelAnimationFrame(){},
    Date:{now:()=>now},URL,
  });
  const source=readFileSync(require.resolve('../renderer/direct-playout.mjs'),'utf8')
    .replace('export async function','async function').replace('import.meta.url',"'file:///direct-playout.mjs'");
  const player=await runInContext(source+"\ncreateDirectPlayout({width:16,height:16,getContext:()=>({clearRect(){},drawImage(){}})})",runtime);
  player.push({kind:'video',codec:'av01.0.09M.08',key:true,time:now,receivedAt:now});
  for(let i=0;i<12;i++){
    now+=16;
    player.push({kind:'video',key:false,time:i===0?now+200:now,receivedAt:now});
  }
  assert.equal(decodes,13);
  assert.equal(resets,0);
  const delta={kind:'video',key:false,time:now+16,receivedAt:now};
  decoder.decodeQueueSize=4;
  assert.equal(player.push(delta),false);
  assert.equal(decodes,13);
  decoder.decodeQueueSize=3;
  assert.notEqual(player.push(delta),false);
  assert.equal(decodes,14);
  assert.equal(resets,0);
  now+=16;
  for(const time of [now-30,now-14]){
    player.push({kind:'video',key:false,time,receivedAt:now});
    decoder.output({timestamp:(time+30)*1000,displayWidth:16,displayHeight:16,close(){}});
  }
  now+=9;
  draw(now);
  now+=16;
  draw(now);
  assert.equal(player.stats().displayed,2);
  player.close();
});

test('AV1 restores OBU lengths and assembles fragments before submitting a keyframe',()=>{
  const units=[];
  const rtp=createDirectRtp(offer.replace('H264/90000','AV1/90000'),{emit:unit=>units.push(unit)});
  // Reduced still-picture sequence plus a split frame OBU.
  rtp.push('video',packet(96,10,900,[0x68,3,0x08,0x18,0,0x30,0x10],false));
  assert.equal(units.length,0);
  rtp.push('video',packet(96,11,900,[0x90,0x23]));
  assert.equal(units.length,1);
  assert.equal(units[0].key,true);
  assert.equal(units[0].codec,'av01.0.00M.08');
  assert.deepEqual([...units[0].data],[0x0a,2,0x18,0,0x32,2,0x10,0x23]);
});
test('assembles fragmented H264 across sequence wrap and waits for an IDR after a lost fragment', async () => {
  const units = [], keyframes = [];
  const rtp = createDirectRtp(offer, { emit: unit => units.push(unit), requestKeyframe: () => keyframes.push(true) });
  seedH264(rtp.push,65532,0);
  rtp.push('video', packet(96, 65534, 100, [0x7c, 0x85, 10], false), 1000);
  rtp.push('video', packet(96, 0, 100, [0x7c, 0x45, 12]), 1001);
  assert.equal(units.length, 0);
  rtp.push('video', packet(96, 65535, 100, [0x7c, 0x05, 11], false), 1002);
  assert.deepEqual([...units[0].data], [0,0,0,1,...h264Parameters.slice(0,4),0,0,0,1,...h264Parameters.slice(4),0,0,0,1,0x65,10,11,12]);
  assert.equal(units[0].key, true);
  rtp.push('video', packet(96, 2, 400, [0x41, 1]), 1010);
  rtp.push('video', packet(96, 3, 700, [0x65, 2]), 1020);
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(units.length, 2);
  assert.equal(units[1].reset, true);
  assert.ok(keyframes.length > 0);
});

test('a late fragment can finish a frame after the next timestamp arrives', () => {
  const units = [];
  const rtp = createDirectRtp(offer, { emit:unit=>units.push(unit) });
  seedH264(rtp.push,1,0);
  rtp.push('video',packet(96,3,100,[0x65,1]),1000);
  rtp.push('video',packet(96,4,200,[0x7c,0x81,2],false),1015);
  rtp.push('video',packet(96,6,200,[0x7c,0x41,4]),1016);
  rtp.push('video',packet(96,7,300,[0x41,5]),1018);
  rtp.push('video',packet(96,5,200,[0x7c,0x01,3],false),1020);
  assert.deepEqual(units.slice(1).map(u=>[...u.data]),[[0,0,0,1,0x61,2,3,4],[0,0,0,1,0x41,5]]);
  assert.equal(rtp.videoDrops.incomplete,0);
});

test('the RTP receiver reports video packet loss across wrap, duplicates and late arrivals', () => {
  const filename=require.resolve('../main/direct-decoded-port.cjs');
  const module={exports:{}};
  const runtime=createContext({module,require:id=>id==='./direct-decoder.cjs'
    ? {createDirectDecoder:()=>({push:()=>true,close(){}})} : {createDirectRtp},setTimeout,clearTimeout});
  runInContext(readFileSync(filename,'utf8'),runtime);
  const reports=[];
  const port=Object.assign(new EventEmitter(),{start(){},close(){},postMessage:report=>reports.push(report)});
  const playback=module.exports.createDirectDecodedPort(port,offer,()=>{},()=>{},undefined,undefined,()=>25);
  try {
    const video=seq=>packet(96,seq,seq*1500,[0x09,0x10]);
    const counts=()=>{
      port.emit('message',{data:'stats'});
      const {packetsReceived,packetsLost,rttMs}=reports.at(-1);
      return [packetsReceived,packetsLost,rttMs];
    };
    playback.packet('video',video(65534));
    playback.packet('video',video(0));
    playback.packet('video',video(0));
    const foreign=video(1);
    foreign.writeUInt32BE(99,8);
    playback.packet('video',foreign);
    playback.packet('video',packet(97,1,1500,[0x09,0x10]));
    playback.packet('audio',packet(111,100,480,[1]));
    assert.deepEqual(counts(),[2,1,25]);
    playback.packet('video',video(65535));
    playback.packet('video',video(1));
    assert.deepEqual(counts(),[4,0,25]);
  } finally { playback.close(); }
});

test('audio ignores stale packets and RTP wrap preserves packet spacing', () => {
  const units = [];
  const rtp = createDirectRtp(offer, { emit: unit => units.push(unit) });
  rtp.push('audio', packet(111, 65535, 0xfffffe20, [1]), 1000);
  rtp.push('audio', packet(111, 0, 480, [2]), 1026);
  rtp.push('audio', packet(111, 65535, 0xfffffe20, [3]), 1030);
  assert.equal(units.length, 2);
  assert.equal(units[1].time - units[0].time, 20);
});

test('RTCP sender reports put video and audio on the same timeline', () => {
  const units = [];
  const rtp = createDirectRtp(offer, { emit: unit => units.push(unit) });
  rtp.report('video', { rtpTimestamp:90000, ntpTimestamp:1200n << 32n });
  rtp.report('audio', { rtpTimestamp:48000, ntpTimestamp:1200n << 32n });
  seedH264(rtp.push,1,91790);
  rtp.push('video', packet(96, 3, 91800, [0x65, 2]), 1040);
  rtp.push('audio', packet(111, 9, 48960, [1]), 1060);
  assert.equal(units[0].time, units[1].time);
  assert.equal(rtp.synchronized, true);
});

test('an initially late arrival does not permanently shift the shared clock', () => {
  const units = [];
  const rtp = createDirectRtp(offer, { emit: unit => units.push(unit) });
  rtp.report('video', { rtpTimestamp:90000, ntpTimestamp:1200n << 32n });
  rtp.report('audio', { rtpTimestamp:48000, ntpTimestamp:1200n << 32n });
  rtp.push('audio', packet(111, 0, 48000, [1]), 1050);
  for (let i=1; i<=120; i++) rtp.push('audio', packet(111, i, 48000+i*960, [1]), 1000+i*20);
  assert.equal(units.at(-1).time,3400);
});

test('audio worklet primes smoothly, trims excess backlog and plays continuously without wall-clock slicing', () => {
  let Processor;
  const reports = [];
  const runtime = createContext({
    AudioWorkletProcessor:class { port = { postMessage:data => reports.push(data) }; },
    registerProcessor:(_name, Type) => { Processor = Type; },
    currentFrame:0, sampleRate:48000,
  });
  const filename = require.resolve('../renderer/direct-playout-audio.js');
  runInContext(readFileSync(filename,'utf8'),runtime);
  const worklet = new Processor();
  const send = (samples, signal) => {
    const left = new Float32Array(samples).fill(signal);
    worklet.port.onmessage({ data:{due:0,left,right:left} });
  };
  const render = () => {
    const output = [new Float32Array(128),new Float32Array(128)];
    worklet.process([], [output]);
    return output[0];
  };
  // Below 20ms pre-buffer: stays silent while priming.
  send(480, 0.5);
  assert.ok(render().every(value => value === 0));
  // Exceeding 80ms cap trims old backlog down to 25ms (1200 samples) and records dropped samples in late.
  send(4800, 0.25);
  assert.equal(reports[0].maxQueuedMs <= 80, true);
  // Once primed, renders continuous audio (first block fades in, second block reaches full signal).
  runtime.currentFrame = 128;
  render();
  runtime.currentFrame = 256;
  const second = render();
  assert.ok(second.every(value => value === 0.25));
});

test('playback confirmation identifies the candidate PCM that actually reaches output',()=>{
  let Processor;
  const reports=[];
  const runtime=createContext({
    AudioWorkletProcessor:class { port={postMessage:data=>reports.push(data)}; },
    registerProcessor:(_name,Type)=>{Processor=Type;}, currentFrame:0,sampleRate:48000,
  });
  runInContext(readFileSync(require.resolve('../renderer/direct-playout-audio.js'),'utf8'),runtime);
  const worklet=new Processor();
  const frame=new Float32Array(1728).fill(.2);
  worklet.port.onmessage({data:{due:1010,left:frame,right:frame,leg:'discarded'}});
  worklet.port.onmessage({data:{discardLeg:'discarded'}});
  worklet.port.onmessage({data:{due:1010,left:frame,right:frame,leg:'candidate'}});
  const output=[new Float32Array(128),new Float32Array(128)];
  worklet.process([], [output]);
  assert.deepEqual(reports.flatMap(data=>data.playedLeg?[data.playedLeg]:[]),['candidate']);
  assert.ok(output[0].some(value=>value>0));
});
