const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { io: connect } = require('socket.io-client');
const { createSignalingServer } = require('../server');

const request = (socket, event, payload) => socket.timeout(3000).emitWithAck(event, payload);
const sdp = (ip) => `v=0\r\nc=IN IP4 0.0.0.0\r\na=candidate:1 1 UDP 2122260223 ${ip} 55000 typ host\r\n`;

test('direct sharing admits more than four viewers and expires each session independently', async t => {
  const { server, io } = createSignalingServer({ initialPeers:'test.example:11010' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`, clients = [];
  t.after(async () => { clients.forEach(socket => socket.disconnect()); await new Promise(resolve => io.close(resolve)); });
  async function client(name, suffix, channelId = 'main') {
    const socket = connect(url, { transports:['websocket'], reconnection:false }); clients.push(socket);
    await once(socket, 'connect');
    assert.equal((await request(socket, 'join-server', {
      userName:name, identity:randomBytes(32).toString('hex'), virtualIp:`10.144.2.${suffix}`, channelId, easytierPeers:['tcp://test.example:11010'],
    })).ok, true);
    return socket;
  }
  const host=await client('Host',1), viewer=await client('Viewer',2), extra=await client('Extra',3), outside=await client('Lobby',4,null);
  assert.equal((await request(host,'start-sharing',{shareAudio:true})).ok,true);
  assert.equal((await request(viewer,'direct-share-watch',{target:host.id})).ok,false,'regular MediaMTX shares cannot be claimed');
  assert.equal((await request(host,'start-sharing',{shareAudio:true,directShare:true})).ok,true);
  const legacy=await request(viewer,'direct-share-watch',{target:host.id});
  assert.equal(legacy.ok,true);
  const legacyExtra=await request(extra,'direct-share-watch',{target:host.id});
  assert.equal(legacyExtra.ok,true,'direct sharing does not require a multi-viewer flag');
  assert.equal((await request(host,'direct-share-end',{id:legacy.id})).ok,true);
  assert.equal((await request(host,'direct-share-end',{id:legacyExtra.id})).ok,true);
  assert.equal((await request(host,'start-sharing',{shareAudio:true,directShare:true})).ok,true);
  assert.equal((await request(outside,'direct-share-watch',{target:host.id})).ok,false);
  const incoming=once(host,'direct-share-request');
  const watch=await request(viewer,'direct-share-watch',{target:host.id});assert.equal(watch.ok,true);
  assert.deepEqual((await incoming)[0],{id:watch.id,viewer:viewer.id,virtualIp:'10.144.2.2'});
  const next=await request(extra,'direct-share-watch',{target:host.id});
  assert.equal(next.ok,true);
  assert.notEqual(next.id,watch.id);
  assert.equal((await request(extra,'direct-share-watch',{target:host.id})).ok,false);
  for (let i=5;i<10;i++) {
    const guest=await client('Guest'+i,i);
    assert.equal((await request(guest,'direct-share-watch',{target:host.id})).ok,true);
  }
  await assert.rejects(extra.timeout(200).emitWithAck('direct-share-fallback',{target:host.id}), /timed out/);
  assert.equal((await request(extra,'direct-share-offer',{id:watch.id,sdp:sdp('10.144.2.3')})).ok,false);
  assert.equal((await request(host,'direct-share-offer',{id:watch.id,sdp:sdp('10.0.0.16')})).ok,false);
  let delivered=0;
  viewer.once('direct-share-offer',(offer,answer)=>{delivered++;assert.equal(offer.id,watch.id);answer({sdp:sdp('10.144.2.2')});});
  const answer=await request(host,'direct-share-offer',{id:watch.id,sdp:sdp('10.144.2.1')});
  assert.equal(answer.sdp,sdp('10.144.2.2'));assert.equal(delivered,1);
  assert.equal((await request(host,'direct-share-offer',{id:watch.id,sdp:sdp('10.144.2.1')})).ok,false);
  const closed=once(host,'direct-share-ended');
  assert.equal((await request(viewer,'switch-channel',{channelId:null})).ok,true);
  assert.equal((await closed)[0].id,watch.id);
  const pendingOffer=new Promise(resolve=>extra.once('direct-share-offer',(_event,ack)=>resolve(ack)));
  // OBS can send an SDP offer without candidates and initiate ICE itself.
  const pendingAnswer=request(host,'direct-share-offer',{id:next.id,sdp:'v=0\r\nc=IN IP4 0.0.0.0\r\n'});
  const ack=await pendingOffer;
  const stopped=once(extra,'direct-share-ended');
  assert.equal((await request(host,'stop-sharing',{})).ok,true);
  assert.equal((await stopped)[0].id,next.id);
  ack({sdp:sdp('10.144.2.3')});
  assert.equal((await pendingAnswer).ok,false,'a late answer cannot reactivate a stopped stream');

  const startAv1=await request(host,'start-sharing',{directShare:true,directCodec:'av1'});
  assert.equal(startAv1.ok,true);
  assert.equal((await request(extra,'direct-share-watch',{target:host.id,videoCodecs:['h264']})).ok,false);
  assert.equal((await request(extra,'direct-share-watch',{target:host.id,videoCodecs:'av1'})).ok,false);
  const av1Watch=await request(extra,'direct-share-watch',{target:host.id,videoCodecs:['h264','av1']});
  assert.equal(av1Watch.ok,true);
  const videoOffer=codec=>sdp('10.144.2.1')+`m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 ${codec}/90000\r\n`;
  assert.equal((await request(host,'direct-share-offer',{id:av1Watch.id,sdp:videoOffer('H264')})).ok,false);
  extra.once('direct-share-offer',(_offer,answer)=>answer({sdp:sdp('10.144.2.3')}));
  assert.equal((await request(host,'direct-share-offer',{id:av1Watch.id,sdp:videoOffer('AV1')})).ok,true);

  assert.equal((await request(host,'start-sharing',{directShare:true,directCodec:'av1',directCodecFallback:true})).ok,true);
  assert.equal((await request(viewer,'switch-channel',{channelId:'main'})).ok,true);
  const old=await request(extra,'direct-share-watch',{target:host.id,videoCodecs:['h264','av1']});
  assert.equal(old.ok,true);
  extra.once('direct-share-offer',(_offer,answer)=>answer({sdp:sdp('10.144.2.3')}));
  assert.equal((await request(host,'direct-share-offer',{id:old.id,sdp:videoOffer('AV1')})).ok,true);
  let switches=0, from='av1';
  host.on('direct-share-codec-request',(change,answer)=>{
    assert.deepEqual(change,{from,to:'h264'});
    switches++; answer({ok:true});
  });
  const obsolete=once(extra,'direct-share-ended');
  const compatible=await request(viewer,'direct-share-watch',{target:host.id,videoCodecs:['h264']});
  assert.equal(compatible.ok,true);
  assert.equal((await obsolete)[0].id,old.id);
  assert.equal((await request(host,'direct-share-offer',{id:old.id,sdp:videoOffer('AV1')})).ok,false);
  viewer.once('direct-share-offer',(_offer,answer)=>answer({sdp:sdp('10.144.2.2')}));
  assert.equal((await request(host,'direct-share-offer',{id:compatible.id,sdp:videoOffer('H264')})).ok,true);
  assert.equal((await request(extra,'direct-share-watch',{target:host.id,videoCodecs:['h264','av1']})).ok,true);
  assert.equal(switches,1);

  assert.equal((await request(host,'start-sharing',{directShare:true,directCodec:'av1',directCodecFallback:true})).ok,true);
  const av1Only=await request(extra,'direct-share-watch',{target:host.id,videoCodecs:['av1']});
  assert.equal(av1Only.ok,true);
  assert.equal((await request(host,'direct-share-fallback-encoder',{})).ok,false);
  await request(extra,'direct-share-end',{id:av1Only.id});
  const viewerCaps=await request(viewer,'direct-share-watch',{target:host.id,videoCodecs:['h264','av1']});
  assert.equal(viewerCaps.ok,true);
  assert.equal((await request(host,'direct-share-fallback-encoder',{})).ok,true);
  assert.equal(switches,2);

  from='hevc';
  assert.equal((await request(host,'start-sharing',{directShare:true,directCodec:'hevc',directCodecFallback:true})).ok,true);
  const hevcWatch=await request(extra,'direct-share-watch',{target:host.id,videoCodecs:['h264','hevc','av1']});
  assert.equal(hevcWatch.ok,true);
  assert.equal((await request(host,'direct-share-offer',{id:hevcWatch.id,sdp:videoOffer('AV1')})).ok,false);
  extra.once('direct-share-offer',(_offer,answer)=>answer({sdp:sdp('10.144.2.3')}));
  assert.equal((await request(host,'direct-share-offer',{id:hevcWatch.id,sdp:videoOffer('H265')})).ok,true);
  const obsoleteHevc=once(extra,'direct-share-ended');
  const oldViewer=await request(viewer,'direct-share-watch',{target:host.id});
  assert.equal(oldViewer.ok,true);
  assert.equal((await obsoleteHevc)[0].id,hevcWatch.id);
  viewer.once('direct-share-offer',(_offer,answer)=>answer({sdp:sdp('10.144.2.2')}));
  assert.equal((await request(host,'direct-share-offer',{id:oldViewer.id,sdp:videoOffer('H264')})).ok,true);
  assert.equal(switches,3);
});

test('authenticated signal reconnect preserves established direct media on both sides', async t => {
  const {server,io}=createSignalingServer({initialPeers:'test.example:11010'});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const url=`http://127.0.0.1:${server.address().port}`, clients=[];
  t.after(async()=>{clients.forEach(socket=>socket.disconnect()); await new Promise(resolve=>io.close(resolve));});
  const profile=(name,n)=>({userName:name,identity:randomBytes(32).toString('hex'),virtualIp:`10.144.12.${n}`,channelId:'main',easytierPeers:['tcp://test.example:11010']});
  async function join(payload) {
    const socket=connect(url,{transports:['websocket'],reconnection:false}); clients.push(socket);
    await once(socket,'connect');
    const result=await request(socket,'join-server',payload);
    assert.equal(result.ok,true,result.message);
    return {socket,result};
  }
  const hostProfile=profile('Host',1), viewerProfile=profile('Viewer',2);
  const {socket:host}=await join(hostProfile), {socket:viewer}=await join(viewerProfile);
  const update=once(viewer,'server-update');
  await request(host,'start-sharing',{directShare:true,directResume:true});
  const share=(await update)[0].users.find(u=>u.socketId===host.id).directShareId;
  const watch=await request(viewer,'direct-share-watch',{target:host.id,directResume:true});
  viewer.once('direct-share-offer',(_offer,answer)=>answer({sdp:sdp(viewerProfile.virtualIp)}));
  assert.equal((await request(host,'direct-share-offer',{id:watch.id,sdp:sdp(hostProfile.virtualIp)})).ok,true);
  const oldHost=host.id, oldViewer=viewer.id;
  const hostOffline=once(viewer,'server-update');
  host.io.engine.close();
  assert.ok((await hostOffline)[0].suspendedDirectShares.some(u=>u.socketId===oldHost&&u.directShareId===share));
  const {socket:unrelated,result:unrelatedJoin}=await join({...profile('Other',3),resumeDirectFrom:oldHost});
  assert.equal(unrelatedJoin.directResume,undefined);
  assert.equal((await request(unrelated,'direct-share-end',{id:watch.id})).ok,true);
  const {socket:hostAgain,result:hostJoin}=await join({...hostProfile,resumeDirectFrom:oldHost});
  assert.equal(hostJoin.users.find(u=>u.socketId===hostAgain.id).directShareId,share);
  const viewerOffline=once(hostAgain,'server-update');
  viewer.io.engine.close(); await viewerOffline;
  const {socket:viewerAgain,result:viewerJoin}=await join({...viewerProfile,resumeDirectFrom:oldViewer});
  assert.deepEqual(viewerJoin.directResume.watch,{target:hostAgain.id,active:watch.id});
  assert.deepEqual(hostJoin.directResume.outputs,[watch.id]);
  const replaced=once(hostAgain,'disconnect');
  const {socket:hostThird,result:thirdJoin}=await join({...hostProfile,resumeDirectFrom:hostAgain.id});
  await replaced;
  assert.equal(thirdJoin.users.find(u=>u.socketId===hostThird.id).directShareId,share);
  assert.deepEqual(thirdJoin.directResume.outputs,[watch.id]);
  const ended=once(hostThird,'direct-share-ended');
  await request(viewerAgain,'direct-share-end',{id:watch.id});
  assert.equal((await ended)[0].id,watch.id);
});
