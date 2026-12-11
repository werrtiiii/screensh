const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

function resource(name) {
  const packaged = path.join(process.resourcesPath || '', name);
  return fs.existsSync(packaged) ? packaged : path.resolve(__dirname, '../res', name);
}

function openPipe(executable, args, codec, onFrame, onFailure, gpu) {
  if (!fs.existsSync(executable)) {
    console.warn('[Direct decoder] 缺少 FFmpeg 直连解码组件：', executable);
    throw Error('播放组件缺失，请重新安装软件');
  }
  const obs = path.dirname(require.resolve('obs-studio-node/package.json')).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  const child = spawn(executable, args, {
    cwd:obs, windowsHide:true, stdio:['pipe','pipe','pipe'],
  });
  let closed = false, stderr = '', frame;
  // Read fixed-size headers followed by a bounded payload. Pipe reads can split
  // either one at any byte, so retain their offsets across data events.
  const nativeWebrtc = codec === 'libwebrtc';
  const header = Buffer.alloc(nativeWebrtc ? 56 : 40);
  let offset = 0, target = header;
  function fail(error) {
    if (closed) return;
    close();
    onFailure(error);
  }
  child.stdout.on('data', chunk => {
    try {
      let start = 0;
      while (start < chunk.length && !closed) {
        const size = Math.min(target.length - offset, chunk.length - start);
        chunk.copy(target, offset, start, start + size);
        offset += size;
        start += size;
        if (offset < target.length) continue;
        offset = 0;
        if (target === header) {
          const size = header.readUInt32LE(8);
          const format = header.readUInt32LE(24);
          const width = header.readUInt32LE(16), height = header.readUInt32LE(20);
          const sizeYuv = width * height + 2 * Math.ceil(width/2) * Math.ceil(height/2);
          const valid = format === 0 ? size === 0 :
            format >= 5 ? codec === 'libwebrtc' && format <= 10 && size > 0 && size <= 65536 :
            format === 3 ? (codec === 'opus' || codec === 'libwebrtc') && width > 0 && width <= 5760 &&
              (height === 1 || height === 2) && size === width * height * 4 :
            codec !== 'opus' && width > 0 && width <= 8192 && height > 0 && height <= 8192 &&
              width * height <= 4096 * 4096 &&
              ((format === 1 || format === 2) && size === sizeYuv || gpu && format === 4 && size === 16);
          if (!valid) throw Error('FFmpeg 输出帧格式无效');
          frame = { timestampUs:Number(header.readBigInt64LE()), generation:header.readUInt32LE(12),
            width, height, format, flags:header.readUInt32LE(28), decodeMs:header.readUInt32LE(32) / 1000 };
          if (nativeWebrtc && (format === 1 || format === 2 || format === 3 || format === 4)) {
            if (format !== 3) frame.decodedAtMs = Number(header.readBigInt64LE(40)) / 1000;
            const sourceUs = Number(header.readBigInt64LE(48));
            if (sourceUs > 0) frame.sourceUs = sourceUs;
          }
          if (!size) onFrame(frame);
          else target = new Uint8Array(size);
        } else {
          if (frame.format === 4) {
            const view=new DataView(target.buffer);
            const codedWidth=view.getUint32(8,true),codedHeight=view.getUint32(12,true);
            const handle=view.getBigUint64(0,true);
            if (!handle || codedWidth<frame.width || codedHeight<frame.height || codedWidth>8192 ||
              codedHeight>8192 || codedWidth*codedHeight>4096*4096) throw Error('D3D11 共享纹理无效');
            onFrame({ ...frame, texture:{pid:child.pid,handle,codedWidth,codedHeight} });
          } else onFrame({ ...frame, data:target });
          target = header;
        }
      }
    } catch (error) { fail(error); }
  });
  child.stderr.on('data', chunk => {
    stderr = (stderr + chunk).slice(-300);
    if (process.env.SCREENSH_TRACE === '1') process.stderr.write(chunk);
  });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('exit', code => fail(Error(`${codec} 直连媒体进程退出（${code}）${stderr ? ' ' + stderr.trim() : ''}`)));
  function close() {
    if (closed) return;
    closed = true;
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill();
  }
  return {
    write(data) { if (!closed) child.stdin.write(data); },
    releaseTexture(handle) {
      if (closed) return;
      const header=Buffer.alloc(16);
      header.writeBigUInt64LE(handle);
      child.stdin.write(header);
    },
    push(unit, generation) {
      if (closed || child.stdin.writableLength > 512*1024) return false;
      const encoded = Buffer.allocUnsafe(16 + unit.data.length);
      encoded.writeBigInt64LE(BigInt(Math.round(unit.time * 1000)));
      encoded.writeUInt32LE(unit.data.length, 8);
      encoded.writeUInt32LE(generation, 12);
      unit.data.copy(encoded, 16);
      child.stdin.write(encoded);
      return true;
    },
    close,
  };
}

function createDirectDecoder(codec, onFrame, onFailure, gpu = false) {
  if (codec === 'h265') codec = 'hevc';
  if (!['h264', 'hevc', 'av1', 'opus'].includes(codec)) throw Error('不支持的直连解码格式');
  return openPipe(resource('screensh-direct-decoder.exe'), gpu ? [codec, '--share-gpu'] : [codec],
    codec, onFrame, onFailure, gpu);
}

function hasDirectWebrtc() {
  return process.platform === 'win32' && fs.existsSync(resource('screensh-direct-webrtc.exe'));
}

function createDirectWebrtc(offer, { loopback, gpu, gpuId, onFrame, onAnswer, onFailure, onRelayOffer, onRelayError }) {
  const sdp = Buffer.from(offer);
  if (!sdp.length || sdp.length > 65536) throw Error('原生直连 SDP 长度无效');
  let disconnectTimer;
  const fail = error => {
    clearTimeout(disconnectTimer);
    onFailure(error);
  };
  const pipe = openPipe(resource('screensh-direct-webrtc.exe'),
    [...(loopback ? ['--loopback'] : []), ...(gpu ? ['--share-gpu'] : []), ...(gpu && gpuId ? ['--gpu-id', String(gpuId)] : []),
      ...(process.env.SCREENSH_DISABLE_NATIVE_AUDIO === '1' ? [] : ['--native-audio'])],
    'libwebrtc', frame => {
      if (frame.format < 5) { onFrame(frame); return; }
      const message = Buffer.from(frame.data).toString();
      if (frame.format === 5) onAnswer(message);
      else if (frame.format === 6) fail(Error(message));
      else if (frame.format === 8) onFrame({ stats:JSON.parse(message) });
      else if (frame.format === 9) onRelayOffer?.(frame.generation, message);
      else if (frame.format === 10) onRelayError?.(frame.generation, message);
      else {
        clearTimeout(disconnectTimer);
        if (message === 'disconnected') {
          disconnectTimer = setTimeout(() => fail(Error('原生直连媒体连接恢复超时')), 5000);
        } else if (message === 'failed') fail(Error('原生直连媒体连接已中断'));
      }
    }, fail, gpu);
  const packet = Buffer.allocUnsafe(4 + sdp.length);
  packet.writeUInt32LE(sdp.length);
  sdp.copy(packet, 4);
  pipe.write(packet);
  function command(type, generation = 0, timestamp = 0n, payload) {
    const header = Buffer.alloc(16 + (payload ? payload.length : 0));
    header.writeBigInt64LE(timestamp, 0);
    header.writeUInt32LE(type, 8);
    header.writeUInt32LE(generation >>> 0, 12);
    if (payload) payload.copy(header, 16);
    pipe.write(header);
  }
  return {
    requestKeyframe: () => command(1),
    stats: () => command(2),
    openRelay: seq => command(3, seq),
    answerRelay(seq, answerSdp) {
      const buf = Buffer.from(answerSdp);
      if (!buf.length || buf.length > 65536) throw Error('分流应答 SDP 长度无效');
      command(4, seq, BigInt(buf.length), buf);
    },
    closeRelay: seq => command(5, seq),
    setAudioVolume(gain) {
      const v = Math.max(0, Math.min(1000, Math.round((Number(gain) || 0) * 1000)));
      command(6, v);
    },
    releaseTexture:pipe.releaseTexture,
    close() { clearTimeout(disconnectTimer); pipe.close(); },
  };
}

module.exports = { createDirectDecoder, createDirectWebrtc, hasDirectWebrtc };
