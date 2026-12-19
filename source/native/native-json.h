#pragma once

#include <cctype>
#include <string_view>

namespace native_json {
inline size_t skip_space(std::string_view json, size_t at) {
    while (at < json.size() && std::isspace(static_cast<unsigned char>(json[at]))) ++at;
    return at;
}

// The SDK supplies valid GeoJSON. Skip nested JSON values without interpreting unrelated properties.
inline size_t value_end(std::string_view json, size_t at) {
    int depth = 0;
    bool quoted = false;
    for (size_t i = at; i < json.size(); ++i) {
        const char c = json[i];
        if (quoted) {
            if (c == '\\') ++i;
            else if (c == '"') {
                quoted = false;
                if (!depth) return i + 1;
            }
        } else if (c == '"') quoted = true;
        else if (c == '{' || c == '[') ++depth;
        else if (c == '}' || c == ']') {
            if (!depth) return i;
            if (--depth == 0) return i + 1;
        } else if (!depth && (c == ',' || std::isspace(static_cast<unsigned char>(c)))) return i;
    }
    return json.size();
}

inline std::string_view json_member(std::string_view json, std::string_view name) {
    if (json.empty() || json.front() != '{') return {};
    for (size_t at = skip_space(json, 1); at < json.size() && json[at] == '"';) {
        const size_t key_end = value_end(json, at);
        const auto key = json.substr(at + 1, key_end - at - 2);
        const auto colon = skip_space(json, key_end);
        if (colon == json.size() || json[colon] != ':') return {};
        const auto start = skip_space(json, colon + 1);
        const auto end = value_end(json, start);
        if (key == name) return json.substr(start, end - start);
        at = skip_space(json, end);
        if (at == json.size() || json[at] != ',') break;
        at = skip_space(json, at + 1);
    }
    return {};
}

}
