#include "location_dataset.h"
#include "binary_columns.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <limits>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace {
constexpr std::size_t max_points = 2'000'000;
constexpr std::size_t absent = std::string_view::npos;
constexpr double missing = std::numeric_limits<double>::quiet_NaN();

struct Point { double time, lon, lat, altitude; };

struct PhotoKey {
    double time;
    std::int32_t lon, lat;
    bool operator==(const PhotoKey& other) const {
        return time == other.time && lon == other.lon && lat == other.lat;
    }
};

struct PhotoKeyHash {
    std::size_t operator()(const PhotoKey& key) const {
        auto hash = std::hash<double>{}(key.time);
        for (const auto value : {key.lon, key.lat}) {
            hash ^= std::hash<std::int32_t>{}(value) + 0x9e3779b9u + (hash << 6) + (hash >> 2);
        }
        return hash;
    }
};

std::int32_t photo_coordinate(double value) {
    return static_cast<std::int32_t>(std::lround(value * 1'000'000));
}

struct CsvRows {
    std::vector<Point> footprint, photos;
    std::unordered_map<PhotoKey, std::size_t, PhotoKeyHash> photo_indices;
    std::size_t skipped = 0;
    double west = INFINITY, south = INFINITY, east = -INFINITY, north = -INFINITY;
    double start = INFINITY, end = -INFINITY;

    bool add(Point point, bool photo) {
        if (footprint.size() + photos.size() >= max_points) return false;
        if (photo) {
            const auto lon = photo_coordinate(point.lon), lat = photo_coordinate(point.lat);
            const auto [entry, inserted] = photo_indices.emplace(PhotoKey{point.time, lon, lat}, photos.size());
            if (inserted) photos.push_back(point);
            else photos[entry->second] = point;
        } else {
            footprint.push_back(point);
        }
        west = std::min(west, point.lon); east = std::max(east, point.lon);
        south = std::min(south, point.lat); north = std::max(north, point.lat);
        start = std::min(start, point.time); end = std::max(end, point.time);
        return true;
    }
};

std::string_view trim(std::string_view field) {
    const auto first = field.find_first_not_of(" \t");
    if (first == absent) return {};
    return field.substr(first, field.find_last_not_of(" \t") - first + 1);
}

void split(std::string_view row, std::vector<std::string_view>& fields) {
    fields.clear();
    for (;;) {
        const auto comma = row.find(',');
        fields.push_back(trim(row.substr(0, comma)));
        if (comma == absent) return;
        row.remove_prefix(comma + 1);
    }
}

// Fields point into the current line, where a comma or the string terminator
// ends the number. Compare the end pointer to the trimmed field boundary.
double number(std::string_view field) {
    if (field.empty()) return 0;
    char* end;
    const double value = std::strtod(field.data(), &end);
    return end == field.data() + field.size() ? value : missing;
}

bool load_csv(const std::string& filename, bool force_photo, CsvRows& dataset) {
    std::ifstream input(std::filesystem::u8path(filename), std::ios::binary);
    std::string line;
    if (!std::getline(input, line)) return false;
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.compare(0, 3, "\xEF\xBB\xBF") == 0) line.erase(0, 3);
    std::vector<std::string_view> fields;
    split(line, fields);
    const auto column_count = fields.size();
    const auto column = [&](std::string_view name) {
        const auto found = std::find(fields.begin(), fields.end(), name);
        return found == fields.end() ? absent : static_cast<std::size_t>(found - fields.begin());
    };
    const auto time = column("dataTime"), longitude = column("longitude"), latitude = column("latitude");
    const auto accuracy = column("accuracy"), type = column("stepType");
    auto altitude = absent;
    for (const auto name : {"altitude", "elevation", "height", "alt"}) {
        altitude = column(name);
        if (altitude != absent) break;
    }
    if (time == absent || longitude == absent || latitude == absent) return false;

    while (std::getline(input, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) continue;
        split(line, fields);
        if (fields.size() != column_count) return false;
        const double timestamp = number(fields[time]) * 1000;
        const double lon = number(fields[longitude]), lat = number(fields[latitude]);
        const double error = accuracy == absent ? 0 : number(fields[accuracy]);
        if (fields[time].empty() || !std::isfinite(timestamp) ||
            !(lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90) || (std::isfinite(error) && error > 100)) {
            ++dataset.skipped;
            continue;
        }
        const double height = altitude == absent || fields[altitude].empty() ? missing : number(fields[altitude]);
        const bool photo = force_photo || (type != absent && number(fields[type]) == 1);
        if (!dataset.add({timestamp, lon, lat, std::isfinite(height) ? height : missing}, photo)) return false;
    }
    return !input.bad();
}
} // namespace

void LocationColumns::reserve(std::size_t count) {
    timestamps.reserve(count);
    coordinates.reserve(count * 2);
    altitudes.reserve(count);
}

void LocationColumns::append(double timestamp, double longitude, double latitude, double altitude) {
    timestamps.push_back(timestamp);
    coordinates.push_back(longitude);
    coordinates.push_back(latitude);
    altitudes.push_back(altitude);
}

const LocationColumns& LocationDataset::timeline() const {
    if (!mixed_timeline.timestamps.empty()) return mixed_timeline;
    return footprint.timestamps.empty() ? photos : footprint;
}

namespace {
template<class Visit>
void for_each_timeline_point(const LocationDataset& dataset, Visit visit) {
    const auto& ground = dataset.footprint.timestamps;
    const auto& photos = dataset.photos.timestamps;
    std::size_t g = 0, p = 0;
    while (g < ground.size() || p < photos.size()) {
        if (g < ground.size() && (p == photos.size() || ground[g] <= photos[p])) visit(true, g++);
        else visit(false, p++);
    }
}

void build_mixed_timeline(LocationDataset& dataset) {
    const auto& ground = dataset.footprint;
    const auto& photos = dataset.photos;
    if (ground.timestamps.empty() || photos.timestamps.empty()) return;
    auto& timeline = dataset.mixed_timeline;
    timeline.reserve(ground.timestamps.size() + photos.timestamps.size());
    for_each_timeline_point(dataset, [&](bool footprint, std::size_t i) {
        const auto& columns = footprint ? ground : photos;
        timeline.append(columns.timestamps[i], columns.coordinates[2 * i], columns.coordinates[2 * i + 1], columns.altitudes[i]);
    });
}

} // namespace

std::shared_ptr<LocationDataset> load_location_dataset(const std::string& footprint, const std::string& photos) {
    CsvRows rows;
    if (!load_csv(footprint, false, rows) || (!photos.empty() && !load_csv(photos, true, rows)) ||
        (rows.footprint.empty() && rows.photos.empty())) return {};
    const auto by_time = [](const auto& a, const auto& b) { return a.time < b.time; };
    std::stable_sort(rows.footprint.begin(), rows.footprint.end(), by_time);
    std::stable_sort(rows.photos.begin(), rows.photos.end(), by_time);

    auto dataset = std::make_shared<LocationDataset>();
    dataset->skipped = rows.skipped;
    dataset->bounds = {rows.west, rows.south, rows.east, rows.north};
    dataset->time_bounds = {rows.start, rows.end};
    const auto append = [](LocationColumns& columns, const Point& point) {
        columns.append(point.time, point.lon, point.lat, point.altitude);
    };
    dataset->footprint.reserve(rows.footprint.size());
    for (const auto& point : rows.footprint) append(dataset->footprint, point);
    dataset->photos.reserve(rows.photos.size());
    for (const auto& point : rows.photos) append(dataset->photos, point);

    build_mixed_timeline(*dataset);
    return dataset;
}

namespace {
std::shared_ptr<LocationDataset> read_location_header(std::istream& input) {
    std::array<double, 9> header;
    if (!binary_columns::read(input, header)) return {};
    const auto [ground, photos, skipped, west, south, east, north, start, end] = header;
    if (!binary_columns::valid_count(ground, max_points) || !binary_columns::valid_count(photos, max_points) ||
        ground + photos < 1 || ground + photos > max_points || !binary_columns::valid_count(skipped, 9'007'199'254'740'990.) ||
        !std::isfinite(start) || !std::isfinite(end) || start > end ||
        !(west >= -180 && west <= east && east <= 180 && south >= -90 && south <= north && north <= 90)) return {};
    auto dataset = std::make_shared<LocationDataset>();
    dataset->skipped = static_cast<std::size_t>(skipped);
    dataset->bounds = {west, south, east, north};
    dataset->time_bounds = {start, end};
    const auto resize = [](LocationColumns& columns, std::size_t count) {
        columns.timestamps.resize(count);
        columns.coordinates.resize(count * 2);
        columns.altitudes.resize(count);
    };
    resize(dataset->footprint, static_cast<std::size_t>(ground));
    resize(dataset->photos, static_cast<std::size_t>(photos));
    return dataset;
}

bool read_location_positions(std::istream& input, LocationColumns& columns) {
    const auto finite = [](double value) { return std::isfinite(value); };
    return binary_columns::read(input, columns.timestamps) && binary_columns::read(input, columns.coordinates) &&
        std::all_of(columns.timestamps.begin(), columns.timestamps.end(), finite) &&
        std::is_sorted(columns.timestamps.begin(), columns.timestamps.end()) &&
        std::all_of(columns.coordinates.begin(), columns.coordinates.end(), finite);
}
} // namespace

std::shared_ptr<LocationDataset> read_location_snapshot(const std::string& filename) {
    if (filename.empty()) return {};
    std::ifstream input(std::filesystem::u8path(filename), std::ios::binary);
    std::array<char, 8> magic{};
    if (!binary_columns::read(input, magic) || std::string_view(magic.data(), magic.size()) != "RMRCOL01") return {};
    auto dataset = read_location_header(input);
    if (!dataset) return {};
    for (auto* columns : {&dataset->footprint, &dataset->photos}) {
        if (!read_location_positions(input, *columns) || !binary_columns::read(input, columns->altitudes)) return {};
    }
    if (input.peek() != std::char_traits<char>::eof()) return {};
    build_mixed_timeline(*dataset);
    return dataset;
}

std::shared_ptr<LocationDataset> read_legacy_location_columns(std::istream& input) {
    auto dataset = read_location_header(input);
    if (!dataset || !read_location_positions(input, dataset->footprint) ||
        !read_location_positions(input, dataset->photos)) return {};
    // Legacy snapshots kept altitude in the merged timeline, with footprint
    // samples preceding photos at equal timestamps.
    std::vector<double> altitudes(dataset->footprint.timestamps.size() + dataset->photos.timestamps.size());
    if (!binary_columns::read(input, altitudes) || input.peek() != std::char_traits<char>::eof()) return {};
    std::size_t index = 0;
    for_each_timeline_point(*dataset, [&](bool footprint, std::size_t point) {
        (footprint ? dataset->footprint : dataset->photos).altitudes[point] = altitudes[index++];
    });
    build_mixed_timeline(*dataset);
    return dataset;
}

bool write_location_snapshot(const std::string& filename, const LocationDataset& dataset) {
    if (filename.empty()) return false;
    const auto target = std::filesystem::u8path(filename);
    auto temporary = target;
    temporary += ".tmp";
    std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
    if (!output) return false;
    output.write("RMRCOL01", 8);
    binary_columns::write(output, std::array<double, 9>{
        double(dataset.footprint.timestamps.size()), double(dataset.photos.timestamps.size()), double(dataset.skipped),
        dataset.bounds[0], dataset.bounds[1], dataset.bounds[2], dataset.bounds[3], dataset.time_bounds[0], dataset.time_bounds[1],
    });
    for (const auto* columns : {&dataset.footprint, &dataset.photos}) {
        binary_columns::write(output, columns->timestamps);
        binary_columns::write(output, columns->coordinates);
        binary_columns::write(output, columns->altitudes);
    }
    output.close();
    std::error_code error;
    if (output) {
        std::filesystem::rename(temporary, target, error);
        if (!error) return true;
    }
    std::filesystem::remove(temporary, error);
    return false;
}
