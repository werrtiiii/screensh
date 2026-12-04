class DirectPlayoutAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunks = [];
    this.queued = 0;
    this.targetBuffer = Math.round(sampleRate * 0.035);
    this.trimTarget = Math.round(sampleRate * 0.040);
    this.maxAhead = Math.round(sampleRate * 0.085);
    this.fadeSamples = Math.max(16, Math.round(sampleRate * 0.002));
    this.priming = true;
    this.fadeInRemaining = 0;
    this.crossfadeOldL = new Float32Array(this.fadeSamples);
    this.crossfadeOldR = new Float32Array(this.fadeSamples);
    this.crossfadeRemaining = 0;
    this.crossfadeTotal = 0;
    this.crossfadeOffset = 0;
    this.underrunBlocks = 0;
    this.frac = 0;
    this.lastL = 0;
    this.lastR = 0;
    this.clockSkewMs = null;
    this.played = this.late = this.peak = this.maxQueued = 0;
    this.port.onmessage = ({ data }) => {
      if (data.discardLeg) {
        this.chunks = this.chunks.filter(unit => unit.leg !== data.discardLeg);
        this.queued = this.chunks.reduce((sum, unit) => sum + (unit.left.length - unit.offset), 0);
        if (!this.queued) {
          this.priming = true;
          this.frac = 0;
          this.crossfadeRemaining = 0;
        }
        return;
      }
      const { left, right, leg, due } = data;
      if (!left || !left.length) return;
      if (Number.isFinite(due)) {
        const nowMs = typeof Date === 'function' ? Date.now() : (currentFrame * 1000) / sampleRate;
        const skewMs = nowMs + (this.queued * 1000) / sampleRate - due;
        this.clockSkewMs = this.clockSkewMs === null ? skewMs : this.clockSkewMs * 0.9 + skewMs * 0.1;
      }
      this.chunks.push({ left, right: right || left, offset: 0, leg });
      this.queued += left.length;
      if (this.queued > this.maxAhead) {
        let drop = this.queued - this.trimTarget;
        const oldLimit = Math.min(this.fadeSamples, drop);
        let oldCopied = 0;
        while (drop > 0 && this.chunks.length) {
          const head = this.chunks[0];
          const avail = head.left.length - head.offset;
          if (oldCopied < oldLimit) {
            const copyCount = Math.min(avail, oldLimit - oldCopied);
            this.crossfadeOldL.set(head.left.subarray(head.offset, head.offset + copyCount), oldCopied);
            this.crossfadeOldR.set(head.right.subarray(head.offset, head.offset + copyCount), oldCopied);
            oldCopied += copyCount;
          }
          if (avail <= drop) {
            this.chunks.shift();
            this.queued -= avail;
            this.late += avail;
            drop -= avail;
          } else {
            head.offset += drop;
            this.queued -= drop;
            this.late += drop;
            drop = 0;
          }
        }
        if (oldCopied > 0) {
          this.crossfadeTotal = oldCopied;
          this.crossfadeRemaining = oldCopied;
          this.crossfadeOffset = 0;
        }
      }
      this.maxQueued = Math.max(this.maxQueued, Math.min(this.queued, this.maxAhead));
    };
  }
  process(_inputs, [output]) {
    const outL = output[0];
    const outR = output[1] || outL;
    const needed = outL.length;
    if (this.priming) {
      if (this.queued < this.targetBuffer) {
        if (currentFrame % 8192 === 0) this.report();
        return true;
      }
      this.priming = false;
      this.underrunBlocks = 0;
      this.frac = 0;
      this.fadeInRemaining = this.fadeSamples;
    }
    const lowDeadband = this.targetBuffer * 0.5;
    const highDeadband = this.targetBuffer * 1.8;
    let rate = 1;
    if (this.queued < lowDeadband || this.queued > highDeadband) {
      const err = this.queued - this.targetBuffer;
      rate = Math.max(0.996, Math.min(1.004, 1 + err / (sampleRate * 0.8)));
    }
    let written = 0;
    if (rate === 1 && this.frac === 0) {
      while (written < needed && this.chunks.length) {
        const head = this.chunks[0];
        const avail = head.left.length - head.offset;
        const take = Math.min(avail, needed - written);
        const from = head.offset;
        const to = from + take;
        if (this.fadeInRemaining > 0 || this.crossfadeRemaining > 0) {
          for (let i = 0; i < take; i++) {
            let l = head.left[from + i];
            let r = head.right[from + i];
            if (this.crossfadeRemaining > 0) {
              const alpha = (this.crossfadeOffset + 1) / (this.crossfadeTotal + 1);
              l = this.crossfadeOldL[this.crossfadeOffset] * (1 - alpha) + l * alpha;
              r = this.crossfadeOldR[this.crossfadeOffset] * (1 - alpha) + r * alpha;
              this.crossfadeOffset++;
              this.crossfadeRemaining--;
            }
            const gain = this.fadeInRemaining > 0
              ? (this.fadeSamples - this.fadeInRemaining-- + 1) / this.fadeSamples
              : 1;
            l *= gain;
            r *= gain;
            outL[written + i] = l;
            outR[written + i] = r;
            this.peak = Math.max(this.peak, Math.abs(l), Math.abs(r));
          }
        } else {
          outL.set(head.left.subarray(from, to), written);
          outR.set(head.right.subarray(from, to), written);
          for (let i = from; i < to; i++) {
            this.peak = Math.max(this.peak, Math.abs(head.left[i]), Math.abs(head.right[i]));
          }
        }
        if (take > 0) {
          this.lastL = head.left[to - 1];
          this.lastR = head.right[to - 1];
        }
        head.offset = to;
        this.queued -= take;
        this.played += take;
        written += take;
        if (head.leg && head.leg !== this.playedLeg && take > 0) {
          this.playedLeg = head.leg;
          this.port.postMessage({ playedLeg: head.leg });
        }
        if (head.offset >= head.left.length) this.chunks.shift();
      }
    } else {
      if (rate !== 1 && this.frac === 0 && this.chunks.length) {
        this.frac += rate;
        while (this.frac >= 1 && this.chunks.length) {
          const cur = this.chunks[0];
          this.lastL = cur.left[cur.offset];
          this.lastR = cur.right[cur.offset];
          cur.offset++;
          this.queued--;
          this.frac -= 1;
          if (cur.offset >= cur.left.length) this.chunks.shift();
        }
      }
      while (written < needed && this.chunks.length) {
        const head = this.chunks[0];
        const l0 = head.left[head.offset];
        const r0 = head.right[head.offset];
        let l = this.lastL + (l0 - this.lastL) * this.frac;
        let r = this.lastR + (r0 - this.lastR) * this.frac;
        if (this.crossfadeRemaining > 0) {
          const alpha = (this.crossfadeOffset + 1) / (this.crossfadeTotal + 1);
          l = this.crossfadeOldL[this.crossfadeOffset] * (1 - alpha) + l * alpha;
          r = this.crossfadeOldR[this.crossfadeOffset] * (1 - alpha) + r * alpha;
          this.crossfadeOffset++;
          this.crossfadeRemaining--;
        }
        const gain = this.fadeInRemaining > 0
          ? (this.fadeSamples - this.fadeInRemaining-- + 1) / this.fadeSamples
          : 1;
        outL[written] = l * gain;
        outR[written] = r * gain;
        this.peak = Math.max(this.peak, Math.abs(outL[written]), Math.abs(outR[written]));
        if (head.leg && head.leg !== this.playedLeg) {
          this.playedLeg = head.leg;
          this.port.postMessage({ playedLeg: head.leg });
        }
        written++;
        this.played++;
        let stepRate = rate;
        if (rate === 1 && this.frac > 0) {
          stepRate = this.frac <= 0.5
            ? 1 - Math.min(0.004, this.frac)
            : 1 + Math.min(0.004, 1 - this.frac);
        }
        this.frac += stepRate;
        while (this.frac >= 1 && this.chunks.length) {
          const cur = this.chunks[0];
          this.lastL = cur.left[cur.offset];
          this.lastR = cur.right[cur.offset];
          cur.offset++;
          this.queued--;
          this.frac -= 1;
          if (cur.offset >= cur.left.length) this.chunks.shift();
        }
        if (rate === 1 && this.frac > 0) {
          if (this.frac < 1e-4) {
            this.frac = 0;
          } else if (1 - this.frac < 1e-4) {
            if (this.chunks.length) {
              const cur = this.chunks[0];
              this.lastL = cur.left[cur.offset];
              this.lastR = cur.right[cur.offset];
              cur.offset++;
              this.queued--;
              if (cur.offset >= cur.left.length) this.chunks.shift();
            }
            this.frac = 0;
          }
        }
      }
    }
    if (written < needed) {
      if (written > 0) {
        const tail = Math.min(written, this.fadeSamples);
        for (let i = 0; i < tail; i++) {
          const gain = (tail - 1 - i) / tail;
          outL[written - tail + i] *= gain;
          outR[written - tail + i] *= gain;
        }
      }
      this.late += needed - written;
      this.underrunBlocks++;
      if (this.underrunBlocks >= 6) {
        this.priming = true;
        this.frac = 0;
      }
    } else {
      this.underrunBlocks = 0;
    }
    if (currentFrame % 8192 === 0) this.report();
    return true;
  }
  report() {
    this.port.postMessage({
      played: this.played,
      late: this.late,
      peak: this.peak,
      maxQueuedMs: this.maxQueued * 1000 / sampleRate,
      clockSkewMs: this.clockSkewMs,
    });
  }
}
registerProcessor('screensh-direct-playout', DirectPlayoutAudio);
