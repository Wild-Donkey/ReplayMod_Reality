#pragma once

#include <array>
#include <iosfwd>
#include <limits>
#include <memory>
#include <vector>

struct LocationColumns;

class TimelineMetrics {
public:
    TimelineMetrics(const LocationColumns& footprint, const std::vector<double>& photos,
                    const LocationColumns* processed = nullptr,
                    std::array<double, 2> bounds = {std::numeric_limits<double>::quiet_NaN(),
                                                    std::numeric_limits<double>::quiet_NaN()},
                    const TimelineMetrics* raw_cache = nullptr);
    ~TimelineMetrics();
    bool evaluate(std::istream& input, std::ostream& output);

private:
    struct State;
    std::unique_ptr<State> state;
};

int serve_timeline_metrics();
