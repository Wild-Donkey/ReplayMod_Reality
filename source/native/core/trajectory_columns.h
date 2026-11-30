#pragma once

#include "location_dataset.h"

#include <array>
#include <iosfwd>
#include <cstdint>
#include <vector>

std::array<double, 2> trajectory_input_range(const std::vector<double>& times, double start, double duration);
int process_trajectory_columns();


struct TrajectoryColumns {
    LocationColumns timeline;
    LocationColumns processed;
    std::array<double, 2> processed_bounds{};
};

using FittedRows = std::vector<std::array<double, 5>>;
std::shared_ptr<TrajectoryColumns> derive_trajectory_rows(const LocationColumns& source, const FittedRows& rows,
    const std::vector<std::uint8_t>& altitude_present, std::size_t output_count, double video_start, double video_end);
std::shared_ptr<TrajectoryColumns> derive_trajectory_columns(const LocationColumns& source, std::istream& input,
    std::size_t output_count, std::size_t row_count, double video_start, double video_end);
void write_trajectory_columns(std::ostream& output, const TrajectoryColumns& derived);
