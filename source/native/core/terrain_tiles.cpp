#include "terrain_tiles.h"
#include "binary_columns.h"
#include "geography.h"
#include "../vendor/lodepng/lodepng.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <chrono>
#include <cstdint>
#include <istream>
#include <limits>
#include <ostream>
#include <unordered_map>
#include <vector>

namespace {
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

using binary_columns::read;
using binary_columns::write;

using binary_columns::valid_count;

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

bool decode_flight_tile(std::istream& input, double size, Tile& tile) {
    // RMRRGBA1 + big-endian uint16 width and height + row-major RGBA8.
    std::array<unsigned char, 12> header;
    if (size < header.size() || !read(input, header) ||
        !std::equal(header.begin(), header.begin() + 8, "RMRRGBA1")) return false;
    tile.width = (unsigned(header[8]) << 8) | header[9];
    tile.height = (unsigned(header[10]) << 8) | header[11];
    if (!tile.width || !tile.height || tile.width > maximum_tile_edge || tile.height > maximum_tile_edge) return false;
    const auto pixel_bytes = std::size_t(tile.width) * tile.height * 4;
    if (size != header.size() + pixel_bytes) return false;
    tile.rgba.resize(pixel_bytes);
    return read(input, tile.rgba);
}

bool classify_light_pollution(std::istream& input, Tile& tile, double size, double classes) {
    constexpr unsigned maximum_code = 224;
    if (!valid_count(classes, 256) || !decode_tile(input, size, tile)) return false;
    std::vector<std::array<double, 2>> palette(static_cast<std::size_t>(classes));
    for (auto& entry : palette) {
        if (!read(input, entry) || !valid_count(entry[0], 0xffffff) || !valid_count(entry[1], maximum_code)) return false;
    }
    for (std::size_t i = 0; i < tile.rgba.size(); i += 4) {
        const auto color = (unsigned(tile.rgba[i]) << 16) | (unsigned(tile.rgba[i + 1]) << 8) | tile.rgba[i + 2];
        const auto match = std::find_if(palette.begin(), palette.end(), [color](const auto& entry) { return entry[0] == color; });
        const auto code = match == palette.end() ? std::min(maximum_code, unsigned(tile.rgba[i])) : unsigned((*match)[1]);
        tile.rgba[i] = tile.rgba[i + 1] = 0;
        tile.rgba[i + 2] = static_cast<unsigned char>(code);
    }
    return true;
}

bool encode_light_pollution(std::istream& input, std::ostream& output, Tile& tile, double size, double classes) {
    constexpr unsigned meter_edge = 64;
    if (!classify_light_pollution(input, tile, size, classes)) return false;
    std::vector<unsigned char> png;
    if (lodepng::encode(png, tile.rgba, tile.width, tile.height)) return false;
    std::array<unsigned char, meter_edge * meter_edge> samples;
    for (unsigned y = 0; y < meter_edge; ++y) {
        for (unsigned x = 0; x < meter_edge; ++x) {
            const auto u = (2 * x + 1) * tile.width / (2 * meter_edge);
            const auto v = (2 * y + 1) * tile.height / (2 * meter_edge);
            samples[y * meter_edge + x] = tile.rgba[(v * tile.width + u) * 4 + 2];
        }
    }
    write(output, samples);
    write(output, png);
    return bool(output);
}

double pollution_exposure(const std::vector<unsigned char>& samples, double target, double peak) {
    std::array<unsigned, 256> histogram{};
    for (const auto sample : samples) ++histogram[sample];
    const auto rank = static_cast<unsigned>(std::ceil(samples.size() * 0.99));
    for (unsigned code = 0, accumulated = 0; rank && code < histogram.size(); ++code) {
        accumulated += histogram[code];
        if (accumulated < rank) continue;
        return code ? target * peak / code : 0;
    }
    return 0;
}

bool measure_light_pollution(std::istream& input, std::ostream& output, double count, double target, double peak) {
    if (!valid_count(count, 4096) || !(target > 0 && target <= 1) || !valid_count(peak, 255) || peak == 0) return false;
    std::vector<unsigned char> samples(static_cast<std::size_t>(count));
    if (!read(input, samples)) return false;
    write(output, std::array{pollution_exposure(samples, target, peak)});
    return bool(output);
}

struct AtlasTile {
    unsigned width, height;
    std::vector<unsigned char> codes;
    std::uint64_t last_used;
};

struct AstronomyAtlas {
    std::unordered_map<unsigned, AtlasTile> tiles;
    std::uint64_t frame = 0;

    static unsigned key(unsigned z, unsigned x, unsigned y) {
        return (z << 12) | (y << 6) | x;
    }

    bool load(std::istream& input, const std::array<double, 7>& query) {
        const auto [operation, size, classes, z, x, y, reserved] = query;
        if (!valid_count(z, 6) || !valid_count(x, std::exp2(z) - 1) || !valid_count(y, std::exp2(z) - 1)) return false;
        Tile image;
        if (!classify_light_pollution(input, image, size, classes)) return false;
        AtlasTile tile{image.width, image.height, {}, ++frame};
        tile.codes.resize(std::size_t(image.width) * image.height);
        for (std::size_t i = 0; i < tile.codes.size(); ++i) tile.codes[i] = image.rgba[i * 4 + 2];
        const auto id = key(unsigned(z), unsigned(x), unsigned(y));
        if (tiles.size() >= 96 && tiles.find(id) == tiles.end()) {
            const auto oldest = std::min_element(tiles.begin(), tiles.end(), [](const auto& a, const auto& b) {
                return a.second.last_used < b.second.last_used;
            });
            tiles.erase(oldest);
        }
        tiles.insert_or_assign(id, std::move(tile));
        return true;
    }
};

void over_pixel(unsigned char* pixel, const std::array<double, 3>& color, double alpha) {
    if (alpha <= 0) return;
    const double behind = pixel[3] / 255. * (1 - alpha);
    const double result = behind + alpha;
    for (int channel = 0; channel < 3; ++channel)
        pixel[channel] = static_cast<unsigned char>(std::lround((color[channel] * alpha + pixel[channel] * behind) / result));
    pixel[3] = static_cast<unsigned char>(std::lround(result * 255));
}

bool render_astronomy(std::istream& input, std::ostream& output, AstronomyAtlas& atlas, const std::array<double, 7>& query) {
    const auto [operation, w, h, cols, rows, zoom, ray_count] = query;
    if (!valid_count(w, 4096) || !valid_count(h, 4096) || w == 0 || h == 0 ||
        !valid_count(cols, 1024) || !valid_count(rows, 1024) || cols == 0 || rows == 0 ||
        !valid_count(zoom, 6) || !valid_count(ray_count, 32)) return false;
    const unsigned width = unsigned(w), height = unsigned(h), columns = unsigned(cols), row_count = unsigned(rows);
    const unsigned stride = columns + 1, map_scale = 1u << unsigned(zoom);
    std::array<double, 5> layout; // tile opacity, source viewport scale, observation origin
    std::array<double, 256> ramp;
    std::array<double, 6> zones; // four twilight bands, daylight land and daylight water
    std::vector<Coordinate> grid(std::size_t(stride) * (row_count + 1));
    const std::size_t pixels = std::size_t(width) * height;
    std::vector<unsigned char> twilight(pixels * 4), water(pixels), frame(pixels * 4);
    std::vector<std::array<double, 4>> rays(static_cast<std::size_t>(ray_count));
    if (!read(input, layout) || !read(input, ramp) || !read(input, zones) || !read(input, grid) ||
        !read(input, twilight) || !read(input, water) || !read(input, rays)) return false;
    if (!std::all_of(layout.begin(), layout.end(), [](double value) { return std::isfinite(value); }) ||
        layout[0] < 0 || layout[0] > 1 || layout[1] <= 0 || layout[2] <= 0 ||
        !std::all_of(ramp.begin(), ramp.end(), [](double value) { return value >= 0 && value <= 1; }) ||
        !std::all_of(zones.begin(), zones.end(), [](double value) { return valid_count(value, 255); }) ||
        !std::all_of(grid.begin(), grid.end(), [](const auto& point) {
            return std::isfinite(point[0]) && std::isfinite(point[1]);
        })) return false;
    const double north = geography::mercator_world_y(75), south = geography::mercator_world_y(-65);
    struct TileSample { const AtlasTile* tile = nullptr; unsigned scale = 0; };
    std::vector<TileSample> tile_index(map_scale * map_scale);
    ++atlas.frame;
    for (unsigned y = 0; y < map_scale; ++y) for (unsigned x = 0; x < map_scale; ++x) {
        for (int z = int(zoom); z >= 0; --z) {
            const auto shift = unsigned(zoom) - unsigned(z);
            const auto tile = atlas.tiles.find(AstronomyAtlas::key(unsigned(z), x >> shift, y >> shift));
            if (tile == atlas.tiles.end()) continue;
            tile->second.last_used = atlas.frame;
            tile_index[y * map_scale + x] = {&tile->second, 1u << unsigned(z)};
            break;
        }
    }
    const auto pollution = [&](double x, double y) -> int {
        if (y < north || y >= south) return -2;
        x -= std::floor(x);
        const auto col = std::min(map_scale - 1, unsigned(x * map_scale));
        const auto row = std::min(map_scale - 1, unsigned(y * map_scale));
        const auto& sample = tile_index[row * map_scale + col];
        if (!sample.tile) return -1;
        const auto u = x * sample.scale, v = y * sample.scale;
        const auto& tile = *sample.tile;
        const auto tx = std::min(tile.width - 1, unsigned((u - std::floor(u)) * tile.width));
        const auto ty = std::min(tile.height - 1, unsigned((v - std::floor(v)) * tile.height));
        return tile.codes[ty * tile.width + tx];
    };
    const auto interpolate = [](double a, double b, double weight) { return a + (b - a) * weight; };
    const auto locate = [&](unsigned x, unsigned y) {
        const double gx = (x + .5) * columns / width, gy = (y + .5) * row_count / height;
        const unsigned col = unsigned(gx), row = unsigned(gy);
        const auto* a = &grid[row * stride + col];
        const auto* b = a + stride;
        return Coordinate{
            interpolate(interpolate(a[0][0], a[1][0], gx - col), interpolate(b[0][0], b[1][0], gx - col), gy - row),
            interpolate(interpolate(a[0][1], a[1][1], gx - col), interpolate(b[0][1], b[1][1], gx - col), gy - row),
        };
    };
    const double daylight = std::max(.001, ramp[unsigned(zones[0])]);
    double weights[4];
    for (unsigned band = 0; band < 4; ++band)
        weights[band] = ramp[unsigned(zones[band])] - (band < 3 ? ramp[unsigned(zones[band + 1])] : 0);
    const double land = ramp[unsigned(zones[4])], sea = ramp[unsigned(zones[5])];
    for (unsigned y = 0; y < height; ++y) for (unsigned x = 0; x < width; ++x) {
        const auto [u, v] = locate(x, y);
        const int code = pollution(u, v);
        const auto index = std::size_t(y) * width + x;
        const auto* bands = &twilight[index * 4];
        double sky = 0;
        for (unsigned band = 0; band < 4; ++band) sky += weights[band] * bands[band] / 255.;
        const double tile_alpha = code >= 0 ? layout[0] : 0;
        const double alpha = std::max(tile_alpha, std::clamp(sky / daylight, 0., 1.));
        const double sun = bands[0] / 255.;
        const double opacity = sun + alpha * (1 - sun);
        if (opacity == 0) continue;
        const double gray = sun * interpolate(land, sea, water[index] / 255.) +
            std::max(sky, code >= 0 ? ramp[unsigned(code)] * tile_alpha : 0.) * (1 - sun);
        auto* rgba = &frame[index * 4];
        rgba[0] = rgba[1] = rgba[2] = static_cast<unsigned char>(std::lround(std::clamp(gray / opacity, 0., 1.) * 255));
        // Keep the enabled map layers visible through daylight and twilight as well as the atlas.
        rgba[3] = static_cast<unsigned char>(std::lround(std::min(opacity, layout[0]) * 255));
    }
    std::vector<unsigned char> samples;
    for (unsigned j = 0; j < 24; ++j) for (unsigned i = 0; i < 32; ++i) {
        const unsigned x = (2 * i + 1) * width / 64, y = (2 * j + 1) * height / 48;
        const auto index = std::size_t(y) * width + x;
        const auto* bands = &twilight[index * 4];
        unsigned band = 0;
        while (band < 4 && bands[band] < 128) ++band;
        const auto ambient = band == 0 ? zones[water[index] >= 128 ? 5 : 4] : band < 4 ? zones[band] : 0;
        const auto [u, v] = locate(x, y);
        const int code = ambient >= zones[5] ? -2 : pollution(u, v);
        if (code != -1 || ambient > 0) samples.push_back(static_cast<unsigned char>(std::max(double(code), ambient)));
    }

    const double origin_x = layout[3], origin_y = layout[4];
    if (origin_x >= 0 && origin_y >= 0 && origin_x <= 2 * w && origin_y <= 2 * h) {
        const double sx = layout[1], sy = layout[2];
        for (const auto& [end_x, end_y, rgb, opacity] : rays) {
            if (!std::isfinite(end_x) || !std::isfinite(end_y) || !valid_count(rgb, 0xffffff) ||
                opacity < 0 || opacity > 1 || !std::isfinite(opacity)) return false;
            const double dx = (end_x - origin_x) * sx, dy = (end_y - origin_y) * sy;
            const double squared = dx * dx + dy * dy;
            if (squared < 1e-9) continue;
            const auto color = unsigned(rgb);
            const std::array<double, 3> channels{double(color >> 16), double((color >> 8) & 255), double(color & 255)};
            const double reach = 1.5;
            const auto first_row = unsigned(std::clamp(std::floor(std::min(origin_y, end_y) - reach / sy), 0., h));
            const auto last_row = unsigned(std::clamp(std::ceil(std::max(origin_y, end_y) + reach / sy), 0., h));
            for (unsigned y = first_row; y < last_row; ++y) {
                const double py = (y + .5 - origin_y) * sy;
                auto along = [&](double offset) { return std::abs(dy) < 1e-9 ? offset > 0 ? 1. : 0.
                    : std::clamp((py + offset) / dy, 0., 1.); };
                const double a = origin_x + along(-reach) * dx / sx, b = origin_x + along(reach) * dx / sx;
                const auto first_col = unsigned(std::clamp(std::floor(std::min(a, b) - reach / sx), 0., w));
                const auto last_col = unsigned(std::clamp(std::ceil(std::max(a, b) + reach / sx), 0., w));
                for (unsigned x = first_col; x < last_col; ++x) {
                    const double px = (x + .5 - origin_x) * sx;
                    const double t = std::clamp((px * dx + py * dy) / squared, 0., 1.);
                    const double distance = std::hypot(px - t * dx, py - t * dy);
                    over_pixel(&frame[(std::size_t(y) * width + x) * 4], channels, std::clamp(1.25 - distance, 0., 1.) * opacity);
                }
            }
        }
        const auto first_x = unsigned(std::clamp(std::floor(origin_x - 5 / sx), 0., w));
        const auto first_y = unsigned(std::clamp(std::floor(origin_y - 5 / sy), 0., h));
        const auto end_x = unsigned(std::clamp(std::ceil(origin_x + 5 / sx), 0., w));
        const auto end_y = unsigned(std::clamp(std::ceil(origin_y + 5 / sy), 0., h));
        for (unsigned y = first_y; y < end_y; ++y) for (unsigned x = first_x; x < end_x; ++x) {
            const double distance = std::hypot((x + .5 - origin_x) * sx, (y + .5 - origin_y) * sy);
            auto* pixel = &frame[(std::size_t(y) * width + x) * 4];
            over_pixel(pixel, {18, 18, 18}, std::clamp(5 - distance, 0., 1.));
            over_pixel(pixel, {255, 255, 255}, std::clamp(4 - distance, 0., 1.));
        }
    }
    write(output, std::array{pollution_exposure(samples, .7, 224)});
    write(output, frame);
    return bool(output);
}

void rasterize_mask(const std::vector<std::vector<Coordinate>>& rings, unsigned width, unsigned height,
                    double grid_width, double grid_height, unsigned channels, unsigned band,
                    bool even_odd, std::vector<unsigned char>& mask) {
    constexpr unsigned vertical_samples = 2;
    struct Crossing {
        double x;
        int winding;
    };
    std::vector<std::vector<Crossing>> intersections(height * vertical_samples);
    for (const auto& ring : rings) {
        for (std::size_t i = 0; i < ring.size(); ++i) {
            auto a = ring[i], b = ring[(i + 1) % ring.size()];
            const int winding = a[1] < b[1] ? 1 : -1;
            if (winding < 0) std::swap(a, b);
            if (a[1] == b[1]) continue;
            const auto sample_row = [&](double y) {
                return static_cast<unsigned>(std::clamp(std::ceil(y * intersections.size() / grid_height - .5),
                                                        0., double(intersections.size())));
            };
            const auto first = sample_row(a[1]);
            const auto end = sample_row(b[1]);
            for (auto row = first; row < end; ++row) {
                const double y = (row + .5) * grid_height / intersections.size();
                const double x = a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
                intersections[row].push_back({x * width / grid_width, winding});
            }
        }
    }
    for (unsigned row = 0; row < intersections.size(); ++row) {
        auto& edges = intersections[row];
        std::sort(edges.begin(), edges.end(), [](const auto& a, const auto& b) { return a.x < b.x; });
        int winding = 0;
        for (std::size_t edge = 1; edge < edges.size(); ++edge) {
            winding += even_odd ? 1 : edges[edge - 1].winding;
            if (even_odd ? winding % 2 == 0 : winding == 0) continue;
            const auto left = std::clamp(edges[edge - 1].x, 0., double(width));
            const auto right = std::clamp(edges[edge].x, left, double(width));
            for (auto x = static_cast<unsigned>(left); x < static_cast<unsigned>(std::ceil(right)); ++x) {
                const double coverage = std::min(right, x + 1.) - std::max(left, double(x));
                auto& pixel = mask[((row / vertical_samples) * width + x) * channels + band];
                pixel = static_cast<unsigned char>(std::min(255u, pixel + static_cast<unsigned>(std::lround(coverage * 255 / vertical_samples))));
            }
        }
    }
}

bool render_water_mask(std::istream& input, std::ostream& output, const std::array<double, 7>& query) {
    const auto [operation, width, height, view_width, view_height, ring_count, reserved] = query;
    if (!valid_count(width, 4096) || !valid_count(height, 4096) || width == 0 || height == 0 ||
        !std::isfinite(view_width) || !std::isfinite(view_height) || view_width <= 0 || view_height <= 0 ||
        !valid_count(ring_count, 100'000)) return false;
    std::vector<std::vector<Coordinate>> rings(static_cast<std::size_t>(ring_count));
    std::size_t budget = 2'000'000;
    for (auto& ring : rings) {
        std::array<double, 1> count;
        if (!read(input, count) || !valid_count(count[0], budget) || count[0] < 3) return false;
        ring.resize(static_cast<std::size_t>(count[0]));
        budget -= ring.size();
        for (auto& point : ring) {
            if (!read(input, point) || !std::isfinite(point[0]) || !std::isfinite(point[1]) ||
                std::abs(point[0]) > 1e12 || std::abs(point[1]) > 1e12) return false;
        }
    }
    std::vector<unsigned char> pixels(static_cast<std::size_t>(width * height));
    rasterize_mask(rings, static_cast<unsigned>(width), static_cast<unsigned>(height),
                   view_width, view_height, 1, 0, false, pixels);
    write(output, pixels);
    return bool(output);
}

bool twilight_contours(std::istream& input, std::ostream& output, double width, double height, double band_count,
                       double pixel_width, double pixel_height) {
    if (!valid_count(width, 1024) || !valid_count(height, 1024) || width * height > 200'000 ||
        width == 0 || height == 0 || !valid_count(band_count, 8)) return false;
    const auto columns = static_cast<unsigned>(width);
    const auto rows = static_cast<unsigned>(height);
    const auto stride = columns + 3;
    const bool raster = pixel_width != 0 || pixel_height != 0;
    if (raster && (!valid_count(pixel_width, 8192) || !valid_count(pixel_height, 8192) ||
        pixel_width == 0 || pixel_height == 0 || pixel_width * pixel_height > 16'777'216 || band_count != 4)) return false;
    std::vector<unsigned char> mask(raster ? static_cast<std::size_t>(pixel_width * pixel_height) * 4 : 0);
    Coordinate dimensions{width, height};
    std::array<double, 3> sun;
    std::vector<double> thresholds(static_cast<std::size_t>(band_count));
    if (!read(input, sun) || !read(input, thresholds)) return false;
    std::vector<double> altitudes(stride * (rows + 3), -std::numeric_limits<double>::infinity());
    for (unsigned y = 1; y <= rows + 1; ++y) {
        for (unsigned x = 1; x <= columns + 1; ++x) {
            std::array<double, 3> direction;
            if (!read(input, direction)) return false;
            altitudes[y * stride + x] = direction[0] * sun[0] + direction[1] * sun[1] + direction[2] * sun[2];
        }
    }
    const auto position = [&](unsigned index) -> Coordinate {
        return {std::clamp(double(index % stride) - 1, 0., dimensions[0]),
                std::clamp(double(index / stride) - 1, 0., dimensions[1])};
    };
    struct Vertex {
        Coordinate point;
        std::array<unsigned, 2> neighbours{};
        unsigned degree = 0;
    };
    for (unsigned band = 0; band < thresholds.size(); ++band) {
        const auto threshold = thresholds[band];
        if (!std::isfinite(threshold)) return false;
        std::unordered_map<unsigned, Vertex> vertices;
        const auto crossing = [&](unsigned a, unsigned b) {
            const bool above = altitudes[a] >= threshold;
            if (above == (altitudes[b] >= threshold)) return 0u;
            const auto first = std::min(a, b);
            const auto distance = std::max(a, b) - first;
            const auto key = 1 + first * 3 + (distance == 1 ? 0 : distance == stride ? 1 : 2);
            if (vertices.find(key) == vertices.end()) {
                const auto high = above ? a : b;
                const auto low = above ? b : a;
                const auto t = (altitudes[high] - threshold) / (altitudes[high] - altitudes[low]);
                const auto u = position(high), v = position(low);
                vertices.emplace(key, Vertex{{u[0] + t * (v[0] - u[0]), u[1] + t * (v[1] - u[1])}});
            }
            return key;
        };
        const auto triangle = [&](unsigned a, unsigned b, unsigned c) {
            const std::array edges{crossing(a, b), crossing(b, c), crossing(c, a)};
            unsigned previous = 0;
            for (const auto edge : edges) {
                if (!edge) continue;
                if (previous) {
                    auto& first = vertices.at(previous);
                    auto& second = vertices.at(edge);
                    if (first.degree >= 2 || second.degree >= 2) return false;
                    first.neighbours[first.degree++] = edge;
                    second.neighbours[second.degree++] = previous;
                }
                previous = edge;
            }
            return true;
        };
        for (unsigned y = 0; y <= rows + 1; ++y) {
            for (unsigned x = 0; x <= columns + 1; ++x) {
                const auto a = y * stride + x, b = a + 1, d = a + stride, c = d + 1;
                const auto above = altitudes[a] >= threshold;
                if (above == (altitudes[b] >= threshold) && above == (altitudes[c] >= threshold) &&
                    above == (altitudes[d] >= threshold)) continue;
                if (!triangle(a, b, c) || !triangle(a, c, d)) return false;
            }
        }
        std::vector<std::vector<Coordinate>> rings;
        while (!vertices.empty()) {
            std::vector<Coordinate> ring;
            auto vertex = vertices.begin();
            while (vertex != vertices.end()) {
                const auto neighbours = vertex->second.neighbours;
                ring.push_back(vertex->second.point);
                vertices.erase(vertex);
                vertex = vertices.find(neighbours[0]);
                if (vertex == vertices.end()) vertex = vertices.find(neighbours[1]);
            }
            if (raster) rings.push_back(std::move(ring));
            else {
                write(output, std::array{double(ring.size())});
                for (const auto& point : ring) write(output, point);
            }
        }
        if (raster) rasterize_mask(rings, static_cast<unsigned>(pixel_width), static_cast<unsigned>(pixel_height),
                                  width, height, 4, band, true, mask);
        else write(output, std::array{0.});
    }
    if (raster) write(output, mask);
    return bool(output);
}

Coordinate project(const Coordinate& coordinate, double scale, double tile_x, double tile_y,
                   const Tile& tile) {
    const double y = geography::mercator_world_y(coordinate[1]);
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
    const auto world_x = (wrapped + 180) / 360 * scale;
    const auto world_y = geography::mercator_world_y(latitude, limit) * scale;
    const auto x = std::clamp(std::floor(world_x), 0., scale - 1);
    const auto y = std::clamp(std::floor(world_y), 0., scale - 1);
    return {static_cast<unsigned>(x), static_cast<unsigned>(y),
            std::clamp(world_x - x, 0., 1.), std::clamp(world_y - y, 0., 1.)};
}

bool sample_terrain(std::istream& input, double tile_size, const std::vector<std::array<double, 2>>& positions,
                    std::vector<double>& output) {
    Tile tile;
    if (!decode_flight_tile(input, tile_size, tile)) return false;
    output.clear();
    output.reserve(positions.size());
    for (const auto& coordinate : positions) output.push_back(tile_height(tile, coordinate[0], coordinate[1]));
    return true;
}

struct TerrainTiles::State {
    std::vector<WaterShape> water;
    AstronomyAtlas astronomy;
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
    if (query[0] == 4) return encode_light_pollution(input, output, tile, query[1], query[2]);
    if (query[0] == 5) return measure_light_pollution(input, output, query[1], query[2], query[3]);
    if (query[0] == 6) return twilight_contours(input, output, query[1], query[2], query[3], query[4], query[5]);
    if (query[0] == 7) return render_water_mask(input, output, query);
    if (query[0] == 8) return state->astronomy.load(input, query);
    if (query[0] == 9) return render_astronomy(input, output, state->astronomy, query);
    return false;
}
