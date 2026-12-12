#pragma once
// UTF-8/UTF-16 conversion and OBS source-id unescaping.
#include "prelude.hpp"

namespace screensh_direct {

inline std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring out(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n);
    return out;
}

inline std::string wideToUtf8(const std::wstring& s) {
    if (s.empty()) return {};
    const int n = WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0, nullptr, nullptr);
    std::string out(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n, nullptr, nullptr);
    return out;
}

inline std::string unescapeObsPart(const std::string& s) {
    std::string out;
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '#' && i + 2 < s.size()) {
            // escapeObsPart encodes '#' as "#22" (matching OBS source_id convention).
            if (s[i + 1] == '2' && s[i + 2] == '2') {
                out.push_back('#');
                i += 2;
                continue;
            }
            char hex[3] = {s[i + 1], s[i + 2], 0};
            char* end = nullptr;
            long val = std::strtol(hex, &end, 16);
            if (end == hex + 2 && val > 0 && val < 128) {
                out.push_back(static_cast<char>(val));
                i += 2;
                continue;
            }
        }
        out.push_back(s[i]);
    }
    return out;
}

} // namespace screensh_direct
