#include "flight_detection.h"
#include "location_dataset.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <iostream>
#include <limits>
#include <optional>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {
constexpr double default_bridge = 30 * 60'000;
constexpr double cruise_bridge = 90 * 60'000;
constexpr double missing_height = std::numeric_limits<double>::quiet_NaN();

struct Sample {
    double lon, lat, time, altitude, ground;
    double height = missing_height;
    bool flying = false;
};

using Segment = std::array<double, 6>;
using Trip = std::array<double, 10>;

template<std::size_t N>
bool read(std::istream& input, std::array<double, N>& numbers) {
    return bool(input.read(reinterpret_cast<char*>(numbers.data()), sizeof(double) * N));
}

template<std::size_t N>
void write(std::ostream& output, const std::array<double, N>& numbers) {
    output.write(reinterpret_cast<const char*>(numbers.data()), sizeof(double) * N);
}

double distance_km(const Sample& first, const Sample& last) {
    constexpr double radians = 3.14159265358979323846 / 180;
    const auto latitude = std::sin((last.lat - first.lat) * radians / 2);
    const auto longitude = std::sin((last.lon - first.lon) * radians / 2);
    const auto h = latitude * latitude + std::cos(first.lat * radians) *
                   std::cos(last.lat * radians) * longitude * longitude;
    return 2 * 6371. * std::asin(std::sqrt(h > 1 ? 1 : h));
}

bool bridge_cruise(const std::vector<Sample>& samples, std::size_t first, std::size_t last, double gap) {
    const auto speed = distance_km(samples[first], samples[last]) / (gap / 3'600'000);
    if (!(speed >= 80 && speed <= 1300)) return false;
    auto ground_start = missing_height, ground_end = missing_height;
    for (auto index = first + 1; index < last; ++index) {
        const auto& sample = samples[index];
        if (!std::isfinite(sample.height) || sample.flying) continue;
        if (std::isnan(ground_start)) ground_start = sample.time;
        ground_end = sample.time;
    }
    return !(ground_end - ground_start >= default_bridge);
}

Trip describe_trip(const std::vector<Sample>& samples, const std::vector<std::size_t>& flying,
                   std::size_t first, std::size_t end) {
    std::vector<double> heights;
    heights.reserve(end - first);
    std::size_t plausible = 0, measured = 0, cruise = 0;
    auto peak = -std::numeric_limits<double>::infinity();
    for (auto index = first; index < end; ++index) {
        const auto& point = samples[flying[index]];
        heights.push_back(point.height);
        cruise += point.height >= 2000;
        peak = std::max(peak, point.height);
        if (index == first) continue;
        const auto& previous = samples[flying[index - 1]];
        const auto elapsed = (point.time - previous.time) / 1000;
        if (!(elapsed > 0)) continue;
        ++measured;
        const auto speed = distance_km(previous, point) / elapsed * 3600;
        const auto vertical_speed = std::abs(point.height - previous.height) / elapsed;
        plausible += speed <= 1300 && vertical_speed <= 50;
    }
    const auto percentile = heights.begin() + static_cast<std::size_t>(std::ceil((heights.size() - 1) * .9));
    std::nth_element(heights.begin(), percentile, heights.end());
    const auto start = flying[first], last = flying[end - 1];
    return {double(start), double(last), samples[start].time, samples[last].time, double(end - first),
            peak, *percentile, double(cruise), distance_km(samples[start], samples[last]),
            measured ? double(plausible) / measured : 0.};
}

std::vector<Trip> cluster(const std::vector<Sample>& samples, const std::vector<std::size_t>& flying, double bridge) {
    std::vector<Trip> trips;
    if (flying.empty()) return trips;
    std::size_t first = 0;
    for (std::size_t index = 1; index < flying.size(); ++index) {
        const auto previous = flying[index - 1], current = flying[index];
        const auto gap = samples[current].time - samples[previous].time;
        if (!(gap > bridge)) continue;
        if (bridge == default_bridge && gap <= cruise_bridge && bridge_cruise(samples, previous, current, gap)) continue;
        trips.push_back(describe_trip(samples, flying, first, index));
        first = index;
    }
    trips.push_back(describe_trip(samples, flying, first, flying.size()));
    return trips;
}
template<class ReadSample>
bool detect(std::ostream& output, std::size_t count, double threshold, double bridge, ReadSample read_sample, bool compact = false) {
    std::vector<Sample> samples;
    samples.reserve(static_cast<std::size_t>(count));
    std::vector<std::size_t> flying, grounded;
    std::vector<Segment> segments;
    std::vector<std::array<double, 7>> gaps;
    std::size_t resolved = 0, segment_start = 0;
    auto peak = missing_height, segment_peak = missing_height;
    const auto close_segment = [&](std::size_t end) {
        if (std::isnan(segment_peak)) return;
        segments.push_back({double(segment_start), double(end), samples[segment_start].time,
                            samples[end].time, double(end - segment_start + 1), segment_peak});
        segment_peak = missing_height;
    };

    for (std::size_t index = 0; index < count; ++index) {
        const auto sample_value = read_sample(index);
        if (!sample_value) return false;
        samples.push_back(*sample_value);
        auto& sample = samples.back();
        if (std::isfinite(sample.altitude) && std::isfinite(sample.ground)) sample.height = sample.altitude - sample.ground;
        if (std::isfinite(sample.height)) {
            ++resolved;
            peak = std::isnan(peak) ? sample.height : std::max(peak, sample.height);
            sample.flying = sample.height > threshold;
        }
        if (!sample.flying) {
            if (compact && std::isfinite(sample.height)) {
                grounded.push_back(index);
                if (index && grounded.size() > 1 && grounded[grounded.size() - 2] == index - 1) {
                    const auto& before = samples[index - 1];
                    const auto gap = sample.time - before.time;
                    if (gap >= default_bridge && gap <= 8 * 3'600'000) {
                        const auto distance = distance_km(before, sample);
                        const auto speed = distance / (gap / 3'600'000);
                        if (distance >= 100 && speed >= 80 && speed <= 1200) {
                            gaps.push_back({before.time, before.lon, before.lat, sample.time, sample.lon, sample.lat, distance});
                        }
                    }
                }
            }
            close_segment(index - 1);
            continue;
        }
        flying.push_back(index);
        if (index && sample.time - samples[index - 1].time > bridge) close_segment(index - 1);
        if (std::isnan(segment_peak)) segment_start = index;
        segment_peak = std::isnan(segment_peak) ? sample.height : std::max(segment_peak, sample.height);
    }
    if (!samples.empty()) close_segment(samples.size() - 1);
    const auto trips = cluster(samples, flying, bridge);
    if (compact) {
        write(output, std::array<double, 7>{2, double(count), double(resolved), peak,
            double(gaps.size()), double(trips.size()), double(flying.size())});
        for (const auto& trip : trips) {
            const auto first = static_cast<std::size_t>(trip[0]);
            const auto last = static_cast<std::size_t>(trip[1]);
            const auto left = std::lower_bound(grounded.begin(), grounded.end(), first);
            const auto right = std::upper_bound(grounded.begin(), grounded.end(), last);
            const auto& before = samples[left == grounded.begin() ? first : *(left - 1)];
            const auto& after = samples[right == grounded.end() ? last : *right];
            write(output, trip);
            write(output, std::array<double, 7>{before.time, before.lon, before.lat, after.time, after.lon, after.lat,
                distance_km(before, after)});
        }
        for (const auto& gap : gaps) write(output, gap);
        return bool(output);
    }
    write(output, std::array<double, 6>{1, double(count), double(resolved), peak, double(segments.size()), double(trips.size())});
    for (const auto& sample : samples) {
        write(output, std::array<double, 2>{sample.height, sample.flying ? 2. : std::isfinite(sample.height) ? 1. : 0.});
    }
    for (const auto& segment : segments) write(output, segment);
    for (const auto& trip : trips) write(output, trip);
    return bool(output);
}
} // namespace

bool detect_dataset_flights(const LocationColumns& timeline, std::size_t offset, const double* ground, std::size_t count,
                            double threshold, std::ostream& output, bool compact) {
    if (offset > timeline.timestamps.size() || count != timeline.timestamps.size() - offset ||
        !std::isfinite(threshold) || threshold < 0) return false;
    return detect(output, count, threshold, default_bridge, [&](std::size_t index) -> std::optional<Sample> {
        const auto row = offset + index;
        return Sample{timeline.coordinates[row * 2], timeline.coordinates[row * 2 + 1],
                      timeline.timestamps[row], timeline.altitudes[row], ground[index]};
    }, compact);
}

int detect_flights_stream() {
#ifdef _WIN32
    if (_setmode(_fileno(stdin), _O_BINARY) == -1 || _setmode(_fileno(stdout), _O_BINARY) == -1) return 1;
#endif
    std::ios::sync_with_stdio(false);
    std::array<double, 4> header;
    if (!read(std::cin, header)) return 2;
    const auto [version, count, threshold, bridge] = header;
    if (version != 1 || !(count >= 0 && count <= 20'000'000 && count == std::floor(count)) ||
        !std::isfinite(threshold) || threshold < 0 || !std::isfinite(bridge) || bridge < 0) return 2;

    const auto ok = detect(std::cout, static_cast<std::size_t>(count), threshold, bridge, [](std::size_t) -> std::optional<Sample> {
        std::array<double, 5> row;
        if (!read(std::cin, row)) return {};
        return Sample{row[0], row[1], row[2], row[3], row[4]};
    });
    if (!ok || std::cin.peek() != std::char_traits<char>::eof()) return 2;
    return std::cout.flush() ? 0 : 1;
}
