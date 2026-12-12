#pragma once
// Encoded-frame passthrough buffer and track source.
#include "prelude.hpp"

namespace screensh_direct {

// --- Passthrough Video Buffer & Encoder for libwebrtc fan-out ---
class EncodedPassthroughBuffer : public VideoFrameBuffer {
public:
    EncodedPassthroughBuffer(scoped_refptr<EncodedImageBuffer> payload,
                             VideoFrameType frameType,
                             uint32_t width,
                             uint32_t height)
        : payload_(std::move(payload)),
          frameType_(frameType),
          width_(width ? width : 1280),
          height_(height ? height : 720) {}

    Type type() const override { return Type::kNative; }
    int width() const override { return static_cast<int>(width_); }
    int height() const override { return static_cast<int>(height_); }
    scoped_refptr<I420BufferInterface> ToI420() override { return nullptr; }

    const scoped_refptr<EncodedImageBuffer>& payload() const { return payload_; }
    VideoFrameType frameType() const { return frameType_; }
    uint32_t encodedWidth() const { return width_; }
    uint32_t encodedHeight() const { return height_; }

private:
    scoped_refptr<EncodedImageBuffer> payload_;
    VideoFrameType frameType_;
    uint32_t width_;
    uint32_t height_;
};

class PublisherVideoTrackSource : public AdaptedVideoTrackSource {
public:
    PublisherVideoTrackSource() : AdaptedVideoTrackSource(1) {}
    void push(const VideoFrame& frame) { OnFrame(frame); }
    bool is_screencast() const override { return true; }
    std::optional<bool> needs_denoising() const override { return std::nullopt; }
    SourceState state() const override { return kLive; }
    bool remote() const override { return false; }
};

} // namespace screensh_direct
