class DirectPlayoutAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.maxAhead = Math.round(sampleRate * 0.08);
    this.played = this.late = this.peak = this.maxQueued = 0;
    this.port.onmessage = ({data}) => {
      let { due, left, right } = data;
      // Convert the shared deadline on the render thread, including the time
      // spent waiting to deliver the decoded audio from the renderer.
      let start = currentFrame + Math.round((due-Date.now())*sampleRate/1000);
      if (start + left.length <= currentFrame || start >= currentFrame + this.maxAhead) {
        this.late += left.length;
        return;
      }
      const last = this.queue.at(-1);
      if (last && start < last.start) this.queue = [];
      const trim = Math.max(0,currentFrame-start);
      if (trim) {
        this.late += trim;
        start += trim; left = left.subarray(trim); right = right.subarray(trim);
      }
      const limit = currentFrame + this.maxAhead-start;
      left = left.subarray(0,limit); right = right.subarray(0,limit);
      this.queue.push({ start, left, right });
      if (this.queue.length > 8) this.queue.shift();
      this.maxQueued = Math.max(this.maxQueued,start + left.length-currentFrame);
    };
  }
  process(_inputs, [output]) {
    const end = currentFrame + output[0].length;
    while (this.queue.length) {
      const { start, left, right } = this.queue[0], last = start + left.length;
      if (start >= end) break;
      if (last <= currentFrame) { this.late += left.length; this.queue.shift(); continue; }
      const from = Math.max(0, currentFrame-start), to = Math.min(left.length,end-start);
      const offset = start + from - currentFrame;
      output[0].set(left.subarray(from,to),offset);
      output[1].set(right.subarray(from,to),offset);
      this.played += to-from;
      for (let i = from; i < to; i++) this.peak = Math.max(this.peak,Math.abs(left[i]));
      if (last > end) break;
      this.queue.shift();
    }
    if (currentFrame % 8192 === 0) this.port.postMessage({
      played:this.played, late:this.late, peak:this.peak, maxQueuedMs:this.maxQueued*1000/sampleRate,
    });
    return true;
  }
}
registerProcessor('screensh-direct-playout', DirectPlayoutAudio);
