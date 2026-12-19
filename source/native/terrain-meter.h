#pragma once

#include "map-renderer.h"
#include "native-json.h"
#include <sstream>

namespace terrain_meter {

// Activates the loaded DEM for projection queries while keeping the map effectively flat.
inline constexpr double land_exaggeration = .00001;
inline constexpr auto land_terrain = R"({"source":"replaymod-land-elevation","exaggeration":0.00001})";

inline std::string land_ramp(std::vector<double> heights) {
    heights.erase(std::remove_if(heights.begin(), heights.end(), [](double height) {
        return !std::isfinite(height) || height < -1000. || height > 10000.;
    }), heights.end());
    if (heights.empty()) return {};
    std::sort(heights.begin(), heights.end());
    const auto count = heights.size() - 1;
    const double low = std::floor(heights[count / 50] / 100.) * 100.;
    const double high = std::ceil(heights[count - count / 50] / 100.) * 100.;
    const double span = std::max(400., high - low);
    std::ostringstream ramp;
    ramp << R"(["interpolate",["linear"],["elevation"],)"
        << low << R"(,"#1a1a1a",)" << low + span * .3 << R"(,"#383838",)"
        << low + span * .6 << R"(,"#666666",)" << low + span << R"(,"#a8a8a8"])";
    return ramp.str();
}

inline std::string measure_land(NativeMapRenderer& renderer, double width, double height) {
    constexpr int grid_size = 9;
    std::vector<mln_screen_point> pixels;
    pixels.reserve(grid_size * grid_size);
    for (int y = 0; y < grid_size; ++y) {
        for (int x = 0; x < grid_size; ++x) {
            pixels.push_back({(x + .5) * width / grid_size, (y + .5) * height / grid_size});
        }
    }
    auto heights = renderer.terrain_heights(pixels);
    for (auto& height_meters : heights) height_meters = std::round(height_meters / land_exaggeration);
    return land_ramp(std::move(heights));
}

inline std::string ocean_ramp(std::vector<double> depths) {
    depths.erase(std::remove_if(depths.begin(), depths.end(), [](double depth) {
        return !std::isfinite(depth) || depth > 0. || depth < -12000.;
    }), depths.end());
    if (depths.empty()) return {};
    std::sort(depths.begin(), depths.end());
    const auto count = depths.size() - 1;
    const auto low = std::floor(depths[count / 50] / 250.) * 250.;
    const auto high = std::ceil(depths[count - count / 10] / 250.) * 250.;
    const auto span = std::max(500., high - low);
    std::ostringstream ramp;
    ramp << R"(["interpolate",["linear"],["to-number",["get","depth"]],)"
        << low << R"(,"#101720",)" << low + span * .32 << R"(,"#18212e",)"
        << low + span * .68 << R"(,"#222d3b",)" << low + span << R"(,"#303c4a"])";
    return ramp.str();
}

inline std::string measure_ocean(NativeMapRenderer& renderer) {
    std::vector<double> depths;
    for (const auto& feature : renderer.source_features("replaymod-ocean-depth", "contour", R"(["has","depth"])")) {
        auto value = native_json::json_member(native_json::json_member(feature.geojson, "properties"), "depth");
        if (value.size() >= 2 && value.front() == '"') {
            value.remove_prefix(1);
            value.remove_suffix(1);
        }
        if (value.empty()) continue;
        const std::string token(value);
        char* end = nullptr;
        const double depth = std::strtod(token.c_str(), &end);
        if (end == token.c_str() + token.size()) depths.push_back(depth);
    }
    return ocean_ramp(std::move(depths));
}

class Meter {
public:
    void enable(NativeMapRenderer& renderer, bool enabled) {
        if (enabled == active) return;
        renderer.set_style_property("terrain", enabled ? land_terrain : "null");
        active = enabled;
    }

    bool update(NativeMapRenderer& renderer, double width, double height) {
        if (!active) return false;
        const auto update_ramp = [&](const char* layer, const char* property, std::string next, std::string& previous) {
            if (next.empty() || next == previous) return false;
            renderer.set_layer_property(layer, property, next);
            previous = std::move(next);
            return true;
        };
        const bool land_changed = update_ramp("replaymod-land-elevation", "color-relief-color", measure_land(renderer, width, height), land);
        const bool ocean_changed = update_ramp("replaymod-ocean-depth", "fill-color", measure_ocean(renderer), ocean);
        return land_changed || ocean_changed;
    }

private:
    bool active = false;
    std::string land, ocean;
};

}
