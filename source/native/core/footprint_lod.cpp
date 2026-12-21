#include "footprint_lod.h"
#include "footprint_geometry.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <iostream>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {
constexpr double earth_circumference = 40'075'016.686;
constexpr double radians = 3.14159265358979323846 / 180;
constexpr double max_anchor_gap = 30'000;
constexpr double max_samples = 2'000'000;

enum Lod { points, line, coarse };

bool read_doubles(double* values, std::size_t count) {
    return count == 0 || static_cast<bool>(std::cin.read(reinterpret_cast<char*>(values), count * sizeof(double)));
}

bool write_doubles(std::ostream& output, const double* values, std::size_t count) {
    return count == 0 || static_cast<bool>(output.write(reinterpret_cast<const char*>(values), count * sizeof(double)));
}

template <typename Visit>
void visit_anchors(const std::vector<double>& coordinates, const std::vector<double>& times,
                   double min_metres, Visit visit) {
    if (times.empty()) return;
    visit(0, 0);
    std::size_t anchor = 0;
    for (std::size_t index = 1; index < times.size(); ++index) {
        bool keep = times[index] - times[index - 1] > footprint_geometry::recording_gap || times[index] - times[anchor] > max_anchor_gap;
        if (!keep) {
            const double lat1 = coordinates[2 * anchor + 1], lat2 = coordinates[2 * index + 1];
            const double north = (lat2 - lat1) / 360 * earth_circumference;
            const double east = geography::longitude_delta(coordinates[2 * index], coordinates[2 * anchor]) / 360
                * earth_circumference * std::cos((lat1 + lat2) * 0.5 * radians);
            keep = std::hypot(east, north) > min_metres;
        }
        if (keep) {
            visit(index, anchor);
            anchor = index;
        }
    }
}

Lod select_lod(Lod current, double median, double diameter) {
    if (median >= diameter) return line;
    if (median <= 0.45 * diameter) return coarse;
    if (current == line && median > 0.7 * diameter) return line;
    if (current == coarse && median < 0.6 * diameter) return coarse;
    return points;
}

}

bool evaluate_footprint_lod(std::ostream& output, const std::vector<double>& coordinates, const std::vector<double>& times,
              const std::array<double, 8>& query, bool include_paths) {
    const double current = query[0], zoom = query[1], latitude = query[2], diameter = query[3];
    const double west = query[4], east = query[5], south = query[6], north = query[7];
    if (!std::all_of(query.begin(), query.end(), [](double value) { return std::isfinite(value); })
        || (current != points && current != line && current != coarse) || zoom < -2 || zoom > 30 || diameter <= 0) return false;
    const double wrapped_east = east < west ? east + 360 : east;
    const auto contains = [&](double lng, double lat, double padding = 0) {
        const double longitude_margin = (wrapped_east - west) * padding;
        const double latitude_margin = (north - south) * padding;
        const double left = west - longitude_margin;
        const double delta = lng - left;
        const double wrapped = left + (delta - 360 * std::floor(delta / 360));
        const double right = wrapped_east + longitude_margin;
        return lat >= south - latitude_margin && lat <= north + latitude_margin && (right - left >= 360 || wrapped <= right);
    };
    const double world_pixels = 512 * std::exp2(zoom);
    const double cosine = std::max(0.1, std::cos(latitude * radians));
    const double metres_per_pixel = earth_circumference * cosine / world_pixels;
    std::vector<double> distances;
    visit_anchors(coordinates, times, metres_per_pixel, [&](std::size_t index, std::size_t anchor) {
        if (index == anchor) return;
        const double lng1 = coordinates[2 * anchor], lat1 = coordinates[2 * anchor + 1];
        const double lng2 = coordinates[2 * index], lat2 = coordinates[2 * index + 1];
        if (!contains(lng1, lat1) || !contains(lng2, lat2)) return;
        distances.push_back(std::hypot(geography::longitude_delta(lng2, lng1) / 360 * world_pixels,
                                      (lat2 - lat1) / 360 * world_pixels / cosine));
    });
    auto lod = static_cast<Lod>(current);
    if (!distances.empty()) {
        const auto middle = distances.begin() + distances.size() / 2;
        std::nth_element(distances.begin(), middle, distances.end());
        const double median = distances.size() % 2 == 0 ? (*middle + *std::max_element(distances.begin(), middle)) / 2 : *middle;
        lod = select_lod(lod, median, diameter);
    }
    std::vector<double> kept;
    if (lod == line && include_paths) {
        const footprint_geometry::Viewport viewport{west, east, south, north};
        if (footprint_geometry::append_paths(kept, coordinates.data(), times.data(), times.size(), &viewport)) {
            const double response[] = {static_cast<double>(lod), static_cast<double>(kept.size())};
            return write_doubles(output, response, 2) && write_doubles(output, kept.data(), kept.size());
        }
        kept.clear();
        lod = points;
    }
    if (lod == coarse) {
        visit_anchors(coordinates, times, std::max(1.2, diameter * 0.75) * metres_per_pixel,
                      [&](std::size_t index, std::size_t) {
            const double longitude = coordinates[2 * index], latitude = coordinates[2 * index + 1];
            // Keep points near the edges while the next view is being sampled.
            if (!contains(longitude, latitude, 0.2)) return;
            kept.push_back(longitude);
            kept.push_back(latitude);
        });
    }
    if (lod == points) {
        for (std::size_t index = 0; index < times.size(); ++index) {
            const double longitude = coordinates[2 * index], latitude = coordinates[2 * index + 1];
            if (!contains(longitude, latitude, 0.2)) continue;
            kept.push_back(longitude);
            kept.push_back(latitude);
        }
    }
    const auto count = kept.size() / 2;
    if (include_paths && count > footprint_geometry::viewport_point_limit) {
        for (std::size_t i = 0; i < footprint_geometry::viewport_point_limit; ++i) {
            const auto source = i * count / footprint_geometry::viewport_point_limit;
            kept[i * 2] = kept[source * 2];
            kept[i * 2 + 1] = kept[source * 2 + 1];
        }
        kept.resize(footprint_geometry::viewport_point_limit * 2);
    }
    const double response[] = {static_cast<double>(lod), static_cast<double>(kept.size())};
    return write_doubles(output, response, 2) && write_doubles(output, kept.data(), kept.size());
}

int serve_footprint_lod() {
#ifdef _WIN32
    if (_setmode(_fileno(stdin), _O_BINARY) < 0 || _setmode(_fileno(stdout), _O_BINARY) < 0) return 1;
#endif
    std::cin.tie(nullptr);
    double header[2];
    if (!read_doubles(header, 2) || header[0] != 2 || !std::isfinite(header[1])
        || header[1] < 0 || header[1] > max_samples || std::floor(header[1]) != header[1]) return 2;
    const auto count = static_cast<std::size_t>(header[1]);
    std::vector<double> coordinates(2 * count), times(count);
    if (!read_doubles(coordinates.data(), coordinates.size()) || !read_doubles(times.data(), times.size())) return 2;
    std::array<double, 8> query;
    while (std::cin.peek() != std::char_traits<char>::eof()) {
        double include_paths = 0;
        if (!read_doubles(query.data(), query.size()) ||
            !read_doubles(&include_paths, 1) || (include_paths != 0 && include_paths != 1) ||
            !evaluate_footprint_lod(std::cout, coordinates, times, query, include_paths == 1) || !std::cout.flush()) return 2;
    }
    return std::cin.eof() ? 0 : 1;
}
