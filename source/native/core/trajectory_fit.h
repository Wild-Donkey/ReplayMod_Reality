#pragma once

#include <cstddef>
#include <functional>
#include <iosfwd>

struct LocationColumns;

int fit_trajectory(std::istream& input, std::ostream& output, const LocationColumns* source,
                   const std::function<bool(std::size_t, std::size_t)>& progress);
int fit_trajectory_stream();
