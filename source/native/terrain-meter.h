#pragma once

#include "core/terrain_exposure.h"
#include "map-renderer.h"
#include "native-json.h"
#include <array>
#include <iomanip>
#include <sstream>

namespace terrain_meter {

// Activates the loaded DEM for projection queries while keeping the map effectively flat.
inline constexpr double land_exaggeration = .00001;
inline constexpr auto land_terrain = R"({"source":"replaymod-land-elevation","exaggeration":0.00001})";
using Range = std::array<double, 2>;
struct Ramp {
    std::string expression;
    std::optional<Range> range;
};
struct Appearance { Ramp land, ocean; };

inline void write_tone_stops(std::ostream& ramp, const std::vector<double>& heights, bool ocean) {
    const auto [black, white] = terrain_exposure::sample_window(heights, !ocean);
    const double minimum = std::min(heights.front(), black);
    const double maximum = ocean ? std::min(0., std::max(heights.back(), white)) : std::max(heights.back(), white);
    std::vector<double> stops;
    for (int i = 0; i <= 16; ++i) stops.push_back(minimum + (maximum - minimum) * i / 16.);
    if (black > minimum && black < maximum) stops.push_back(black);
    if (white > minimum && white < maximum) stops.push_back(white);
    std::sort(stops.begin(), stops.end());
    stops.erase(std::unique(stops.begin(), stops.end(), [](double a, double b) { return std::abs(a - b) < 1e-8; }), stops.end());

    constexpr char hex[] = "0123456789abcdef";
    ramp << std::setprecision(15);
    for (const auto height : stops) {
        const auto linear = terrain_exposure::luminance(height, black, white, 1., ocean);
        const auto srgb = linear <= .0031308 ? 12.92 * linear : 1.055 * std::pow(linear, 1. / 2.4) - .055;
        const auto gray = static_cast<unsigned>(std::lround(255. * std::clamp(srgb, 0., 1.)));
        const std::string channel{hex[gray >> 4], hex[gray & 15]};
        ramp << ',' << height << ",\"#" << channel << channel << channel << '"';
    }
}

inline Ramp land_ramp(std::vector<double> heights, bool minimap = false) {
    heights.erase(std::remove_if(heights.begin(), heights.end(), [](double height) {
        return !std::isfinite(height) || height < -1000. || height > 10000.;
    }), heights.end());
    if (heights.empty()) return {};
    std::sort(heights.begin(), heights.end());
    std::ostringstream ramp;
    ramp << R"(["interpolate",["linear"],["elevation"])";
    if (!minimap) {
        write_tone_stops(ramp, heights, false);
        ramp << ']';
        return {ramp.str(), Range{heights.front(), heights.back()}};
    }
    const auto count = heights.size() - 1;
    const double lower = heights[count / 50], upper = heights[count - count / 50];
    // The minimap reserves a smaller range for flat terrain.
    const double span = std::max(20., upper - lower);
    const double low = (lower + upper - span) / 2.;
    ramp << ',' << low << R"(,"#151515",)" << low + span * .3 << R"(,"#383838",)"
        << low + span * .6 << R"(,"#666666",)" << low + span << R"(,"#b0b0b0"])";
    return {ramp.str(), Range{heights.front(), heights.back()}};
}

inline Ramp measure_land(NativeMapRenderer& renderer, double width, double height, bool minimap = false) {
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
    return land_ramp(std::move(heights), minimap);
}

inline Ramp ocean_ramp(std::vector<double> depths, bool minimap = false) {
    depths.erase(std::remove_if(depths.begin(), depths.end(), [](double depth) {
        return !std::isfinite(depth) || depth > 0. || depth < -12000.;
    }), depths.end());
    if (depths.empty()) return {};
    std::sort(depths.begin(), depths.end());
    std::ostringstream ramp;
    ramp << R"(["interpolate",["linear"],["to-number",["get","depth"]])";
    if (!minimap) {
        write_tone_stops(ramp, depths, true);
        ramp << ']';
        return {ramp.str(), Range{-depths.back(), -depths.front()}};
    }
    const auto count = depths.size() - 1;
    const auto low = std::floor(depths[count / 50] / 250.) * 250.;
    const auto high = std::ceil(depths[count - count / 10] / 250.) * 250.;
    const auto span = std::max(500., high - low);
    ramp << ',' << low << R"(,"#0d141d",)" << low + span * .32 << R"(,"#18212e",)"
        << low + span * .68 << R"(,"#222d3b",)" << low + span << R"(,"#364250"])";
    return {ramp.str(), Range{-depths.back(), -depths.front()}};
}

inline Ramp measure_ocean(NativeMapRenderer& renderer, bool minimap = false) {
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
    return ocean_ramp(std::move(depths), minimap);
}

class Meter {
public:
    explicit Meter(bool minimap = false) : minimap(minimap) {}

    std::optional<Appearance> appearance() const {
        return active && sampled ? std::optional<Appearance>{current} : std::nullopt;
    }

    void enable(NativeMapRenderer& renderer, bool enabled) {
        if (enabled == active) return;
        renderer.set_style_property("terrain", enabled ? land_terrain : "null");
        active = enabled;
        sampled = false;
    }

    bool update(NativeMapRenderer& renderer, double width, double height) {
        if (!active) return false;
        const auto update_ramp = [&](const char* layer, const char* property, Ramp next, Ramp& previous) {
            const auto range_changed = std::exchange(previous.range, next.range) != next.range;
            if (next.expression.empty() || next.expression == previous.expression) return range_changed;
            renderer.set_layer_property(layer, property, next.expression);
            previous.expression = std::move(next.expression);
            return true;
        };
        const bool land_changed = update_ramp("replaymod-land-elevation", "color-relief-color", measure_land(renderer, width, height, minimap), current.land);
        const bool ocean_changed = update_ramp("replaymod-ocean-depth", "fill-color", measure_ocean(renderer, minimap), current.ocean);
        const bool first_sample = !std::exchange(sampled, true);
        return first_sample || land_changed || ocean_changed;
    }

private:
    const bool minimap;
    bool active = false, sampled = false;
    Appearance current;
};

}
