#pragma once

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <limits>
#include <numeric>
#include <optional>

namespace terrain_exposure {
inline constexpr std::size_t bin_count = 256;
inline constexpr double minimum_height = -12000.;
inline constexpr double maximum_height = 10000.;
inline constexpr double minimum_span = 400.;
inline constexpr double exposure_stops = -1.;
inline constexpr double land_floor = .01003265380859375;
inline constexpr double ocean_ceiling = .007190704345703125;

using Histogram = std::array<std::uint32_t, bin_count>;
using Window = std::array<double, 2>;

inline std::optional<Window> window(const std::uint32_t* bins, double minimum, double maximum, bool anchor_low) {
    const auto total = std::accumulate(bins, bins + bin_count, std::uint64_t{0});
    if (!total) return std::nullopt;
    const auto percentile = [&](double fraction) {
        std::uint64_t sum = 0;
        for (std::size_t index = 0; index < bin_count; ++index) {
            sum += bins[index];
            if (sum >= total * fraction)
                return minimum_height + (index + .5) / bin_count * (maximum_height - minimum_height);
        }
        return maximum_height;
    };
    const double low = std::max(std::isfinite(minimum) ? minimum : minimum_height, percentile(.02));
    const double high = std::min(std::isfinite(maximum) ? maximum : maximum_height, percentile(.999));
    const auto [first, last] = std::minmax(low, high);
    const bool flat = std::isfinite(minimum) && std::isfinite(maximum) && maximum - minimum < minimum_span;
    if (anchor_low) {
        const double black = flat ? minimum : first;
        return Window{black, std::max(black + minimum_span, last)};
    }
    const double center = flat ? (minimum + maximum) / 2. : (first + last) / 2.;
    const double span = std::max(minimum_span, last - first);
    return Window{center - span / 2., center + span / 2.};
}

template<class Heights>
Window sample_window(const Heights& heights, bool anchor_low) {
    Histogram bins{};
    for (const double height : heights) {
        const double position = (height - minimum_height) / (maximum_height - minimum_height) * bin_count;
        ++bins[static_cast<std::size_t>(std::clamp(position, 0., double(bin_count - 1)))];
    }
    const auto [minimum, maximum] = std::minmax_element(heights.begin(), heights.end());
    return *window(bins.data(), *minimum, *maximum, anchor_low);
}

inline double luminance(double height, double black, double white, double headroom, bool ocean) {
    const double limit = std::max(1., headroom);
    const auto radiance = [&](double tone) {
        const auto low = std::log(.01);
        return std::exp(low + (std::log(-limit * std::log(.04)) - low) * tone) * std::exp2(exposure_stops);
    };
    const double tone = .25 + .5 * (height - black) / std::max(1., white - black);
    const double light = radiance(tone);
    if (ocean) {
        const double exposed = -limit * std::expm1(-light / limit);
        return ocean_ceiling * exposed / (ocean_ceiling + exposed);
    }
    const double anchored = -std::expm1(-std::max(0., light - radiance(.25)) / limit);
    return land_floor + (limit - land_floor) * anchored;
}
}
