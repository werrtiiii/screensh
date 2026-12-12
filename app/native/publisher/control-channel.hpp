#pragma once
// Minimal JSON helpers and the stdout control channel.
#include "prelude.hpp"

namespace screensh_direct {

// --- Minimal JSON helpers ---
inline std::string jsonEscape(std::string_view s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\r': out += "\\r"; break;
            case '\n': out += "\\n"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 32) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else out.push_back(static_cast<char>(c));
        }
    }
    return out;
}

inline std::optional<std::string> jsonGetString(const std::string& json, const std::string& key) {
    const std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    while (pos != std::string::npos) {
        size_t i = pos + needle.size();
        while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
            if (i < json.size() && json[i] == '"') {
                ++i;
                std::string value;
                while (i < json.size() && json[i] != '"') {
                    if (json[i] == '\\' && i + 1 < json.size()) {
                        ++i;
                        switch (json[i]) {
                            case 'n': value.push_back('\n'); break;
                            case 'r': value.push_back('\r'); break;
                            case 't': value.push_back('\t'); break;
                            case '"': value.push_back('"'); break;
                            case '\\': value.push_back('\\'); break;
                            default: value.push_back(json[i]); break;
                        }
                    } else {
                        value.push_back(json[i]);
                    }
                    ++i;
                }
                return value;
            }
            return std::nullopt;
        }
        pos = json.find(needle, pos + 1);
    }
    return std::nullopt;
}

inline std::optional<int64_t> jsonGetInt(const std::string& json, const std::string& key) {
    const std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    while (pos != std::string::npos) {
        size_t i = pos + needle.size();
        while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
            if (i < json.size() && (json[i] == '-' || (json[i] >= '0' && json[i] <= '9'))) {
                return std::strtoll(json.c_str() + i, nullptr, 10);
            }
            return std::nullopt;
        }
        pos = json.find(needle, pos + 1);
    }
    return std::nullopt;
}

inline bool jsonGetBool(const std::string& json, const std::string& key, bool fallback = false) {
    const std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    while (pos != std::string::npos) {
        size_t i = pos + needle.size();
        while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
            if (json.compare(i, 4, "true") == 0) return true;
            if (json.compare(i, 5, "false") == 0) return false;
            return fallback;
        }
        pos = json.find(needle, pos + 1);
    }
    return fallback;
}

class ControlOut {
public:
    void send(const std::string& json) {
        std::lock_guard lock(mutex_);
        const uint32_t len = static_cast<uint32_t>(json.size());
        std::fwrite(&len, sizeof(len), 1, stdout);
        if (len) std::fwrite(json.data(), len, 1, stdout);
        std::fflush(stdout);
    }
private:
    std::mutex mutex_;
};

} // namespace screensh_direct
