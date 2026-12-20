#include "geography.h"
#include "minimap_trail_geometry.h"
#include "trajectory_range.h"

#include <cstddef>

extern "C" double geo_distance(double lon_a, double lat_a, double lon_b, double lat_b) {
    return geography::haversine_metres(lon_a, lat_a, lon_b, lat_b);
}

extern "C" double geo_bearing(double lon_a, double lat_a, double lon_b, double lat_b) {
    return geography::initial_bearing(lon_a, lat_a, lon_b, lat_b);
}

extern "C" double geo_longitude_delta(double longitude, double reference) {
    return geography::longitude_delta(longitude, reference);
}

extern "C" void geo_trajectory_columns(const double* positions, std::size_t length,
                                       double* distances, float* headings) {
    if (!length) return;
    distances[0] = 0;
    headings[length - 1] = 0;
    for (std::size_t index = 1; index < length; ++index) {
        const auto* a = positions + (index - 1) * 2;
        const auto* b = a + 2;
        distances[index] = distances[index - 1] + geography::haversine_metres(a[0], a[1], b[0], b[1]);
        headings[index - 1] = static_cast<float>(geography::initial_bearing(a[0], a[1], b[0], b[1]));
    }
    if (length > 1) headings[length - 1] = headings[length - 2];
}

extern "C" void geo_apply_routes(const double* timestamps, double* positions, std::size_t length,
                                 const double* routes, std::size_t route_count,
                                 const double* coordinates, double* lengths) {
    std::size_t offset = 0;
    std::size_t index = 0;
    for (std::size_t route = 0; route < route_count && index < length; ++route) {
        const double start = routes[route * 3];
        const double end = routes[route * 3 + 1];
        const auto count = static_cast<std::size_t>(routes[route * 3 + 2]);
        const auto* points = coordinates + offset * 2;
        auto* cumulative = lengths + offset;
        offset += count;
        while (index < length && timestamps[index] < start) ++index;
        if (index == length || timestamps[index] > end) continue;
        cumulative[0] = 0;
        for (std::size_t i = 1; i < count; ++i) {
            const auto* a = points + (i - 1) * 2;
            const auto* b = a + 2;
            cumulative[i] = cumulative[i - 1] + geography::haversine_metres(a[0], a[1], b[0], b[1]);
        }
        const double total = cumulative[count - 1];
        for (; index < length && !(timestamps[index] > end); ++index) {
            if (!(total > 0)) continue;
            const double target = total * std::clamp((timestamps[index] - start) / (end - start), 0., 1.);
            const auto* bound = std::lower_bound(cumulative + 1, cumulative + count - 1, target);
            const auto right = static_cast<std::size_t>(bound - cumulative);
            const auto left = right - 1;
            const double span = cumulative[right] - cumulative[left];
            const double fraction = (target - cumulative[left]) / (span == 0 ? 1 : span);
            const auto* a = points + left * 2;
            const auto* b = points + right * 2;
            geography::interpolate_position(a[0], a[1], b[0], b[1], fraction, positions + index * 2);
        }
    }
}

extern "C" const double* geo_sample_position(double lon_a, double lat_a, double lon_b, double lat_b,
                                              double time_a, double time_b, double timestamp) {
    static double result[3];
    const double fraction = geography::position_fraction(time_a, time_b, timestamp);
    geography::interpolate_position(lon_a, lat_a, lon_b, lat_b, fraction, result);
    result[2] = fraction;
    return result;
}

extern "C" const double* geo_sample_instruments(double lon_a, double lat_a, double lon_b, double lat_b,
                                                 double time_a, double time_b, double timestamp,
                                                 double altitude_a, double altitude_b, double speed) {
    static double result[3];
    const auto value = geography::sample_instruments(lon_a, lat_a, lon_b, lat_b, time_a, time_b,
                                                     timestamp, altitude_a, altitude_b);
    result[0] = std::isfinite(speed) ? speed : value.speed;
    result[1] = value.altitude;
    result[2] = value.grade;
    return result;
}

extern "C" std::size_t geo_clip_trail(const double* points, std::size_t count, double center,
                                     double* output) {
    std::size_t written = 0;
    for (std::size_t i = 1; i < count; ++i) {
        const auto* a = points + (i - 1) * 3;
        const auto* b = a + 3;
        minimap_trail::Segment segment;
        if (!minimap_trail::clip({a[0], a[1], a[2]}, {b[0], b[1], b[2]}, center, center, true, segment)) continue;
        for (const auto& point : segment) {
            *output++ = point.x;
            *output++ = point.y;
            *output++ = point.time;
        }
        ++written;
    }
    return written;
}

extern "C" double geo_trail_start(double first, double time, const double* processed, std::size_t count,
                                  double processed_start, double processed_end) {
    return minimap_trail::start(first, time, processed, count, processed_start, processed_end);
}

extern "C" std::size_t geo_trail_stride(std::size_t count) {
    return minimap_trail::stride(count);
}

extern "C" double geo_trail_duration() {
    return minimap_trail::duration_ms;
}

extern "C" __attribute__((import_module("trajectory"), import_name("timestamp_at")))
double export_timestamp_at(std::size_t index);

extern "C" const double* geo_export_slice(std::size_t count, double start, double end) {
    static double result[2];
    const auto slice = trajectory_range::with_neighbors(count, start, end, export_timestamp_at);
    result[0] = static_cast<double>(slice.begin);
    result[1] = static_cast<double>(slice.end);
    return result;
}
