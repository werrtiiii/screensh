#pragma once
// Receiver --self-test.
#include "prelude.hpp"

namespace screensh_direct {

inline int runUdpFecSelfTest() {
    // 1. Multi-block RS-FEC recovery for >280KB frame (400KB)
    {
        std::vector<uint8_t> src(400 * 1024);
        for (size_t i = 0; i < src.size(); ++i) src[i] = static_cast<uint8_t>((i * 131 + 17) & 0xFF);
        uint16_t k = 0, m = 0;
        size_t shardSize = 0;
        if (!screensh_udpfec::computeVideoFecLayout(src.size(), 20, k, m, shardSize) || k <= 200 || m == 0) return 10;
        const auto blocks = screensh_udpfec::computeFecBlocks(k, m);
        if (blocks.size() < 2) return 11;
        std::vector<std::vector<uint8_t>> shards(k + m);
        for (uint16_t i = 0; i < k; ++i) {
            shards[i].assign(shardSize, 0);
            const size_t off = static_cast<size_t>(i) * shardSize;
            if (off < src.size()) std::memcpy(shards[i].data(), src.data() + off, std::min(shardSize, src.size() - off));
        }
        for (const auto& blk : blocks) {
            std::vector<const uint8_t*> ptrs(blk.dataCount);
            for (uint16_t i = 0; i < blk.dataCount; ++i) ptrs[i] = shards[blk.dataStart + i].data();
            std::vector<std::vector<uint8_t>> parity;
            if (!screensh_udpfec::rsEncode(ptrs, parity, shardSize, blk.parityCount)) return 12;
            for (uint16_t i = 0; i < blk.parityCount; ++i) shards[blk.parityStart + i] = std::move(parity[i]);
        }
        screensh_udpfec::VideoFrameReassembler rx;
        screensh_udpfec::VideoFrameReassembler::CompletedFrame out;
        bool needIdr = false, completed = false;
        for (uint16_t idx = 0; idx < k + m; ++idx) {
            // Drop shard 5 and shard 205 (one per block) to exercise multi-block recovery.
            if (idx == 5 || idx == 205) continue;
            screensh_udpfec::PacketHeader h{};
            h.magic = screensh_udpfec::kMagic;
            h.type = screensh_udpfec::kPktVideoShard;
            h.flags = screensh_udpfec::kFlagKeyFrame;
            h.shardIdx = idx;
            h.dataShards = k;
            h.parityShards = m;
            h.frameId = 1;
            h.frameSize = static_cast<uint32_t>(src.size());
            if (rx.pushShard(h, shards[idx].data(), shards[idx].size(), 100, out, needIdr)) completed = true;
        }
        if (!completed || !out.recoveredByFec || out.data != src) return 13;
        rx.expire(1000); // Missing shards count as lost only after the late-arrival window.
        const auto& stats = rx.stats();
        const auto feedback = stats.feedbackSince({}, 42500);
        if (stats.rawPacketsLost != 2 || stats.rawPacketsExpected != k || stats.packetsLost ||
            feedback.lossPermille != 2000 / k || feedback.framesRecovered != 1 ||
            feedback.framesDropped || feedback.rttMs != 43 || !feedback.hasSamples) return 21;
    }
    // 2. Huge frame (>960KB) un-FEC'd fallback must not be dropped
    {
        std::vector<uint8_t> huge(1200 * 1024, 0x5A);
        uint16_t k = 0, m = 0;
        size_t shardSize = 0;
        if (!screensh_udpfec::computeVideoFecLayout(huge.size(), 20, k, m, shardSize) || m != 0) return 14;
        screensh_udpfec::VideoFrameReassembler rx;
        screensh_udpfec::VideoFrameReassembler::CompletedFrame out;
        bool needIdr = false, completed = false;
        for (uint16_t idx = 0; idx < k; ++idx) {
            const size_t off = static_cast<size_t>(idx) * shardSize;
            const size_t n = std::min(shardSize, huge.size() - off);
            screensh_udpfec::PacketHeader h{};
            h.magic = screensh_udpfec::kMagic;
            h.type = screensh_udpfec::kPktVideoShard;
            h.flags = screensh_udpfec::kFlagKeyFrame;
            h.shardIdx = idx;
            h.dataShards = k;
            h.parityShards = 0;
            h.frameId = 2;
            h.frameSize = static_cast<uint32_t>(huge.size());
            if (rx.pushShard(h, huge.data() + off, n, 200, out, needIdr)) completed = true;
        }
        if (!completed || out.data != huge) return 15;
    }
    // 3. Ordered audio jitter + FEC recovery + PLC
    {
        screensh_udpfec::AudioJitterFecQueue aq;
        std::vector<uint8_t> d0 = {10, 11, 12}, d1 = {20, 21, 22}, d2 = {30, 31, 32}, d3 = {40, 41, 42};
        std::vector<std::vector<uint8_t>> blk(4);
        const std::vector<uint8_t>* raw[4] = {&d0, &d1, &d2, &d3};
        std::vector<const uint8_t*> ptrs(4);
        for (int i = 0; i < 4; ++i) {
            blk[i].resize(2 + raw[i]->size());
            blk[i][0] = static_cast<uint8_t>(raw[i]->size());
            blk[i][1] = 0;
            std::memcpy(blk[i].data() + 2, raw[i]->data(), raw[i]->size());
            ptrs[i] = blk[i].data();
        }
        std::vector<std::vector<uint8_t>> parity;
        if (!screensh_udpfec::rsEncode(ptrs, parity, 5, 2)) return 16;
        std::vector<uint8_t> played;
        std::vector<uint64_t> playedTs;
        int plcCount = 0;
        auto onPkt = [&](const uint8_t* p, size_t len, uint64_t tsUs) {
            if (len > 0) { played.push_back(p[0]); playedTs.push_back(tsUs); }
        };
        auto onPlc = [&](uint64_t) { ++plcCount; };
        // Establish baseline at seq 0, then lose seq 1 while seq 2 and 3 arrive: must NOT emit 2,3 before seq 1 recovers.
        aq.pushData(0, d0.data(), d0.size(), 5, 100000);
        aq.drainWithTimestamp(5, onPkt, onPlc);
        if (played != std::vector<uint8_t>{10} || plcCount != 0) return 17;
        aq.pushData(2, d2.data(), d2.size(), 15, 120000);
        aq.pushData(3, d3.data(), d3.size(), 20, 130000);
        aq.drainWithTimestamp(20, onPkt, onPlc);
        if (played != std::vector<uint8_t>{10} || plcCount != 0) return 17;
        // Now FEC parity arrives -> recovers seq 1 -> emits 20, 30, 40 in exact order with estimated ts!
        aq.pushFec(0, 4, parity[0].data(), parity[0].size(), 25);
        aq.drainWithTimestamp(25, onPkt, onPlc);
        if (played != std::vector<uint8_t>{10, 20, 30, 40}) return 18;
        if (playedTs != std::vector<uint64_t>{100000, 110000, 120000, 130000}) return 18;
        // Missing seq 4 with seq 5 arriving -> PLC after 35ms timeout -> emits PLC then seq 5
        std::vector<uint8_t> d5 = {50, 51, 52};
        aq.pushData(5, d5.data(), d5.size(), 30, 150000);
        aq.drainWithTimestamp(30, onPkt, onPlc);
        if (plcCount != 0) return 19;
        aq.drainWithTimestamp(70, onPkt, onPlc);
        if (plcCount != 1 || played.back() != 50) return 20;
    }
    {
        using namespace screensh_udpfec;
        VideoFrameReassembler rx;
        VideoFrameReassembler::CompletedFrame out;
        bool needIdr = false;
        const uint8_t data[4]{0, 1, 2, 3};
        screensh_udpfec::PacketHeader header{kMagic, 1, kPktVideoShard, kFlagHevc, 0, 2, 0, 1, 8, 1000};
        if (rx.pushShard(header, data, sizeof(data), 100, out, needIdr, 100000)) return 22;
        header.shardIdx = 1;
        if (!rx.pushShard(header, data, sizeof(data), 104, out, needIdr, 104000) ||
            !out.isHevc || rx.stats().jitterMs <= 0) return 23;
        const auto previous = rx.stats();
        header.shardIdx = 0;
        header.frameId = 3; // Frame 2 never arrived.
        header.timestampUs += 33000;
        if (rx.pushShard(header, data, sizeof(data), 133, out, needIdr, 133000) || !rx.expire(260)) return 24;
        if (rx.pushShard(header, data, sizeof(data), 270, out, needIdr, 270000) || rx.expire(500)) return 25;
        const auto feedback = rx.stats().feedbackSince(previous, -1);
        if (feedback.lossPermille != 500 || feedback.framesDropped != 2 ||
            !feedback.congested || feedback.rttMs != 0xffff) return 26;
        const auto hevc = parseSdpUdpFec(injectUdpFecIntoSdp("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n",
            123, 4321, false, true, true, true));
        if (!hevc.enabled || !hevc.isHevc || hevc.isAv1 || !hevc.hasAudio ||
            hevc.sessionId != 123 || std::string(hevc.rtpCodecName()) != "H265") return 27;
        int clean = 0, percent = kDefaultFecPercent;
        for (int i = 0; i < 4; ++i) percent = udpFecPercent(percent, 70, clean);
        if (percent != 40) return 28;
        for (int i = 0; i < 8; ++i) percent = udpFecPercent(percent, 30, clean);
        if (percent != 30) return 28;
        for (int i = 0; i < 19; ++i) percent = udpFecPercent(percent, 0, clean);
        if (percent != 10) return 29;
        if (udpFecPercent(percent, 0, clean) != 5) return 30;
        uint16_t k = 0, m = 0;
        size_t shardSize = 0;
        if (!computeVideoFecLayout(20, 5, k, m, shardSize) || k != 1 || m != 1) return 31;
    }
    // Parity completes a frame while its data shards are still in flight: late is not lost.
    {
        using namespace screensh_udpfec;
        constexpr uint16_t k = 4, m = 4;
        const std::vector<std::vector<uint8_t>> data(k, std::vector<uint8_t>(100, 7));
        std::vector<const uint8_t*> ptrs;
        for (const auto& shard : data) ptrs.push_back(shard.data());
        std::vector<std::vector<uint8_t>> parity;
        if (!rsEncode(ptrs, parity, 100, m)) return 35;
        VideoFrameReassembler::CompletedFrame out;
        bool needIdr = false;
        const auto push = [&](VideoFrameReassembler& rx, uint32_t frameId, int index, int64_t nowMs) {
            const auto idx = static_cast<uint16_t>(index);
            const screensh_udpfec::PacketHeader h{kMagic, 1, kPktVideoShard, 0, idx, k, m, frameId, k * 100u, 0};
            const auto& shard = idx < k ? data[idx] : parity[idx - k];
            return rx.pushShard(h, shard.data(), shard.size(), nowMs, out, needIdr);
        };
        // Lossless network, sender interleaving: 0 4 1 5 completes the frame, 2 and 3 follow.
        VideoFrameReassembler lossless;
        for (uint32_t id = 1; id <= 20; ++id) {
            const int64_t t = 1000 + id * 16;
            bool ready = false;
            for (const int idx : {0, 4, 1, 5}) ready = push(lossless, id, idx, t);
            if (!ready) return 36; // Delivery must not wait for the loss verdict.
            for (const int idx : {2, 6, 3, 7}) push(lossless, id, idx, t + 1);
        }
        lossless.expire(3000);
        if (lossless.stats().rawPacketsLost || lossless.stats().rawPacketsExpected != 20 * k) return 37;
        // Reordering: shard 2 of frame 1 lands after frame 2 is done; a duplicate must not hide the loss of 3.
        VideoFrameReassembler reordered;
        for (const int idx : {0, 4, 1, 5}) push(reordered, 1, idx, 1000);
        for (const int idx : {0, 1, 2, 3}) push(reordered, 2, idx, 1016);
        push(reordered, 1, 2, 1030);
        push(reordered, 1, 2, 1031);
        if (reordered.stats().rawPacketsLost) return 38;
        reordered.expire(1200);
        push(reordered, 1, 3, 1201); // Too late: the verdict stands.
        reordered.expire(3000);
        if (reordered.stats().rawPacketsLost != 1 || reordered.stats().rawPacketsExpected != 2 * k) return 39;

        // A large frame can take longer than the default deadline at a weak peer's pace.
        VideoFrameReassembler paced;
        const std::array<uint8_t, 1000> shard{};
        screensh_udpfec::PacketHeader h{kMagic, 1, kPktVideoShard, kFlagKeyFrame | kFlagPaced, 0, 24, 0, 1, 24000, 0};
        for (uint16_t i = 0; i < h.dataShards; ++i) {
            h.shardIdx = i;
            const bool ready = paced.pushShard(h, shard.data(), shard.size(), 1000 + i * 14, out, needIdr);
            if (needIdr || ready != (i + 1 == h.dataShards)) return 44;
        }
        h.frameId++;
        h.shardIdx = 0;
        paced.pushShard(h, shard.data(), shard.size(), 1500, out, needIdr);
        if (!paced.expire(1621)) return 45;
    }
    // Congestion control against a simulated bottleneck: 200 ms queue, 30 ms base RTT, smoothed RTT samples.
    {
        using namespace screensh_udpfec;
        struct Link {
            UdpCongestionControl control;
            double capacityKbps = 0, queueKbit = 0, rttMs = 30;
            double delivered = 0, dropped = 0;
            int64_t nowMs = 1000;
            int noise = 7;
            // The encoder wants demandKbps on the wire; the controller may hold it below that.
            void run(int ms, double demandKbps, int lossPermille = 0, int jitterMs = 0) {
                delivered = dropped = 0;
                for (int t = 0; t < ms; t += 200, nowMs += 200) {
                    const int cap = control.capKbps();
                    const double sent = cap ? std::min<double>(demandKbps, cap) : demandKbps;
                    queueKbit += sent * 0.2;
                    const double out = capacityKbps ? std::min(queueKbit, capacityKbps * 0.2) : queueKbit;
                    queueKbit -= out;
                    const double room = capacityKbps * 0.2;
                    const double over = capacityKbps ? std::max(0.0, queueKbit - room) : 0;
                    queueKbit -= over;
                    const double queueMs = capacityKbps ? queueKbit / capacityKbps * 1000 : 0;
                    rttMs += (30 + queueMs + (noise = noise * 31 % 101) * jitterMs / 100.0 - rttMs) / 4;
                    VideoFeedback feedback{};
                    feedback.hasSamples = 1;
                    feedback.lossPermille = static_cast<uint16_t>(std::min(1000.0, over / (sent * 0.2) * 1000 + lossPermille));
                    feedback.framesDropped = over > 0 ? 3 : 0;
                    feedback.rttMs = static_cast<uint16_t>(rttMs);
                    control.update(nowMs, feedback, static_cast<int>(sent), 3500);
                    delivered += out; dropped += over;
                }
                delivered *= 1000.0 / ms;
            }
        };
        for (const double capacity : {1400.0, 2450.0, 3850.0}) {
            Link link;
            link.run(4000, 4800);
            if (link.control.capKbps()) return 40; // Clear network: no limit.
            link.capacityKbps = capacity;
            link.run(2000, 4800); // Time to notice and drain.
            link.run(20000, 4800);
            if (link.dropped > 0) return 41;
            if (link.delivered < capacity * 0.8) return 42;
            // A pair of probes at the restricted rate cannot lift the limit.
            link.control.reportProbe(link.nowMs, static_cast<int>(capacity), 3500);
            link.control.reportProbe(link.nowMs + 500, static_cast<int>(capacity), 3500);
            if (!link.control.capKbps()) return 43;
            link.capacityKbps = 0;
            Link feedbackOnly = link;
            feedbackOnly.run(8000, 4800);
            if (feedbackOnly.control.capKbps()) return 43;
            for (int i = 0; i < 5 && link.control.capKbps(); ++i) {
                link.run(600, 4800);
                link.control.reportProbe(link.nowMs, 6000, 3500);
            }
            if (link.control.capKbps()) return 43; // Bandwidth is back: limit lifted.
        }
        // Random loss and jitter are not congestion.
        Link lossy;
        lossy.run(10000, 4800, 80);
        lossy.run(10000, 4800, 0, 120);
        lossy.run(10000, 4800, 80, 60);
        if (lossy.control.capKbps()) return 44;
        // An idle picture says nothing about the link, so the limit must not grow meanwhile.
        Link idle;
        idle.capacityKbps = 1400;
        idle.run(6000, 4800);
        const int held = idle.control.capKbps();
        idle.run(20000, 200);
        if (!held || idle.control.capKbps() > held) return 45;
    }
    {
        screensh_udpfec::AudioJitterFecQueue aq;
        const uint8_t data[3]{1, 2, 3};
        for (const uint32_t seq : {4u, 8u, 12u, 16u, 20u}) aq.pushData(seq, data, sizeof(data), 1);
        const uint8_t stale[3]{99, 0, 0};
        aq.pushData(4, stale, sizeof(stale), 2);
        aq.pushFec(4, 4, stale, sizeof(stale), 2);
        bool replayed = false;
        aq.drain(2, [&](const uint8_t* packet, size_t) { replayed |= packet[0] == stale[0]; }, [] {});
        if (replayed) return 34;
    }
    {
        // 4. NativeD3d11Presenter creation / tearing capability check / close
        NativeD3d11Presenter presenter;
        if (presenter.init(nullptr, 320, 180)) {
            (void)presenter.isTearingSupported();
            if (presenter.presentedCount() != 0) return 36;
            presenter.close();
        }
    }
    {
        // 5. 5ms (240 samples @ 48kHz) Opus + 4+2 RS-FEC decode + 18ms timeout PLC
        constexpr int kSamples5ms = static_cast<int>(screensh_udpfec::kAudioFrameSamples);
        int encErr = 0, decErr = 0;
        OpusEncoder* enc = opus_encoder_create(48000, 2, OPUS_APPLICATION_RESTRICTED_LOWDELAY, &encErr);
        OpusDecoder* dec = opus_decoder_create(48000, 2, &decErr);
        if (!enc || encErr != OPUS_OK || !dec || decErr != OPUS_OK) {
            if (enc) opus_encoder_destroy(enc);
            if (dec) opus_decoder_destroy(dec);
            return 37;
        }
        std::vector<std::vector<uint8_t>> opusPkts(4);
        std::vector<std::vector<uint8_t>> shards(4);
        std::vector<const uint8_t*> ptrs(4);
        size_t maxShardLen = 0;
        for (int i = 0; i < 4; ++i) {
            int16_t pcm[kSamples5ms * 2]{};
            for (int s = 0; s < kSamples5ms; ++s) {
                const int16_t val = static_cast<int16_t>(((i * kSamples5ms + s) * 197) % 8000);
                pcm[s * 2] = val;
                pcm[s * 2 + 1] = static_cast<int16_t>(-val);
            }
            uint8_t encoded[512]{};
            const int n = opus_encode(enc, pcm, kSamples5ms, encoded, sizeof(encoded));
            if (n <= 0) { opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 38; }
            opusPkts[i].assign(encoded, encoded + n);
            shards[i].resize(2 + static_cast<size_t>(n));
            shards[i][0] = static_cast<uint8_t>(n & 0xFF);
            shards[i][1] = static_cast<uint8_t>((n >> 8) & 0xFF);
            std::memcpy(shards[i].data() + 2, encoded, static_cast<size_t>(n));
            maxShardLen = std::max(maxShardLen, shards[i].size());
        }
        for (int i = 0; i < 4; ++i) {
            shards[i].resize(maxShardLen, 0);
            ptrs[i] = shards[i].data();
        }
        std::vector<std::vector<uint8_t>> parity;
        if (!screensh_udpfec::rsEncode(ptrs, parity, maxShardLen, 2)) {
            opus_encoder_destroy(enc);
            opus_decoder_destroy(dec);
            return 39;
        }
        screensh_udpfec::AudioJitterFecQueue aq;
        std::vector<int> decodedSamples;
        std::vector<uint64_t> decodedTs;
        int plcCount = 0;
        auto onPkt = [&](const uint8_t* p, size_t len, uint64_t tsUs) {
            int16_t outPcm[960 * 2]{};
            const int frames = opus_decode(dec, p, static_cast<opus_int32>(len), outPcm, 480, 0);
            decodedSamples.push_back(frames);
            decodedTs.push_back(tsUs);
        };
        auto onPlc = [&](uint64_t) {
            int16_t outPcm[960 * 2]{};
            const int frames = opus_decode(dec, nullptr, 0, outPcm, kSamples5ms, 0);
            if (frames == kSamples5ms) ++plcCount;
        };
        aq.pushData(0, opusPkts[0].data(), opusPkts[0].size(), 5, 100000);
        aq.pushData(2, opusPkts[2].data(), opusPkts[2].size(), 15, 110000);
        aq.pushData(3, opusPkts[3].data(), opusPkts[3].size(), 20, 115000);
        aq.drainWithTimestamp(20, onPkt, onPlc);
        if (decodedSamples.size() != 1 || decodedSamples[0] != kSamples5ms) {
            opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 40;
        }
        aq.pushFec(0, 4, parity[0].data(), parity[0].size(), 22);
        aq.drainWithTimestamp(22, onPkt, onPlc);
        if (decodedSamples != std::vector<int>{kSamples5ms, kSamples5ms, kSamples5ms, kSamples5ms} ||
            decodedTs != std::vector<uint64_t>{100000, 105000, 110000, 115000}) {
            opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 41;
        }
        // Verify 18ms FEC wait timeout (kAudioFecWaitTimeoutMs)
        aq.pushData(5, opusPkts[0].data(), opusPkts[0].size(), 30, 125000);
        aq.drainWithTimestamp(30, onPkt, onPlc);
        aq.drainWithTimestamp(30 + screensh_udpfec::kAudioFecWaitTimeoutMs - 1, onPkt, onPlc);
        if (plcCount != 0) {
            opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 42;
        }
        aq.drainWithTimestamp(30 + screensh_udpfec::kAudioFecWaitTimeoutMs, onPkt, onPlc);
        if (plcCount != 1 || decodedSamples.size() != 5 || decodedSamples.back() != kSamples5ms) {
            opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 43;
        }
        opus_encoder_destroy(enc);
        opus_decoder_destroy(dec);
    }
    // 5. AudioRingBuffer startup drop, prime(30ms) + fade-in, >80ms crossfade trim(35ms), underrun fade-out & gain ramp
    {
        AudioRingBuffer ring;
        std::vector<float> input(3840 * 2, 0.5f), out(3841 * 2);
        for (int i = 0; i < 5; ++i) {
            ring.push(input.data(), ring.targetFrames(), 1000);
            ring.pop(out.data(), 3841, 1000);
        }
        ring.push(input.data(), 3840, 1001);
        for (int i = 0; i <= 2900; ++i) {
            if (ring.pop(out.data(), 480, 1001 + i * 10) != 480) return 101;
            ring.push(input.data(), 480, 1001 + i * 10);
            if (i >= 1100 && (i - 1100) % 200 == 0 &&
                ring.queuedFrames() != ring.targetFrames()) return 102;
        }
        if (ring.queuedFrames() != 1440 || ring.underruns() != 5 || ring.discardedFrames()) return 103;
    }
    {
        AudioRingBuffer ring;
        ring.setStartupDropUntilMs(1000);
        std::vector<float> pkt(480 * 2, 0.8f);
        ring.push(pkt.data(), 480, 900);
        if (ring.queuedFrames() != 0) return 44;

        // Prime 30ms (1440 frames)
        ring.push(pkt.data(), 480, 1000);
        ring.push(pkt.data(), 480, 1010);
        std::vector<float> out(1440 * 2, 0.0f);
        if (ring.pop(out.data(), 480) != 0) return 45; // still priming (< 1440)
        ring.push(pkt.data(), 480, 1020);
        if (ring.queuedFrames() != 1440) return 46;
        if (ring.pop(out.data(), 480) != 480) return 47;
        // Fade-in: frame 0 near 0, frame 96+ near 0.8
        if (out[0] >= 0.05f || std::abs(out[96 * 2] - 0.8f) > 0.02f) return 48;

        // >80ms (3840 frames) trim to 35ms (1680 frames) with 2ms crossfade
        ring.reset(0);
        std::vector<float> oldWave(3840 * 2, 0.2f);
        std::vector<float> newWave(1920 * 2, 0.8f);
        ring.push(oldWave.data(), 3840, 100);
        ring.push(newWave.data(), 1920, 105);
        if (ring.queuedFrames() != AudioRingBuffer::kTrimKeepFrames) return 49;
        std::vector<float> cfOut(1680 * 2, 0.0f);
        if (ring.pop(cfOut.data(), 1680) != 1680) return 50;
        // Steady playback without fade-in, then test >80ms crossfade
        ring.reset(0);
        std::vector<float> primePkt(1440 * 2, 0.5f);
        ring.push(primePkt.data(), 1440, 200);
        if (ring.pop(cfOut.data(), 1440) != 1440) return 51;
        std::vector<float> old2(2400 * 2, -0.6f);
        std::vector<float> new2(1680 * 2, 0.6f);
        ring.push(old2.data(), 2400, 210);
        ring.push(new2.data(), 1680, 215); // total 4080 > 3840 -> trims to 1680, crossfading old2 (-0.6f) -> new2 (0.6f)
        if (ring.queuedFrames() != AudioRingBuffer::kTrimKeepFrames) return 52;
        if (ring.pop(cfOut.data(), 1680) != 1680) return 53;
        if (cfOut[0] >= -0.4f || cfOut[95 * 2] <= 0.4f || std::abs(cfOut[120 * 2] - 0.6f) > 0.01f) return 54;

        // Gain ramp to 0.0f and underrun fade-out
        ring.push(new2.data(), 480, 220);
        ring.setGain(0.0f);
        std::vector<float> gainOut(480 * 2, 0.0f);
        if (ring.pop(gainOut.data(), 480) != 480) return 55;
        if (std::abs(gainOut[200 * 2]) > 0.001f) return 56;
    }
    return 0;
}

} // namespace screensh_direct
