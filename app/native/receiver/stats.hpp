#pragma once
// Connection statistics collector.
#include "prelude.hpp"
#include "native-decoder.hpp"

namespace screensh_direct {

class Stats : public RTCStatsCollectorCallback {
public:
    Stats(OutputPipe& output, DecodeSession& session) : output(output), session(session) {}
    void OnStatsDelivered(const scoped_refptr<const RTCStatsReport>& report) override {
        std::string message = "{";
        bool synced = true, hasVideo = false;
        for (auto* inbound : report->GetStatsOfType<RTCInboundRtpStreamStats>()) {
            if (inbound->kind == "video") {
                hasVideo = true;
                message += "\"received\":" + std::to_string(inbound->frames_received.value_or(0)) + ",";
                message += "\"webrtcFramesReceived\":" + std::to_string(inbound->frames_received.value_or(0)) + ",";
                message += "\"webrtcFramesDecoded\":" + std::to_string(inbound->frames_decoded.value_or(0)) + ",";
                message += "\"webrtcFramesDropped\":" + std::to_string(inbound->frames_dropped.value_or(0)) + ",";
                message += "\"packetsReceived\":" + std::to_string(inbound->packets_received.value_or(0)) + ",";
                message += "\"packetsLost\":" + std::to_string(inbound->packets_lost.value_or(0)) + ",";
                message += "\"nackCount\":" + std::to_string(inbound->nack_count.value_or(0)) + ",";
                message += "\"jitterMs\":" + std::to_string(inbound->jitter.value_or(0) * 1000) + ",";
                message += "\"videoBytesReceived\":" + std::to_string(inbound->bytes_received.value_or(0)) + ",";
                message += "\"assemblySeconds\":" + std::to_string(inbound->total_assembly_time.value_or(0)) + ",";
                message += "\"assemblyCount\":" + std::to_string(inbound->frames_assembled_from_multiple_packets.value_or(0)) + ",";
                message += "\"webrtcDecodeSeconds\":" + std::to_string(inbound->total_decode_time.value_or(0)) + ",";
                message += "\"webrtcDecodeCount\":" + std::to_string(inbound->frames_decoded.value_or(0)) + ",";
                appendBuffer(message, *inbound, "videoBuffer");
            } else if (inbound->kind == "audio") {
                message += "\"audioPacketsReceived\":" + std::to_string(inbound->packets_received.value_or(0)) + ",";
                message += "\"audioSamplesReceived\":" + std::to_string(inbound->total_samples_received.value_or(0)) + ",";
                appendBuffer(message, *inbound, "audioBuffer");
            }
            synced &= inbound->remote_id.has_value();
        }
        for (auto* transport : report->GetStatsOfType<RTCTransportStats>()) {
            if (!transport->selected_candidate_pair_id) continue;
            const auto* pair = report->GetAs<RTCIceCandidatePairStats>(*transport->selected_candidate_pair_id);
            if (pair && pair->current_round_trip_time)
                message += "\"rttMs\":" + std::to_string(*pair->current_round_trip_time * 1000) + ",";
            break;
        }
        uint64_t ffmpegFrames = 0, textureDrops = 0, ffmpegDecodeUs = 0;
        {
            std::lock_guard lock(session.mutex);
            for (const auto* decoder : session.decoders) {
                ffmpegFrames += decoder->decodedFrames();
                textureDrops += decoder->textureDrops();
                ffmpegDecodeUs += decoder->decodeTimeUs();
            }
        }
        message += "\"ffmpegFramesDecoded\":" + std::to_string(ffmpegFrames) + ",";
        message += "\"texturePoolDrops\":" + std::to_string(textureDrops) + ",";
        message += "\"ffmpegDecodeSeconds\":" + std::to_string(ffmpegDecodeUs / 1000000.0) + ",";
        message += (hasVideo && synced) ? "\"senderClock\":true}" : "\"senderClock\":false}";
        output.message(kStats, message);
    }
private:
    void appendBuffer(std::string& message, const RTCInboundRtpStreamStats& stats, const char* prefix) {
        if (!stats.jitter_buffer_delay || !stats.jitter_buffer_emitted_count) return;
        const std::string field = std::string("\"") + prefix;
        message += field + "Seconds\":" + std::to_string(*stats.jitter_buffer_delay) + ",";
        message += field + "Count\":" + std::to_string(*stats.jitter_buffer_emitted_count) + ",";
    }
    OutputPipe& output;
    DecodeSession& session;
};

} // namespace screensh_direct
