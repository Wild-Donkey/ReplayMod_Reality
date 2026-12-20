#pragma once

#include "core/geography.h"

#include "core/map_rotation.h"
#include "core/minimap_trail_geometry.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <iterator>
#include <limits>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <vector>

using TrailPoint = minimap_trail::Point;
using TrailSegment = minimap_trail::Segment;

class MinimapAttitude {
public:
    void read(std::istream& stream, const std::string& header_line) {
        size_t samples, offsets;
        std::istringstream header(header_line);
        if (!(header >> start >> samples >> offsets) || !std::isfinite(start) ||
            samples > 2'000'000 || offsets > samples) throw std::runtime_error("Invalid native heading header");
        yaw = read_samples(stream, samples, true);
        anchors = read_samples(stream, offsets, false);
        if (samples || offsets) stream.ignore(std::numeric_limits<std::streamsize>::max(), '\n');
    }

    double bearing(double timestamp, double fallback) const {
        if (yaw.empty() || anchors.empty()) return fallback;
        const double time = timestamp - start;
        auto [a, b] = bracket(yaw, time);
        if (std::abs(a->time - time) > std::abs(b->time - time)) std::swap(a, b);
        const auto valid = [&](const Sample& sample) { return sample.value && std::abs(sample.time - time) <= 250.; };
        if (!valid(*a)) a = b;
        if (!valid(*a)) return fallback;
        const auto [left, right] = bracket(anchors, time);
        const auto fraction = geography::position_fraction(left->time, right->time, time);
        const double angle = *a->value + *left->value + fraction * (*right->value - *left->value);
        return std::fmod(std::fmod(angle, 360.) + 360., 360.);
    }

private:
    struct Sample { double time; std::optional<double> value; };
    double start = 0.;
    std::vector<Sample> yaw, anchors;

    static std::array<const Sample*, 2> bracket(const std::vector<Sample>& samples, double time) {
        const auto bound = std::lower_bound(samples.begin(), samples.end(), time,
            [](const Sample& sample, double value) { return sample.time < value; });
        const auto right = std::min(bound, std::prev(samples.end()));
        return {&*(right == samples.begin() ? right : std::prev(right)), &*right};
    }

    static std::vector<Sample> read_samples(std::istream& stream, size_t count, bool allow_missing) {
        std::vector<Sample> samples;
        samples.reserve(count);
        for (size_t i = 0; i < count; ++i) {
            Sample sample{};
            std::string value;
            if (!(stream >> sample.time >> value) || !std::isfinite(sample.time) ||
                (!samples.empty() && sample.time < samples.back().time)) throw std::runtime_error("Invalid native heading sample");
            if (!allow_missing || value != "-") {
                size_t parsed;
                sample.value = std::stod(value, &parsed);
                if (parsed != value.size() || !std::isfinite(*sample.value)) throw std::runtime_error("Invalid native heading value");
            }
            samples.push_back(sample);
        }
        return samples;
    }
};

class MinimapTrail {
public:
    std::vector<TrailPoint> timeline;
    std::vector<double> processed;
    std::array<double, 2> processed_bounds{};

    void read(std::istream& stream, const std::string& header_line) {
        std::istringstream header(header_line);
        size_t count, processed_count;
        if (!(header >> count >> processed_count >> processed_bounds[0] >> processed_bounds[1]) ||
            count > 2'000'000 || processed_count > 2'000'000) throw std::runtime_error("Invalid native trail header");
        rotation.reset();
        timeline.resize(count);
        double previous = -std::numeric_limits<double>::infinity();
        for (auto& point : timeline) {
            if (!(stream >> point.x >> point.y >> point.time) || !std::isfinite(point.x) || !std::isfinite(point.y) ||
                !std::isfinite(point.time) || point.time < previous) throw std::runtime_error("Invalid native trail sample");
            previous = point.time;
        }
        processed.resize(processed_count);
        previous = -std::numeric_limits<double>::infinity();
        for (auto& time : processed) {
            if (!(stream >> time) || !std::isfinite(time) || time < previous) throw std::runtime_error("Invalid native trail interval");
            previous = time;
        }
        if (count || processed_count) stream.ignore(std::numeric_limits<std::streamsize>::max(), '\n');
    }

    TrailPoint position(double time) const {
        if (timeline.empty()) throw std::runtime_error("Native map camera requires a trajectory");
        const auto bound = std::lower_bound(timeline.begin(), timeline.end(), time,
            [](const TrailPoint& point, double value) { return point.time < value; });
        const auto right = std::min(bound, std::prev(timeline.end()));
        const auto left = right == timeline.begin() ? right : std::prev(right);
        double position[2];
        const auto fraction = geography::position_fraction(left->time, right->time, time);
        geography::interpolate_position(left->x, left->y, right->x, right->y, fraction, position);
        return {position[0], position[1], time};
    }

    std::array<double, 3> metrics(double time, const std::vector<double>& altitudes) const {
        const double missing = std::numeric_limits<double>::quiet_NaN();
        if (timeline.empty()) return {missing, missing, 0.};
        if (timeline.size() == 1) return {altitudes.front(), missing, 0.};
        const auto bound = std::lower_bound(timeline.begin(), timeline.end(), time,
            [](const TrailPoint& point, double value) { return point.time < value; });
        const auto right = std::clamp(bound - timeline.begin(), std::ptrdiff_t{1},
            static_cast<std::ptrdiff_t>(timeline.size() - 1));
        const auto& a = timeline[right - 1];
        const auto& b = timeline[right];
        const auto value = geography::sample_instruments(a.x, a.y, b.x, b.y, a.time, b.time,
                                                         time, altitudes[right - 1], altitudes[right]);
        return {value.altitude, value.grade, value.speed};
    }

    double course(double time) {
        // Only the course track needs an index. Trail/HUD tracks never allocate one.
        if (!rotation) rotation.emplace(timeline.size(), [this](std::size_t i) { return timeline[i]; }, processed);
        return rotation->at(time);
    }

    void sample(double timestamp, double longitude, double latitude, double center_lon, double center_lat,
                double zoom, double bearing, std::vector<TrailSegment>& segments) const {
        segments.clear();
        if (timeline.empty()) return;
        const double start = minimap_trail::start(timeline.front().time, timestamp, processed.data(),
                                                   processed.size(), processed_bounds[0], processed_bounds[1]);
        const auto bound = [&](double time) {
            return std::lower_bound(timeline.begin(), timeline.end(), time, [](const auto& point, double value) { return point.time < value; });
        };
        const auto first = bound(start), last = bound(timestamp);
        const TrailPoint head = position(start);

        constexpr double radians = .017453292519943295;
        const double center_y = geography::mercator_northing(center_lat), scale = 512. * std::exp2(zoom) / (360. * radians);
        const double cosine = std::cos(bearing * radians), sine = std::sin(bearing * radians);
        const auto project = [&](TrailPoint p) {
            const double x = std::remainder(p.x - center_lon, 360.) * radians * scale;
            const double y = (center_y - geography::mercator_northing(p.y)) * scale;
            return TrailPoint{x * cosine + y * sine, y * cosine - x * sine, p.time};
        };
        auto previous = project(head);
        const auto add = [&](TrailPoint point) {
            const auto current = project(point);
            TrailSegment segment;
            if (minimap_trail::clip(previous, current, 0., 180., false, segment)) segments.push_back(segment);
            previous = current;
        };
        const auto step = static_cast<std::ptrdiff_t>(minimap_trail::stride(last - first));
        for (auto index = first - timeline.begin(); index < last - timeline.begin(); index += step) {
            if (timeline[index].time > start) add(timeline[index]);
        }
        add({longitude, latitude, timestamp});
    }

private:
    std::optional<MapRotation> rotation;
};
