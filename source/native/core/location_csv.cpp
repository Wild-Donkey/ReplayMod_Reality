#include "location_csv.h"
#include "location_dataset.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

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

void write_number(double value) {
    std::cout.write(reinterpret_cast<const char*>(&value), sizeof(value));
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
void build_mixed_timeline(LocationDataset& dataset) {
    const auto& ground = dataset.footprint;
    const auto& photos = dataset.photos;
    if (ground.timestamps.empty() || photos.timestamps.empty()) return;
    auto& timeline = dataset.mixed_timeline;
    timeline.reserve(ground.timestamps.size() + photos.timestamps.size());
    std::size_t g = 0, p = 0;
    while (g < ground.timestamps.size() || p < photos.timestamps.size()) {
        const bool take_ground = g < ground.timestamps.size() &&
            (p == photos.timestamps.size() || ground.timestamps[g] <= photos.timestamps[p]);
        const auto& columns = take_ground ? ground : photos;
        const auto i = take_ground ? g++ : p++;
        timeline.append(columns.timestamps[i], columns.coordinates[2 * i], columns.coordinates[2 * i + 1],
                        columns.altitudes[i]);
    }
}

template<class Values>
bool read_snapshot(std::istream& input, Values& values) {
    return bool(input.read(reinterpret_cast<char*>(values.data()), sizeof(typename Values::value_type) * values.size()));
}

template<class Values>
void write_snapshot(std::ostream& output, const Values& values) {
    output.write(reinterpret_cast<const char*>(values.data()), sizeof(typename Values::value_type) * values.size());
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

std::shared_ptr<LocationDataset> read_location_snapshot(const std::string& filename) {
    if (filename.empty()) return {};
    std::ifstream input(std::filesystem::u8path(filename), std::ios::binary);
    std::array<char, 8> magic{};
    std::array<double, 9> header{};
    if (!read_snapshot(input, magic) || std::string_view(magic.data(), magic.size()) != "RMRCOL01" ||
        !read_snapshot(input, header)) return {};
    const auto [ground, photos, skipped, west, south, east, north, start, end] = header;
    if (!(ground >= 0 && photos >= 0 && ground == std::floor(ground) && photos == std::floor(photos) &&
          ground + photos >= 1 && ground + photos <= max_points && skipped >= 0 && skipped == std::floor(skipped) &&
          std::isfinite(skipped) && skipped < 9'007'199'254'740'991. && std::isfinite(start) && std::isfinite(end) &&
          start <= end && west >= -180 && west <= east && east <= 180 && south >= -90 && south <= north && north <= 90)) return {};
    auto dataset = std::make_shared<LocationDataset>();
    dataset->skipped = static_cast<std::size_t>(skipped);
    dataset->bounds = {west, south, east, north};
    dataset->time_bounds = {start, end};
    const auto load = [&](LocationColumns& columns, double count) {
        columns.timestamps.resize(static_cast<std::size_t>(count));
        columns.coordinates.resize(columns.timestamps.size() * 2);
        columns.altitudes.resize(columns.timestamps.size());
        return read_snapshot(input, columns.timestamps) && read_snapshot(input, columns.coordinates) &&
            read_snapshot(input, columns.altitudes) &&
            std::all_of(columns.timestamps.begin(), columns.timestamps.end(), [](double time){ return std::isfinite(time); }) &&
            std::is_sorted(columns.timestamps.begin(), columns.timestamps.end()) &&
            std::all_of(columns.coordinates.begin(), columns.coordinates.end(), [](double coordinate){ return std::isfinite(coordinate); });
    };
    if (!load(dataset->footprint, ground) || !load(dataset->photos, photos) ||
        input.peek() != std::char_traits<char>::eof()) return {};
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
    write_snapshot(output, std::array<double, 9>{
        double(dataset.footprint.timestamps.size()), double(dataset.photos.timestamps.size()), double(dataset.skipped),
        dataset.bounds[0], dataset.bounds[1], dataset.bounds[2], dataset.bounds[3], dataset.time_bounds[0], dataset.time_bounds[1],
    });
    for (const auto* columns : {&dataset.footprint, &dataset.photos}) {
        write_snapshot(output, columns->timestamps);
        write_snapshot(output, columns->coordinates);
        write_snapshot(output, columns->altitudes);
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

int import_location_csv() {
    static_assert(sizeof(double) == 8 && std::numeric_limits<double>::is_iec559);
#ifdef _WIN32
    if (_setmode(_fileno(stdin), _O_BINARY) == -1 || _setmode(_fileno(stdout), _O_BINARY) == -1) return 1;
#endif
    std::string footprint, photos;
    if (!std::getline(std::cin, footprint) || footprint.empty()) return 1;
    std::getline(std::cin, photos);
    const auto dataset = load_location_dataset(footprint, photos);
    if (!dataset) return 3;
    std::cout.write("RMRCSV02", 8);
    for (const auto value : {double(dataset->footprint.timestamps.size()), double(dataset->photos.timestamps.size()),
                            double(dataset->skipped), dataset->bounds[0], dataset->bounds[1], dataset->bounds[2],
                            dataset->bounds[3], dataset->time_bounds[0], dataset->time_bounds[1]}) write_number(value);
    for (const auto* series : {&dataset->footprint, &dataset->photos}) {
        for (std::size_t i = 0; i < series->timestamps.size(); ++i) {
            write_number(series->timestamps[i]);
            write_number(series->coordinates[2 * i]);
            write_number(series->coordinates[2 * i + 1]);
            write_number(series->altitudes[i]);
        }
    }
    std::cout.flush();
    return std::cout ? 0 : 1;
}
