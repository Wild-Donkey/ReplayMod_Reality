#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <iosfwd>
#include <vector>

struct LocationColumns;

class FlightGround {
public:
    bool begin(const LocationColumns& source, std::istream& input, std::ostream& output);
    bool plan(const LocationColumns& source, std::istream& input, std::ostream& output);
    bool tile(std::istream& input);
    bool checkpoint(const LocationColumns& source, std::istream& input);
    const std::vector<double>& samples() const { return elevations; }
    bool complete(double id) const { return session != 0 && id == double(session) && through == elevations.size(); }
private:
    struct Group {
        unsigned x, y;
        std::vector<std::size_t> indexes;
        std::vector<std::array<double, 2>> positions;
        bool sampled = false;
    };
    std::uint64_t session = 0;
    std::size_t through = 0, planned_end = 0, remaining = 0;
    std::vector<double> elevations;
    std::vector<Group> groups;
};
