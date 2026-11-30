#include "trajectory_columns.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <limits>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {
constexpr double missing = std::numeric_limits<double>::quiet_NaN();


template<class Values>
bool read(std::istream& input, Values& values) {
    using Value = typename Values::value_type;
    return bool(input.read(reinterpret_cast<char*>(values.data()), sizeof(Value) * values.size()));
}

template<class Values>
void write(std::ostream& output, const Values& values) {
    using Value = typename Values::value_type;
    output.write(reinterpret_cast<const char*>(values.data()), sizeof(Value) * values.size());
}

bool valid_count(double count, double max) {
    return count >= 0 && count <= max && count == std::floor(count);
}

} // namespace

std::array<double, 2> trajectory_input_range(const std::vector<double>& times, double start_seconds, double duration_seconds) {
    const auto start = std::floor(start_seconds * 1000 + .5);
    const auto end = start + duration_seconds * 1000;
    auto before = std::lower_bound(times.begin(), times.end(), start);
    auto after = std::upper_bound(times.begin(), times.end(), end);
    // A cluster of duplicate timestamps counts as one context fix.
    for (int count = 0; before != times.begin() && count < 8; ++count) {
        const auto time = *--before;
        while (before != times.begin() && *(before - 1) == time) --before;
    }
    for (int count = 0; after != times.end() && count < 8; ++count) {
        const auto time = *after++;
        while (after != times.end() && *after == time) ++after;
    }
    const auto first = std::min(before, std::lower_bound(times.begin(), times.end(), start - 25'000));
    const auto last = std::max(after, std::lower_bound(times.begin(), times.end(), end + 25'000));
    return {double(first - times.begin()), double(last - times.begin())};
}

std::shared_ptr<TrajectoryColumns> derive_trajectory_columns(const LocationColumns& source, std::istream& input,
    std::size_t output_count, std::size_t row_count, double video_start, double video_end) {
    FittedRows rows(row_count);
    for (auto& row : rows) if (!read(input, row)) return {};
    std::vector<std::uint8_t> altitude_present((row_count + 7) / 8);
    if (!read(input, altitude_present) || input.peek() != std::char_traits<char>::eof()) return {};
    return derive_trajectory_rows(source, rows, altitude_present, output_count, video_start, video_end);
}

std::shared_ptr<TrajectoryColumns> derive_trajectory_rows(const LocationColumns& source, const FittedRows& rows,
    const std::vector<std::uint8_t>& altitude_present, std::size_t output_count, double video_start, double video_end) {
    const auto& times = source.timestamps;
    const auto& coordinates = source.coordinates;
    const auto& altitudes = source.altitudes;
    const auto row_count = rows.size();
    if (output_count < 2 || output_count > row_count || altitude_present.size() != (row_count + 7) / 8) return {};
    const auto start = rows.front()[0] * 1000;
    const auto end = rows[output_count - 1][0] * 1000;
    const auto first = std::size_t(std::lower_bound(times.begin(), times.end(), start) - times.begin());
    const auto last = std::size_t(std::upper_bound(times.begin(), times.end(), end) - times.begin());
    if (last < first) return {};
    auto derived = std::make_shared<TrajectoryColumns>();
    derived->processed_bounds = {video_start * 1000, video_end * 1000};
    auto& timeline = derived->timeline;
    auto& processed = derived->processed;
    timeline.reserve(first + output_count + times.size() - last);
    processed.reserve(row_count);
    const auto append_raw = [&](std::size_t i) { timeline.append(times[i], coordinates[2 * i], coordinates[2 * i + 1], altitudes[i]); };
    const auto append_processed = [&](const std::array<double, 5>& row) { processed.append(row[0] * 1000, row[1], row[2], row[4]); };
    for (std::size_t i = 0; i < first; ++i) append_raw(i);
    for (std::size_t i = output_count; i < row_count; ++i) if (rows[i][0] < video_start) append_processed(rows[i]);

    auto cursor = first ? first - 1 : 0;
    const auto interpolate = [&](double time) {
        if (times.empty()) return missing;
        while (cursor + 1 < times.size() && times[cursor + 1] < time) ++cursor;
        const auto right = std::min(cursor + 1, times.size() - 1);
        const auto delta = times[right] - times[cursor];
        const auto fraction = delta > 0 ? std::clamp((time - times[cursor]) / delta, 0., 1.) : 0.;
        return altitudes[cursor] + (altitudes[right] - altitudes[cursor]) * fraction;
    };
    for (std::size_t i = 0; i < output_count; ++i) {
        const auto& row = rows[i];
        const auto time = row[0] * 1000;
        const auto altitude = (altitude_present[i / 8] & (1 << (i % 8))) ? row[3] : interpolate(time);
        timeline.append(time, row[1], row[2], altitude);
        append_processed(row);
    }
    for (std::size_t i = last; i < times.size(); ++i) append_raw(i);
    for (std::size_t i = output_count; i < row_count; ++i) if (rows[i][0] > video_end) append_processed(rows[i]);
    return derived;
}

void write_trajectory_columns(std::ostream& output, const TrajectoryColumns& derived) {
    write(output, std::array<double, 3>{1, double(derived.timeline.timestamps.size()), double(derived.processed.timestamps.size())});
    for (const auto* columns : {&derived.timeline, &derived.processed}) {
        write(output, columns->timestamps);
        write(output, columns->coordinates);
        write(output, columns->altitudes);
    }
}

int process_trajectory_columns() {
#ifdef _WIN32
    if (_setmode(_fileno(stdin), _O_BINARY) == -1 || _setmode(_fileno(stdout), _O_BINARY) == -1) return 1;
#endif
    std::ios::sync_with_stdio(false);
    std::array<double, 7> header;
    if (!read(std::cin, header)) return 2;
    const auto [version, operation, count, first_time, last_time, output_count, row_count] = header;
    if (version != 1 || !valid_count(count, 20'000'000) || !std::isfinite(first_time) || !std::isfinite(last_time)) return 2;
    std::vector<double> times(static_cast<std::size_t>(count));
    if (!read(std::cin, times) || !std::is_sorted(times.begin(), times.end())) return 2;
    if (operation == 0) {
        if (last_time < 0 || std::cin.peek() != std::char_traits<char>::eof()) return 2;
        write(std::cout, trajectory_input_range(times, first_time, last_time));
    } else if (operation == 1) {
        if (output_count < 2 || !valid_count(output_count, row_count) || !valid_count(row_count, 3'100'000) ||
            last_time < first_time) return 2;
        LocationColumns source{std::move(times), std::vector<double>(count * 2), std::vector<double>(count)};
        if (!read(std::cin, source.coordinates) || !read(std::cin, source.altitudes)) return 2;
        const auto derived = derive_trajectory_columns(source, std::cin, static_cast<std::size_t>(output_count),
                                                       static_cast<std::size_t>(row_count), first_time, last_time);
        if (!derived) return 2;
        write_trajectory_columns(std::cout, *derived);
    } else return 2;
    std::cout.flush();
    return std::cout ? 0 : 1;
}
