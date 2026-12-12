#pragma once
// Stereo Opus decoder/encoder factories.
#include "prelude.hpp"

namespace screensh_direct {

struct StereoOpusDecoder {
    using Config = AudioDecoderOpus::Config;
    static std::optional<Config> SdpToConfig(const SdpAudioFormat& format) {
        auto config = AudioDecoderOpus::SdpToConfig(format);
        if (config && !config->num_channels.has_value()) config->num_channels = 2;
        return config;
    }
    static void AppendSupportedDecoders(std::vector<AudioCodecSpec>* specs) {
        AudioCodecInfo info{48000, 2, 128000, 6000, 510000};
        info.allow_comfort_noise = false;
        info.supports_network_adaption = true;
        specs->push_back({SdpAudioFormat("opus", 48000, 2,
            {{"minptime", "10"}, {"useinbandfec", "1"}, {"stereo", "1"}, {"sprop-stereo", "1"}}), info});
    }
    static std::unique_ptr<AudioDecoder> MakeAudioDecoder(const Environment& env, Config config) {
        return AudioDecoderOpus::MakeAudioDecoder(env, config);
    }
    static std::unique_ptr<AudioDecoder> MakeAudioDecoder(
        const Environment& env, Config config, std::optional<AudioCodecPairId>) {
        return AudioDecoderOpus::MakeAudioDecoder(env, config);
    }
};

struct StereoOpusEncoder {
    using Config = AudioEncoderOpus::Config;
    static std::optional<Config> SdpToConfig(const SdpAudioFormat& format) {
        auto config = AudioEncoderOpus::SdpToConfig(format);
        if (config) {
            config->num_channels = 2;
            config->fec_enabled = true;
        }
        return config;
    }
    static void AppendSupportedEncoders(std::vector<AudioCodecSpec>* specs) {
        AudioEncoderOpus::AppendSupportedEncoders(specs);
        for (auto& spec : *specs) {
            spec.format.parameters["stereo"] = "1";
            spec.format.parameters["sprop-stereo"] = "1";
            spec.format.parameters["useinbandfec"] = "1";
            spec.info.num_channels = 2;
        }
    }
    static AudioCodecInfo QueryAudioEncoder(const Config& config) {
        return AudioEncoderOpus::QueryAudioEncoder(config);
    }
    static std::unique_ptr<AudioEncoder> MakeAudioEncoder(
        const Environment& env, const Config& config, const AudioEncoderFactory::Options& options) {
        return AudioEncoderOpus::MakeAudioEncoder(env, config, options);
    }
};

} // namespace screensh_direct
