#include "timeline_metrics.h"
#include "binary_columns.h"
#include "location_dataset.h"
#include "map_rotation.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <iostream>
#include <limits>
#include <optional>
#include <unordered_map>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {
constexpr double missing = std::numeric_limits<double>::quiet_NaN();
constexpr double max_processed_gap = 10'000;
constexpr double earth_radius = 6'371'000;
constexpr double radians = 3.14159265358979323846 / 180;
constexpr double speed_sample_ms = 250;
constexpr std::size_t cache_limit = 32'768;
using Vector = std::array<double, 3>;

using binary_columns::read;
using binary_columns::write;

using binary_columns::valid_count;

struct PositionSamples {
    const std::vector<double>& times;
    std::vector<double> speeds;
    std::unordered_map<double, double> smoothed_grid;
    double max_gap;

    PositionSamples(const LocationColumns& columns, double gap)
        : times(columns.timestamps), max_gap(gap) {
        if (times.size() > 1) speeds.resize(times.size() - 1, missing);
        Vector previous{};
        for (std::size_t index = 0; index < times.size(); ++index) {
            const auto lon = columns.coordinates[2 * index] * radians;
            const auto lat = columns.coordinates[2 * index + 1] * radians;
            const Vector current{earth_radius * std::cos(lat) * std::cos(lon),
                                 earth_radius * std::cos(lat) * std::sin(lon), earth_radius * std::sin(lat)};
            if (index) {
                const auto duration = times[index] - times[index - 1];
                const auto distance = std::hypot(current[0] - previous[0], current[1] - previous[1], current[2] - previous[2]);
                if (duration > 0 && duration <= max_gap && std::isfinite(distance)) speeds[index - 1] = distance * 3600 / duration;
            }
            previous = current;
        }
    }

    std::size_t segment(double time) const {
        if (times.size() < 2 || !(time >= times.front() && time <= times.back())) return times.size();
        auto next = std::upper_bound(times.begin(), times.end(), time);
        if (next == times.end()) next = std::lower_bound(times.begin(), next, time);
        if (next == times.begin()) return times.size();
        return static_cast<std::size_t>(next - times.begin() - 1);
    }

    bool has_coverage(double time) const {
        const auto i = segment(time);
        return i < speeds.size() && times[i + 1] > times[i] && times[i + 1] - times[i] <= max_gap;
    }

    double speed(double time) const {
        const auto i = segment(time);
        return i < speeds.size() ? speeds[i] : missing;
    }

    double grid_speed(double time) {
        const auto cached = smoothed_grid.find(time);
        if (cached != smoothed_grid.end()) return cached->second;
        const auto center = speed(time);
        if (!std::isfinite(center) || center == 0) return center;
        static const auto weights = [] {
            std::array<double, 13> result{};
            for (std::size_t i = 0; i < result.size(); ++i) {
                const double scaled = i / 5.;
                result[i] = std::exp(-.5 * scaled * scaled);
            }
            return result;
        }();
        double weighted = center, weight = 1;
        for (const int direction : {-1, 1}) {
            for (std::size_t i = 1; i < weights.size(); ++i) {
                const auto sample = speed(time + direction * static_cast<double>(i) * speed_sample_ms);
                if (!std::isfinite(sample)) break;
                weighted += sample * weights[i];
                weight += weights[i];
            }
        }
        if (smoothed_grid.size() >= cache_limit) smoothed_grid.clear();
        return smoothed_grid.emplace(time, weighted / weight).first->second;
    }

    double smoothed_speed(double time) {
        const auto center = speed(time);
        if (!std::isfinite(center) || center == 0) return center;
        const auto lower_time = std::floor(time / speed_sample_ms) * speed_sample_ms;
        const auto lower = grid_speed(lower_time), upper = grid_speed(lower_time + speed_sample_ms);
        if (!std::isfinite(lower)) return std::isfinite(upper) ? upper : center;
        if (!std::isfinite(upper)) return lower;
        return lower + (upper - lower) * (time - lower_time) / speed_sample_ms;
    }
};

double density(const std::vector<double>& times, double time, double bandwidth) {
    if (!(std::isfinite(bandwidth) && bandwidth > 0)) return 0;
    double total = 0;
    for (auto point = std::lower_bound(times.begin(), times.end(), time - bandwidth);
         point != times.end() && *point < time + bandwidth; ++point) {
        const auto u = (time - *point) / bandwidth;
        const auto kernel = 1 - u * u;
        total += 15. / 16 * kernel * kernel;
    }
    return total / bandwidth * 60'000;
}

void pixel_counts(const std::vector<double>& times, double start, double end, std::vector<double>& output) {
    auto previous = std::lower_bound(times.begin(), times.end(), start);
    for (std::size_t index = 0; index < output.size(); ++index) {
        const auto edge = start + (index + 1.) / output.size() * (end - start);
        const auto next = index + 1 == output.size() ? std::upper_bound(previous, times.end(), edge) :
                                                       std::lower_bound(previous, times.end(), edge);
        output[index] = static_cast<double>(next - previous);
        previous = next;
    }
}
} // namespace

struct TimelineMetrics::State {
    const LocationColumns empty;
    std::optional<MapRotation> rotation;
    std::shared_ptr<PositionSamples> raw;
    PositionSamples processed;
    const std::vector<double>& photos;
    const std::array<double, 2> processed_bounds;

    State(const LocationColumns& raw_input, const std::vector<double>& photo_times,
          const LocationColumns* motion, std::array<double, 2> bounds, const State* cached)
        : raw(cached ? cached->raw : std::make_shared<PositionSamples>(raw_input, std::numeric_limits<double>::infinity())),
          processed(motion ? *motion : empty, max_processed_gap), photos(photo_times), processed_bounds(bounds) {}
};

TimelineMetrics::TimelineMetrics(const LocationColumns& footprint, const std::vector<double>& photos,
                                 const LocationColumns* processed, std::array<double, 2> bounds, const TimelineMetrics* raw_cache)
    : state(std::make_unique<State>(footprint, photos, processed, bounds, raw_cache ? raw_cache->state.get() : nullptr)) {}

TimelineMetrics::~TimelineMetrics() = default;

double TimelineMetrics::map_speed(double time) {
    if (!std::isfinite(time)) return 0;
    const auto grid_speed = [this](double tick) {
        const auto [start, end] = state->processed_bounds;
        auto& samples = tick >= start && tick <= end ? state->processed : *state->raw;
        const auto speed = samples.grid_speed(tick);
        return std::isfinite(speed) ? speed : 0.;
    };
    const auto lower = std::floor(time / speed_sample_ms) * speed_sample_ms;
    const auto from = grid_speed(lower), to = grid_speed(lower + speed_sample_ms);
    return from + (to - from) * (time - lower) / speed_sample_ms;
}

std::pair<double, bool> TimelineMetrics::frame(double time) {
    const auto [start, end] = state->processed_bounds;
    const bool active = std::isfinite(start) && time >= start && time <= end;
    auto& samples = active ? state->processed : *state->raw;
    return {samples.smoothed_speed(time), !active || samples.has_coverage(time)};
}

bool TimelineMetrics::evaluate(std::istream& input, std::ostream& output, const LocationColumns* trajectory) {
    std::array<double, 5> query;
    if (!read(input, query)) return false;
    auto& raw = *state->raw;
    auto& processed = state->processed;
    const auto& photos = state->photos;
    const auto [processed_start, processed_end] = state->processed_bounds;
    const auto [operation, start, end, count, bandwidth] = query;
    if (!valid_count(operation, 7) || !std::isfinite(start) || !std::isfinite(end) || end < start ||
        !valid_count(count, 1'000'000) || (operation >= 2 && operation <= 3 && count == 0)) return false;
    if (operation == 2 || operation == 3) {
        std::vector<double> values(static_cast<std::size_t>(count));
        pixel_counts(operation == 2 ? raw.times : photos, start, end, values);
        write(output, values);
    } else if (operation >= 5) {
        std::vector<double> times(static_cast<std::size_t>(count));
        if (!read(input, times)) return false;
        std::vector<double> result;
        // Map frames append course and continuous camera speed.
        if (operation == 7 && !state->rotation) {
            if (!trajectory) return false;
            state->rotation.emplace(trajectory->timestamps.size(), [trajectory](std::size_t i) {
                struct Point { double x, y, time; };
                return Point{trajectory->coordinates[2 * i], trajectory->coordinates[2 * i + 1], trajectory->timestamps[i]};
            }, raw.times);
        }
        result.reserve(times.size() * static_cast<std::size_t>(operation == 7 ? 4 : operation - 4));
        for (const auto time : times) {
            if (operation >= 6) {
                const auto [speed, covered] = frame(time);
                result.push_back(speed);
                result.push_back(covered);
                if (operation == 7) {
                    result.push_back(state->rotation->at(time));
                    result.push_back(map_speed(time));
                }
            } else {
                const auto in_processed = std::isfinite(processed_start) && time >= processed_start && time <= processed_end;
                result.push_back(!in_processed || processed.has_coverage(time));
            }
        }
        write(output, result);
    } else {
        // Count zero performs a single exact point query at start.
        std::vector<double> values(static_cast<std::size_t>(count) + 1);
        const auto step = count > 0 ? (end - start) / count : 0;
        for (std::size_t i = 0; i < values.size(); ++i) {
            const auto time = (operation == 1 || operation == 4) && count > 0
                ? start + i / count * (end - start) : start + i * step;
            const auto in_processed = std::isfinite(processed_start) && time >= processed_start && time <= processed_end;
            auto& samples = in_processed ? processed : raw;
            switch (static_cast<int>(operation)) {
                case 0: values[i] = samples.smoothed_speed(time); break;
                case 1: values[i] = density(raw.times, time, bandwidth); break;
                case 4: values[i] = samples.speed(time); break;
            }
        }
        write(output, values);
    }
    return bool(output);
}

int serve_timeline_metrics() {
#ifdef _WIN32
    if (_setmode(_fileno(stdin), _O_BINARY) == -1 || _setmode(_fileno(stdout), _O_BINARY) == -1) return 1;
#endif
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    std::array<double, 6> header;
    if (!read(std::cin, header)) return 2;
    const auto [version, raw_count, processed_count, photo_count, processed_start, processed_end] = header;
    if ((version != 1 && version != 2) || !valid_count(raw_count, 20'000'000) || !valid_count(processed_count, 20'000'000) ||
        !valid_count(photo_count, 20'000'000)) return 2;
    const auto load = [](double count, LocationColumns& columns) {
        columns.timestamps.resize(static_cast<std::size_t>(count));
        columns.coordinates.resize(columns.timestamps.size() * 2);
        return read(std::cin, columns.timestamps) && read(std::cin, columns.coordinates) &&
            std::is_sorted(columns.timestamps.begin(), columns.timestamps.end());
    };
    LocationColumns raw, processed;
    std::vector<double> photos(static_cast<std::size_t>(photo_count));
    if (!load(raw_count, raw) || !load(processed_count, processed) || !read(std::cin, photos) ||
        !std::is_sorted(photos.begin(), photos.end())) return 2;
    LocationColumns trajectory;
    if (version == 2) {
        std::array<double, 1> count;
        if (!read(std::cin, count) || !valid_count(count[0], 20'000'000) || !load(count[0], trajectory)) return 2;
    }
    TimelineMetrics metrics(raw, photos, &processed, {processed_start, processed_end});
    while (std::cin.peek() != std::char_traits<char>::eof()) {
        if (!metrics.evaluate(std::cin, std::cout, version == 2 ? &trajectory : &raw) || !std::cout.flush()) return 2;
    }
    return std::cin.eof() ? 0 : 2;
}
