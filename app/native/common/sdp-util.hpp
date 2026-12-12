#pragma once
#include <string>
#include <string_view>

namespace screensh_direct {

inline std::string filterLoopbackSdp(std::string sdp) {
    for (size_t pos = sdp.find("a=candidate:"); pos != std::string::npos;) {
        const auto end = sdp.find('\n', pos);
        const size_t length = end == std::string::npos ? sdp.size() - pos : end + 1 - pos;
        if (std::string_view(sdp).substr(pos, length).find(" 127.0.0.1 ") == std::string_view::npos)
            sdp.erase(pos, length);
        else pos += length;
        pos = sdp.find("a=candidate:", pos);
    }
    return sdp;
}

} // namespace screensh_direct
