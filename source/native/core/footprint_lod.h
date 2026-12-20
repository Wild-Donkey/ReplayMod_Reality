#pragma once

#include <array>
#include <iosfwd>
#include <vector>

bool evaluate_footprint_lod(std::ostream& output, const std::vector<double>& coordinates,
                            const std::vector<double>& timestamps, const std::array<double, 8>& query, bool include_paths = false);
int serve_footprint_lod();
