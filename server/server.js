const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomUUID, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } = require('crypto');
const derivePassword = require('util').promisify(scrypt);
const { isIPv4 } = require('net');
const { Server } = require('socket.io');
const proxyaddr = require('proxy-addr');
const { normalizePeers } = require('./easytier-peers.cjs');
const { cleanLolPingEndpoint } = require('./lolping-protocol.cjs');
const { createChatStore } = require('./chat-store.cjs');
const { createDirectShareSignaling } = require('./direct-share.cjs');
const { createWebShare } = require('./web-share.cjs');
const {normalizeNetwork,externalRelayStatus,privateIp,relayEndpoint}=require('./network-settings.cjs');

function createSignalingServer({ stateFile = null, initialPeers = process.env.SCREENSH_EASYTIER_PEERS, trustedProxies = process.env.SCREENSH_TRUST_PROXY || 'loopback', disconnectGraceMs = 6000, presenceTtlMs = 45000, presenceSweepMs = 5000, temporaryChannelIdleMs = 300000, mediaMtxEndpoints = null, webShareResumeMs = 300000, webShareMaxViewers = 10 } = {}) {
  const uptimeStart = performance.now();
  const dataDir = stateFile ? path.dirname(stateFile) : null;
  const mediaDir = dataDir ? path.join(dataDir, 'media') : null;
  const imageIds = new Map(), images = new Map();
  function imageRef(data) {
    if (!data) return null;
    let ref = imageIds.get(data);
    if (!ref) { ref = 'image:' + createHash('sha256').update(data).digest('hex') + '.' + imageExtension(data); imageIds.set(data, ref); images.set(ref, data); }
    return ref;
  }
  let saved = { version: 2, createdAt: Date.now(), serverId: randomUUID(), owner: null, admins: [], userProfiles: {}, serverIcon: null, channels: [{ id: 'main', name: '主频道' }] };
  if (stateFile && fs.existsSync(stateFile)) {
    saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (saved.version !== 2 || !/^[a-f0-9-]{36}$/.test(saved.serverId) || !Array.isArray(saved.admins)
      || !Array.isArray(saved.channels) || !saved.channels.some(c => c.id === 'main')
      || (saved.password && (!/^[a-f0-9]{32}$/.test(saved.password.salt) || !/^[a-f0-9]{64}$/.test(saved.password.hash)))) throw new Error('服务器状态文件无效，请从备份恢复');
  }
  if (!saved.userProfiles || typeof saved.userProfiles !== 'object' || Array.isArray(saved.userProfiles)) saved.userProfiles = {};
  if (!Number.isFinite(saved.createdAt) || saved.createdAt <= 0) saved.createdAt = Date.now();
  if (!saved.memberHistory || typeof saved.memberHistory !== 'object' || Array.isArray(saved.memberHistory)) saved.memberHistory = {};
  if (typeof saved.serverName !== 'string' || !saved.serverName.trim()) saved.serverName = '0091 Server';
  if(typeof saved.videoRelayEnabled!=='boolean')saved.videoRelayEnabled=true;
  if(!saved.networkSettings)saved.networkSettings={name:'screensh-'+saved.serverId,secret:process.env.SCREENSH_NETWORK_SECRET||'screensh-p2p',dhcp:false,relayHost:'',relayPort:8889,publicUrl:process.env.SCREENSH_PUBLIC_URL||''};
  if(saved.networkSettings.publicUrl===undefined)saved.networkSettings.publicUrl=process.env.SCREENSH_PUBLIC_URL||'';
  if(!saved.networkRevision)saved.networkRevision=randomUUID();
  if (saved.serverIcon && !isImageData(saved.serverIcon)) saved.serverIcon = readImageReference(saved.serverIcon);
  saved.channels = saved.channels.map(channel => ({ ...channel, voiceBitrate: [24, 32, 64, 96].includes(channel.voiceBitrate) ? channel.voiceBitrate : 32, icon: channel.icon && !isImageData(channel.icon) ? readImageReference(channel.icon) : channel.icon || null }));
  saved.channels = saved.channels.map(channel => ({ ...channel, temporary: channel.id !== 'main' && channel.temporary === true }));
  for (const channel of saved.channels) if (channel.password && (!/^[a-f0-9]{32}$/.test(channel.password.salt) || !/^[a-f0-9]{64}$/.test(channel.password.hash))) throw new Error('频道密码配置无效，请从备份恢复');
  for (const [key, profile] of Object.entries(saved.userProfiles)) {
    if (profile?.avatar && !isImageData(profile.avatar)) profile.avatar = readImageReference(profile.avatar);
    if (!profile?.avatar) delete saved.userProfiles[key];
  }
  function imageExtension(data) {
    return ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' })[data.match(/^data:(image\/[^;]+);/)?.[1]] || 'bin';
  }
  function readImageReference(reference) {
    if (!mediaDir || typeof reference !== 'string') return null;
    const file = path.resolve(dataDir, reference);
    if (!file.startsWith(path.resolve(mediaDir) + path.sep) || !fs.existsSync(file)) return null;
    const ext = path.extname(file).toLowerCase();
    const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' })[ext];
    if (!mime) return null;
    const data = `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
    return isImageData(data) ? data : null;
  }
  function writeImage(reference, data) {
    if (!mediaDir || !data) return;
    const file = path.resolve(dataDir, reference);
    if (fs.existsSync(file)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', Buffer.from(data.split(',', 2)[1], 'base64'), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }
  function persist(next) {
    if (stateFile) {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const stateForDisk = { ...next, serverIcon: null, userProfiles: {}, channels: next.channels.map(channel => ({ ...channel, icon: null })) };
      for (const channel of next.channels) if (channel.icon) {
        const reference = 'media/' + imageRef(channel.icon).slice(6);
        writeImage(reference, channel.icon); stateForDisk.channels.find(item => item.id === channel.id).icon = reference;
      }
      if (next.serverIcon) {
        const reference = 'media/' + imageRef(next.serverIcon).slice(6);
        writeImage(reference, next.serverIcon); stateForDisk.serverIcon = reference;
      }
      for (const [key, profile] of Object.entries(next.userProfiles || {})) if (profile?.avatar) {
        const reference = 'media/' + imageRef(profile.avatar).slice(6);
        writeImage(reference, profile.avatar); stateForDisk.userProfiles[key] = { avatar: reference };
      }
      fs.writeFileSync(stateFile + '.tmp', JSON.stringify(stateForDisk, null, 2), { mode: 0o600 });
      fs.renameSync(stateFile + '.tmp', stateFile);
    }
    saved = next;
    const retained = new Set([next.serverIcon, ...next.channels.map(channel => channel.icon), ...Object.values(next.userProfiles || {}).map(p => p.avatar)].filter(Boolean));
    for (const [data, ref] of imageIds) if (!retained.has(data)) { imageIds.delete(data); images.delete(ref); }
  }
  // Deployment peers initialize new state; persisted room settings take precedence afterward.
  if (saved.easytierPeers == null && (initialPeers == null || typeof initialPeers === 'string' && !initialPeers.trim())) {
    throw new Error('请在部署配置中设置 SCREENSH_EASYTIER_PEERS 组网节点');
  }
  saved.easytierPeers = normalizePeers(saved.easytierPeers ?? initialPeers);
  persist(saved);
  const app = express(), server = http.createServer(app);
  app.set('trust proxy', trustedProxies);
  const io = new Server(server, { cors: { origin: '*', methods: ['GET', 'POST'] }, pingTimeout: 60000, pingInterval: 25000, maxHttpBufferSize: 28 * 1024 * 1024 });
  const members = new Map();
  const relayKey=randomBytes(32);
  const relay={status:()=>externalRelayStatus(saved.networkSettings,saved.videoRelayEnabled),reconcile:async()=>{},revalidate:async()=>{},stop:async()=>{}};
  const relayStatus=()=>relay.status();
  app.post('/media-relay/auth',express.json({limit:'16kb'}),(req,res)=>res.sendStatus(authorizeRelay(req.body,false)?204:403));
  function relayToken(socketId,channelId,streamPath,action){const payload=Buffer.from(JSON.stringify({socketId,channelId,path:streamPath,action,expires:Date.now()+120000})).toString('base64url');return payload+'.'+createHmac('sha256',relayKey).update(payload).digest('base64url');}
  function authorizeRelay(entry,active=false){
    try{
      if(!saved.videoRelayEnabled||!relay.status().ready||entry.protocol!=='webrtc'||typeof entry.token!=='string'||entry.token.length>2048)return false;
      const [payload,signature,...extra]=entry.token.split('.'),expected=createHmac('sha256',relayKey).update(payload).digest();
      const actual=Buffer.from(signature||'','base64url');if(extra.length||actual.length!==expected.length||!timingSafeEqual(actual,expected))return false;
      const grant=JSON.parse(Buffer.from(payload,'base64url'));
      const user=members.get(grant.socketId),publisher=[...members.values()].find(u=>u.relaySession?.path===grant.path);
      if(!user||!publisher||!user.channelId||user.channelId!==grant.channelId||publisher.channelId!==grant.channelId||entry.path!==grant.path||entry.action!==grant.action||(!active&&grant.expires<Date.now()))return false;
      return grant.action==='publish'?user===publisher:grant.action==='read'&&publisher.isSharing;
    }catch{return false;}
  }
  const chat = createChatStore({directory:dataDir ? path.join(dataDir,'chat') : null});
  const chatDownloads=new Map();
  app.get('/chat-files/:token',(req,res)=>{
    const entry=chatDownloads.get(req.params.token);
    if(!entry||entry.expires<Date.now()||!members.has(entry.socketId))return res.sendStatus(403);
    try{const file=chat.attachment(entry.id,entry.index);res.set('Cache-Control','no-store');res.set('X-Content-Type-Options','nosniff');
      if(entry.video){
        if(file.type!=='video/mp4')return res.sendStatus(415);
        res.set('Access-Control-Allow-Origin','*');res.type('video/mp4');
        if(file.path)return res.sendFile(path.resolve(file.path),{acceptRanges:true});
        const bytes=file.bytes;res.set('Accept-Ranges','bytes');
        if(req.headers.range){const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);let start=Number(match?.[1]||0),end=match?.[2]?Number(match[2]):bytes.length-1;
          if(match&&!match[1]&&match[2]){start=Math.max(0,bytes.length-Number(match[2]));end=bytes.length-1;}
          end=Math.min(end,bytes.length-1);
          if(!match||!match[1]&&!match[2]||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=bytes.length){res.set('Content-Range','bytes */'+bytes.length);return res.sendStatus(416);}
          res.status(206).set('Content-Range',`bytes ${start}-${end}/${bytes.length}`);return res.send(bytes.subarray(start,end+1));
        }
        return res.send(bytes);
      }
      if(file.path)res.download(file.path,file.name);else{res.attachment(file.name);res.type('application/octet-stream').send(file.bytes);}
    }catch{res.sendStatus(404);}
  });
  const chatTimer = setInterval(() => {try {if(chat.prune())io.to('members').emit('chat-trim',chat.info());}catch(error){console.error('聊天记录清理失败:',error.message);}},60000);
  chatTimer.unref(); server.on('close',()=>{clearInterval(chatTimer);chat.close();chatDownloads.clear();});
  // Presence-only sockets prove an existing identity without joining any media room.
  const appPresence = new Map();
  const appOnline = key => [...appPresence.values()].some(record => record.key === key && record.expires > Date.now());
  const presenceTimer = setInterval(() => {
    let changed = false;
    for (const [id, record] of appPresence) if (record.expires <= Date.now()) { appPresence.delete(id); changed = true; }
    if (changed) publish();
  }, presenceSweepMs);
  presenceTimer.unref();
  server.on('close', () => { clearInterval(presenceTimer); appPresence.clear(); });
  let channelEntrySequence = 0;
  // Keep sound presence slightly longer than the client's five-second retry window.
  // These records never grant media access or count as connected members.
  let webShare = null;
  const disconnectedMembers = new Map();
  const forgetDisconnected = key => {
    const record = disconnectedMembers.get(key);
    if (record) { clearTimeout(record.timer); directSharing.expire(record.socketId); }
    disconnectedMembers.delete(key);
  };
  server.on('close', () => { for (const key of disconnectedMembers.keys()) forgetDisconnected(key); webShare?.closeAll(); });
  const mutedIdentities = new Set();
  const interactionTimes = new Map();
  const interactionIds = new Set(['poop', 'tomato', 'egg', 'heart', 'bomb', 'cake', 'thumb', 'boxing', 'question']);
  const attempts = new Map();
  const channelAttempts = new Map(), temporaryTimers = new Map();
  let pendingChannelCreates = 0;
  server.on('close', () => { for (const entry of temporaryTimers.values()) clearTimeout(entry.timer); temporaryTimers.clear(); });
  const canSetChannelPassword = (user, channel) => role(user.key) === 'host' || channel.creator === user.key;
  const publicChannel = channel => ({ id: channel.id, name: channel.name, voiceBitrate: channel.voiceBitrate,
    icon: imageRef(channel.icon), temporary: !!channel.temporary, passwordRequired: !!channel.password,
    creatorId: saved.memberHistory[channel.creator]?.id || null });
  async function makeChannelPassword(enabled, password) {
    if (typeof enabled !== 'boolean') throw new Error('无效的频道密码设置');
    if (!enabled) return null;
    if (typeof password !== 'string' || !password.trim() || password.length > 128) throw new Error('频道密码需为 1 至 128 个字符，不能全为空格');
    const salt = randomBytes(16).toString('hex');
    return { salt, hash: (await derivePassword(password, salt, 32)).toString('hex') };
  }
  async function checkChannelAccess(socket, channelId, key, password, grants, returning) {
    if (channelId === null) return;
    const channel = saved.channels.find(item => item.id === channelId);
    if (!channel) throw new Error('频道不存在');
    const record = channel.password;
    if (!record || canSetChannelPassword({ key }, channel) || grants.get(channelId) === record.hash
      || returning?.channelId === channelId && returning.channelPasswordHash === record.hash) return;
    if (typeof password !== 'string' || !password.length) throw new Error('请输入频道密码');
    if (password.length > 128) throw new Error('频道密码不能超过 128 个字符');
    const ip = proxyaddr(socket.request, app.get('trust proxy fn')), now = Date.now();
    for (const [address, entry] of channelAttempts) if (entry.until <= now) channelAttempts.delete(address);
    const entry = channelAttempts.get(ip) || { count: 0, until: now + 60000 };
    if (entry.count >= 20 || channelAttempts.size >= 10000 && !channelAttempts.has(ip)) throw new Error('频道密码尝试过于频繁，请一分钟后重试');
    entry.count++; channelAttempts.set(ip, entry);
    const digest = await derivePassword(password, record.salt, 32);
    if (!socket.connected || !saved.channels.includes(channel) || channel.password !== record) throw new Error('频道设置已变更，请重试');
    if (!timingSafeEqual(digest, Buffer.from(record.hash, 'hex'))) throw new Error('频道密码错误');
    entry.count = Math.max(0, entry.count - 1); grants.set(channelId, record.hash);
  }
  function syncTemporaryChannels() {
    let changed = false;
    const channels = saved.channels.map(channel => {
      if (!channel.temporary || channel.id === 'main') return channel;
      const occupied = [...members.values()].some(user => user.channelId === channel.id);
      if (occupied && channel.emptySince != null || !occupied && !Number.isFinite(channel.emptySince)) {
        changed = true; return { ...channel, emptySince: occupied ? null : Date.now() };
      }
      return channel;
    });
    if (changed) persist({ ...saved, channels });
    for (const [id, entry] of temporaryTimers) {
      const channel = saved.channels.find(item => item.id === id);
      if (!channel?.temporary || channel.emptySince !== entry.since) { clearTimeout(entry.timer); temporaryTimers.delete(id); }
    }
    for (const channel of saved.channels) if (channel.temporary && Number.isFinite(channel.emptySince) && !temporaryTimers.has(channel.id)) {
      const since = channel.emptySince;
      const expire = () => {
        temporaryTimers.delete(channel.id);
        const current = saved.channels.find(item => item.id === channel.id);
        if (!current?.temporary || current.emptySince !== since || [...members.values()].some(user => user.channelId === channel.id)) return;
        try { persist({ ...saved, channels: saved.channels.filter(item => item.id !== channel.id) }); publish(); }
        catch (error) {
          console.error('临时频道清理失败，将稍后重试:', error.message);
          const retry = setTimeout(expire, 30000); retry.unref?.(); temporaryTimers.set(channel.id, { since, timer: retry });
        }
      };
      const timer = setTimeout(expire, Math.max(0, since + temporaryChannelIdleMs - Date.now()));
      timer.unref?.(); temporaryTimers.set(channel.id, { since, timer });
    }
  }
  const nameKey = name => name.normalize('NFKC').toLowerCase();
  function isImageData(value) {
    return typeof value === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(value) && value.length <= Math.ceil(2 * 1024 * 1024 / 3) * 4 + 64 && Buffer.byteLength(value.slice(value.indexOf(',') + 1), 'base64') <= 2 * 1024 * 1024;
  }
  function validateImage(value, label) {
    if (value === null || value === '') return null;
    if (!isImageData(value)) throw new Error(`${label}必须是 PNG、JPEG、WebP 或 GIF，且不能大于 2 MB`);
    return value;
  }
  async function checkAccess(socket, payload) {
    const name = payload?.userName;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 20 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('请填写有效名称（1 至 20 个字符）');
    const passwordRecord = saved.password;
    if (passwordRecord) {
      const now = Date.now(), ip = proxyaddr(socket.request, app.get('trust proxy fn'));
      for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key);
      const entry = attempts.get(ip) || { count: 0, until: now + 60000 };
      if (entry.count >= 20 || attempts.size >= 10000 && !attempts.has(ip)) throw new Error('密码尝试过于频繁，请一分钟后重试');
      entry.count++; attempts.set(ip, entry);
      if (typeof payload.password !== 'string' || !payload.password.length || payload.password.length > 128) throw new Error('请输入服务器密码');
      const digest = await derivePassword(payload.password, passwordRecord.salt, 32);
      if (saved.password !== passwordRecord) throw new Error('服务器密码已变更，请重新连接');
      if (!timingSafeEqual(digest, Buffer.from(passwordRecord.hash, 'hex'))) throw new Error('服务器密码错误');
      entry.count = Math.max(0, entry.count - 1);
    }
    const key = typeof payload?.identity === 'string' && /^[a-f0-9]{64}$/.test(payload.identity)
      ? createHash('sha256').update(payload.identity).digest('hex') : null;
    if ([...members.values()].some(u => nameKey(u.name) === nameKey(name.trim()) && u.key !== key)) throw new Error('名称已被使用，请换一个');
  }
  const role = key => key === saved.owner ? 'host' : saved.admins.includes(key) ? 'admin' : 'member';
  function historicalMembers() {
    const online = new Map([...members].map(([socketId, user]) => [user.key, { socketId, user }]));
    const softwareOnline = new Set([...appPresence.values()].filter(record => record.expires > Date.now()).map(record => record.key));
    return Object.entries(saved.memberHistory).map(([key, record]) => {
      const current = online.get(key);
      return { memberId: record.id, name: current?.user.name || record.name, socketId: current?.socketId || null,
        online: !!current || softwareOnline.has(key), inServer: !!current, role: role(key), avatar: imageRef(saved.userProfiles[key]?.avatar),
        channelId: current?.user.channelId ?? null, voiceMuted: !!current?.user.voiceMuted };
    });
  }
  const snapshot = () => ({ serverId: saved.serverId, serverName: saved.serverName, videoRelay:relayStatus(),networkSettings:{name:saved.networkSettings.name,dhcp:saved.networkSettings.dhcp,relayHost:saved.networkSettings.relayHost,relayPort:saved.networkSettings.relayPort,revision:saved.networkRevision}, lolping: 'easytier-udp-v1', channels: saved.channels.map(publicChannel), easytierPeers: saved.easytierPeers, passwordRequired: !!saved.password, serverIcon: imageRef(saved.serverIcon),
    directShareSupported: true, directRelayVersion:1, directResumeSupported:true, directHevcSupported:true, webShareSupported: 2,
    suspendedDirectShares: [...disconnectedMembers.values()].filter(({user})=>user.isSharing&&user.directShare&&user.directResume).map(({socketId,user})=>({socketId,channelId:user.channelId,directShareId:user.directShare})),
    serverStats: { users: members.size, maxUsers: 100, channels: saved.channels.length, uptimeMs: Math.max(0, performance.now() - uptimeStart), createdAt: saved.createdAt, serverTime: Date.now() },
    soundMembers: [...members.values(), ...[...disconnectedMembers.values()].map(record => record.user)].map(u => ({ memberId: u.memberId, channelId: u.channelId })),
    memberHistory: historicalMembers(),
    users: [...members].map(([socketId, u]) => ({ socketId, memberId: u.memberId, profileId: saved.memberHistory[u.key]?.id, name: u.name, virtualIp: u.virtualIp, videoRelay:u.isSharing&&u.relaySession?{...relayEndpoint(relay.status()),path:u.relaySession.path}:null,
      channelId: u.channelId, channelJoinedOrder: u.channelJoinedOrder, lolpingEndpoint: u.lolpingEndpoint || null, isSharing: u.isSharing, directShare: !!(u.isSharing && u.directShare), directShareId: u.isSharing ? u.directShare || null : null, directRelayVersion: u.isSharing ? u.directRelayVersion || 0 : 0, shareAudio: u.isSharing ? u.shareAudio ?? null : null, voiceEnabled: !!u.voiceEnabled, voiceDeafened: !!u.voiceDeafened, voiceMuted: !!u.voiceMuted, microphoneMuted: !u.voiceEnabled || !!u.microphoneMuted, accompanimentActive: !!u.voiceEnabled && !!u.accompanimentActive, voiceSpeaking: !!u.voiceEnabled && !u.voiceMuted && (!u.microphoneMuted || !!u.accompanimentActive) && !!u.voiceSpeaking, watchingId: u.watchingId || null, role: role(u.key), avatar: imageRef(saved.userProfiles[u.key]?.avatar) })) });
  const directSharing = createDirectShareSignaling({ members, io });
  const directRelayTimer = setInterval(directSharing.tick,500);
  directRelayTimer.unref();
  server.on('close',()=>clearInterval(directRelayTimer));
  const publish = () => {
    for (const [key,record] of disconnectedMembers) {
      if (record.user.channelId && !saved.channels.some(channel=>channel.id===record.user.channelId)) forgetDisconnected(key);
    }
    directSharing.prune();
    for(const user of members.values())if(user.relaySession?.channelId!==user.channelId)delete user.relaySession;
    void relay.revalidate();
    syncTemporaryChannels();
    for (const u of members.values()) {
      const target = members.get(u.watchingId);
      if ((!target?.isSharing || target.channelId !== u.channelId) &&
        ![...disconnectedMembers.values()].some(record=>record.socketId===u.watchingId && record.user.directResume && record.user.isSharing && record.user.channelId===u.channelId)) u.watchingId = null;
    }
    io.to('members').emit('server-update', snapshot());
  };
  const group = id => 'channel:' + id;
  syncTemporaryChannels();
  webShare = createWebShare({
    app,
    resumeWindowMs: webShareResumeMs,
    maxViewers: webShareMaxViewers,
    members,
    io,
    getChannelName: id => saved.channels.find(c => c.id === id)?.name || '',
    getMediaMtxEndpoints: () => mediaMtxEndpoints || {
      webrtcOrigin: `http://127.0.0.1:${Number(process.env.SCREENSH_MEDIAMTX_WEBRTC_PORT) || saved.networkSettings.relayPort || 18889}`,
    },
  });
  app.get('/health', (_req, res) => res.json({ status: 'ok', protocol: 2, rooms: 1, channels: saved.channels.length, users: members.size }));
  io.on('connection', socket => {
    const channelGrants = new Map();
    const handle = (name, fn) => socket.on(name, async (payload, ack) => {
      try { const result = await fn(payload); if (typeof ack === 'function') ack({ ok: true, ...result }); }
      catch (error) {
        const message = error.code ? '服务器无法保存配置，请联系服务器维护者' : error.message;
        if (typeof ack === 'function') ack({ ok: false, message }); else socket.emit('error', { message });
      }
    });
    const requireMember = () => { const u = members.get(socket.id); if (!u) throw new Error('请先进入服务器'); return u; };
    directSharing.bind(socket, requireMember, handle);
    let endpointTokens = 10, lastEndpointRefill = Date.now();
    handle('lolping-enable', payload => {
      const u = requireMember();
      if (typeof payload?.enabled !== 'boolean') throw new Error('无效的 lolPing 设置');
      const endpoint = payload.enabled ? cleanLolPingEndpoint(payload.endpoint) : null;
      if (payload.enabled && (!u.channelId || payload.channelId !== u.channelId || !endpoint || !privateIp(u.virtualIp) && !/^127\./.test(u.virtualIp))) throw new Error('无效的 lolPing 频道或虚拟网络地址');
      if (JSON.stringify(u.lolpingEndpoint || null) === JSON.stringify(endpoint)) return {};
      if (payload.enabled) {
        const now = Date.now(); endpointTokens = Math.min(10, endpointTokens + Math.max(0, now - lastEndpointRefill) / 200); lastEndpointRefill = now;
        if (endpointTokens < 1) throw new Error('lolPing 配置更新过于频繁，请稍后重试');
        endpointTokens--;
      }
      u.lolpingEndpoint = endpoint; publish();
      return {};
    });
    handle('server-info', () => ({ protocol: 2, channelFeatures: 1, chatVersion: 1, serverId: saved.serverId, serverName: saved.serverName, passwordRequired: !!saved.password, appPresence: true, directRelayVersion:1, webShareSupported: true, webShareResumeSupported: true, publicUrl: saved.networkSettings.publicUrl || '' }));
    handle('get-network-settings',()=>{
      if(role(requireMember().key)!=='host')throw Error('只有服主可以查看组网密码');
      return {network:{...saved.networkSettings},enabled:saved.videoRelayEnabled};
    });
    handle('set-network-settings',payload=>{
      if(role(requireMember().key)!=='host')throw Error('只有服主可以修改组网配置');
      const networkSettings=normalizeNetwork(payload);
      const changed=networkSettings.name!==saved.networkSettings.name||networkSettings.secret!==saved.networkSettings.secret||networkSettings.dhcp!==saved.networkSettings.dhcp;
      const relayChanged=networkSettings.relayHost!==saved.networkSettings.relayHost||networkSettings.relayPort!==saved.networkSettings.relayPort||networkSettings.relayTransport!==(saved.networkSettings.relayTransport||'easytier')||networkSettings.relayUrl!==(saved.networkSettings.relayUrl||'');
      persist({...saved,networkSettings,networkRevision:changed?randomUUID():saved.networkRevision});
      if(relayChanged)for(const user of members.values())if(user.relaySession){user.isSharing=false;delete user.relaySession;}
      publish();return {network:{...saved.networkSettings},videoRelay:relayStatus(),revision:saved.networkRevision};
    });
    handle('set-video-relay',async payload=>{
      if(role(requireMember().key)!=='host')throw Error('只有服主可以设置服务器视频转发');
      if(typeof payload?.enabled!=='boolean')throw Error('无效的视频转发设置');
      persist({...saved,videoRelayEnabled:payload.enabled});
      if(!payload.enabled)for(const user of members.values())if(user.relaySession){user.isSharing=false;delete user.relaySession;}
      publish();return {videoRelay:relayStatus()};
    });
    handle('prepare-relay-share',()=>{
      const user=requireMember(),status=relay.status();
      if(!user.channelId)throw Error('请先加入频道');
      if(!saved.videoRelayEnabled||!status.ready)throw Error(status.message||'服务器未启用视频转发');
      if(user.isSharing&&!user.relaySession)throw Error('请先停止当前共享');
      if(!user.isSharing)user.relaySession={path:'relay-'+randomUUID(),channelId:user.channelId};void relay.revalidate();
      return {...user.relaySession,...relayEndpoint(status),token:relayToken(socket.id,user.channelId,user.relaySession.path,'publish')};
    });
    handle('get-relay-view',payload=>{
      const user=requireMember(),target=members.get(payload?.target),status=relay.status();
      if(!saved.videoRelayEnabled||!status.ready||!target?.isSharing||!target.relaySession||!user.channelId||user.channelId!==target.channelId)throw Error('当前频道没有可观看的服务器转发流');
      return {...target.relaySession,...relayEndpoint(status),token:relayToken(socket.id,user.channelId,target.relaySession.path,'read')};
    });
    const withWebShareInfo = session => {
      const publicUrl = saved.networkSettings.publicUrl || '';
      const warnings = [];
      if (!publicUrl) warnings.push({ code: 'public-url-missing', message: '外网观众可能打不开，请服主在服务器设置里填写公开地址。' });
      else if (!mediaMtxEndpoints && !process.env.MTX_WEBRTCADDITIONALHOSTS && !/^(localhost|127\.|10\.|192\.168\.)/i.test(new URL(publicUrl).hostname))
        warnings.push({ code: 'media-port-unconfigured', message: '服务器的媒体端口（MediaMTX WebRTC）可能未对外配置，外网观众可能看不到画面，请服主检查端口和防火墙。' });
      return { ...session, publicUrl, warnings };
    };
    handle('create-web-share', async payload => {
      const user = requireMember();
      const session = await webShare.createOrGetForMember({
        socketId: socket.id,
        user,
        password: payload?.password,
        regenerate: payload?.regenerate === true,
      });
      return withWebShareInfo(session);
    });
    handle('update-web-share', async payload => {
      requireMember();
      const session = await webShare.updatePasswordForMember(socket.id, payload?.password ?? '');
      return withWebShareInfo(session);
    });
    handle('revoke-web-share', () => {
      requireMember();
      webShare.cleanupForMember(socket.id, 'revoked');
      return {};
    });
    handle('get-web-share', () => {
      requireMember();
      const session = webShare.getForMember(socket.id);
      return { session: session ? withWebShareInfo(session) : null };
    });
    handle('resume-web-share', () => {
      const user = requireMember();
      if (!user.isSharing) return { session: null, pending: true };
      const session = webShare.resumeForMember({ socketId: socket.id, user });
      return { session: session ? withWebShareInfo(session) : null };
    });
    let chatTokens=5,chatRefill=Date.now();
    const chatAvatar=message=>message.avatar||imageRef(saved.userProfiles[Object.keys(saved.memberHistory).find(key=>saved.memberHistory[key].id===message.authorId)]?.avatar);
    handle('chat-history',payload=>{requireMember();const result=chat.history(payload?.before??Infinity,payload?.limit??40);return {...result,messages:result.messages.map(message=>({...message,avatar:chatAvatar(message)}))};});
    handle('chat-image',payload=>{requireMember();return chat.image(payload?.id,payload?.index);});
    handle('chat-upload-start',payload=>{requireMember();return chat.beginUpload(socket.id,payload);});
    handle('chat-upload-chunk',payload=>{requireMember();return chat.uploadChunk(socket.id,payload);});
    handle('chat-upload-cancel',payload=>{requireMember();if(payload?.uploadId)chat.cancelUpload(socket.id,payload.uploadId);else chat.cancelUploads(socket.id);return {};});
    socket.on('disconnect',()=>chat.cancelUploads(socket.id));
    handle('chat-download',payload=>{requireMember();chat.attachment(payload?.id,payload?.index);
      for(const [key,value] of chatDownloads)if(value.expires<Date.now())chatDownloads.delete(key);
      if([...chatDownloads.values()].filter(value=>value.socketId===socket.id&&!value.video).length>=20)throw Error('请稍后再下载');
      const token=randomUUID();chatDownloads.set(token,{id:payload.id,index:payload.index,socketId:socket.id,expires:Date.now()+60000});return {path:'/chat-files/'+token};});
    handle('chat-video',payload=>{requireMember();if(chat.attachment(payload?.id,payload?.index).type!=='video/mp4')throw Error('这个文件不支持 MP4 预览');
      for(const [key,value] of chatDownloads){if(value.expires<Date.now())chatDownloads.delete(key);else if(value.video&&value.socketId===socket.id&&value.id===payload.id&&value.index===payload.index)return {path:'/chat-files/'+key};}
      const token=randomUUID();chatDownloads.set(token,{id:payload.id,index:payload.index,socketId:socket.id,video:true,expires:Date.now()+3600000});return {path:'/chat-files/'+token};});
    handle('chat-recall',payload=>{
      const actor=requireMember(),actorId=saved.memberHistory[actor.key].id,message=chat.find(payload?.id),rank={host:2,admin:1,member:0};
      const targetKey=message&&Object.keys(saved.memberHistory).find(key=>saved.memberHistory[key].id===message.authorId);
      const actorRole=role(actor.key);
      const result=chat.recall(payload?.id,actorId,{
        isHost:actorRole==='host',
        moderate:rank[actorRole]>rank[targetKey?role(targetKey):'member']
      });
      io.to('members').emit('chat-recalled',result);io.to('members').emit('chat-trim',chat.info());return result;
    });
    handle('chat-send',payload=>{
      const actor=requireMember(),now=Date.now();chatTokens=Math.min(5,chatTokens+(now-chatRefill)/500);chatRefill=now;
      if(chatTokens<1)throw new Error('发送过于频繁，请稍后再试');chatTokens--;
      const result=chat.append({id:saved.memberHistory[actor.key].id,name:actor.name,avatar:imageRef(saved.userProfiles[actor.key]?.avatar),uploadOwner:socket.id},payload);
      if(!result.duplicate){io.to('members').emit('chat-message',{epoch:chat.info().epoch,message:result.message});io.to('members').emit('chat-trim',chat.info());}
      return {epoch:chat.info().epoch,message:result.message};
    });
    handle('chat-settings',payload=>{if(role(requireMember().key)!=='host')throw new Error('只有服主可以管理服务器聊天记录');const info=chat.configure(payload);io.to('members').emit('chat-trim',info);return info;});
    handle('chat-clear',()=>{if(role(requireMember().key)!=='host')throw new Error('只有服主可以清除服务器聊天记录');const info=chat.clear();io.to('members').emit('chat-reset',info);return info;});
    handle('app-presence', payload => {
      if (payload?.serverId !== saved.serverId || typeof payload.identity !== 'string' || !/^[a-f0-9]{64}$/.test(payload.identity)) throw new Error('无效的在线状态');
      const key = createHash('sha256').update(payload.identity).digest('hex');
      if (!saved.memberHistory[key]) throw new Error('成员配置不存在');
      const previous = appPresence.get(socket.id);
      if (previous && previous.key !== key) throw new Error('在线身份不可变更');
      if (!previous && appPresence.size >= 1000) throw new Error('在线状态连接已满');
      const wasOnline = appOnline(key);
      appPresence.set(socket.id, { key, expires: Date.now() + presenceTtlMs });
      if (!wasOnline) publish();
      return {};
    });
    socket.on('disconnect', () => {
      const record = appPresence.get(socket.id);
      if (!record) return;
      if (!disconnectGraceMs) { appPresence.delete(socket.id); publish(); }
      else record.expires = Math.min(record.expires, Date.now() + disconnectGraceMs);
    });
    handle('check-access', async payload => { await checkAccess(socket, payload); return { easytierPeers: saved.easytierPeers,network:{...saved.networkSettings,revision:saved.networkRevision} }; });
    handle('join-server', async payload => {
      const accessPassword = saved.password;
      await checkAccess(socket, payload);
      if (!socket.connected) throw new Error('连接已断开');
      if (saved.password !== accessPassword) throw new Error('服务器密码已变更，请重新连接');
      if (saved.networkSettings.dhcp&&payload.networkRevision!==saved.networkRevision)throw Error('服务器网络设置已变更，请重新连接；仍失败请更新软件');
      if (members.has(socket.id)) throw new Error('已进入服务器');
      if (JSON.stringify(payload?.easytierPeers) !== JSON.stringify(saved.easytierPeers)) throw new Error('组网节点已变更或客户端版本过旧，请更新客户端后重新连接');
      if (!payload || typeof payload.userName !== 'string' || !payload.userName.trim() || payload.userName.trim().length > 20
        || /[\x00-\x1f\x7f]/.test(payload.userName) || typeof payload.virtualIp !== 'string' || !isIPv4(payload.virtualIp)
        || typeof payload.identity !== 'string' || !/^[a-f0-9]{64}$/.test(payload.identity)) throw new Error('请填写有效名称和连接信息');
      if (members.size >= 100) throw new Error('服务器已满（最多 100 人）');
      if (payload.voiceDeafened !== undefined && typeof payload.voiceDeafened !== 'boolean') throw new Error('无效的声音开关状态');
      if (Object.hasOwn(payload, 'channelId') && payload.channelId !== null && typeof payload.channelId !== 'string') throw new Error('无效的频道状态');
      const key = createHash('sha256').update(payload.identity).digest('hex');
      let channelId = 'main';
      let previous = [...members.entries()].find(([, u]) => u.key === key);
      const returning = previous?.[1] || disconnectedMembers.get(key)?.user;
      if (returning && (returning.channelId === null || saved.channels.some(channel => channel.id === returning.channelId))) channelId = returning.channelId;
      if (Object.hasOwn(payload, 'channelId')) channelId = payload.channelId === null ? null : saved.channels.some(channel => channel.id === payload.channelId) ? payload.channelId : 'main';
      await checkChannelAccess(socket, channelId, key, payload.channelPassword, channelGrants, returning);
      if (!socket.connected) throw new Error('连接已断开');
      if (saved.password !== accessPassword) throw new Error('服务器密码已变更，请重新连接');
      if (channelId !== null && !saved.channels.some(item => item.id === channelId)) throw new Error('频道不存在');
      if (saved.networkSettings.dhcp&&payload.networkRevision!==saved.networkRevision)throw Error('服务器网络设置已变更，请重新连接；仍失败请更新软件');
      if (members.has(socket.id)) throw new Error('已进入服务器');
      previous = [...members.entries()].find(([, u]) => u.key === key);
      if (members.size >= 100 && !previous) throw new Error('服务器已满（最多 100 人）');
      if (saved.networkSettings.relayHost && payload.virtualIp === saved.networkSettings.relayHost) throw new Error('此虚拟 IP 为服务器转发保留，请重新连接');
      if ([...members.values()].some(u => u.key!==key && u.virtualIp === payload.virtualIp) ||
        [...disconnectedMembers.values()].some(record=>record.user.key!==key && record.user.virtualIp===payload.virtualIp && directSharing.isSuspended(record.socketId)))
        throw new Error('虚拟 IP 冲突，请重新连接');
      if ([...members.values()].some(u => u.key!==key && nameKey(u.name) === nameKey(payload.userName.trim()))) throw new Error('名称已被使用，请换一个');
      const avatar = validateImage(Object.hasOwn(payload, 'avatar') ? payload.avatar : saved.userProfiles[key]?.avatar ?? null, '用户头像');
      const history = saved.memberHistory[key] || { id: returning?.memberId || randomUUID() };
      if (!saved.owner || avatar !== (saved.userProfiles[key]?.avatar || null) || history.name !== payload.userName.trim()) {
        const userProfiles = { ...saved.userProfiles };
        if (avatar) userProfiles[key] = { avatar }; else delete userProfiles[key];
        persist({ ...saved, owner: saved.owner || key, userProfiles,
          memberHistory: { ...saved.memberHistory, [key]: { ...history, name: payload.userName.trim() } } });
      }
      const record = previous ? {socketId:previous[0],user:previous[1]} : disconnectedMembers.get(key);
      const canResume = record && record.socketId === payload.resumeDirectFrom && record.user === returning &&
        record.user.virtualIp === payload.virtualIp && record.user.channelId === channelId;
      const channelJoinedOrder = returning?.channelId === channelId ? returning.channelJoinedOrder : ++channelEntrySequence;
      const user = { key, memberId: returning?.memberId || randomUUID(), name: payload.userName.trim(), virtualIp: payload.virtualIp, channelId, channelPasswordHash: saved.channels.find(item => item.id === channelId)?.password?.hash, channelJoinedOrder, isSharing: false, voiceEnabled: false, voiceDeafened: !!payload.voiceDeafened, voiceMuted: mutedIdentities.has(key) };
      if (previous) {
        const [previousId, previousUser] = previous;
        members.delete(previousId);
        if (canResume) directSharing.suspend(previousId,previousUser);
        const stale = io.sockets.sockets.get(previousId);
        stale?.leave('members'); stale?.leave(group(previousUser.channelId)); stale?.disconnect(true);
      }
      let directResume;
      if (canResume) {
        const previous = record.user;
        if (previous.isSharing && previous.directShare && previous.directResume) {
          const {isSharing,directShare,directCodec,directRelayVersion,directCodecFallback,shareAudio} = previous;
          Object.assign(user,{isSharing,directShare,directCodec,directRelayVersion,directCodecFallback,shareAudio,directResume:true});
          for (const member of members.values()) if (member.watchingId===record.socketId) member.watchingId = socket.id;
        }
        directResume = directSharing.resume(record.socketId,socket.id,user);
        if (directResume?.watch) user.watchingId = directResume.watch.target;
      }
      forgetDisconnected(key);
      members.set(socket.id,user);
      if (user.isSharing) webShare.resumeForMember({ socketId: socket.id, user });
      socket.join('members'); if (channelId) socket.join(group(channelId)); publish();
      return {...snapshot(),directResume};
    });
    handle('get-image', payload => {
      requireMember();
      const ref = payload?.ref;
      const visible = ref && (ref === imageRef(saved.serverIcon) || saved.channels.some(channel => ref === imageRef(channel.icon)) || Object.keys(saved.memberHistory).some(key => ref === imageRef(saved.userProfiles[key]?.avatar)));
      if (!visible || !images.has(ref)) throw new Error('图片不可用');
      return { ref, data: images.get(ref) };
    });
    handle('set-avatar', payload => {
      const u = requireMember();
      const avatar = validateImage(payload?.avatar, '用户头像');
      const userProfiles = { ...saved.userProfiles };
      if (avatar) userProfiles[u.key] = { avatar }; else delete userProfiles[u.key];
      persist({ ...saved, userProfiles });
      publish(); return { avatar: imageRef(avatar) };
    });
    handle('interact', payload => {
      const actor = requireMember(), target = members.get(payload?.target);
      if (!interactionIds.has(payload?.sticker)) throw new Error('无效的互动');
      if (!actor.channelId || !target || target === actor || target.channelId !== actor.channelId) throw new Error('只能与当前频道的其他成员互动');
      const now = performance.now();
      for (const [key, time] of interactionTimes) if (now - time >= 1000) interactionTimes.delete(key);
      if (interactionTimes.has(actor.key)) throw new Error('互动间隔至少一秒，请稍后再试');
      interactionTimes.set(actor.key, now);
      io.to(group(actor.channelId)).emit('interaction', { id: randomUUID(), serverId: saved.serverId, channelId: actor.channelId, from: socket.id, target: payload.target, sticker: payload.sticker });
      return {};
    });
    handle('set-voice-state', payload => {
      const u = requireMember();
      if (typeof payload?.enabled !== 'boolean') throw new Error('无效的语音状态');
      if (payload.enabled && !u.channelId) throw new Error('请先加入频道');
      if (payload.muted !== undefined && typeof payload.muted !== 'boolean') throw new Error('无效的麦克风状态');
      if (payload.accompaniment !== undefined && typeof payload.accompaniment !== 'boolean') throw new Error('无效的伴奏状态');
      if (payload.deafened !== undefined && typeof payload.deafened !== 'boolean') throw new Error('无效的声音开关状态');
      u.voiceEnabled = payload.enabled;
      if (payload.deafened !== undefined) u.voiceDeafened = payload.deafened;
      if (!payload.enabled) u.accompanimentActive = false;
      else if (payload.accompaniment !== undefined) u.accompanimentActive = payload.accompaniment;
      if (payload.muted !== undefined) u.microphoneMuted = payload.muted;
      if (!payload.enabled || (u.microphoneMuted && !u.accompanimentActive)) u.voiceSpeaking = false;
      publish(); return {};
    });
    handle('voice-activity', payload => {
      const u = requireMember();
      if (typeof payload?.speaking !== 'boolean') throw new Error('无效的发言状态');
      const active = u.voiceEnabled && !u.voiceMuted && (!u.microphoneMuted || !!u.accompanimentActive) && payload.speaking;
      if (!!u.voiceSpeaking !== active) {
        u.voiceSpeaking = active;
        socket.to(group(u.channelId)).emit('voice-activity', { from: socket.id, speaking: active });
      }
      return {};
    });
    handle('set-member-mute', payload => {
      const actor = requireMember(), target = members.get(payload?.socketId);
      const rank = { host: 2, admin: 1, member: 0 };
      if (!actor.channelId || !target || rank[role(actor.key)] <= rank[role(target.key)] || actor.channelId !== target.channelId) throw new Error('只能禁言同频道中权限更低的成员');
      if (typeof payload?.muted !== 'boolean') throw new Error('无效的禁言状态');
      target.voiceMuted = payload.muted;
      if (payload.muted) target.voiceSpeaking = false;
      if (payload.muted) mutedIdentities.add(target.key); else mutedIdentities.delete(target.key);
      publish();
      io.to(payload.socketId).emit('voice-mute', { muted: target.voiceMuted }); return {};
    });
    handle('voice-signal', payload => {
      const actor = requireMember(), target = members.get(payload?.to);
      if (!actor.voiceEnabled || !target?.voiceEnabled || actor === target || actor.channelId !== target.channelId) throw new Error('目标不在当前语音频道');
      if (!payload.data || JSON.stringify(payload.data).length > 24000) throw new Error('语音信令无效');
      io.to(payload.to).emit('voice-signal', { from: socket.id, data: payload.data }); return {};
    });
    handle('set-server-name', payload => {
      if (role(requireMember().key) !== 'host') throw new Error('只有服主可以修改服务器名称');
      const name = payload?.name;
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 40 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('服务器名称需为 1 至 40 个字符，不能包含控制字符');
      persist({ ...saved, serverName: name.trim() }); publish(); return { serverName: saved.serverName };
    });
    handle('set-server-icon', payload => {
      if (role(requireMember().key) !== 'host') throw new Error('只有服主可以设置服务器图标');
      const serverIcon = validateImage(payload?.icon, '服务器图标');
      persist({ ...saved, serverIcon }); publish(); return { serverIcon: imageRef(serverIcon) };
    });
    handle('set-server-peers', payload => {
      if (role(requireMember().key) !== 'host') throw new Error('只有服主可以修改组网节点');
      const easytierPeers = normalizePeers(payload?.peers);
      persist({ ...saved, easytierPeers }); publish(); return { easytierPeers };
    });
    handle('set-server-password', async payload => {
      if (role(requireMember().key) !== 'host') throw new Error('只有服主可以设置服务器密码');
      if (typeof payload?.enabled !== 'boolean') throw new Error('无效的密码设置');
      let password = null;
      if (payload.enabled) {
        if (typeof payload.password !== 'string' || !payload.password.trim() || payload.password.length > 128) throw new Error('密码需为 1 至 128 个字符，不能全为空格');
        const salt = randomBytes(16).toString('hex');
        password = { salt, hash: (await derivePassword(payload.password, salt, 32)).toString('hex') };
      }
      if (role(requireMember().key) !== 'host') throw new Error('服主连接已失效');
      persist({ ...saved, password }); publish(); return {};
    });
    handle('create-channel', async payload => {
      const actor = requireMember();
      if (payload?.temporary !== undefined && typeof payload.temporary !== 'boolean') throw new Error('无效的频道类型');
      const temporary = payload?.temporary === true;
      if (!temporary && role(actor.key) === 'member') throw new Error('只有服主和管理员可以创建持久频道');
      const name = payload?.name;
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 30 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('频道名称需为 1 至 30 个字符');
      if (saved.channels.some(c => c.name === name.trim())) throw new Error('频道名称已存在');
      if (saved.channels.length + pendingChannelCreates >= 50) throw new Error('最多创建 50 个频道');
      const icon = validateImage(payload?.icon ?? null, '频道图标');
      pendingChannelCreates++;
      try {
        const password = await makeChannelPassword(payload?.passwordEnabled ?? false, payload?.password);
        if (requireMember() !== actor || !temporary && role(actor.key) === 'member') throw new Error('创建频道权限已变更');
        if (saved.channels.some(c => c.name === name.trim())) throw new Error('频道名称已存在');
        const channel = { id: randomUUID(), name: name.trim(), temporary, creator: actor.key, password, emptySince: temporary ? Date.now() : null, voiceBitrate: 32, icon };
        persist({ ...saved, channels: [...saved.channels, channel] }); publish(); return { channel: publicChannel(channel) };
      } finally { pendingChannelCreates--; }
    });
    handle('set-channel-password', async payload => {
      const actor = requireMember(), channel = saved.channels.find(item => item.id === payload?.channelId);
      if (!channel) throw new Error('频道不存在');
      if (!canSetChannelPassword(actor, channel)) throw new Error('只有服主或频道创建者可以设置频道密码');
      const password = await makeChannelPassword(payload?.enabled, payload?.password);
      const current = saved.channels.find(item => item.id === channel.id);
      if (requireMember() !== actor || !current || !canSetChannelPassword(actor, current)) throw new Error('频道权限已变更');
      persist({ ...saved, channels: saved.channels.map(item => item.id === current.id ? { ...item, password } : item) });
      // Existing occupants remain connected and can recover from a brief network interruption.
      for (const user of [...members.values(), ...[...disconnectedMembers.values()].map(entry => entry.user)]) if (user.channelId === current.id) user.channelPasswordHash = password?.hash;
      publish(); return {};
    });
    handle('check-channel-access', async payload => {
      const actor = requireMember();
      await checkChannelAccess(socket, payload?.channelId, actor.key, payload?.password, channelGrants);
      if (requireMember() !== actor) throw new Error('连接已断开');
      return {};
    });
    handle('set-channel-voice-bitrate', payload => {
      if (role(requireMember().key) === 'member') throw new Error('只有服主和管理员可以设置频道语音码率');
      if (!saved.channels.some(channel => channel.id === payload?.channelId)) throw new Error('频道不存在');
      if (![24, 32, 64, 96].includes(payload?.bitrate)) throw new Error('语音码率只能为 24、32、64 或 96 kbps');
      persist({ ...saved, channels: saved.channels.map(channel => channel.id === payload.channelId ? { ...channel, voiceBitrate: payload.bitrate } : channel) });
      publish(); return {};
    });
    handle('rename-channel', payload => {
      if (role(requireMember().key) === 'member') throw new Error('只有服主和管理员可以修改频道名称');
      if (!saved.channels.some(channel => channel.id === payload?.channelId)) throw new Error('频道不存在');
      const name = payload?.name;
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 30 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('频道名称需为 1 至 30 个字符');
      if (saved.channels.some(channel => channel.id !== payload.channelId && channel.name === name.trim())) throw new Error('频道名称已存在');
      persist({ ...saved, channels: saved.channels.map(channel => channel.id === payload.channelId ? { ...channel, name: name.trim() } : channel) });
      publish(); return {};
    });
    handle('set-channel-icon', payload => {
      if (role(requireMember().key) === 'member') throw new Error('只有服主和管理员可以设置频道图标');
      if (!saved.channels.some(channel => channel.id === payload?.channelId)) throw new Error('频道不存在');
      const icon = validateImage(payload?.icon, '频道图标');
      persist({ ...saved, channels: saved.channels.map(channel => channel.id === payload.channelId ? { ...channel, icon } : channel) });
      publish(); return {};
    });
    handle('delete-channel', payload => {
      if (role(requireMember().key) === 'member') throw new Error('只有服主和管理员可以删除频道');
      const id = payload?.channelId;
      if (id === 'main') throw new Error('主频道不能删除');
      if (!saved.channels.some(c => c.id === id)) throw new Error('频道不存在');
      persist({ ...saved, channels: saved.channels.filter(c => c.id !== id) });
      for (const [sid, member] of [...members].filter(([, u]) => u.channelId === id).sort((a, b) => a[1].channelJoinedOrder - b[1].channelJoinedOrder)) {
        const client = io.sockets.sockets.get(sid);
        const destination = saved.channels.find(channel => channel.id === 'main')?.password ? null : 'main';
        client?.leave(group(id)); if (destination) client?.join(group(destination));
        member.channelId = destination; member.channelPasswordHash = undefined; member.channelJoinedOrder = ++channelEntrySequence; member.lolpingEndpoint = null; member.isSharing = false; member.voiceEnabled = false; member.accompanimentActive = false; member.voiceSpeaking = false;
        client?.emit('channel-deleted');
      }
      publish(); return {};
    });
    handle('delete-member-config', payload => {
      const actor = requireMember();
      const entry = Object.entries(saved.memberHistory).find(([, record]) => record.id === payload?.memberId);
      const rank = { host: 2, admin: 1, member: 0 };
      if (!entry || rank[role(actor.key)] <= rank[role(entry[0])]) throw new Error('只能删除权限低于自己的成员配置');
      const [key] = entry, memberHistory = { ...saved.memberHistory }, userProfiles = { ...saved.userProfiles };
      delete memberHistory[key]; delete userProfiles[key];
      persist({ ...saved, memberHistory, userProfiles, admins: saved.admins.filter(id => id !== key) });
      for (const [id, record] of appPresence) if (record.key === key) {
        appPresence.delete(id); io.sockets.sockets.get(id)?.emit('app-presence-revoked');
      }
      forgetDisconnected(key); mutedIdentities.delete(key); interactionTimes.delete(key);
      for (const [id, user] of members) if (user.key === key) {
        const client = io.sockets.sockets.get(id);
        client?.emit('kicked'); client?.disconnect(true);
      }
      publish(); return {};
    });
    handle('kick-member', payload => {
      const actor = requireMember(), target = members.get(payload?.socketId);
      const rank = { host: 2, admin: 1, member: 0 };
      if (!target || rank[role(actor.key)] <= rank[role(target.key)]) throw new Error('只能踢出权限低于自己的成员');
      const client = io.sockets.sockets.get(payload.socketId);
      client?.emit('kicked'); client?.disconnect(true);
      return {};
    });
    handle('set-admin', payload => {
      if (role(requireMember().key) !== 'host') throw new Error('只有服主可以设置管理员');
      const key = payload?.memberId ? Object.entries(saved.memberHistory).find(([, record]) => record.id === payload.memberId)?.[0] : members.get(payload?.socketId)?.key;
      if (!key || key === saved.owner || typeof payload.enabled !== 'boolean') throw new Error('无效的管理员设置');
      const admins = saved.admins.filter(k => k !== key);
      if (payload.enabled) admins.push(key);
      persist({ ...saved, admins }); publish(); return {};
    });
    handle('switch-channel', async payload => {
      const u = requireMember();
      if (payload?.channelId !== null && !saved.channels.some(c => c.id === payload?.channelId)) throw new Error('频道不存在');
      if (u.channelId !== payload.channelId) await checkChannelAccess(socket, payload.channelId, u.key, payload?.password, channelGrants);
      if (requireMember() !== u) throw new Error('连接已断开');
      if (payload.channelId !== null && !saved.channels.some(item => item.id === payload.channelId)) throw new Error('频道不存在');
      if (u.channelId !== payload.channelId) {
        webShare.cleanupForMember(socket.id);
        socket.leave(group(u.channelId)); u.channelId = payload.channelId; u.channelJoinedOrder = ++channelEntrySequence; u.lolpingEndpoint = null; u.isSharing = false; u.voiceEnabled = false; u.accompanimentActive = false; u.voiceSpeaking = false;
        u.channelPasswordHash = saved.channels.find(item => item.id === u.channelId)?.password?.hash;
        if (u.channelId) socket.join(group(u.channelId)); publish();
      }
      return snapshot();
    });
    for (const sharing of [true, false]) handle(sharing ? 'start-sharing' : 'stop-sharing', payload => {
      const u = requireMember(); if (sharing && !u.channelId) throw new Error('请先加入频道');
      if (!sharing) webShare.suspendForMember(socket.id);
      if(sharing&&payload?.relayPath){if(!saved.videoRelayEnabled||!relay.status().ready||u.relaySession?.path!==payload.relayPath)throw Error('服务器转发会话已失效');}
      else delete u.relaySession;
      u.shareAudio = sharing && typeof payload?.shareAudio === 'boolean' ? payload.shareAudio : null;
      u.directShare = sharing && payload?.directShare === true && !u.relaySession ? randomUUID() : null;
      u.directResume = !!u.directShare && payload.directResume===true;
      u.directCodec = u.directShare && ['h264','hevc','av1'].includes(payload.directCodec) ? payload.directCodec : null;
      u.directRelayVersion = u.directCodec && payload.directRelayVersion===1 ? 1 : 0;
      u.directCodecFallback = ['av1','hevc'].includes(u.directCodec) && payload.directCodecFallback === true;
      u.isSharing = sharing; publish(); return {};
    });
    function leave(unexpected = false) {
      const u = members.get(socket.id); if (!u) return;
      members.delete(socket.id); socket.leave('members'); socket.leave(group(u.channelId));
      if (unexpected && disconnectGraceMs>0) {
        forgetDisconnected(u.key);
        if (disconnectedMembers.size >= 100) forgetDisconnected(disconnectedMembers.keys().next().value);
        const record = { user: u, socketId:socket.id, timer: null };
        directSharing.suspend(socket.id,u);
        record.timer = setTimeout(() => {
          if (disconnectedMembers.get(u.key) !== record) return;
          forgetDisconnected(u.key); publish();
        }, disconnectGraceMs);
        record.timer.unref?.(); disconnectedMembers.set(u.key, record);
      }
      if (unexpected) webShare.suspendForMember(socket.id);
      else webShare.cleanupForMember(socket.id);
      publish();
    }
    handle('leave-server', () => { leave(); return {}; });
    socket.on('disconnect', reason => leave(reason !== 'client namespace disconnect' && reason !== 'server namespace disconnect'));
    for (const name of ['create-room', 'join-room']) handle(name, () => { throw new Error('服务器已升级为频道模式，请更新客户端'); });
    handle('request-view', payload => {
      const u = requireMember(), target = members.get(payload?.target);
      if (!target?.isSharing || target === u || target.channelId !== u.channelId) throw new Error('该共享当前不可观看');
      u.watchingId = payload.target; publish(); return {};
    });
    handle('stop-viewing', payload => {
      const u = requireMember();
      if (!payload?.target || u.watchingId === payload.target) { u.watchingId = null; publish(); }
      return {};
    });
    let lastWatchFeedback = 0;
    socket.on('watch-feedback', payload => {
      const user = members.get(socket.id), target = members.get(payload?.target), metrics = payload?.metrics;
      if (!user || !target?.isSharing || target === user || target.channelId !== user.channelId || user.watchingId !== payload.target || !metrics || typeof metrics !== 'object') return;
      const clean = {};
      for (const key of ['loss','rtt','buffer','jitter']) {
        const value = metrics[key];
        if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > (key === 'loss' ? 100 : 60000))) return;
        clean[key] = value;
      }
      if (clean.loss === null || Date.now() - lastWatchFeedback < 1500) return;
      lastWatchFeedback = Date.now(); io.to(payload.target).emit('watch-feedback', { from: socket.id, metrics: clean });
    });
    for (const [name, field, outgoing] of [['signal', 'to', 'signal']]) {
      handle(name, payload => {
        const u = requireMember(), target = members.get(payload?.[field]);
        if (!u.channelId || !target || target === u || target.channelId !== u.channelId) throw new Error('目标用户不在当前频道');
        io.to(payload[field]).emit(outgoing, name === 'signal' ? { from: socket.id, data: payload.data } : { from: socket.id }); return {};
      });
    }
  });
  return { server, io,stopMediaRelay:()=>relay.stop() };
}
if (require.main === module) {
  const { server,io,stopMediaRelay } = createSignalingServer({ stateFile: process.env.SCREENSH_STATE_FILE || path.join(__dirname, 'data', 'server-state.json') });
  server.listen(process.env.PORT || 31012, () => console.log('ScreenSh 服务器运行于端口 ' + server.address().port));
  let stopping=false;
  const shutdown=async()=>{if(stopping)return;stopping=true;await stopMediaRelay();io.close(()=>process.exit(0));};
  process.on('SIGTERM',()=>void shutdown());process.on('SIGINT',()=>void shutdown());
}
module.exports = { createSignalingServer };
