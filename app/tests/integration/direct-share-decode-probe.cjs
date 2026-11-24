const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createSocket } = require('node:dgram');
const { once } = require('node:events');
const { writeFile } = require('node:fs/promises');
const path = require('node:path');

async function openUdp() {
  const socket = createSocket('udp4');
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  return socket;
}

async function createDecodeProbe(offer, directory) {
  const destinations = new Map(), reservations = [];
  const sdp = ['v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=ScreenSh decoder probe', 'c=IN IP4 127.0.0.1', 't=0 0'];
  const socket = await openUdp();
  let decoder;
  try {
    for (const [kind, codec] of [['video','H264/90000'], ['audio','opus/48000']]) {
      const section = offer.split(/\r\nm=/).find(part => part.startsWith(kind+' '));
      if (!section && kind === 'audio') continue;
      const lines = section?.split('\r\n') || [];
      const format = lines.find(line => line.startsWith('a=rtpmap:') && line.split(' ')[1]?.startsWith(codec));
      if (!format) throw Error('解码探针缺少 '+codec);
      const payloadType = Number(format.slice(9).split(' ')[0]);
      const rtp = await openUdp();
      reservations.push(rtp);
      const rtcp = await openUdp();
      reservations.push(rtcp);
      const ports = { rtp:rtp.address().port, rtcp:rtcp.address().port, payloadType };
      destinations.set(kind, ports);
      sdp.push(`m=${kind} ${ports.rtp} RTP/AVP ${payloadType}`, format, `a=rtcp:${ports.rtcp}`,
        ...lines.filter(line => line.startsWith(`a=fmtp:${payloadType} `)));
    }
    const filename = path.join(directory,'native-decode.sdp');
    await writeFile(filename,sdp.join('\r\n')+'\r\n');
    await Promise.all(reservations.map(port => new Promise(resolve => port.close(resolve))));
    reservations.length = 0;
    const ffmpeg = path.resolve(__dirname,'../../../obs-studio-node/ffmpeg.exe');
    decoder = spawn(ffmpeg, ['-nostdin','-hide_banner','-loglevel','debug','-progress','pipe:2',
      '-protocol_whitelist','file,rtp,udp','-max_delay','20000','-reorder_queue_size','4','-analyzeduration','150000',
      '-hwaccel','d3d11va','-hwaccel_output_format','d3d11','-threads:v','1','-i',filename,
      '-map','0:v:0','-an','-f','null','NUL',
      ...(destinations.has('audio') ? ['-map','0:a:0','-vn','-f','s16le','pipe:1'] : []),
    ], { windowsHide:true, stdio:['ignore','pipe','pipe'] });
    let diagnostics = '', peak = 0, pcmBytes = 0, frames = 0, hardwareDecoder = false;
    decoder.on('error',error=>{ diagnostics = error.message; });
    decoder.stdout.on('data',bytes=>{
      pcmBytes += bytes.length;
      for(let i=0;i+1<bytes.length;i+=2) peak = Math.max(peak, Math.abs(bytes.readInt16LE(i)));
    });
    decoder.stderr.setEncoding('utf8');
    decoder.stderr.on('data',data=>{
      diagnostics = (diagnostics+data).slice(-3500);
      hardwareDecoder ||= /Format d3d11 chosen/.test(diagnostics);
      for(const match of diagnostics.matchAll(/(?:^|[\r\n])frame= *(\d+)/g)) frames = Math.max(frames,Number(match[1]));
    });
    return {
      forward(kind, packet) {
        const ports = destinations.get(kind);
        if (!ports || packet.length < 12) return;
        const rtcp = packet[1] >= 192 && packet[1] <= 223;
        if (!rtcp && (packet[1] & 127) !== ports.payloadType) return;
        socket.send(packet, rtcp ? ports.rtcp : ports.rtp, '127.0.0.1', () => {});
      },
      assertDecoded() {
        console.log('NATIVE_DECODE', JSON.stringify({ frames, hardwareDecoder, pcmBytes, peak }));
        assert.ok(hardwareDecoder && frames >= 30,'D3D11VA video decode: '+diagnostics);
        if (destinations.has('audio')) assert.ok(pcmBytes >= 48000 && peak > 100,'FFmpeg decoded audible Opus: '+diagnostics);
      },
      async close() {
        socket.close();
        if (decoder.exitCode === null && !decoder.signalCode) {
          const done = once(decoder,'close');
          decoder.kill();
          await done;
        }
      },
    };
  } catch (error) {
    for (const port of reservations) port.close();
    socket.close();
    decoder?.kill();
    throw error;
  }
}

module.exports = { createDecodeProbe };
