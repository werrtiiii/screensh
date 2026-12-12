#pragma once
// Shared includes and constants for the direct receiver.
#define SCREENSH_WEBRTC_RECEIVER
#include "decoder-protocol.hpp"
#include "direct-decoder.hpp"
#include "native-presenter.hpp"
#include "../common/udp-fec.hpp"
#include "third_party/opus/src/include/opus.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstring>
#include <condition_variable>
#include <cstdlib>
#include <cstdio>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include <mmdeviceapi.h>
#include <audioclient.h>
#include <mmreg.h>
#include <ks.h>
#include <ksmedia.h>

#include "api/audio_codecs/audio_decoder_factory_template.h"
#include "api/audio_codecs/audio_encoder_factory_template.h"
#include "api/audio_codecs/opus/audio_decoder_opus.h"
#include "api/audio_codecs/opus/audio_encoder_opus.h"
#include "api/audio_options.h"
#include "api/field_trials_view.h"
#include "api/create_modular_peer_connection_factory.h"
#include "api/enable_media.h"
#include "api/environment/environment_factory.h"
#include "api/frame_transformer_interface.h"
#include "audio/channel_send_frame_transformer_delegate.h"
#include "api/make_ref_counted.h"
#include "api/peer_connection_interface.h"
#include "api/stats/rtc_stats_collector_callback.h"
#include "api/stats/rtcstats_objects.h"
#include "api/video/encoded_image.h"
#include "api/video/video_frame_buffer.h"
#include "api/video_codecs/video_decoder_factory.h"
#include "api/video_codecs/video_encoder.h"
#include "api/video_codecs/video_encoder_factory.h"
#include "media/base/adapted_video_track_source.h"
#include "modules/audio_device/include/test_audio_device.h"
#include "modules/video_coding/include/video_codec_interface.h"
#include "modules/video_coding/include/video_error_codes.h"
#include "rtc_base/network_constants.h"
#include "rtc_base/thread.h"
#include "rtc_base/time_utils.h"
#include "rtc_base/win32_socket_init.h"


namespace screensh_direct {

using namespace webrtc;
constexpr size_t kMaxSdp = 65536;
constexpr int kMaxPacket = 2 * 1024 * 1024;
constexpr int kAnswer = 5, kError = 6, kConnectionState = 7, kStats = 8;
constexpr int kRelayOffer = 9, kRelayError = 10;
constexpr int kMaxRelayInflight = 24;
constexpr int kMaxRelayCongested = 24;

} // namespace screensh_direct
