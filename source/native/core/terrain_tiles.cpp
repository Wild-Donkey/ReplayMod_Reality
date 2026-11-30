#include "terrain_tiles.h"
#include "../vendor/lodepng/lodepng.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <chrono>
#include <cstdint>
#include <istream>
#include <ostream>
#include <vector>

namespace {
constexpr double pi = 3.14159265358979323846;
constexpr int subpixels = 4;
constexpr double maximum_png_bytes = 32 * 1024 * 1024;
constexpr unsigned maximum_tile_edge = 1024;
using Coordinate = std::array<double, 2>;
using Ring = std::vector<Coordinate>;

struct WaterShape {
    bool ocean;
    std::vector<Ring> rings;
};

struct Tile {
    unsigned width = 0;
    unsigned height = 0;
    std::vector<unsigned char> rgba;
};

template<class Values>
bool read(std::istream& input, Values& values) {
    using Value = typename Values::value_type;
    return bool(input.read(reinterpret_cast<char*>(values.data()), sizeof(Value) * values.size()));
}

template<class Values>
void write(std::ostream& output, const Values& values) {
    using Value = typename Values::value_type;
    output.write(reinterpret_cast<const char*>(values.data()), sizeof(Value) * values.size());
}

bool valid_count(double count, double maximum) {
    return count >= 0 && count <= maximum && count == std::floor(count);
}

bool read_water(std::istream& input, std::vector<WaterShape>& water, double count) {
    if (!valid_count(count, 500'000)) return false;
    std::size_t vertices = 0;
    water.clear();
    water.reserve(static_cast<std::size_t>(count));
    for (std::size_t i = 0; i < count; ++i) {
        std::array<double, 2> header;
        if (!read(input, header) || !valid_count(header[0], 1) || !valid_count(header[1], 1'000'000)) return false;
        auto& shape = water.emplace_back(WaterShape{header[0] == 1, {}});
        shape.rings.resize(static_cast<std::size_t>(header[1]));
        for (auto& ring : shape.rings) {
            std::array<double, 1> length;
            if (!read(input, length) || !valid_count(length[0], 4'000'000 - vertices)) return false;
            ring.resize(static_cast<std::size_t>(length[0]));
            vertices += ring.size();
            for (auto& coordinate : ring) {
                if (!read(input, coordinate) || !std::isfinite(coordinate[0]) || !std::isfinite(coordinate[1])) return false;
            }
        }
    }
    return true;
}

bool decode_tile(std::istream& input, double size, Tile& tile) {
    if (!valid_count(size, maximum_png_bytes) || size == 0) return false;
    std::vector<unsigned char> png(static_cast<std::size_t>(size));
    if (!read(input, png)) return false;
    lodepng::State state;
    if (lodepng_inspect(&tile.width, &tile.height, &state, png.data(), png.size()) ||
        tile.width > maximum_tile_edge || tile.height > maximum_tile_edge ||
        tile.width == 0 || tile.height == 0) return false;
    state.decoder.zlibsettings.max_output_size = 16 * std::size_t(tile.width) * tile.height + 4096;
    return lodepng::decode(tile.rgba, tile.width, tile.height, state, png) == 0;
}

Coordinate project(const Coordinate& coordinate, double scale, double tile_x, double tile_y,
                   const Tile& tile) {
    const double sin_lat = std::sin(std::clamp(coordinate[1], -85.051129, 85.051129) * pi / 180);
    const double y = .5 - std::log((1 + sin_lat) / (1 - sin_lat)) / (4 * pi);
    const double x = (coordinate[0] + 180) / 360;
    const double wrap = std::floor((tile_x + .5) / scale - x + .5);
    return {((x + wrap) * scale - tile_x) * tile.width * subpixels,
            (y * scale - tile_y) * tile.height * subpixels};
}

int grid_boundary(double value, int size) {
    return static_cast<int>(std::clamp(std::ceil(value - .5), 0., double(size)));
}

struct WaterCoverage {
    std::uint16_t water = 0;
    std::uint16_t ocean = 0;
};

std::vector<WaterCoverage> rasterize(const Tile& tile, double z, double x, double y,
                                     const std::vector<WaterShape>& water) {
    const auto grid_width = static_cast<int>(tile.width) * subpixels;
    const auto grid_height = static_cast<int>(tile.height) * subpixels;
    const auto scale = std::exp2(z);
    std::vector<WaterCoverage> coverage(std::size_t(tile.width) * tile.height);
    std::vector<std::vector<double>> scanlines(grid_height);
    for (const auto& shape : water) {
        int top = grid_height, bottom = 0;
        for (const auto& ring : shape.rings) {
            if (ring.size() < 3) continue;
            auto previous = project(ring.back(), scale, x, y, tile);
            for (const auto& coordinate : ring) {
                const auto current = project(coordinate, scale, x, y, tile);
                if (current[1] != previous[1]) {
                    const auto first = grid_boundary(std::min(previous[1], current[1]), grid_height);
                    const auto last = grid_boundary(std::max(previous[1], current[1]), grid_height);
                    if (first < last) {
                        top = std::min(top, first);
                        bottom = std::max(bottom, last);
                        const auto slope = (current[0] - previous[0]) / (current[1] - previous[1]);
                        for (int row = first; row < last; ++row) {
                            scanlines[row].push_back(previous[0] + (row + .5 - previous[1]) * slope);
                        }
                    }
                }
                previous = current;
            }
        }
        for (int row = top; row < bottom; ++row) {
            auto& crossings = scanlines[row];
            std::sort(crossings.begin(), crossings.end());
            for (std::size_t i = 1; i < crossings.size(); i += 2) {
                const auto first = grid_boundary(crossings[i - 1], grid_width);
                const auto last = grid_boundary(crossings[i], grid_width);
                for (int column = first; column < last; ++column) {
                    const auto bit = std::uint16_t(1 << ((row % subpixels) * subpixels + column % subpixels));
                    auto& pixel = coverage[(row / subpixels) * tile.width + column / subpixels];
                    pixel.water |= bit;
                    if (shape.ocean) pixel.ocean |= bit;
                    else pixel.ocean &= ~bit;
                }
            }
            crossings.clear();
        }
    }
    return coverage;
}

int covered_samples(std::uint16_t samples) {
    int count = 0;
    for (; samples; ++count) samples &= samples - 1;
    return count;
}

double altitude(const unsigned char* rgba) {
    return (rgba[0] * 65536 + rgba[1] * 256 + rgba[2]) * .1 - 10'000;
}

bool prepare(std::istream& input, std::ostream& output, Tile& tile, const std::array<double, 7>& query, const std::vector<WaterShape>& water) {
    const auto [operation, size, z, x, y, flags, profile] = query;
    using Clock = std::chrono::steady_clock;
    const bool profiling = profile == 1;
    const auto tick = [profiling] { return profiling ? Clock::now() : Clock::time_point{}; };
    const auto start = tick();
    if (!valid_count(z, 30) || !valid_count(x, std::exp2(z) - 1) || !valid_count(y, std::exp2(z) - 1) ||
        !valid_count(flags, 3)) return false;
    const auto bits = static_cast<unsigned>(flags);
    const bool ocean = bits & 1, use_mask = bits & 2;
    if (!decode_tile(input, size, tile)) return false;
    const auto decoded = tick();
    const auto coverage = use_mask ? rasterize(tile, z, x, y, water) : std::vector<WaterCoverage>{};
    const auto rasterized = tick();
    std::vector<float> numeric(std::size_t(tile.width) * tile.height * 2);
    for (std::size_t i = 0; i < tile.rgba.size() / 4; ++i) {
        const auto water_samples = use_mask ? covered_samples(coverage[i].water) : 0;
        const bool water_pixel = water_samples * 2 >= subpixels * subpixels;
        numeric[i * 2] = static_cast<float>(ocean && use_mask && !water_pixel ? 0 : altitude(tile.rgba.data() + i * 4));
        numeric[i * 2 + 1] = ocean || (water_pixel && covered_samples(coverage[i].ocean) * 2 > water_samples);
    }
    const auto pixels_done = tick();
    write(output, std::array<double, 2>{double(tile.width), double(tile.height)});
    write(output, numeric);
    if (profiling) {
        const auto ms = [](auto begin, auto end) {
            return std::chrono::duration<double, std::milli>(end - begin).count();
        };
        write(output, std::array<double, 4>{ms(start, decoded), ms(decoded, rasterized),
            ms(rasterized, pixels_done), ms(pixels_done, tick())});
    }
    return true;
}

double tile_height(const Tile& tile, double u, double v) {
    const auto x = static_cast<unsigned>(std::clamp(std::floor(u * tile.width), 0., double(tile.width - 1)));
    const auto y = static_cast<unsigned>(std::clamp(std::floor(v * tile.height), 0., double(tile.height - 1)));
    return altitude(tile.rgba.data() + (std::size_t(y) * tile.width + x) * 4);
}

bool sample(std::istream& input, std::ostream& output, Tile& tile, double size, double count) {
    if (!valid_count(count, 20'000'000) || !decode_tile(input, size, tile)) return false;
    std::vector<double> values(static_cast<std::size_t>(count));
    for (auto& value : values) {
        Coordinate coordinate;
        if (!read(input, coordinate) || !std::isfinite(coordinate[0]) || !std::isfinite(coordinate[1])) return false;
        value = tile_height(tile, coordinate[0], coordinate[1]);
    }
    write(output, values);
    return true;
}

bool locate(std::istream& input, std::ostream& output, double zoom, double count) {
    if (!valid_count(zoom, 30) || !valid_count(count, 20'000'000)) return false;
    for (std::size_t i = 0; i < count; ++i) {
        Coordinate coordinate;
        if (!read(input, coordinate) || !std::isfinite(coordinate[0]) || !std::isfinite(coordinate[1])) return false;
        const auto [x,y,u,v] = locate_terrain(coordinate[0], coordinate[1], zoom);
        write(output, std::array<double, 4>{double(x), double(y), u, v});
    }
    return true;
}
} // namespace

TerrainPosition locate_terrain(double longitude, double latitude, double zoom) {
    constexpr double limit = 85.05112878;
    const auto scale = std::exp2(zoom);
    const auto wrapped = std::fmod(std::fmod(longitude + 180, 360.) + 360, 360.) - 180;
    const auto clamped = std::clamp(latitude, -limit, limit);
    const auto world_x = (wrapped + 180) / 360 * scale;
    const auto world_y = (1 - std::asinh(std::tan(clamped * pi / 180)) / pi) / 2 * scale;
    const auto x = std::clamp(std::floor(world_x), 0., scale - 1);
    const auto y = std::clamp(std::floor(world_y), 0., scale - 1);
    return {static_cast<unsigned>(x), static_cast<unsigned>(y),
            std::clamp(world_x - x, 0., 1.), std::clamp(world_y - y, 0., 1.)};
}

bool sample_terrain(std::istream& input, double png_size, const std::vector<std::array<double, 2>>& positions,
                    std::vector<double>& output) {
    Tile tile;
    if (!decode_tile(input, png_size, tile)) return false;
    output.clear();
    output.reserve(positions.size());
    for (const auto& coordinate : positions) output.push_back(tile_height(tile, coordinate[0], coordinate[1]));
    return true;
}

struct TerrainTiles::State {
    std::vector<WaterShape> water;
};

TerrainTiles::TerrainTiles() : state(std::make_unique<State>()) {}
TerrainTiles::~TerrainTiles() = default;

bool TerrainTiles::evaluate(std::istream& input, std::ostream& output) {
    std::array<double, 7> query;
    if (!read(input, query)) return false;
    Tile tile;
    if (query[0] == 0) return read_water(input, state->water, query[1]);
    if (query[0] == 1) return prepare(input, output, tile, query, state->water);
    if (query[0] == 2) return sample(input, output, tile, query[1], query[2]);
    if (query[0] == 3) return locate(input, output, query[1], query[2]);
    return false;
}
