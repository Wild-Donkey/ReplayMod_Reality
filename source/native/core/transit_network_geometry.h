#pragma once

#include <algorithm>
#include <cstddef>
#include <iterator>

namespace transit_network {
// Sort and deduplicate the input. The output holds at most 2 * count points,
// including the intermediate vertices kept while each half is being built.
template<class Point, class Output, class X, class Y>
void hull(Point* points, std::size_t count, Output& boundary, X x, Y y) {
    if (!count) return;
    auto end = points + count;
    std::sort(points, end, [&](const auto& a, const auto& b) {
        return x(a) != x(b) ? x(a) < x(b) : y(a) < y(b);
    });
    end = std::unique(points, end, [&](const auto& a, const auto& b) {
        return x(a) == x(b) && y(a) == y(b);
    });
    if (end - points < 3) {
        for (auto point = points; point != end; ++point) boundary.push_back(*point);
        return;
    }
    const auto cross = [&](const auto& a, const auto& b, const auto& c) {
        return (x(b) - x(a)) * (y(c) - y(a)) - (y(b) - y(a)) * (x(c) - x(a));
    };
    const auto half = [&](auto first, auto last) {
        const auto initial = boundary.size();
        for (; first != last; ++first) {
            while (boundary.size() >= initial + 2 &&
                   cross(boundary[boundary.size() - 2], boundary[boundary.size() - 1], *first) <= 0) {
                boundary.pop_back();
            }
            boundary.push_back(*first);
        }
        boundary.pop_back();
    };
    half(points, end);
    half(std::make_reverse_iterator(end), std::make_reverse_iterator(points));
}

template<class Point>
bool fills_viewport(const Point* points, std::size_t count, double width, double height) {
    if (width <= 0 || height <= 0) return false;
    const double threshold = (width * width + height * height) / 4.;
    for (std::size_t i = 0; i < count; ++i) {
        for (auto j = i + 1; j < count; ++j) {
            const double x = points[i].x - points[j].x, y = points[i].y - points[j].y;
            if (x * x + y * y >= threshold) return true;
        }
    }
    return false;
}
} // namespace transit_network
