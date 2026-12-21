#pragma once

#include "geography.h"

#include <cmath>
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
}
