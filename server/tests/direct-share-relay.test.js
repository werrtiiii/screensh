const test = require('node:test');
const assert = require('node:assert/strict');
const { createDirectShareSignaling } = require('../direct-share.cjs');

function fixture() {
  let clock = 1000;
  const members = new Map(), events = [], sockets = new Map();
  const io = { sockets:{sockets}, to:id=>({emit:(event,data)=>events.push({id,event,data})}) };
  const signaling = createDirectShareSignaling({ members, io, now:()=>clock });
  function member(id, address, isSharing = false) {
    const ip = `10.144.2.${address}`;
    const user = { key:id, channelId:'main', channelJoinedOrder:address, virtualIp:ip, isSharing,
      ...(isSharing ? {directShare:'share-1',directCodec:'h264',directRelayVersion:1} : {}) };
    members.set(id,user);
    const handlers = {};
    const sdp = `v=0\r\nc=IN IP4 0.0.0.0\r\na=candidate:1 1 UDP 1 ${ip} 55000 typ host\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n`;
    sockets.set(id,{timeout:()=>({emitWithAck:async()=>({sdp})})});
    signaling.bind({id},()=>user,(event,handler)=>{handlers[event]=handler;});
    return {id,ip,sdp, send:(event,data)=>handlers[`direct-share-${event}`](data)};
  }
  const a=member('a',1,true), b=member('b',2), c=member('c',3), d=member('d',4);
  const watch=(viewer, allowRelay=false, confirmPlayback=false)=>viewer.send('watch',{target:a.id,relayVersion:1,allowRelay,confirmPlayback,videoCodecs:['h264']});
  const routes=(viewer, ...peers)=>viewer.send('relay-routes',{rows:peers.map(([peer,route])=>({ip:peer.ip,route}))});
  async function ready(publisher, viewer, share) {
    await publisher.send('offer',{id:share.id,sdp:publisher.sdp});
    await viewer.send('relay-ready',{id:share.id});
  }
  return {a,b,c,d,watch,routes,ready,events,advance:delta=>{clock+=delta;},tick:()=>signaling.tick()};
}

test('relay requires consent, stable first-hand upstream, mutual P2P and one free slot', async()=>{
  const {a,b,c,d,watch,ready,routes,events} = fixture();
  const upstream = await watch(b,true);
  await ready(a,b,upstream);
  routes(b,[c,'p2p'],[d,'p2p']);
  routes(c,[b,'p2p']);
  routes(d,[b,'p2p'],[c,'p2p']);
  const [first, second] = await Promise.all([watch(c,true),watch(d)]);
  assert.equal(first.from,b.id);
  assert.equal(second.from,a.id);
  await ready(b,c,first);
  routes(c,[b,'relay(2)'],[d,'p2p']);
  assert.ok(events.some(({id,event,data})=>id===b.id && event==='direct-share-ended' && data.id===first.id));
  assert.ok(events.some(({id,event,data})=>id===a.id && event==='direct-share-request' && data.viewer===c.id));
});

test('a one-way report does not reserve a relay and an expired report releases it',async()=>{
  const {a,b,c,d,watch,ready,routes,events,advance,tick} = fixture();
  await ready(a,b,await watch(b,true));
  routes(b,[c,'p2p'],[d,'p2p']);
  assert.equal((await watch(c)).from,a.id);
  routes(d,[b,'p2p']);
  const relay=await watch(d);
  assert.equal(relay.from,b.id);
  advance(8000);tick();
  await assert.rejects(b.send('offer',{id:relay.id,sdp:b.sdp}),/失效/);
  assert.ok(events.some(({id,event,data})=>id===d.id && event==='direct-share-ended' && data.id===relay.id));
});

test('periodic planning reacts to P2P punch-through and origin route changes and commits before closing the old stream', async()=>{
  const {a,b,c,watch,ready,routes,events,advance,tick}=fixture();
  routes(a,[b,'p2p'],[c,'p2p']);
  routes(b,[a,'p2p']);
  routes(c,[a,'p2p']);
  await ready(a,b,await watch(b,true));
  const direct=await watch(c);
  await ready(a,c,direct);
  tick();
  routes(a,[b,'p2p'],[c,'p2p']);
  routes(b,[a,'p2p'],[c,'p2p']);
  routes(c,[a,'p2p'],[b,'p2p']);
  advance(5000); tick();
  const change=events.find(({id,event})=>id===b.id&&event==='direct-share-relay-request');
  assert.ok(change,'B↔C punched through to P2P, allowing a planned move to B');
  assert.ok(!events.some(({event,data})=>event==='direct-share-ended'&&data.id===direct.id));
  await ready(b,c,change.data);
  const commit=events.findIndex(({id,event,data})=>id===c.id&&event==='direct-share-relay-commit'&&data.id===change.data.id);
  const close=events.findIndex(({id,event,data})=>id===c.id&&event==='direct-share-ended'&&data.id===direct.id);
  assert.ok(commit>=0 && close>commit);
});

test('enabling allowRelay later triggers replanning and failed open cleans up viewer slot', async()=>{
  const {a,b,c,d,watch,ready,routes,events,advance,tick}=fixture();
  routes(a,[b,'p2p'],[c,'p2p']);
  routes(b,[a,'p2p'],[c,'p2p']);
  routes(c,[a,'p2p'],[b,'p2p']);
  const bWatch = await watch(b,false);
  await ready(a,b,bWatch);
  const direct=await watch(c);
  await ready(a,c,direct);
  tick();
  assert.equal(events.filter(({event})=>event==='direct-share-relay-request').length,0);
  b.send('relay-consent',{watchId:bWatch.watchId,allowRelay:true});
  advance(5000); tick();
  assert.ok(events.some(({id,event})=>id===b.id&&event==='direct-share-relay-request'));

  // Failed watch must leave viewer slot clean so subsequent watch succeeds
  await assert.rejects(d.send('watch',{target:a.id,relayVersion:1,videoCodecs:['bad']}), /无效/);
  const dWatch = await watch(d);
  assert.ok(dWatch?.id);
});

test('a planned migration releases its old leg only after the viewer confirms playback',async()=>{
  const {a,b,c,watch,ready,routes,events,advance,tick}=fixture();
  routes(a,[b,'p2p'],[c,'p2p']); routes(b,[a,'p2p']); routes(c,[a,'p2p']);
  await ready(a,b,await watch(b,true));
  const direct=await watch(c,false,true);
  await ready(a,c,direct);
  advance(60000);
  routes(a,[b,'p2p'],[c,'p2p']); routes(b,[a,'p2p']); routes(c,[a,'p2p']); tick();
  advance(60000);
  routes(a,[b,'p2p'],[c,'relay(2)']); routes(b,[a,'p2p'],[c,'p2p']); routes(c,[a,'relay(2)'],[b,'p2p']);
  tick();
  const change=events.find(({event})=>event==='direct-share-relay-request').data;
  const ended=id=>events.some(x=>x.event==='direct-share-ended' && x.data.id===id);
  await ready(b,c,change);
  assert.ok(events.some(x=>x.event==='direct-share-relay-commit' && x.data.id===change.id && x.data.provisional));
  assert.equal(ended(direct.id),false);
  assert.throws(()=>b.send('relay-presented',{id:change.id}),/失效/);
  c.send('relay-presented',{id:change.id});
  c.send('relay-presented',{id:change.id});
  assert.equal(ended(direct.id),true);
});

test('periodic planning uses an available donor when another donor is cooling down', async()=>{
  const {a,b,c,d,watch,ready,routes,events,advance,tick}=fixture();
  advance(59000);
  routes(a,[b,'p2p'],[c,'p2p'],[d,'p2p']);
  routes(d,[a,'p2p']);
  routes(b,[a,'p2p'],[c,'p2p']);
  routes(c,[a,'p2p'],[b,'p2p']);
  await ready(a,d,await watch(d,true));
  await ready(a,b,await watch(b,true));
  const relay=await watch(c);
  assert.equal(relay.from,b.id);
  await ready(b,c,relay);
  tick();
  b.send('end',{id:relay.id});
  const fallback=events.findLast(({id,event,data})=>id===a.id && event==='direct-share-request' && data.viewer===c.id);
  await ready(a,c,fallback.data);

  routes(a,[b,'p2p'],[c,'relay(2)'],[d,'p2p']);
  routes(d,[a,'p2p'],[c,'p2p']);
  routes(c,[a,'relay(2)'],[b,'p2p'],[d,'p2p']);
  const before=events.length;
  advance(1000);
  tick();
  const requests=events.slice(before).filter(({event})=>event==='direct-share-relay-request');
  assert.deepEqual(requests.map(({id,data})=>[id,data.viewer]),[[d.id,c.id]]);
});

test('change to an unknown downstream route between negotiation and commit stops the relay',async()=>{
  const {a,b,c,watch,ready,routes,events}=fixture();
  await ready(a,b,await watch(b,true));
  routes(b,[c,'p2p']); routes(c,[b,'p2p']);
  const relay=await watch(c);
  await b.send('offer',{id:relay.id,sdp:b.sdp});
  routes(b,[c,'—']);
  assert.throws(()=>c.send('relay-ready',{id:relay.id}),/失效/);
  assert.ok(events.some(({id,event,data})=>id===b.id&&event==='direct-share-ended'&&data.id===relay.id));
  assert.ok(events.some(({id,event,data})=>id===a.id&&event==='direct-share-request'&&data.viewer===c.id));
});

test('a viewer already receiving a relay never feeds a second layer',async()=>{
  const {a,b,c,d,watch,ready,routes}=fixture();
  await ready(a,b,await watch(b,true));
  routes(b,[c,'p2p']); routes(c,[b,'p2p'],[d,'p2p']); routes(d,[c,'p2p']);
  const relayed=await watch(c,true);
  assert.equal(relayed.from,b.id);
  await ready(b,c,relayed);
  assert.equal((await watch(d)).from,a.id);
});

test('planner finds two pairs even when the first candidate would block both',()=>{
  const {planRelay}=require('../direct-share-relay-plan.cjs');
  const [a,b,c,d]=['a','b','c','d'].map(viewer=>({viewer}));
  const result=planRelay([a,b,c,d],new Map([['a',[b,c]],['b',[d]]]),()=> 'p2p');
  assert.deepEqual(result,new Map([['c','a'],['d','b']]));
});
