#pragma once

#include "geography.h"

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <limits>

namespace media_heading {
inline double nearest(double time, double left_time, double left_heading, double right_time, double right_heading) {
    const double left_distance = std::abs(time - left_time);
    const double right_distance = std::abs(time - right_time);
    const bool left_valid = left_distance <= 250. && std::isfinite(left_heading);
    const bool right_valid = right_distance <= 250. && std::isfinite(right_heading);
    if (left_valid && (!right_valid || left_distance <= right_distance)) return left_heading;
    if (right_valid) return right_heading;
    return std::numeric_limits<double>::quiet_NaN();
}

inline double calibrated(double time, double yaw, double left_time, double left_offset, double right_time, double right_offset) {
    const double fraction = geography::position_fraction(left_time, right_time, time);
    const double angle = yaw + left_offset + fraction * (right_offset - left_offset);
    return std::fmod(std::fmod(angle, 360.) + 360., 360.);
}

inline std::size_t anchors(const double* gps, const double* coordinates, std::size_t count,
                           const double* times, const double* headings, std::size_t heading_count,
                           double start, double* output) {
    if (count < 2 || !heading_count) return 0;
    struct Bin { double angle_x = 0, angle_y = 0, time = 0; std::size_t count = 0; };
    Bin bin;
    double minute = 0;
    std::size_t written = 0;
    const auto emit_bin = [&] {
        if (bin.count < 3 || std::hypot(bin.angle_x, bin.angle_y) < .8 * bin.count) return;
        const auto angle = std::atan2(bin.angle_y, bin.angle_x) / geography::radians_per_degree;
        const auto previous = written ? output[2 * written - 1] : angle;
        output[2 * written] = bin.time / bin.count;
        output[2 * written + 1] = previous + geography::longitude_delta(angle, previous);
        ++written;
    };
    const auto first = std::max<std::ptrdiff_t>(1, std::lower_bound(gps, gps + count, start) - gps);
    const auto last_time = start + times[heading_count - 1];
    for (auto i = static_cast<std::size_t>(first); i < count && gps[i - 1] <= last_time; ++i) {
        const auto duration = gps[i] - gps[i - 1];
        if (duration <= 0 || duration > 30'000.) continue;
        const auto* from = coordinates + 2 * (i - 1);
        const auto* to = from + 2;
        if (geography::haversine_metres(from[0], from[1], to[0], to[1]) < duration * .002) continue;
        const auto time = (gps[i] + gps[i - 1]) / 2. - start;
        const auto right = std::min<std::size_t>(std::lower_bound(times, times + heading_count, time) - times, heading_count - 1);
        const auto left = right ? right - 1 : 0;
        const auto yaw = nearest(time, times[left], headings[left], times[right], headings[right]);
        if (!std::isfinite(yaw)) continue;
        const auto key = std::floor(time / 60'000.);
        if (key != minute) {
            emit_bin();
            bin = {};
            minute = key;
        }
        const auto angle = (geography::initial_bearing(from[0], from[1], to[0], to[1]) - yaw) * geography::radians_per_degree;
        bin.angle_x += std::cos(angle);
        bin.angle_y += std::sin(angle);
        bin.time += time;
        ++bin.count;
    }
    emit_bin();
    return written;
}
}
