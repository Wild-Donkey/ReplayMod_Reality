#pragma once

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

struct TrailPoint { double x, y, time; };
using TrailSegment = std::array<TrailPoint, 2>;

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
        const double span = right->time - left->time;
        const double fraction = span > 0. ? std::clamp((time - left->time) / span, 0., 1.) : 0.;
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
        const double span = right->time - left->time;
        const double fraction = span > 0 ? std::clamp((time - left->time) / span, 0., 1.) : 0.;
        const double delta = right->x - left->x;
        return {left->x + (delta - 360. * std::floor((delta + 180.) / 360.)) * fraction,
            left->y + (right->y - left->y) * fraction, time};
    }

    std::array<double, 3> metrics(double time, const std::vector<double>& altitudes) const {
        const double missing = std::numeric_limits<double>::quiet_NaN();
        if (timeline.empty()) return {missing, missing, 0.};
        if (timeline.size() == 1) return {altitudes.front(), missing, 0.};
        const auto bound = std::lower_bound(timeline.begin(), timeline.end(), time,
            [](const TrailPoint& point, double value) { return point.time < value; });
        const auto right = std::clamp(bound - timeline.begin(), std::ptrdiff_t{1},
            static_cast<std::ptrdiff_t>(timeline.size() - 1));
        const double low = altitudes[right - 1], high = altitudes[right];
        const auto& a = timeline[right - 1];
        const auto& b = timeline[right];
        const double elapsed = std::max(b.time - a.time, 1.);
        const double fraction = std::clamp((time - a.time) / elapsed, 0., 1.);
        const double dx = std::remainder(b.x - a.x, 360.) * 111320. * std::cos((a.y + b.y) * .008726646259971648);
        const double distance = std::hypot(dx, (b.y - a.y) * 110540.);
        const bool has_altitude = std::isfinite(low) && std::isfinite(high);
        return {has_altitude ? low + (high - low) * fraction : missing,
            has_altitude && distance > std::min(1., elapsed / 1000.) ? (high - low) / distance * 100. : missing,
            distance * 3600. / elapsed};
    }

    double course(double time) const {
        if (timeline.size() < 2) return 0.;
        constexpr double window = 1500., radians = .017453292519943295;
        const auto bound = std::lower_bound(timeline.begin(), timeline.end(), time,
            [](const TrailPoint& point, double value) { return point.time < value; });
        const auto index = std::clamp(bound - timeline.begin(), std::ptrdiff_t{1},
            static_cast<std::ptrdiff_t>(timeline.size() - 1));
        auto first = timeline.front().time, last = timeline.back().time;
        if (!processed.empty() && time >= processed_bounds[0] && time <= processed_bounds[1]) {
            first = std::max(processed_bounds[0], processed.front());
            last = std::min(processed_bounds[1], processed.back());
        }
        for (auto i = index - 1; i > 0 && time - timeline[i].time < window; --i) {
            if (timeline[i].time - timeline[i - 1].time <= 10000.) continue;
            first = std::max(first, timeline[i].time);
            break;
        }
        for (auto i = static_cast<size_t>(index); i + 1 < timeline.size() && timeline[i].time - time < window; ++i) {
            if (timeline[i + 1].time - timeline[i].time <= 10000.) continue;
            last = std::min(last, timeline[i].time);
            break;
        }
        const auto heading = [&](const TrailPoint& a, const TrailPoint& b) {
            const double x = std::remainder(b.x - a.x, 360.) * radians;
            const double y0 = a.y * radians, y1 = b.y * radians;
            return std::fmod(std::atan2(std::sin(x) * std::cos(y1),
                std::cos(y0) * std::sin(y1) - std::sin(y0) * std::cos(y1) * std::cos(x)) / radians + 360., 360.);
        };
        const auto a = position(std::max(first, time - window)), b = position(std::min(last, time + window));
        const double dx = std::remainder(b.x - a.x, 360.) * std::cos((a.y + b.y) * radians / 2.);
        if (std::hypot(dx, b.y - a.y) * 111195. >= .3) return heading(a, b);
        const auto left = static_cast<size_t>(index - 1);
        return static_cast<float>(heading(timeline[left], timeline[left + 1]));
    }

    void sample(double timestamp, double longitude, double latitude, double center_lon, double center_lat,
                double zoom, double bearing, std::vector<TrailSegment>& segments) const {
        segments.clear();
        if (timeline.empty()) return;
        double start = std::max(timeline.front().time, timestamp - 60000);
        if (!processed.empty() && timestamp >= processed_bounds[0] && timestamp <= processed_bounds[1]) {
            auto index = std::upper_bound(processed.begin(), processed.end(), timestamp) - processed.begin();
            if (index > 0) --index;
            while (index > 0 && processed[index] > start && processed[index] - processed[index - 1] <= 10000) --index;
            start = std::max({start, processed_bounds[0], processed[index]});
        }
        const auto bound = [&](double time) {
            return std::lower_bound(timeline.begin(), timeline.end(), time, [](const auto& point, double value) { return point.time < value; });
        };
        const auto first = bound(start), last = bound(timestamp);
        const TrailPoint head = position(start);

        constexpr double radians = .017453292519943295;
        const auto mercator = [&](double lat) { return std::asinh(std::tan(std::clamp(lat, -85.051129, 85.051129) * radians)); };
        const double center_y = mercator(center_lat), scale = 512. * std::exp2(zoom) / (360. * radians);
        const double cosine = std::cos(bearing * radians), sine = std::sin(bearing * radians);
        const auto project = [&](TrailPoint p) {
            const double x = std::remainder(p.x - center_lon, 360.) * radians * scale;
            const double y = (center_y - mercator(p.y)) * scale;
            return TrailPoint{x * cosine + y * sine, y * cosine - x * sine, p.time};
        };
        auto previous = project(head);
        const auto add = [&](TrailPoint point) {
            const auto current = project(point);
            clip(previous, current, segments);
            previous = current;
        };
        const auto step = std::max<std::ptrdiff_t>(1, (last - first + 499) / 500);
        for (auto index = first - timeline.begin(); index < last - timeline.begin(); index += step) {
            if (timeline[index].time > start) add(timeline[index]);
        }
        add({longitude, latitude, timestamp});
    }

private:
    static void clip(const TrailPoint& a, const TrailPoint& b, std::vector<TrailSegment>& segments) {
        if (b.time < a.time || b.time - a.time > 300000) return;
        const double dx = b.x - a.x, dy = b.y - a.y;
        const double aa = dx * dx + dy * dy, bb = 2 * (a.x * dx + a.y * dy);
        if (!(aa > 0)) return;
        const double cc = a.x * a.x + a.y * a.y - 180. * 180.;
        const double discriminant = bb * bb - 4 * aa * cc;
        if (!(discriminant >= 0)) return;
        const double root = std::sqrt(discriminant);
        const double lo = std::max(0., (-bb - root) / (2 * aa)), hi = std::min(1., (-bb + root) / (2 * aa));
        const auto mix = [&](double t) { return TrailPoint{a.x + dx * t, a.y + dy * t, a.time + (b.time - a.time) * t}; };
        if (hi > lo) segments.push_back({mix(lo), mix(hi)});
    }
};
