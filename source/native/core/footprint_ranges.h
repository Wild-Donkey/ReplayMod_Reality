#pragma once

#include <algorithm>
#include <array>
#include <cstddef>
#include <vector>

namespace footprint_ranges {
using Interval = std::array<double, 2>;

template<class TimeAt, class Emit>
void retained(std::size_t count, TimeAt time_at, std::vector<Interval> excluded, Emit emit) {
    std::sort(excluded.begin(), excluded.end());
    const auto bound = [&](std::size_t first, double time, bool inclusive) {
        auto end = count;
        while (first < end) {
            const auto middle = first + (end - first) / 2;
            const auto value = time_at(middle);
            if (value < time || (inclusive && value == time)) first = middle + 1;
            else end = middle;
        }
        return first;
    };
    std::size_t first = 0;
    for (const auto& interval : excluded) {
        if (first == count) break;
        const auto start = bound(first, interval[0], false);
        if (start > first) emit(first, start);
        first = bound(start, interval[1], true);
    }
    if (first < count) emit(first, count);
}
}
