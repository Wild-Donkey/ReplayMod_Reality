#pragma once

#include <cstddef>
#include <iosfwd>
#include <vector>

struct LocationColumns;

bool detect_dataset_flights(const LocationColumns& timeline, std::size_t offset, const double* ground, std::size_t count,
                            double threshold, std::ostream& output, bool compact = false);
int detect_flights_stream();
