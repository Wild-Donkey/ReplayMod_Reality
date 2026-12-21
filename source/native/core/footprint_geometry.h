#pragma once

#include "geography.h"

#include <array>
#include <cstddef>
#include <limits>

namespace footprint_geometry {
inline constexpr double recording_gap = 300'000;
inline constexpr std::size_t viewport_point_limit = 80'000;

struct Viewport {
    double west, east, south, north;
};

// Each path is stored as its point count followed by longitude/latitude pairs.
template<class Output>
bool append_paths(Output& packed, const double* coordinates, const double* times,
                         std::size_t count, const Viewport* view = nullptr) {
    const double west = view ? view->west : 0;
    const double east = view ? view->east + (view->east < west ? 360. : 0.) : 0;
    const double center = (west + east) / 2;
    const double half_width = (east - west) * .7;
    const double latitude_margin = view ? (view->north - view->south) * .2 : 0;
    const auto limit = view ? viewport_point_limit : std::numeric_limits<std::size_t>::max();
    using Point = std::array<double, 2>;
    const auto raw = [&](std::size_t i) -> Point { return {coordinates[2 * i], coordinates[2 * i + 1]}; };
    const auto valid = [&](std::size_t i) {
        return std::isfinite(times[i]) && std::isfinite(coordinates[2 * i]) && std::isfinite(coordinates[2 * i + 1]);
    };
    const auto unwrap = [&](std::size_t i, Point previous) {
        auto point = raw(i);
        point[0] = previous[0] + geography::longitude_delta(point[0], previous[0]);
        return point;
    };

    std::size_t emitted = 0;
    for (std::size_t begin = 0; begin < count;) {
        if (!valid(begin)) { ++begin; continue; }
        auto end = begin + 1;
        while (end < count && valid(end) && times[end] >= times[end - 1] && times[end] - times[end - 1] <= recording_gap) ++end;
        if (end - begin < 2) { begin = end; continue; }

        auto previous = raw(begin);
        auto current = unwrap(begin + 1, previous);
        auto left = previous;
        std::size_t header = 0;
        bool continuing = false;
        double previous_shift = 0;
        for (auto i = begin + 1; i < end; ++i) {
            auto right = current;
            if (i + 1 < end) {
                const auto next = unwrap(i + 1, current);
                for (std::size_t axis = 0; axis < right.size(); ++axis) {
                    right[axis] = previous[axis] * .25 + current[axis] * .5 + next[axis] * .25;
                }
                previous = current;
                current = next;
            }
            const double shift = view ? 360. * std::floor((center - (left[0] + right[0]) / 2) / 360 + .5) : 0;
            if (view && (std::max(left[1], right[1]) < view->south - latitude_margin ||
                        std::min(left[1], right[1]) > view->north + latitude_margin ||
                        (half_width < 180 && (std::max(left[0], right[0]) + shift < center - half_width ||
                                             std::min(left[0], right[0]) + shift > center + half_width)))) {
                continuing = false;
            } else {
                if (!continuing || shift != previous_shift) {
                    if (++emitted > limit) return false;
                    header = packed.size();
                    packed.push_back(1);
                    packed.push_back(left[0] + shift);
                    packed.push_back(left[1]);
                }
                if (++emitted > limit) return false;
                packed.push_back(right[0] + shift);
                packed.push_back(right[1]);
                ++packed[header];
                continuing = true;
                previous_shift = shift;
            }
            left = right;
        }
        begin = end;
    }
    return true;
}
} // namespace footprint_geometry
