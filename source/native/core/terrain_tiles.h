#pragma once

#include <array>
#include <iosfwd>
#include <vector>
#include <memory>
#include <string>

class TerrainTiles {
public:
    TerrainTiles();
    ~TerrainTiles();
    bool evaluate(std::istream& input, std::ostream& output);
private:
    struct State;
    std::unique_ptr<State> state;
};



struct TerrainPosition { unsigned x, y; double u, v; };
TerrainPosition locate_terrain(double longitude, double latitude, double zoom);
bool sample_terrain(const std::string& encoded, const std::vector<std::array<double, 2>>& positions,
                    std::vector<double>& output);
