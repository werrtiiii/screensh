#pragma once
// SDP parsing helpers.
#include "prelude.hpp"
#include "../common/sdp-util.hpp"

namespace screensh_direct {

inline bool containsCaseInsensitive(std::string_view haystack, std::string_view needle) {
    if (needle.empty() || needle.size() > haystack.size()) return false;
    for (size_t i = 0; i + needle.size() <= haystack.size(); ++i) {
        size_t j = 0;
        while (j < needle.size() &&
               std::tolower(static_cast<unsigned char>(haystack[i + j])) ==
               std::tolower(static_cast<unsigned char>(needle[j]))) {
            ++j;
        }
        if (j == needle.size()) return true;
    }
    return false;
}

inline void normalizeHevcRtpmap(std::string& sdp) {
    for (size_t pos = sdp.find("a=rtpmap:"); pos != std::string::npos; pos = sdp.find("a=rtpmap:", pos + 1)) {
        const auto space = sdp.find(' ', pos);
        if (space == std::string::npos || space > sdp.find('\n', pos)) continue;
        if (containsCaseInsensitive(std::string_view(sdp).substr(space, 11), " HEVC/90000")) {
            sdp.replace(space + 1, 4, "H265");
        }
    }
}

inline VideoCodecType detectVideoCodec(const std::string& sdp) {
    const auto videoPos = sdp.find("m=video ");
    if (videoPos == std::string::npos) return kVideoCodecH264;
    const auto nextMedia = sdp.find("\nm=", videoPos + 1);
    const std::string_view section = nextMedia == std::string::npos
        ? std::string_view(sdp).substr(videoPos)
        : std::string_view(sdp).substr(videoPos, nextMedia - videoPos);
    if (containsCaseInsensitive(section, "H265/90000") ||
        containsCaseInsensitive(section, "HEVC/90000")) return kVideoCodecH265;
    return containsCaseInsensitive(section, "AV1/90000") ? kVideoCodecAV1 : kVideoCodecH264;
}

inline int parseOpusPayloadType(const std::string& sdp) {
    const auto audioPos = sdp.find("m=audio ");
    if (audioPos == std::string::npos) return 111;
    const auto nextMedia = sdp.find("\nm=", audioPos + 1);
    const std::string_view section = nextMedia == std::string::npos
        ? std::string_view(sdp).substr(audioPos)
        : std::string_view(sdp).substr(audioPos, nextMedia - audioPos);
    size_t pos = 0;
    while ((pos = section.find("a=rtpmap:", pos)) != std::string_view::npos) {
        const auto lineEnd = section.find('\n', pos);
        const auto line = lineEnd == std::string_view::npos
            ? section.substr(pos) : section.substr(pos, lineEnd - pos);
        if (containsCaseInsensitive(line, " opus/48000")) {
            const auto space = line.find(' ');
            if (space != std::string_view::npos && space > 9) {
                const int pt = std::atoi(std::string(line.substr(9, space - 9)).c_str());
                if (pt >= 0 && pt <= 127) return pt;
            }
        }
        if (lineEnd == std::string_view::npos) break;
        pos = lineEnd + 1;
    }
    return 111;
}

} // namespace screensh_direct
