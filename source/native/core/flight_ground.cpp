#include "flight_ground.h"
#include "location_dataset.h"
#include "terrain_tiles.h"

#include <algorithm>
#include <cmath>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <limits>
#include <string>
#include <string_view>
#include <unordered_map>

namespace {
template<class Values>
bool read(std::istream& input, Values& values) {
    return bool(input.read(reinterpret_cast<char*>(values.data()), sizeof(typename Values::value_type) * values.size()));
}

template<class Values>
void write(std::ostream& output, const Values& values) {
    output.write(reinterpret_cast<const char*>(values.data()), sizeof(typename Values::value_type) * values.size());
}

bool natural(double value, double max) {
    return value >= 0 && value <= max && value == std::floor(value);
}
constexpr double max_session = 9'007'199'254'740'991.;
} // namespace

bool FlightGround::begin(const LocationColumns& source, std::istream& input, std::ostream& output) {
    std::array<double, 4> header;
    if (!read(input, header)) return false;
    const auto [id, count, dataset_start, watermark] = header;
    if (!natural(id, max_session) || !id || !natural(count, double(source.timestamps.size()))) return false;
    const auto resume = static_cast<std::size_t>(count);
    if (resume && (source.timestamps.front() != dataset_start || source.timestamps[resume - 1] != watermark)) return false;
    std::string filename;
    if (!std::getline(input, filename, '\0')) return false;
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
    if (input.peek() != std::char_traits<char>::eof()) return false;
    session = static_cast<std::uint64_t>(id);
    through = planned_end = resume;
    remaining = 0;
    elevations = std::move(staged);
    groups.clear();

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
        write(output, std::array<double, 3>{
            *day, double(day - source.timestamps.begin()), double(end - source.timestamps.begin()),
        });
        day = end;
    }
    return bool(output);
}

bool FlightGround::plan(const LocationColumns& source, std::istream& input, std::ostream& output) {
    std::array<double, 3> header;
    if (!read(input, header)) return false;
    const auto [id, end, zoom] = header;
    if (!session || id != double(session) || !natural(end, double(elevations.size())) || end < through ||
        !natural(zoom, 22)) return false;
    groups.clear();
    planned_end = static_cast<std::size_t>(end);
    std::unordered_map<std::uint64_t, std::size_t> indexes;
    for (auto index = through; index < planned_end; ++index) {
        const auto location = locate_terrain(source.coordinates[index * 2], source.coordinates[index * 2 + 1], zoom);
        const auto key = (std::uint64_t(location.x) << 32) | location.y;
        const auto [entry, inserted] = indexes.emplace(key, groups.size());
        if (inserted) groups.push_back({location.x, location.y, {}, {}, false});
        auto& group = groups[entry->second];
        group.indexes.push_back(index);
        group.positions.push_back({location.u, location.v});
    }
    remaining = groups.size();
    for (const auto& group : groups) write(output, std::array<double, 2>{double(group.x), double(group.y)});
    return bool(output);
}

bool FlightGround::tile(std::istream& input) {
    std::array<double, 2> header;
    std::string filename;
    if (!read(input, header) || !std::getline(input, filename, '\0') || input.eof() ||
        filename.empty() || input.peek() != std::char_traits<char>::eof()) return false;
    const auto [id, index] = header;
    if (!session || id != double(session) || groups.empty() || !natural(index, double(groups.size() - 1))) return false;
    auto& group = groups[static_cast<std::size_t>(index)];
    if (group.sampled) return true;
    std::ifstream png(std::filesystem::u8path(filename), std::ios::binary | std::ios::ate);
    const auto bytes = png.tellg();
    if (bytes <= 0 || bytes > 32 * 1024 * 1024 || !png.seekg(0)) return false;
    std::vector<double> heights;
    if (!sample_terrain(png, static_cast<double>(bytes), group.positions, heights)) return false;
    for (std::size_t i = 0; i < heights.size(); ++i) elevations[group.indexes[i]] = heights[i];
    group.sampled = true;
    --remaining;
    return true;
}

bool FlightGround::checkpoint(const LocationColumns& source, std::istream& input) {
    std::array<double, 1> id;
    std::string filename;
    if (!read(input, id) || !session || id[0] != double(session) || remaining ||
        !std::getline(input, filename, '\0') || filename.empty() || !planned_end) return false;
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
            groups.clear();
            return true;
        }
    }
    std::filesystem::remove(temporary, error);
    return false;
}
