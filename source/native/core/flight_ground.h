#pragma once

#include <atomic>
#include <cstddef>
#include <string_view>
#include <vector>

struct LocationColumns;
namespace map_resource_store { class Store; }

class FlightGround {
public:
    struct Day { double timestamp; std::size_t end; };
    bool begin(const LocationColumns& source, double count, double dataset_start, double watermark,
        std::string_view filename, std::vector<Day>& days);
    bool day(const LocationColumns& source, std::size_t end, unsigned zoom, std::string_view tile_url,
        map_resource_store::Store* cache, const std::atomic_bool& cancelled);
    bool checkpoint(const LocationColumns& source, std::string_view filename);
    const std::vector<double>& samples() const { return elevations; }
    bool complete() const { return through == elevations.size(); }
private:
    std::size_t through = 0, planned_end = 0;
    std::vector<double> elevations;
};
