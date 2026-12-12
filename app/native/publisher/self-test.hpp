#pragma once
// Publisher --self-test.
#include "prelude.hpp"

namespace screensh_direct {

inline void syncThreadDesktop() {
    HDESK desk = OpenInputDesktop(0, FALSE, GENERIC_READ);
    if (desk) {
        SetThreadDesktop(desk);
        CloseDesktop(desk);
    }
}

inline int runPublisherSelfTest() {
    const std::string orig = "C# #channel: test";
    if (unescapeObsPart(escapeObsPart(orig)) != orig) return 10;
    AudioRing ring;
    std::vector<int16_t> pcm(480 * 2 * 3, 1000);
    ring.push(pcm.data(), pcm.size());
    std::vector<int16_t> out(480 * 2);
    ring.pop(out.data(), out.size());
    ring.pop(out.data(), out.size());
    ring.pop(out.data(), out.size());
    // Push half frame (underrun) -> must fade out rather than dropping primed state immediately.
    std::vector<int16_t> half(240 * 2, 10000);
    ring.push(half.data(), half.size());
    ring.pop(out.data(), out.size());
    if (out[0] != 10000 || out[out.size() - 1] != 0) return 11;
    // Next full frame must still play immediately without re-priming 20ms.
    std::vector<int16_t> full(480 * 2, 2000);
    ring.push(full.data(), full.size());
    ring.pop(out.data(), out.size());
    if (out[0] != 2000) return 12;

    // The SDR white level must survive a round trip next to parameter sets and picture data.
    const std::vector<uint8_t> hevcUnit{0, 0, 0, 1, 0x40, 1, 9, 0, 0, 1, 0x26, 1, 0x80, 7};
    const std::vector<uint8_t> av1Unit{0x0a, 2, 5, 6, 0x32, 3, 1, 2, 3};
    for (const auto codec : {kVideoCodecH265, kVideoCodecAV1}) {
        const bool hevc = codec == kVideoCodecH265;
        const auto kind = hevc ? screensh_hdr::Codec::hevc : screensh_hdr::Codec::av1;
        const auto& unit = hevc ? hevcUnit : av1Unit;
        std::vector<uint8_t> tagged;
        float nits = -1.0f;
        if (!screensh_hdr::insertReferenceWhite(kind, unit.data(), unit.size(), 140.0f, tagged) ||
            !screensh_hdr::findReferenceWhite(kind, tagged.data(), tagged.size(), nits) || nits != 140.0f ||
            !detectBitstreamKeyframe(codec, tagged.data(), tagged.size())) return 20;
        // Out-of-range values are neither written nor accepted.
        std::vector<uint8_t> rejected;
        if (screensh_hdr::insertReferenceWhite(kind, unit.data(), unit.size(), 20.0f, rejected)) return 21;
        const uint8_t level[]{static_cast<uint8_t>(1400 >> 8), static_cast<uint8_t>(1400 & 0xff), 0x80};
        auto at = std::search(tagged.begin(), tagged.end(), std::begin(level), std::end(level));
        if (at == tagged.end()) return 22;
        at[0] = at[1] = 0xff;
        nits = -1.0f;
        if (screensh_hdr::findReferenceWhite(kind, tagged.data(), tagged.size(), nits) || nits != -1.0f) return 23;
    }

    WinsockInitializer winsock;
    if (winsock.error()) return 13;
    GpuEncoder encoder;
    encoder.updateBitrate(300);
    KeyframeHub keyHub;
    BweBitrateHub bweHub(300, [&](int kbps) { encoder.updateBitrate(kbps); });
    UdpFecServer udp(keyHub, bweHub, kVideoCodecH264, [] { return 4000; }, true, 128);
    if (!udp.start()) return 14;
    uint16_t viewerPort = 0;
    const SOCKET viewer = screensh_udpfec::openUdpSocket(viewerPort, true);
    if (viewer == INVALID_SOCKET) return 15;
    const uint32_t sid = udp.registerPeer("self-test");
    udp.activatePeer("self-test", {{"127.0.0.1", viewerPort}});

    // Push 4 x 5ms (240 samples) stereo audio frames -> verify 4+2 RS-FEC block emission
    const std::vector<int16_t> audio5ms(screensh_udpfec::kAudioFrameSamples * 2, 1234);
    for (int i = 0; i < 4; ++i) {
        udp.pushAudioPcm(audio5ms.data(), audio5ms.size());
    }

    // Send an RFI packet from viewer -> publisher and verify rxLoop parses it
    sockaddr_in pubAddr{};
    if (!screensh_udpfec::makeSockAddr("127.0.0.1", udp.port(), pubAddr)) return 17;
    const auto rfiBuf = screensh_udpfec::serializeRefInvalidate(
        sid, 10, 12, static_cast<uint64_t>(TimeMicros()));
    sendto(viewer, reinterpret_cast<const char*>(rfiBuf.data()), static_cast<int>(rfiBuf.size()), 0,
           reinterpret_cast<const sockaddr*>(&pubAddr), sizeof(pubAddr));

    const std::vector<uint8_t> bytes(200000, 0x45);
    udp.sendVideoFrame(bytes.data(), bytes.size(), static_cast<uint64_t>(TimeMicros()), true);
    bool gotVideo = false;
    bool gotAudioData = false;
    bool gotAudioFec = false;
    const int64_t deadline = TimeMillis() + 2000;
    while (TimeMillis() < deadline && (!gotVideo || !gotAudioData || !gotAudioFec || udp.rfiCount() == 0)) {
        fd_set readSet;
        FD_ZERO(&readSet);
        FD_SET(viewer, &readSet);
        timeval timeout{0, 20000};
        if (select(0, &readSet, nullptr, nullptr, &timeout) <= 0) continue;
        char packet[1500];
        if (recv(viewer, packet, sizeof(packet), 0) < static_cast<int>(sizeof(screensh_udpfec::PacketHeader))) continue;
        screensh_udpfec::PacketHeader header{};
        std::memcpy(&header, packet, sizeof(header));
        if (header.magic != screensh_udpfec::kMagic || header.sessionId != sid) continue;
        if (header.type == screensh_udpfec::kPktVideoShard && (header.flags & screensh_udpfec::kFlagKeyFrame)) {
            gotVideo = true;
        } else if (header.type == screensh_udpfec::kPktAudioData) {
            gotAudioData = true;
        } else if (header.type == screensh_udpfec::kPktAudioFec) {
            gotAudioFec = true;
        }
    }
    const bool rfiOk = (udp.rfiCount() >= 1 && udp.lastRfiFirst() == 10 && udp.lastRfiLast() == 12);
    udp.stop();
    closesocket(viewer);
    if (!gotVideo) return 16;
    if (!gotAudioData || !gotAudioFec) return 18;
    if (!rfiOk) return 19;
    return 0;
}

} // namespace screensh_direct
