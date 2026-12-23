#pragma once

#include "../native-json.h"

#include <cmath>
#include <cstdlib>
#include <string>
#include <vector>

namespace transit_feature {
template<class Point>
inline void append_coordinates(std::string_view json, std::vector<Point>& points) {
    const std::string coordinates(json);
    for (const char* at = coordinates.c_str(); *at; ++at) {
        if (*at != '[') continue;
        char* end;
        const auto longitude = std::strtod(at + 1, &end);
        if (end == at + 1) continue;
        while (std::isspace(static_cast<unsigned char>(*end))) ++end;
        if (*end != ',') continue;
        const char* second = end + 1;
        const auto latitude = std::strtod(second, &end);
        if (end != second && std::isfinite(longitude) && std::isfinite(latitude)) points.push_back({latitude, longitude});
        at = end - 1;
    }
}

inline std::vector<std::string_view> elements(std::string_view json) {
    std::vector<std::string_view> result;
    if (json.empty() || json.front() != '[') return result;
    for (size_t at = native_json::skip_space(json, 1); at < json.size() && json[at] != ']';) {
        const size_t end = native_json::value_end(json, at);
        result.push_back(json.substr(at, end - at));
        at = native_json::skip_space(json, end);
        if (at == json.size() || json[at] != ',') break;
        at = native_json::skip_space(json, at + 1);
    }
    return result;
}

inline std::string_view string_value(std::string_view value) {
    if (value.size() < 2 || value.front() != '"') return {};
    value.remove_prefix(1);
    value.remove_suffix(1);
    while (!value.empty() && std::isspace(static_cast<unsigned char>(value.front()))) value.remove_prefix(1);
    while (!value.empty() && std::isspace(static_cast<unsigned char>(value.back()))) value.remove_suffix(1);
    return value;
}

} // namespace transit_feature
