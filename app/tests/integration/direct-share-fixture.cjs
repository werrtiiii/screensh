const { randomUUID, randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const os = require('node:os');
const { ipcMain, utilityProcess, MessageChannelMain } = require('electron');
const { io: connect } = require('../../../server/node_modules/socket.io-client');
const { createSignalingServer } = require('../../../server/server');
const { allocateRpcPortal, createMemberRoutes } = require('../../main/member-routes.cjs');
const { createTunnelForwarder } = require('../../main/tunnel-forwarder.cjs');
const { createDirectSharePublisher } = require('../../main/direct-share-publisher.cjs');

async function createDirectShareFixture({ receiveOffer, closeReceiver, startBrowserViewer, extraBrowserViewers = [], nativeView = false }) {
  const { createMediaTunnel } = await import('../../renderer/media-tunnel.mjs');
  const { advertiseDirectShare } = await import('../../renderer/direct-share-receiver.mjs');
  const resources = path.resolve(__dirname, '../../res'), cli = path.join(resources, 'easytier-cli.exe');
  const base = `10.247.${randomBytes(1)[0]}`, ips = Array.from({length:2+extraBrowserViewers.length},(_,i)=>`${base}.${i+1}`);
  if (Object.values(os.networkInterfaces()).flat().some(nic => ips.includes(nic?.address))) throw Error('测试地址被占用');
  const identity = `direct-test-${randomUUID()}`, listener = await allocateRpcPortal();
  const children = [], forwarders = [], clients = [], ipcMethods = [];
  let viewerTunnel;
  let nativeWatch;
  let server, io, host, viewer, id, closed;
  const publishers = [], viewerSenders = new Map(extraBrowserViewers.map(({sender},i)=>[sender,i+2]));
  let diagnostics = '';
  async function close() {
    return closed ||= (async () => {
      for (const socket of clients) socket.disconnect();
      if (io) await new Promise(resolve => io.close(resolve));
      await Promise.all(publishers.map(entry=>entry.publisher.close()));
      await viewerTunnel?.close();
      nativeWatch?.close();
      for (const channel of ipcMethods) ipcMain.removeHandler(channel);
      await Promise.all(forwarders.map(forwarder => forwarder.clear()));
      await Promise.all(children.map(async child => {
        if (child.exitCode !== null || child.signalCode) return;
        const exited = once(child, 'close'); child.kill(); await exited;
      }));
    })();
  }
  const request = async (socket, event, payload) => {
    const result = await socket.timeout(7500).emitWithAck(event, payload);
    if (!result?.ok) throw Error(result?.message || '直连信令无效');
    return result;
  };
  try {
    for (const [i, virtualIp] of ips.entries()) {
      const portal = await allocateRpcPortal(), instance = randomUUID(), context = { portal, instance, noTun:true, virtualIp };
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('ET_')));
      const child = spawn(path.join(resources, 'easytier-core-no-tun.exe'), [
        '-i', virtualIp+'/24', '--no-tun','true','--network-name',identity,'--network-secret',identity,
        '--instance-name',instance,'--rpc-portal',portal,'--bind-device','false','--disable-p2p','true',
        '--disable-ipv6','true','--disable-upnp','--stun-servers','--stun-servers-v6',
        ...(i ? ['--no-listener','-p','udp://'+listener] : ['-l','udp://'+listener]),
      ], { windowsHide:true, env, stdio:['ignore','pipe','pipe'] });
      children.push(child);
      child.on('error', error => { diagnostics = error.message; });
      for (const pipe of [child.stdout, child.stderr]) pipe.on('data', data => { diagnostics = (diagnostics + data).slice(-4000); });
      const forwarder = createTunnelForwarder({ exe:cli, getContext:()=>context }); forwarders.push(forwarder);
      const other = ips[0];
      if (i>0) {
        if (startBrowserViewer && i===1) {
          for (const [channel, method] of Object.entries({
            'open-tunnel-scope':'open', 'expose-tunnel-port':'expose', 'forward-tunnel-port':'forward', 'close-tunnel-scope':'close',
          })) {
            ipcMain.handle(channel, (event, ...args) => forwarders[viewerSenders.get(event.sender.id)||1][method](...args));
            ipcMethods.push(channel);
          }
        } else if (!startBrowserViewer) {
          viewerTunnel = createMediaTunnel(other, true, {
            openTunnelScope: async ip=>forwarder.open(ip),
            exposeTunnelPort: (...args)=>forwarder.expose(...args),
            forwardTunnelPort: (...args)=>forwarder.forward(...args, false),
            closeTunnelScope: scope=>forwarder.close(scope),
          });
        }
        const routes = createMemberRoutes({exe:cli,getContext:()=>context}), deadline = Date.now()+15000;
        while (!(await routes.read()).rows.some(row => row.ip===other)) {
          if (Date.now()>deadline) throw Error('EasyTier 测试节点未连接：'+diagnostics);
          await new Promise(resolve => setTimeout(resolve,100));
        }
      }
    }
    if(nativeView){
      const mainModule=process.env.SCREENSH_TEST_PACKAGED_APP
        ?path.join(path.resolve(process.env.SCREENSH_TEST_PACKAGED_APP),'main/native-direct-watch.cjs')
        :'../../main/native-direct-watch.cjs';
      nativeWatch=require(mainModule).createNativeDirectWatch({utilityProcess,MessageChannelMain,forwarder:forwarders[1]});
      ipcMain.handle('open-native-direct-watch',(event,input)=>nativeWatch.open({...input,sender:event.sender,virtualIp:ips[1],noTun:true}));
      ipcMain.handle('close-native-direct-watch',(_event,id)=>nativeWatch.close(id));
      ipcMethods.push('open-native-direct-watch','close-native-direct-watch');
    }
    ({server,io}=createSignalingServer({initialPeers:'test.example:11010'}));
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const member = (userName, virtualIp) => ({
      userName, virtualIp, channelId:'main', identity:randomBytes(32).toString('hex'), easytierPeers:['tcp://test.example:11010'],
    });
    async function join(payload) {
      const socket = connect(url, { transports:['websocket'], reconnection:false, forceNew:true });
      clients.push(socket); await once(socket,'connect');
      await request(socket,'join-server',payload);
      return socket;
    }
    host = await join(member('共享者', ips[0]));
    await request(host,'start-sharing',{directShare:true,directMulti:extraBrowserViewers.length>0,shareAudio:true});
    if (startBrowserViewer) {
      id = await startBrowserViewer({ url, member:member('观众', ips[1]), target:host.id, hostIp:ips[0] });
    } else {
      viewer = await join(member('观众', ips[1]));
      viewer.on('direct-share-ended', event => { if (event.id===id) closeReceiver(); });
      viewer.on('direct-share-offer', async (event, ack) => {
        if (event.id!==id || event.from!==host.id) return ack({});
        try {
          const offer = await viewerTunnel.remoteDescription({type:'offer',sdp:event.sdp});
          const answer = await receiveOffer(offer.sdp);
          ack({sdp:await advertiseDirectShare(viewerTunnel,{type:'answer',sdp:answer},ips[1])});
        } catch (error) { console.error('DIRECT_VIEWER',error.message); ack({}); }
      });
      ({id}=await request(viewer,'direct-share-watch',{target:host.id}));
    }
    async function addPublisher(sessionId, virtualIp, onEnd) {
      const publisher = await createDirectSharePublisher({
        peer:{id:sessionId,virtualIp},virtualIp:ips[0],noTun:true,forwarder:forwarders[0],
        async sendOffer(offer) {
          try { publisher.accept({id:sessionId,sdp:(await request(host,'direct-share-offer',offer)).sdp}); }
          catch (error) { console.error('DIRECT_PUBLISHER',error.message); publisher.accept({id:sessionId,sdp:null}); }
        },
        onEnd,
      });
      publishers.push({ id:sessionId, publisher });
    }
    await addPublisher(id,ips[1],closeReceiver);
    for (const [index,extra] of extraBrowserViewers.entries()) {
      const viewerIp=ips[index+2];
      const extraId=await extra.start({url,member:member('观众 '+(index+2),viewerIp),target:host.id,hostIp:ips[0]});
      await addPublisher(extraId,viewerIp,extra.close);
    }
    return {
      url:publishers[0].publisher.url,
      outputs:publishers.map(({id,publisher})=>({id,url:publisher.url,end:()=>request(host,'direct-share-end',{id})})),
      end:()=>request(host,'direct-share-end',{id}),
      close,
      getViewerForwarder:sender=>forwarders[viewerSenders.get(sender)||1],
      viewerIp:sender=>ips[viewerSenders.get(sender)||1],
    };
  } catch (error) { await close(); throw error; }
}

module.exports = { createDirectShareFixture };
