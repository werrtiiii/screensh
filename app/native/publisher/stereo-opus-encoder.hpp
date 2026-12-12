#pragma once
#include "prelude.hpp"

namespace screensh_direct {

// --- Stereo Opus Encoder wrapper for libwebrtc ---
struct StereoOpusEncoder {
    using Config = AudioEncoderOpus::Config;
    static std::optional<Config> SdpToConfig(const SdpAudioFormat& format) {
        auto config = AudioEncoderOpus::SdpToConfig(format);
        if (config) {
            config->num_channels = 2;
            config->fec_enabled = true;
            config->dtx_enabled = false;
            config->application = AudioEncoderOpus::Config::ApplicationMode::kAudio;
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
