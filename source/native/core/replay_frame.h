#pragma once

#include "minimap_trail_geometry.h"

#include <limits>

namespace replay_frame {
struct Frame {
    double longitude, latitude;
    double speed, altitude, grade;
    double zoom, course, bearing;
};

template<class TimeAt, class PositionAt, class AltitudeAt>
Frame sample(std::size_t count, TimeAt time_at, PositionAt position_at, AltitudeAt altitude_at,
             double time, double measured_speed, double map_speed, double course, double absolute_heading) {
    constexpr double missing = std::numeric_limits<double>::quiet_NaN();
    const auto heading = std::isfinite(absolute_heading) ? absolute_heading : course;
    const auto zoom = minimap_trail::zoom(count > 1 ? map_speed : 0.);
    if (!count) return {missing, missing, 0., missing, missing, zoom, course, heading};
    if (count == 1) {
        const auto point = position_at(0);
        return {point.x, point.y, 0., altitude_at(0), missing, zoom, course, heading};
    }

    std::size_t first = 0, end = count;
    while (first < end) {
        const auto middle = first + (end - first) / 2;
        if (time_at(middle) < time) first = middle + 1;
        else end = middle;
    }
    const auto right = std::clamp(first, std::size_t{1}, count - 1);
    const auto left = right - 1;
    const auto a = position_at(left), b = position_at(right);
    const auto position = minimap_trail::interpolate(a, b, time);
    const auto instruments = geography::sample_instruments(a.x, a.y, b.x, b.y, a.time, b.time, time,
        altitude_at(left), altitude_at(right));
    return {position.x, position.y, std::isfinite(measured_speed) ? measured_speed : instruments.speed,
        instruments.altitude, instruments.grade, zoom, course, heading};
}
}
