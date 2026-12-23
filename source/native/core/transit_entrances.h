#pragma once

#include "geography.h"
#include "transit_feature_geometry.h"

#include <array>
#include <cstdio>
#include <map>

namespace transit_entrances {
class Entrances {
public:
    void add(std::string_view feature, bool detailed) {
        const auto properties = native_json::json_member(feature, "properties");
        const auto geometry = native_json::json_member(feature, "geometry");
        if (native_json::json_member(properties, "subclass") != "\"subway_entrance\"" ||
            native_json::json_member(geometry, "type") != "\"Point\"") return;
        std::vector<Point> coordinates;
        transit_feature::append_coordinates(native_json::json_member(geometry, "coordinates"), coordinates);
        if (coordinates.size() != 1) return;
        const auto point = coordinates.front();
        if (std::abs(point.longitude) > 540. || std::abs(point.latitude) > 90.) return;
        auto reference = native_json::json_member(properties, "ref");
        if (reference.empty() || reference == "null") reference = native_json::json_member(properties, "local_ref");
        if (!reference.empty() && reference.front() == '"') reference = transit_feature::string_value(reference);
        else if (!reference.empty() && reference.front() != '-' && (reference.front() < '0' || reference.front() > '9')) reference = {};
        std::array<char, 64> key{};
        std::snprintf(key.data(), key.size(), "%.6f,%.6f", point.longitude + 0., point.latitude + 0.);
        auto& group = detailed ? current : previous;
        auto [entry, inserted] = group.try_emplace(key.data(), Entry{point, std::string(short_reference(reference))});
        // Tile buffers can repeat a point before its numbered copy arrives.
        if (!inserted && entry->second.reference.empty() && !reference.empty())
            entry->second = {point, std::string(short_reference(reference))};
    }

    std::string geojson() const {
        std::string json = R"({"type":"FeatureCollection","features":[)";
        bool first = true;
        const auto emit = [&](const std::string& key, const Entry& entry) {
            if (!first) json += ',';
            first = false;
            std::array<char, 64> position{};
            std::snprintf(position.data(), position.size(), "%.15g,%.15g", entry.point.longitude, entry.point.latitude);
            json += R"({"type":"Feature","id":"entrance-)" + key + R"(","geometry":{"type":"Point","coordinates":[)";
            json += position.data();
            json += R"(]},"properties":{"ref":")" + entry.reference + "\"}}";
        };
        for (const auto& [key, entry] : previous) {
            if (current.count(key)) continue;
            bool replaced = false;
            for (const auto& [current_key, candidate] : current) {
                const auto from = entry.point, to = candidate.point;
                const double x = geography::longitude_delta(to.longitude, from.longitude) *
                    std::cos(from.latitude * geography::radians_per_degree);
                if (std::hypot(x, to.latitude - from.latitude) * 111320. < 8.) {
                    replaced = true;
                    break;
                }
            }
            if (!replaced) emit(key, entry);
        }
        for (const auto& [key, entry] : current) emit(key, entry);
        return json + "]}";
    }

private:
    struct Point { double latitude, longitude; };
    struct Entry { Point point; std::string reference; };
    std::map<std::string, Entry> previous, current;

    static std::string_view short_reference(std::string_view value) {
        // Count display characters without splitting UTF-8 or JSON escapes.
        std::size_t end = 0;
        for (std::size_t count = 0; count < 32 && end < value.size(); ++count) {
            if (value[end] == '\\' && end + 1 < value.size()) {
                const bool unicode = value[end + 1] == 'u';
                const bool high_surrogate = unicode && end + 11 < value.size() &&
                    (value[end + 2] == 'd' || value[end + 2] == 'D') &&
                    ((value[end + 3] >= '8' && value[end + 3] <= '9') ||
                     (value[end + 3] >= 'a' && value[end + 3] <= 'b') || (value[end + 3] >= 'A' && value[end + 3] <= 'B')) &&
                    value[end + 6] == '\\' && value[end + 7] == 'u' && (value[end + 8] == 'd' || value[end + 8] == 'D');
                end += high_surrogate ? 12 : unicode ? 6 : 2;
            } else {
                ++end;
                while (end < value.size() && (static_cast<unsigned char>(value[end]) & 0xc0) == 0x80) ++end;
            }
        }
        return value.substr(0, end);
    }
};
}
