const finite = value => typeof value === 'number' && Number.isFinite(value);

export function sampleNativeDirectNetwork(current, previous) {
  if (!current || !previous) return null;
  const received = current.packetsReceived - previous.packetsReceived;
  const lost = current.packetsLost - previous.packetsLost;
  if (!finite(received) || !finite(lost) || received < 0 || lost < 0 || received + lost < 10) return null;
  return {
    loss: 100 * lost / (received + lost),
    rtt: finite(current.rttMs) ? current.rttMs : null,
    buffer: finite(current.bufferMs) ? current.bufferMs : null,
    jitter: finite(current.jitterMs) ? current.jitterMs : null,
    nackCount: finite(current.nackCount) && finite(previous.nackCount)
      ? Math.max(0, current.nackCount - previous.nackCount) : null,
  };
}
