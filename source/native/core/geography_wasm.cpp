#include "geography.h"
#include "footprint_geometry.h"
#include "footprint_ranges.h"
#include "media_heading.h"
#include "minimap_trail_geometry.h"
#include "trajectory_range.h"
#include "transit_network_geometry.h"
#include "transit_stations.h"
#include "transit_entrances.h"
#include "terrain_exposure.h"
#include "replay_frame.h"

#include <cstddef>
#include <cstring>

namespace {
char* copy_json(const std::string& json, std::size_t* output_size) {
    auto* output = static_cast<char*>(std::malloc(json.size()));
    if (!output) return nullptr;
    std::memcpy(output, json.data(), json.size());
    *output_size = json.size();
    return output;
}
}

extern "C" char* geo_transit_station_points(const char* input, std::size_t size, std::size_t* output_size) {
    const std::string_view data(input, size);
    transit_stations::Stations stations;
    stations.add_features(native_json::json_member(data, "loom"), false);
    stations.add_features(native_json::json_member(data, "current"), true);
    return copy_json(stations.geojson(), output_size);
}

extern "C" char* geo_transit_entrance_points(const char* input, std::size_t size, std::size_t* output_size) {
    const std::string_view data(input, size);
    transit_entrances::Entrances entrances;
    for (const auto feature : transit_feature::elements(native_json::json_member(data, "detailed"))) entrances.add(feature, true);
    for (const auto feature : transit_feature::elements(native_json::json_member(data, "base"))) entrances.add(feature, false);
    return copy_json(entrances.geojson(), output_size);
}

extern "C" const double* geo_terrain_exposure_settings() {
    using namespace terrain_exposure;
    static constexpr double settings[] = {double(bin_count), minimum_height, maximum_height, exposure_stops, land_floor, ocean_ceiling};
    return settings;
}

extern "C" const double* geo_terrain_window(const std::uint32_t* bins, double minimum, double maximum, int anchor_low) {
    static terrain_exposure::Window result;
    const auto window = terrain_exposure::window(bins, minimum, maximum, anchor_low != 0);
    if (!window) return nullptr;
    result = *window;
    return result.data();
}

extern "C" double geo_terrain_luminance(double height, double black, double white, double headroom, int ocean) {
    return terrain_exposure::luminance(height, black, white, headroom, ocean != 0);
}

extern "C" double geo_distance(double lon_a, double lat_a, double lon_b, double lat_b) {
    return geography::haversine_metres(lon_a, lat_a, lon_b, lat_b);
}

extern "C" double geo_bearing(double lon_a, double lat_a, double lon_b, double lat_b) {
    return geography::initial_bearing(lon_a, lat_a, lon_b, lat_b);
}

extern "C" double geo_longitude_delta(double longitude, double reference) {
    return geography::longitude_delta(longitude, reference);
}

extern "C" double geo_nearest_heading(double time, double left_time, double left_heading,
                                      double right_time, double right_heading) {
    return media_heading::nearest(time, left_time, left_heading, right_time, right_heading);
}

extern "C" double geo_calibrated_heading(double time, double yaw, double left_time, double left_offset,
                                         double right_time, double right_offset) {
    return media_heading::calibrated(time, yaw, left_time, left_offset, right_time, right_offset);
}

extern "C" std::size_t geo_heading_anchors(const double* gps, const double* coordinates, std::size_t count,
                                           const double* times, const double* headings, std::size_t heading_count,
                                           double start, double* output) {
    return media_heading::anchors(gps, coordinates, count, times, headings, heading_count, start, output);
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

extern "C" double geo_trail_duration() {
    return minimap_trail::duration_ms;
}

extern "C" __attribute__((import_module("trajectory"), import_name("timestamp_at")))
double trajectory_timestamp_at(std::size_t index);

extern "C" std::size_t geo_footprint_ranges(std::size_t count, const double* intervals, std::size_t interval_count, double* output) {
    std::vector<footprint_ranges::Interval> excluded;
    excluded.reserve(interval_count);
    for (std::size_t i = 0; i < interval_count; ++i) {
        const auto start = intervals[2 * i], end = intervals[2 * i + 1];
        if (std::isfinite(start) && std::isfinite(end) && start <= end) excluded.push_back({start, end});
    }
    auto* next = output;
    footprint_ranges::retained(count, trajectory_timestamp_at, std::move(excluded), [&](std::size_t first, std::size_t last) {
        *next++ = static_cast<double>(first);
        *next++ = static_cast<double>(last);
    });
    return static_cast<std::size_t>(next - output);
}

extern "C" __attribute__((import_module("trajectory"), import_name("coordinate_at")))
double trajectory_coordinate_at(std::size_t index);

extern "C" __attribute__((import_module("trajectory"), import_name("altitude_at")))
double trajectory_altitude_at(std::size_t index);

extern "C" const double* geo_replay_frame(std::size_t count, double time, double speed, double map_speed,
                                          double course, double heading) {
    const auto frame = replay_frame::sample(count, trajectory_timestamp_at, [](std::size_t i) {
        return minimap_trail::Point{trajectory_coordinate_at(i * 2), trajectory_coordinate_at(i * 2 + 1),
            trajectory_timestamp_at(i)};
    }, trajectory_altitude_at, time, speed, map_speed, course, heading);
    static std::array<double, 8> result;
    result = {frame.longitude, frame.latitude, frame.speed, frame.altitude, frame.grade, frame.zoom, frame.course, frame.bearing};
    return result.data();
}

extern "C" const double* geo_sample_trail(std::size_t count, double from, double time, double lon, double lat,
                                           double zoom, double bearing, double center) {
    static double result[1 + minimap_trail::max_points * 3];
    std::size_t length = 0;
    const auto project = minimap_trail::projector(lon, lat, zoom, bearing);
    minimap_trail::sample(count, from, {lon, lat, time}, trajectory_timestamp_at,
        [](std::size_t i) {
            return minimap_trail::Point{trajectory_coordinate_at(i * 2), trajectory_coordinate_at(i * 2 + 1),
                                        trajectory_timestamp_at(i)};
        },
        [&](minimap_trail::Point point) {
            if (center > 0.) {
                point = project(point);
                point.x += center;
                point.y += center;
            }
            auto* output = result + 1 + length++ * 3;
            output[0] = point.x;
            output[1] = point.y;
            output[2] = point.time;
        });
    result[0] = static_cast<double>(length);
    return result;
}

namespace {
template<class T>
struct ArrayOutput {
    T* values;
    std::size_t length = 0;

    std::size_t size() const { return length; }
    void push_back(T value) { values[length++] = value; }
    void pop_back() { --length; }
    T& operator[](std::size_t index) { return values[index]; }
};
}

extern "C" std::size_t geo_compile_footprint_paths(const double* coordinates, const double* times, std::size_t count,
                                                     double* output) {
    ArrayOutput<double> packed{output};
    footprint_geometry::append_paths(packed, coordinates, times, count);
    return packed.size();
}

struct TransitPoint { double x, y; };

extern "C" std::size_t geo_transit_network_hull(TransitPoint* points, std::size_t count, TransitPoint* output) {
    ArrayOutput<TransitPoint> boundary{output};
    transit_network::hull(points, count, boundary, [](const auto& p) { return p.x; }, [](const auto& p) { return p.y; });
    return boundary.size();
}

extern "C" int geo_transit_network_fills_viewport(const TransitPoint* points, std::size_t count, double width, double height) {
    return transit_network::fills_viewport(points, count, width, height);
}

extern "C" const double* geo_export_slice(std::size_t count, double start, double end) {
    static double result[2];
    const auto slice = trajectory_range::with_neighbors(count, start, end, trajectory_timestamp_at);
    result[0] = static_cast<double>(slice.begin);
    result[1] = static_cast<double>(slice.end);
    return result;
}
