#pragma once

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>

namespace minimap_trail {
struct Point { double x, y, time; };
using Segment = std::array<Point, 2>;

inline constexpr double duration_ms = 60'000;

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
    return std::max<std::size_t>(1, count / 500 + (count % 500 != 0));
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
