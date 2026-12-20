#pragma once

#include "map-renderer.h"
#include "native-json.h"
#include <array>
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

inline Ramp land_ramp(std::vector<double> heights, bool minimap = false) {
    heights.erase(std::remove_if(heights.begin(), heights.end(), [](double height) {
        return !std::isfinite(height) || height < -1000. || height > 10000.;
    }), heights.end());
    if (heights.empty()) return {};
    std::sort(heights.begin(), heights.end());
    const auto count = heights.size() - 1;
    const double lower_percentile = heights[count / 50];
    const double upper_percentile = heights[count - count / 50];
    double low = std::floor(lower_percentile / 100.) * 100.;
    double high = std::ceil(upper_percentile / 100.) * 100.;
    double span = std::max(400., high - low);
    if (minimap) {
        // Reserve a small, centered range for nearly flat terrain.
        span = std::max(20., upper_percentile - lower_percentile);
        low = (lower_percentile + upper_percentile - span) / 2.;
    }
    std::ostringstream ramp;
    ramp << R"(["interpolate",["linear"],["elevation"],)"
        << low << (minimap ? R"(,"#151515",)" : R"(,"#1a1a1a",)") << low + span * .3 << R"(,"#383838",)"
        << low + span * .6 << R"(,"#666666",)" << low + span << (minimap ? R"(,"#b0b0b0"])" : R"(,"#a8a8a8"])");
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
        // Match the browser terrain pass's P2/P99.9 window and gray ocean shoulder.
        constexpr double bin_width = 22000. / 256.;
        const auto meter_depth = [&](double quantile) {
            const auto rank = static_cast<size_t>(std::ceil(depths.size() * quantile)) - 1;
            return -12000. + (std::floor((depths[rank] + 12000.) / bin_width) + .5) * bin_width;
        };
        const auto minimum = depths.front(), maximum = depths.back();
        const auto low = std::max(minimum, meter_depth(.02));
        const auto high = std::min(maximum, meter_depth(.999));
        const auto center = maximum - minimum < 400. ? (minimum + maximum) / 2. : (low + high) / 2.;
        const auto span = std::max(400., std::abs(high - low));
        const auto black = center - span / 2.;
        const auto start = std::min(minimum, black), end = std::min(0., std::max(maximum, center + span / 2.));
        constexpr double ocean_max_linear = .007190704345703125;
        constexpr char hex[] = "0123456789abcdef";
        for (int i = 0; i <= 16; ++i) {
            const auto height = start + (end - start) * i / 16.;
            const auto tone = .25 + .5 * (height - black) / span;
            const auto radiance = .5 * std::exp(std::log(.01) + (std::log(-std::log(.04)) - std::log(.01)) * tone);
            const auto luminance = -std::expm1(-radiance);
            const auto linear = ocean_max_linear * luminance / (ocean_max_linear + luminance);
            const auto srgb = linear <= .0031308 ? 12.92 * linear : 1.055 * std::pow(linear, 1. / 2.4) - .055;
            const auto gray = static_cast<unsigned>(std::lround(255. * srgb));
            const std::string channel{hex[gray >> 4], hex[gray & 15]};
            ramp << ',' << height << ",\"#" << channel << channel << channel << '"';
        }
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
