// Send only the overlay addresses. ICE still gets the actual endpoints from
// its candidate lines; SDP default address fields need not reveal a NIC.
export async function advertiseDirectShare(tunnel, description, virtualIp) {
  const local = await tunnel.localDescription(description, virtualIp);
  const lines = local.sdp.split('\r\n').map(line => {
    if (line.startsWith('c=')) return 'c=IN IP4 0.0.0.0';
    if (line.startsWith('o=')) return line.replace(/ IN IP[46] \S+$/, ' IN IP4 0.0.0.0');
    if (line.startsWith('a=rtcp:')) return 'a=rtcp:9 IN IP4 0.0.0.0';
    return line;
  });
  if (description.type === 'answer' && !lines.some(line => line.startsWith('a=candidate:'))) throw Error('没有可用的 EasyTier UDP 地址');
  return lines.join('\r\n');
}

