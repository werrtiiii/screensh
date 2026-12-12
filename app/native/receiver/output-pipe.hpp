#pragma once
// Frame output pipe and decoded-frame metadata.
#include "prelude.hpp"

namespace screensh_direct {

class OutputPipe {
public:
    int64_t epochMicros(int64_t rtcMillis) const { return epochOffset + rtcMillis * 1000; }

    bool frame(const FrameHeader& header, const void* data) {
        std::lock_guard lock(mutex);
        return std::fwrite(&header, sizeof(header), 1, stdout) == 1 &&
            (!header.size || std::fwrite(data, header.size, 1, stdout) == 1) &&
            std::fflush(stdout) == 0;
    }

    void message(uint32_t format, std::string_view message, uint32_t generation = 0) {
        frame({0, static_cast<uint32_t>(message.size()), generation, 0, 0, format, 0, 0}, message.data());
    }

private:
    const int64_t epochOffset = std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count() - TimeMicros();
    std::mutex mutex;
};

// libwebrtc needs decoded frame metadata for its timing controller. The pixel
// buffer is delivered over the frame pipe, and this track has no video sinks.
class FrameMetadata : public VideoFrameBuffer {
public:
    FrameMetadata(int width, int height) : width_(width), height_(height) {}
    Type type() const override { return Type::kNative; }
    int width() const override { return width_; }
    int height() const override { return height_; }
    scoped_refptr<I420BufferInterface> ToI420() override { return nullptr; }

private:
    int width_, height_;
};

} // namespace screensh_direct
