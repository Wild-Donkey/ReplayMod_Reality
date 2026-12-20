#pragma once

#include <cstddef>

namespace trajectory_range {
struct Slice { std::size_t begin, end; };

template<class TimestampAt>
Slice with_neighbors(std::size_t count, double start, double end, TimestampAt timestamp_at) {
    const auto lower_bound = [&](double time) {
        std::size_t low = 0, high = count;
        while (low < high) {
            const auto middle = low + (high - low) / 2;
            if (timestamp_at(middle) < time) low = middle + 1;
            else high = middle;
        }
        return low;
    };
    auto first = lower_bound(start);
    auto last = lower_bound(end);
    if (first > 0) --first;
    if (last < count) ++last;
    return {first, last};
}
} // namespace trajectory_range
