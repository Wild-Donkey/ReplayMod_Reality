#pragma once

#include <array>
#include <cstddef>
#include <iosfwd>
#include <memory>
#include <string>
#include <vector>

struct LocationColumns {
    std::vector<double> timestamps;
    std::vector<double> coordinates;
    std::vector<double> altitudes;

    void reserve(std::size_t count);
    void append(double timestamp, double longitude, double latitude, double altitude);
};

struct LocationDataset {
    LocationColumns footprint;
    LocationColumns photos;
    LocationColumns mixed_timeline;
    std::size_t skipped = 0;
    std::array<double, 4> bounds{};
    std::array<double, 2> time_bounds{};

    const LocationColumns& timeline() const;
};

std::shared_ptr<LocationDataset> load_location_dataset(const std::string& footprint,
                                                       const std::string& photos);

std::shared_ptr<LocationDataset> read_legacy_location_columns(std::istream& input);
std::shared_ptr<LocationDataset> read_location_snapshot(const std::string& filename);
bool write_location_snapshot(const std::string& filename, const LocationDataset& dataset);
