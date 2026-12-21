#pragma once

#include "geography.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>

namespace minimap_trail {
struct Point { double x, y, time; };
using Segment = std::array<Point, 2>;

inline constexpr double duration_ms = 60'000;
inline constexpr std::size_t max_interior_points = 500;
inline constexpr std::size_t max_points = max_interior_points + 2;

inline double zoom(double speed) {
    return 16.8 - std::min(speed, 140.) / 42.;
}

inline double start(double first_time, double timestamp, const double* processed, std::size_t count,
                    double processed_start, double processed_end) {
    double result = std::max(first_time, timestamp - duration_ms);
    if (!count || !(timestamp >= processed_start && timestamp <= processed_end)) return result;
    auto index = std::upper_bound(processed, processed + count, timestamp) - processed;
    if (index > 0) --index;
    while (index > 0 && processed[index] > result && processed[index] - processed[index - 1] <= 10'000) --index;
    return std::max({result, processed_start, processed[index]});
}

inline std::size_t stride(std::size_t count) {
    return std::max<std::size_t>(1, count / max_interior_points + (count % max_interior_points != 0));
}

inline Point interpolate(const Point& a, const Point& b, double time) {
    double position[2];
    geography::interpolate_position(a.x, a.y, b.x, b.y,
        geography::position_fraction(a.time, b.time, time), position);
    return {position[0], position[1], time};
}

template<class TimeAt, class PointAt, class Emit>
void sample(std::size_t count, double from, Point current, TimeAt time_at, PointAt point_at, Emit emit) {
    if (!count) return;
    const auto bound = [&](double time) {
        std::size_t low = 0, high = count;
        while (low < high) {
            const auto middle = low + (high - low) / 2;
            if (time_at(middle) < time) low = middle + 1;
            else high = middle;
        }
        return low;
    };
    const auto first = bound(from), last = bound(current.time);
    const auto right = std::min(first, count - 1), left = right ? right - 1 : right;
    emit(interpolate(point_at(left), point_at(right), from));
    const auto step = stride(last >= first ? last - first : 0);
    for (auto index = first; index < last; index += step) {
        const auto point = point_at(index);
        if (point.time > from) emit(point);
    }
    emit(current);
}

inline auto projector(double center_lon, double center_lat, double zoom, double bearing) {
    const double radians = geography::radians_per_degree;
    const double center_y = geography::mercator_northing(center_lat);
    const double scale = 512. * std::exp2(zoom) / (360. * radians);
    const double cosine = std::cos(bearing * radians), sine = std::sin(bearing * radians);
    return [=](Point point) {
        const double x = geography::longitude_delta(point.x, center_lon) * radians * scale;
        const double y = (center_y - geography::mercator_northing(point.y)) * scale;
        return Point{x * cosine + y * sine, y * cosine - x * sine, point.time};
    };
}

inline bool clip(const Point& a, const Point& b, double center, double radius,
                 bool include_stationary, Segment& output) {
    if (!std::isfinite(a.x) || !std::isfinite(a.y) || !std::isfinite(a.time) ||
        !std::isfinite(b.x) || !std::isfinite(b.y) || !std::isfinite(b.time) ||
        b.time < a.time || b.time - a.time > 300'000) return false;
    const double dx = b.x - a.x, dy = b.y - a.y;
    const double x = a.x - center, y = a.y - center;
    const double aa = dx * dx + dy * dy;
    const double bb = 2 * (x * dx + y * dy);
    const double cc = x * x + y * y - radius * radius;
    if (aa == 0) {
        if (!include_stationary || !(cc <= 0)) return false;
        output = {a, b};
        return true;
    }
    const double discriminant = bb * bb - 4 * aa * cc;
    if (!(discriminant >= 0)) return false;
    const double root = std::sqrt(discriminant);
    const double lo = std::max(0., (-bb - root) / (2 * aa));
    const double hi = std::min(1., (-bb + root) / (2 * aa));
    if (!(hi > lo)) return false;
    const auto mix = [&](double t) { return Point{a.x + dx * t, a.y + dy * t, a.time + (b.time - a.time) * t}; };
    output = {mix(lo), mix(hi)};
    return true;
}
} // namespace minimap_trail
