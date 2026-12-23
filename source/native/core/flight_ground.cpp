#include "flight_ground.h"
#include "binary_columns.h"
#include "location_dataset.h"
#include "map_resource_store.h"
#include "../map-background-http.h"
#include "terrain_tiles.h"

#include <algorithm>
#include <cmath>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <future>
#include <limits>
#include <string>
#include <string_view>
#include <unordered_map>

namespace {
using binary_columns::read;
using binary_columns::write;

using binary_columns::valid_count;
} // namespace

bool FlightGround::begin(const LocationColumns& source, double count, double dataset_start, double watermark,
    std::string_view filename, std::vector<Day>& days) {
    if (source.timestamps.empty() || !valid_count(count, double(source.timestamps.size()))) return false;
    const auto resume = static_cast<std::size_t>(count);
    if (resume && (source.timestamps.front() != dataset_start || source.timestamps[resume - 1] != watermark)) return false;
    std::vector<double> staged(source.timestamps.size(), std::numeric_limits<double>::quiet_NaN());
    if (resume) {
        std::vector<double> previous(resume);
        if (filename.empty()) return false;
        std::ifstream saved(std::filesystem::u8path(filename), std::ios::binary);
        std::array<char, 8> magic;
        std::array<double, 3> snapshot;
        if (!read(saved, magic) || std::string_view(magic.data(), magic.size()) != "RMRDEM01" ||
            !read(saved, snapshot) || snapshot[0] < count || snapshot[1] != dataset_start ||
            (snapshot[0] == count && snapshot[2] != watermark) || !read(saved, previous)) return false;
        std::copy(previous.begin(), previous.end(), staged.begin());
    }
    through = planned_end = resume;
    elevations = std::move(staged);

    auto day = source.timestamps.begin();
    while (day != source.timestamps.end()) {
        const auto seconds = std::floor(*day / 1000.);
        if (!(seconds >= -8'640'000'000'000. && seconds <= 8'640'000'000'000.)) return false;
        const auto time = static_cast<std::time_t>(seconds);
        std::tm local{};
#ifdef _WIN32
        if (localtime_s(&local, &time) != 0) return false;
#else
        if (!localtime_r(&time, &local)) return false;
#endif
        ++local.tm_mday;
        local.tm_hour = local.tm_min = local.tm_sec = 0;
        local.tm_isdst = -1;
        const auto midnight = std::mktime(&local);
        if (double(midnight) * 1000 <= *day) return false;
        const auto end = std::lower_bound(day, source.timestamps.end(), double(midnight) * 1000);
        days.push_back({*day, static_cast<std::size_t>(end - source.timestamps.begin())});
        day = end;
    }
    return true;
}

bool FlightGround::day(const LocationColumns& source, std::size_t end, unsigned zoom, std::string_view tile_url,
    map_resource_store::Store* cache, const std::atomic_bool& cancelled) {
    constexpr std::string_view provider = "https://api.maptiler.com/tiles/terrain-rgb-v2/";
    if (cancelled || end > elevations.size() || end < through || zoom > 22 ||
        tile_url.size() > 64 * 1024 || tile_url.compare(0, provider.size(), provider) != 0 ||
        tile_url.find_first_of("\r\n") != tile_url.npos || tile_url.find("{z}") == tile_url.npos ||
        tile_url.find("{x}") == tile_url.npos || tile_url.find("{y}") == tile_url.npos) return false;
    struct Group {
        unsigned x, y;
        std::vector<std::size_t> indexes;
        std::vector<std::array<double, 2>> positions;
    };
    std::vector<Group> groups;
    std::unordered_map<std::uint64_t, std::size_t> indexes;
    for (auto index = through; index < end; ++index) {
        if (cancelled) return false;
        const auto location = locate_terrain(source.coordinates[index * 2], source.coordinates[index * 2 + 1], zoom);
        const auto key = (std::uint64_t(location.x) << 32) | location.y;
        const auto [entry, inserted] = indexes.emplace(key, groups.size());
        if (inserted) groups.push_back({location.x, location.y, {}, {}});
        auto& group = groups[entry->second];
        group.indexes.push_back(index - through);
        group.positions.push_back({location.u, location.v});
    }

    std::vector<double> heights(end - through);
    std::atomic_size_t next{0};
    std::atomic_bool failed{false};
    const map_background_http::Cancelled stop = [&] { return cancelled || failed; };
    std::vector<std::future<void>> pending;
    for (size_t worker = 0; worker < std::min<size_t>(4, groups.size()); ++worker) {
        pending.push_back(std::async(std::launch::async, [&] {
            try {
                map_background_http::Client http;
                while (!stop()) {
                    const auto index = next++;
                    if (index >= groups.size()) return;
                    const auto& group = groups[index];
                    std::string url(tile_url);
                    const auto substitute = [&](std::string_view field, unsigned value) {
                        const auto replacement = std::to_string(value);
                        for (size_t at = 0; (at = url.find(field, at)) != url.npos; at += replacement.size())
                            url.replace(at, field.size(), replacement);
                    };
                    substitute("{z}", zoom);
                    substitute("{x}", group.x);
                    substitute("{y}", group.y);
                    const auto fetched = static_cast<double>(std::chrono::duration_cast<std::chrono::milliseconds>(
                        std::chrono::system_clock::now().time_since_epoch()).count());
                    std::optional<map_resource_store::Cached> tile;
                    if (cache) try { tile = cache->read(url, static_cast<int64_t>(fetched)); } catch (const std::exception&) {}
                    std::vector<double> values;
                    if (!tile || !sample_terrain(*tile->data, group.positions, values)) {
                        const map_background_http::Options options{32 * 1024 * 1024, 30'000, false, true};
                        auto downloaded = http.get(url, stop, options);
                        if (!downloaded || downloaded->status != 200 || stop() ||
                            !sample_terrain(downloaded->body, group.positions, values)) { failed = true; return; }
                        if (cache) try {
                            cache->write(url, {fetched, std::make_shared<const std::string>(std::move(downloaded->body))}, zoom <= 7);
                        } catch (const std::exception&) {}
                    }
                    for (size_t i = 0; i < values.size(); ++i) heights[group.indexes[i]] = values[i];
                }
            } catch (const std::exception&) { failed = true; }
        }));
    }
    for (auto& worker : pending) worker.get();
    if (stop()) return false;
    std::copy(heights.begin(), heights.end(), elevations.begin() + through);
    planned_end = end;
    return true;
}

bool FlightGround::checkpoint(const LocationColumns& source, std::string_view filename) {
    if (filename.empty() || !planned_end) return false;
    const auto target = std::filesystem::u8path(filename);
    auto temporary = target;
    temporary += ".tmp";
    std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
    if (!output) return false;
    output.write("RMRDEM01", 8);
    write(output, std::array<double, 3>{
        double(planned_end), source.timestamps.front(), source.timestamps[planned_end - 1],
    });
    output.write(reinterpret_cast<const char*>(elevations.data()), planned_end * sizeof(double));
    output.close();
    std::error_code error;
    if (output) {
        std::filesystem::rename(temporary, target, error);
        if (!error) {
            through = planned_end;
            return true;
        }
    }
    std::filesystem::remove(temporary, error);
    return false;
}
