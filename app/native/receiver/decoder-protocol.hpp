#pragma once

#include <cstdio>
#include <cstdint>
#include <cstring>
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#include <d3d11.h>
#include <d3d11_1.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <functional>
#include <string>
#include <vector>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_d3d11va.h>
#include <libavutil/imgutils.h>
}

#include "../common/hdr-tone-map.hpp"

struct PacketHeader {
    int64_t timestamp;
    uint32_t size;
    uint32_t generation;
};

struct FrameHeader {
    int64_t timestamp;
    uint32_t size;
    uint32_t generation;
    uint32_t width;
    uint32_t height;
    uint32_t format; // 0 = request keyframe, 1 = I420, 2 = NV12, 3 = planar float audio, 4 = shared NV12
    uint32_t flags;  // D3D11VA, full range, BT.709, AV1, HEVC (bits 0-4)
    uint32_t decode_us;
#ifdef SCREENSH_WEBRTC_RECEIVER
    int64_t decoded_at_us = 0;
    int64_t source_us = 0;
#endif
};

static_assert(sizeof(PacketHeader) == 16);
#ifdef SCREENSH_WEBRTC_RECEIVER
#include <dxgi1_5.h>

static_assert(sizeof(FrameHeader) == 56);
static int64_t frameEpochMicros() {
    return std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}
#else
static_assert(sizeof(FrameHeader) == 40);
#endif
