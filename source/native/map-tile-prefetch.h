#pragma once

#include "core/geography.h"
#include "map-background-http.h"
#include "map-cache-database.h"
#include "native-json.h"
#include <array>
#include <atomic>
#include <charconv>
#include <chrono>
#include <condition_variable>
#include <ctime>
#include <mutex>
#include <set>
#include <thread>
#include <utility>
#include <vector>

namespace map_tile_prefetch {
using Coordinates = std::array<mln_lat_lng, 4>;
using Visibility = std::map<std::string, bool>;
struct Tile { int z, x, y; };

inline std::vector<Tile> neighbors(const Coordinates& corners, double longitude, int zoom) {
    if (zoom <= 0 || zoom > 22 || !std::isfinite(longitude)) return {};
    const int side = 1 << zoom;
    const double center = (geography::longitude_delta(longitude, 0.) + 180.) / 360;
    int west = side, east = -side, north = side, south = -1;
    for (const auto& corner : corners) {
        if (!std::isfinite(corner.latitude) || !std::isfinite(corner.longitude)) return {};
        const int x = static_cast<int>(std::floor(side * (center + geography::longitude_delta(corner.longitude, longitude) / 360)));
        const int y = std::clamp(static_cast<int>(std::floor(side * geography::mercator_world_y(corner.latitude))), 0, side - 1);
        west = std::min(west, x);
        east = std::max(east, x);
        north = std::min(north, y);
        south = std::max(south, y);
    }
    // Very oblique views can span a large or discontinuous part of the world.
    if (east - west + 1 >= side || east - west + south - north > 30) return {};
    std::vector<Tile> output;
    std::set<std::pair<int, int>> seen;
    for (int y = std::max(0, north - 1); y <= std::min(side - 1, south + 1); ++y) {
        for (int x = west - 1; x <= east + 1; ++x) {
            const int wrapped = (x % side + side) % side;
            const int relative = (wrapped - west % side + side) % side;
            if (relative <= east - west && y >= north && y <= south) continue;
            if (seen.emplace(wrapped, y).second) output.push_back({zoom, wrapped, y});
        }
    }
    return output;
}

inline std::string json_string(std::string_view value) {
    if (value.size() < 2 || value.front() != '"' || value.back() != '"') return {};
    value.remove_prefix(1);
    value.remove_suffix(1);
    return value.find('\\') == value.npos ? std::string(value) : std::string{};
}

inline int json_zoom(std::string_view value, int fallback) {
    if (value.empty()) return fallback;
    int result = 0;
    const auto parsed = std::from_chars(value.data(), value.data() + value.size(), result);
    return parsed.ec == std::errc{} && result >= 0 && result <= 30 ? result : fallback;
}

struct Source {
    std::string url, tile;
    int minzoom = 0, maxzoom = 22;
    bool tms = false;
};

inline void tile_metadata(Source& source, std::string_view json) {
    const auto tiling = native_json::json_member(json, "tiles");
    if (!tiling.empty() && tiling.front() == '[') {
        const auto start = native_json::skip_space(tiling, 1);
        const auto end = native_json::value_end(tiling, start);
        if (native_json::skip_space(tiling, end) == tiling.size() - 1)
            source.tile = json_string(tiling.substr(start, end - start));
    }
    source.minzoom = json_zoom(native_json::json_member(json, "minzoom"), source.minzoom);
    source.maxzoom = json_zoom(native_json::json_member(json, "maxzoom"), source.maxzoom);
    source.tms = source.tms || native_json::json_member(json, "scheme") == "\"tms\"";
}

struct Layer {
    std::string id, source;
    int minzoom, maxzoom;
    bool visible;
};

inline std::vector<Layer> parse_layers(std::string_view style) {
    const auto layers = native_json::json_member(style, "layers");
    std::vector<Layer> result;
    for (size_t at = native_json::skip_space(layers, 1); at < layers.size() && layers[at] == '{';) {
        const auto end = native_json::value_end(layers, at);
        const auto item = layers.substr(at, end - at);
        auto source = json_string(native_json::json_member(item, "source"));
        auto id = json_string(native_json::json_member(item, "id"));
        if (!id.empty() && !source.empty()) result.push_back({std::move(id), std::move(source),
            json_zoom(native_json::json_member(item, "minzoom"), 0), json_zoom(native_json::json_member(item, "maxzoom"), 30),
            native_json::json_member(native_json::json_member(item, "layout"), "visibility") != "\"none\""});
        at = native_json::skip_space(layers, end);
        if (at == layers.size() || layers[at] != ',') break;
        at = native_json::skip_space(layers, at + 1);
    }
    return result;
}

inline std::string tile_url(std::string url, const Tile& tile, bool tms, int pixel_ratio) {
    const auto replace = [&](const char* token, const std::string& value) {
        for (size_t start = 0; (start = url.find(token, start)) != std::string::npos; start += value.size())
            url.replace(start, std::char_traits<char>::length(token), value);
    };
    constexpr std::string_view hex = "0123456789abcdef";
    replace("{prefix}", {hex[tile.x & 15], hex[tile.y & 15]});
    replace("{ratio}", pixel_ratio == 2 ? "@2x" : "");
    replace("{z}", std::to_string(tile.z));
    replace("{x}", std::to_string(tile.x));
    replace("{y}", std::to_string(tms ? (1 << tile.z) - 1 - tile.y : tile.y));
    return url.find('{') == url.npos ? url : std::string{};
}

inline std::string sql_string(std::string_view value) {
    std::string output = "'";
    for (const char c : value) {
        output += c;
        if (c == '\'') output += c;
    }
    return output + '\'';
}

inline std::string sql_blob(std::string_view bytes) {
    constexpr std::string_view hex = "0123456789abcdef";
    std::string output = "X'";
    output.reserve(3 + bytes.size() * 2);
    for (const unsigned char byte : bytes) {
        output += hex[byte >> 4];
        output += hex[byte & 15];
    }
    return output + '\'';
}

inline int64_t header_number(std::string_view value, int64_t fallback) {
    int64_t number = 0;
    if (value.empty()) return fallback;
    const auto parsed = std::from_chars(value.data(), value.data() + value.size(), number);
    return parsed.ec == std::errc{} && number >= 0 ? std::min(number, int64_t(315360000)) : fallback;
}

inline std::string fits_budget(int zoom, size_t bytes) {
    if (zoom <= 7) return "1";
    const std::string retained = "coalesce((SELECT retained_bytes FROM replaymod_tile_retention LIMIT 1),0)";
    const std::string ambient = "(SELECT page_size FROM pragma_page_size) * "
                                "((SELECT page_count FROM pragma_page_count)-(SELECT freelist_count FROM pragma_freelist_count))";
    const auto size = std::to_string(bytes);
    return ambient + "-" + retained + "+" + size + "<=50000000";
}

inline void save_tile(const map_cache::Database& database, const std::string& key, const Tile& tile, int pixel_ratio,
                      const map_background_http::Response& response, const map_background_http::Cancelled& cancelled) {
    if (response.status != 200 || response.body.empty() || cancelled()) return;
    auto cache_control = response.header("cache-control");
    for (auto& c : cache_control) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    if (cache_control.find("no-store") != cache_control.npos || cache_control.find("no-cache") != cache_control.npos) return;
    const auto now = static_cast<int64_t>(std::time(nullptr));
    auto expires = map_background_http::http_date(response.header("expires"));
    if (const auto max_age = cache_control.find("max-age="); max_age != cache_control.npos) {
        const auto age = header_number(std::string_view(cache_control).substr(max_age + 8), -1);
        if (age >= 0) expires = now + age - header_number(response.header("age"), 0);
    }
    if (expires < 0) expires = now + 3600;
    if (expires <= now) return;
    const auto modified = map_background_http::http_date(response.header("last-modified"));
    const auto tile_values = std::to_string(tile.z) + "," + std::to_string(tile.x) + "," + std::to_string(tile.y);
    // A prefetch can use unused capacity, but never evicts an existing tile.
    database.exec("INSERT OR IGNORE INTO tiles (url_template,pixel_ratio,z,x,y,expires,modified,etag,data,compressed,accessed,must_revalidate) "
        "SELECT " + key + "," + std::to_string(pixel_ratio) + "," + tile_values + "," + std::to_string(expires) + "," +
        (modified < 0 ? "NULL" : std::to_string(modified)) + "," + sql_string(response.header("etag")) + "," +
        sql_blob(response.body) + ",0," + std::to_string(now) + "," +
        (cache_control.find("must-revalidate") == cache_control.npos ? "0" : "1") +
        " WHERE " + fits_budget(tile.z, response.body.size()));
}

class Worker {
public:
    Worker(std::filesystem::path cache, const std::string& style, int pixel_ratio)
        : cache(std::move(cache)), sources(native_json::json_member(style, "sources")), layers(parse_layers(style)),
          pixel_ratio(pixel_ratio), thread([this] { run(); }) {}

    ~Worker() {
        {
            std::lock_guard lock(mutex);
            stopping = true;
            ++generation;
        }
        changed.notify_one();
        thread.join();
    }

    void cancel() {
        {
            std::lock_guard lock(mutex);
            ++generation;
            pending.reset();
        }
        changed.notify_one();
    }

    void submit(Coordinates corners, double longitude, double zoom, const Visibility& visibility, std::optional<bool> transit) {
        if (layers.empty()) return;
        Job job{corners, longitude, zoom, {}};
        for (const auto& layer : layers) {
            if (zoom < layer.minzoom || zoom >= layer.maxzoom) continue;
            const auto override = visibility.find(layer.id);
            const bool visible = override == visibility.end() ? layer.visible : override->second;
            const bool is_transit = layer.id.compare(0, 14, "urban-transit-") == 0;
            if (is_transit ? transit.value_or(visible) : visible) job.sources.insert(layer.source);
        }
        if (job.sources.empty()) return;
        {
            std::lock_guard lock(mutex);
            ++generation;
            pending = std::move(job);
        }
        changed.notify_one();
    }

private:
    struct Job {
        Coordinates corners;
        double longitude, zoom;
        std::set<std::string> sources;
    };

    void run() noexcept {
        try {
            map_background_http::Client http;
            for (;;) {
                std::unique_lock lock(mutex);
                changed.wait(lock, [&] { return stopping || pending.has_value(); });
                if (stopping) return;
                const auto revision = generation.load();
                if (changed.wait_for(lock, std::chrono::milliseconds(300), [&] { return generation != revision; })) continue;
                const auto job = std::exchange(pending, std::nullopt);
                lock.unlock();
                const map_background_http::Cancelled cancelled = [&] { return generation != revision; };
                try { prefetch(http, *job, cancelled); }
                catch (const std::exception&) { /* A speculative failure leaves foreground loading alone. */ }
            }
        } catch (...) { }
    }

    void prefetch(map_background_http::Client& http, const Job& job, const map_background_http::Cancelled& cancelled) {
        const map_cache::Database database(cache);
        database.exec("PRAGMA busy_timeout=50; PRAGMA foreign_keys=ON");
        if (database.number("PRAGMA user_version") != 6) return;
        struct Candidate { Source source; std::vector<Tile> tiles; };
        std::vector<Candidate> candidates;
        for (const auto& id : job.sources) {
            if (cancelled()) return;
            auto found = resolved.find(id);
            if (found == resolved.end()) {
                const auto definition = native_json::json_member(sources, id);
                const auto type = native_json::json_member(definition, "type");
                if (type != "\"vector\"" && type != "\"raster\"" && type != "\"raster-dem\"") continue;
                Source source;
                tile_metadata(source, definition);
                if (source.tile.empty()) {
                    const auto url = json_string(native_json::json_member(definition, "url"));
                    const auto tilejson = http.get(url, cancelled);
                    if (!tilejson || tilejson->status != 200) continue;
                    tile_metadata(source, tilejson->body);
                }
                if (!map_background_http::http_url(source.tile)) continue;
                found = resolved.emplace(id, std::move(source)).first;
            }
            const auto& source = found->second;
            const int target = std::min(static_cast<int>(std::floor(job.zoom)), source.maxzoom) - 1;
            if (target < source.minzoom) continue;
            auto tiles = neighbors(job.corners, job.longitude, target);
            if (!tiles.empty()) candidates.push_back({source, std::move(tiles)});
        }
        int requests = 0;
        for (size_t offset = 0; !cancelled(); ++offset) {
            bool any = false;
            for (const auto& [source, tiles] : candidates) {
                if (cancelled() || requests >= 12) return;
                if (offset >= tiles.size()) continue;
                any = true;
                const auto& tile = tiles[offset];
                const auto key = sql_string(source.tile);
                if (database.number("SELECT EXISTS(SELECT 1 FROM tiles WHERE url_template=" + key +
                    " AND pixel_ratio=" + std::to_string(pixel_ratio) + " AND z=" + std::to_string(tile.z) + " AND x=" + std::to_string(tile.x) +
                    " AND y=" + std::to_string(tile.y) + ")")) continue;
                if (!database.number("SELECT " + fits_budget(tile.z, 1))) continue;
                const auto url = tile_url(source.tile, tile, source.tms, pixel_ratio);
                if (url.empty()) continue;
                ++requests;
                if (const auto response = http.get(url, cancelled)) save_tile(database, key, tile, pixel_ratio, *response, cancelled);
            }
            if (!any) return;
        }
    }

    std::filesystem::path cache;
    std::string sources;
    std::vector<Layer> layers;
    int pixel_ratio;
    std::map<std::string, Source> resolved;
    std::mutex mutex;
    std::condition_variable changed;
    std::optional<Job> pending;
    std::atomic<uint64_t> generation{0};
    bool stopping = false;
    std::thread thread;
};
}
