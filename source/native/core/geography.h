#pragma once

#include <algorithm>
#include <cmath>
#include <limits>

namespace geography {
inline constexpr double pi = 3.14159265358979323846;
inline constexpr double radians_per_degree = pi / 180;
inline constexpr double spherical_earth_radius_metres = 6371000;
inline constexpr double map_latitude_limit = 85.051129;

inline double wrap_radians(double angle) {
    return std::atan2(std::sin(angle), std::cos(angle));
}

inline double mercator_northing(double latitude, double limit = map_latitude_limit) {
    return std::asinh(std::tan(std::clamp(latitude, -limit, limit) * radians_per_degree));
}

inline double mercator_world_y(double latitude, double limit = map_latitude_limit) {
    return .5 - mercator_northing(latitude, limit) / (2 * pi);
}
inline double longitude_delta(double longitude, double reference) {
    const double delta = longitude - reference;
    return delta - 360 * std::floor((delta + 180) / 360);
}

inline void interpolate_position(double lon_a, double lat_a, double lon_b, double lat_b,
                                 double fraction, double* output) {
    output[0] = lon_a + longitude_delta(lon_b, lon_a) * fraction;
    output[1] = lat_a + (lat_b - lat_a) * fraction;
}

inline double position_fraction(double from, double to, double time) {
    const double duration = to - from;
    return duration > 0 ? std::clamp((time - from) / duration, 0., 1.) : 0.;
}

struct MapDisplacement {
    double east, north;

    static MapDisplacement between(double lon_a, double lat_a, double lon_b, double lat_b) {
        const double longitude = std::remainder(lon_b - lon_a, 360.);
        return {longitude * 111320 * std::cos((lat_a + lat_b) * (radians_per_degree / 2)),
                (lat_b - lat_a) * 110540};
    }
};

struct Instruments {
    double speed, altitude, grade;
};

inline Instruments sample_instruments(double lon_a, double lat_a, double lon_b, double lat_b,
                                      double time_a, double time_b, double timestamp,
                                      double altitude_a, double altitude_b) {
    constexpr double missing = std::numeric_limits<double>::quiet_NaN();
    const double elapsed = std::max(time_b - time_a, 1.);
    const double fraction = std::clamp((timestamp - time_a) / elapsed, 0., 1.);
    const double seconds = elapsed / 1000;
    const auto displacement = MapDisplacement::between(lon_a, lat_a, lon_b, lat_b);
    const double distance = std::hypot(displacement.east, displacement.north);
    const bool has_altitude = std::isfinite(altitude_a) && std::isfinite(altitude_b);
    return {distance / seconds * 3.6,
            has_altitude ? altitude_a + (altitude_b - altitude_a) * fraction : missing,
            has_altitude && distance > std::min(1., seconds) ? (altitude_b - altitude_a) / distance * 100 : missing};
}

inline double haversine_metres(double lon_a, double lat_a, double lon_b, double lat_b) {
    const auto latitude = std::sin((lat_b - lat_a) * radians_per_degree / 2);
    const auto longitude = std::sin((lon_b - lon_a) * radians_per_degree / 2);
    const auto h = latitude * latitude + std::cos(lat_a * radians_per_degree) *
        std::cos(lat_b * radians_per_degree) * longitude * longitude;
    return 2 * spherical_earth_radius_metres * std::asin(std::sqrt(std::min(h, 1.)));
}

inline double initial_bearing(double lon_a, double lat_a, double lon_b, double lat_b) {
    const auto delta = longitude_delta(lon_b, lon_a) * radians_per_degree;
    const auto first = lat_a * radians_per_degree;
    const auto last = lat_b * radians_per_degree;
    const auto y = std::sin(delta) * std::cos(last);
    const auto x = std::cos(first) * std::sin(last) - std::sin(first) * std::cos(last) * std::cos(delta);
    return std::fmod(std::atan2(y, x) / radians_per_degree + 360, 360.);
}
} // namespace geography
