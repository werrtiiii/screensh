// Standalone screensh-direct-decoder.exe (FFmpeg stdin/stdout decoder).
#include "direct-decoder.hpp"

#ifndef SCREENSH_WEBRTC_RECEIVER
int main(int argc, char** argv) {
    if (argc == 2 && !std::strcmp(argv[1], "--self-test")) {
        Decoder decoder(AV_CODEC_ID_HEVC, false);
        return decoder.open(false) ? 0 : 3;
    }
    if (argc < 2 || argc > 3) return 2;
    const AVCodecID id = !std::strcmp(argv[1], "h264") ? AV_CODEC_ID_H264 :
        !std::strcmp(argv[1], "av1") ? AV_CODEC_ID_AV1 :
        (!std::strcmp(argv[1], "hevc") || !std::strcmp(argv[1], "h265")) ? AV_CODEC_ID_HEVC :
        !std::strcmp(argv[1], "opus") ? AV_CODEC_ID_OPUS : AV_CODEC_ID_NONE;
    if (id == AV_CODEC_ID_NONE) return 2;
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    // FFmpeg may emit useful errors, but never writes protocol data to stderr.
    av_log_set_level(AV_LOG_ERROR);
    const bool shareGpu=argc==3 && !std::strcmp(argv[2],"--share-gpu");
    Decoder decoder(id,shareGpu);
    if (!decoder.open((argc == 2 || shareGpu) && id != AV_CODEC_ID_OPUS) && !decoder.open(false)) return 3;
    AVPacket* packet = av_packet_alloc();
    if (!packet) return 3;
    uint32_t generation = 0;
    int status = 0;
    int hwConsecutiveErrors = 0;
    PacketHeader header{};
    while (std::fread(&header, sizeof(header), 1, stdin) == 1) {
        if (!header.size) { decoder.releaseTexture(static_cast<uint64_t>(header.timestamp)); continue; }
        if (header.size > 2 * 1024 * 1024 ||
            av_new_packet(packet, static_cast<int>(header.size)) < 0 ||
            std::fread(packet->data, header.size, 1, stdin) != 1) { status = 4; break; }
        if (header.generation != generation) {
            generation = header.generation;
            decoder.reset();
        }
        packet->pts = packet->dts = header.timestamp;
        if (!decoder.decode(packet, generation)) {
            if (id == AV_CODEC_ID_OPUS) { status = 5; break; }
            if (decoder.usingDevice()) {
                ++hwConsecutiveErrors;
                if (hwConsecutiveErrors >= 6) {
                    if (!decoder.open(false)) { status = 5; break; }
                    hwConsecutiveErrors = 0;
                } else if (hwConsecutiveErrors == 3) {
                    if (!decoder.open(true)) decoder.reset();
                } else {
                    decoder.reset();
                }
            } else decoder.reset();
            const FrameHeader retry{header.timestamp, 0, generation, 0, 0, 0, 0};
            if (std::fwrite(&retry, sizeof(retry), 1, stdout) != 1 || std::fflush(stdout) != 0) break;
        } else {
            hwConsecutiveErrors = 0;
        }
        av_packet_unref(packet);
    }
    av_packet_free(&packet);
    return status;
}
#endif
