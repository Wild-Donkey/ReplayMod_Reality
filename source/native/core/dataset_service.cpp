#include "dataset_service.h"
#include "binary_columns.h"
#include "trajectory_range.h"
#include "media_heading.h"
#include "footprint_lod.h"
#include "footprint_ranges.h"
#include "flight_detection.h"
#include "flight_ground.h"
#include "location_dataset.h"
#include "map_resource_store.h"
#include "../map-background-http.h"
#include "../native-json.h"
#include "timeline_metrics.h"
#include "trajectory_columns.h"
#include "trajectory_fit.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <iostream>
#include <limits>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <unordered_map>
#include <utility>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {
using Id = std::uint64_t;
constexpr double max_id = 9'007'199'254'740'991.;
constexpr double max_frame = 256 * 1024 * 1024;
enum Command { open_csv, timeline, footprint, select_trajectory, release, fit, cancel, ping = 10,
    ground_screen, export_slice, fit_export, course_track, heading_track, restore_legacy };

using binary_columns::read;
using binary_columns::write;

using binary_columns::valid_count;

struct Request {
    Id id;
    Id dataset;
    Command command;
    std::string bytes;
    std::shared_ptr<std::atomic_bool> cancelled;
};

struct RawTimelineCache { std::unique_ptr<TimelineMetrics> metrics; };

struct Dataset {
    std::shared_ptr<const LocationDataset> source;
    std::shared_ptr<const TrajectoryColumns> derived;
    mutable std::unique_ptr<TimelineMetrics> metrics;
    std::shared_ptr<RawTimelineCache> raw_timeline;
    // Only the footprint worker reads and updates this view of the raw columns.
    mutable std::vector<std::array<double, 2>> footprint_exclusions;
    mutable LocationColumns filtered_footprint;
};

bool write_export_slice(const Dataset& dataset, std::istream& input, std::ostream& output) {
    std::array<double, 2> times;
    if (!read(input, times) || !std::isfinite(times[0]) || !std::isfinite(times[1]) || times[1] < times[0] ||
        input.peek() != std::char_traits<char>::eof()) return false;
    const auto range = [&](const LocationColumns& columns) {
        const auto& timestamps = columns.timestamps;
        const auto [first, last] = trajectory_range::with_neighbors(timestamps.size(), times[0], times[1],
            [&](std::size_t index) { return timestamps[index]; });
        return std::array<std::size_t, 2>{first, last - first};
    };
    const auto& original = *dataset.source;
    const auto& timeline = dataset.derived ? dataset.derived->timeline : original.timeline();
    const auto timeline_range = range(timeline);
    const auto gps_range = range(original.footprint);
    const auto processed_range = dataset.derived ? range(dataset.derived->processed) : std::array<std::size_t, 2>{};
    const auto processed_bounds = dataset.derived ? dataset.derived->processed_bounds : std::array<double, 2>{};
    if (timeline_range[1] > 2'000'000 || gps_range[1] > 2'000'000 || processed_range[1] > 2'000'000) return false;
    write(output, std::array<double, 12>{double(timeline_range[1]), double(gps_range[1]), double(processed_range[1]),
        double(bool(dataset.derived)), processed_bounds[0], processed_bounds[1], original.bounds[0], original.bounds[1],
        original.bounds[2], original.bounds[3], original.time_bounds[0], original.time_bounds[1]});
    const auto write_columns = [&](const LocationColumns& columns, const std::array<std::size_t, 2>& selection, bool altitude) {
        const auto [first, count] = selection;
        if (!count) return;
        output.write(reinterpret_cast<const char*>(columns.timestamps.data() + first), count * sizeof(double));
        output.write(reinterpret_cast<const char*>(columns.coordinates.data() + first * 2), count * 2 * sizeof(double));
        if (altitude) output.write(reinterpret_cast<const char*>(columns.altitudes.data() + first), count * sizeof(double));
    };
    write_columns(timeline, timeline_range, true);
    write_columns(original.footprint, gps_range, false);
    if (dataset.derived) write_columns(dataset.derived->processed, processed_range, false);
    return bool(output);
}

bool write_course_track(const Dataset& dataset, std::istream& input, std::ostream& output) {
    std::array<double, 2> times;
    if (!read(input, times) || !std::isfinite(times[0]) || !std::isfinite(times[1]) || times[1] < times[0] ||
        input.peek() != std::char_traits<char>::eof()) return false;
    constexpr std::size_t track_limit = 2'000'000;
    const auto& original = *dataset.source;
    const auto& positions = dataset.derived ? dataset.derived->timeline : original.timeline();
    const auto& fixes = original.footprint;
    const auto bound = [](const auto& stamps, double time) {
        return static_cast<std::size_t>(std::lower_bound(stamps.begin(), stamps.end(), time) - stamps.begin());
    };
    const auto preceding = [](std::size_t index) { return index > 0 ? index - 1 : 0; };
    const auto following = [](std::size_t index, std::size_t size) { return std::min(index + 1, size); };
    // Keep the prefix for arrival direction when an export begins during a stop.
    const auto end = following(bound(positions.timestamps, times[1]), positions.timestamps.size());
    const auto begin = end - std::min(end, track_limit);
    const auto coverage_end = following(bound(fixes.timestamps, end ? positions.timestamps[end - 1] : times[1]), fixes.timestamps.size());
    const auto coverage_begin = std::max(coverage_end - std::min(coverage_end, track_limit),
        preceding(bound(fixes.timestamps, end ? positions.timestamps[begin] : times[1])));
    write(output, std::array<double, 4>{double(end - begin), double(coverage_end - coverage_begin),
        original.time_bounds[0], original.time_bounds[1]});
    const auto write_column = [&](const auto& column, std::size_t first, std::size_t last) {
        if (last > first)
            output.write(reinterpret_cast<const char*>(column.data() + first), (last - first) * sizeof(double));
    };
    write_column(positions.timestamps, begin, end);
    write_column(positions.coordinates, begin * 2, end * 2);
    write_column(fixes.timestamps, coverage_begin, coverage_end);
    return bool(output);
}

bool write_heading_track(const LocationColumns& raw, std::istream& input, std::ostream& output) {
    std::array<double, 4> header;
    if (!read(input, header)) return false;
    const auto [start, end, media_start, samples] = header;
    if (!std::isfinite(start) || !std::isfinite(end) || !std::isfinite(media_start) ||
        start > end || !valid_count(samples, max_frame / (2 * sizeof(double)))) return false;
    const auto count = static_cast<std::size_t>(samples);
    std::vector<double> times(count), headings(count);
    if (!read(input, times) || !read(input, headings) || input.peek() != std::char_traits<char>::eof() ||
        !std::all_of(times.begin(), times.end(), [](double value) { return std::isfinite(value); }) ||
        !std::is_sorted(times.begin(), times.end())) return false;
    std::vector<double> anchors(raw.timestamps.size() / 3 * 2);
    const auto anchor_count = media_heading::anchors(raw.timestamps.data(), raw.coordinates.data(),
        raw.timestamps.size(), times.data(), headings.data(), count, media_start, anchors.data());

    // Calibrate over the full recording. Slice only what the encoder needs,
    // including the neighboring calibration anchors on either side.
    const auto [first, last] = trajectory_range::with_neighbors(count, start - media_start - 250., end - media_start + 250.,
        [&](std::size_t i) { return times[i]; });
    const auto [anchor_first, anchor_last] = trajectory_range::with_neighbors(anchor_count, start - media_start, end - media_start,
        [&](std::size_t i) { return anchors[2 * i]; });
    if (last - first > 2'000'000) return false;
    write(output, std::array<double, 2>{double(last - first), double(anchor_last - anchor_first)});
    if (last > first) {
        output.write(reinterpret_cast<const char*>(times.data() + first), (last - first) * sizeof(double));
        output.write(reinterpret_cast<const char*>(headings.data() + first), (last - first) * sizeof(double));
    }
    if (anchor_last > anchor_first)
        output.write(reinterpret_cast<const char*>(anchors.data() + 2 * anchor_first), (anchor_last - anchor_first) * 2 * sizeof(double));
    return bool(output);
}

class Worker {
public:
    using Process = std::function<void(Request)>;
    explicit Worker(Process process) : thread([this, process = std::move(process)] {
        while (true) {
            std::unique_lock<std::mutex> lock(mutex);
            available.wait(lock, [&] { return stopping || !queue.empty(); });
            if (queue.empty()) return;
            auto request = std::move(queue.front());
            queue.pop_front();
            lock.unlock();
            process(std::move(request));
        }
    }) {}

    ~Worker() {
        {
            std::lock_guard<std::mutex> lock(mutex);
            stopping = true;
            queue.clear();
        }
        available.notify_one();
        thread.join();
    }

    void post(Request request) {
        {
            std::lock_guard<std::mutex> lock(mutex);
            queue.push_back(std::move(request));
        }
        available.notify_one();
    }

private:
    std::mutex mutex;
    std::condition_variable available;
    std::deque<Request> queue;
    bool stopping = false;
    std::thread thread;
};

void write_display(std::ostream& output, const LocationDataset& dataset) {
    const auto& footprint = dataset.footprint;
    const auto& photos = dataset.photos;
    const auto& timeline = dataset.timeline();
    write(output, std::array<double, 9>{
        double(footprint.timestamps.size()), double(photos.timestamps.size()), double(dataset.skipped),
        dataset.bounds[0], dataset.bounds[1], dataset.bounds[2], dataset.bounds[3], dataset.time_bounds[0], dataset.time_bounds[1],
    });
    write(output, footprint.timestamps);
    write(output, footprint.coordinates);
    write(output, photos.timestamps);
    write(output, photos.coordinates);
    if (!dataset.mixed_timeline.timestamps.empty()) {
        write(output, timeline.timestamps);
        write(output, timeline.coordinates);
    }
    write(output, timeline.altitudes);
}

class DatasetService {
public:
    ~DatasetService() {
        std::lock_guard<std::mutex> lock(jobs_mutex);
        for (const auto& entry : jobs) *entry.second = true;
    }

    void post(Command command, Request request) {
        if (command == ping) { reply(request.id, 0, {}); return; }
        if (command == release) {
            {
                std::lock_guard<std::mutex> lock(datasets_mutex);
                datasets.erase(request.dataset);
            }
            reply(request.id, 0, {});
            return;
        }
        if (command == cancel) {
            {
                std::lock_guard<std::mutex> lock(jobs_mutex);
                const auto job = jobs.find(request.dataset);
                if (job != jobs.end()) *job->second = true;
            }
            reply(request.id, 0, {});
            return;
        }
        if (command == fit || command == fit_export || command == ground_screen) {
            request.cancelled = std::make_shared<std::atomic_bool>(false);
            std::lock_guard<std::mutex> lock(jobs_mutex);
            jobs.emplace(request.id, request.cancelled);
        }
        auto worker_id = command;
        if (command == restore_legacy) worker_id = open_csv;
        else if (command == course_track || command == heading_track) worker_id = export_slice;
        else if (command == fit || command == fit_export) worker_id = select_trajectory;
        auto& worker = workers[worker_id];
        if (!worker) worker = std::make_unique<Worker>([this](Request current) { run(std::move(current)); });
        // The shared trajectory worker handles selection and fitting in the order requested.
        worker->post(std::move(request));
    }

private:
    void run(Request request) {
        try {
            std::istringstream input(std::move(request.bytes));
            std::ostringstream output;
            const auto result = execute(request, input, output);
            reply(request.id, result ? 1 : 0, result ? result : output.str());
        } catch (const std::exception& error) {
            reply(request.id, 1, error.what());
        }
        if (request.cancelled) {
            std::lock_guard<std::mutex> lock(jobs_mutex);
            jobs.erase(request.id);
        }
    }

    std::shared_ptr<const Dataset> dataset(Id id) {
        std::lock_guard<std::mutex> lock(datasets_mutex);
        const auto found = datasets.find(id);
        return found == datasets.end() ? nullptr : found->second;
    }

    const char* execute(const Request& request, std::istream& input, std::ostream& output) {
        const auto command = request.command;
        const auto id = request.dataset;
        if (command == open_csv || command == restore_legacy) {
            std::shared_ptr<LocationDataset> loaded;
            if (command == restore_legacy) {
                loaded = read_legacy_location_columns(input);
                if (!loaded) return "无法读取旧版位置快照。";
            } else {
                std::string main_path, photo_path, snapshot;
                if (!std::getline(input, main_path, '\0') || !std::getline(input, photo_path, '\0') ||
                    !std::getline(input, snapshot, '\0') || input.peek() != std::char_traits<char>::eof()) return "Invalid CSV source";
                loaded = read_location_snapshot(snapshot);
                if (!loaded && !main_path.empty()) {
                    loaded = load_location_dataset(main_path, photo_path);
                    if (loaded) write_location_snapshot(snapshot, *loaded);
                }
                if (!loaded) return "无法读取位置 CSV 或原生快照。";
            }
            {
                std::lock_guard<std::mutex> lock(datasets_mutex);
                datasets[id] = std::make_shared<Dataset>(Dataset{loaded, nullptr, nullptr, std::make_shared<RawTimelineCache>()});
            }
            write_display(output, *loaded);
            return nullptr;
        }
        const auto source = dataset(id);
        if (!source) return "Native dataset is closed";
        const auto& raw = source->source->footprint;
        if (command == export_slice) return write_export_slice(*source, input, output) ? nullptr : "Invalid export trajectory range";
        if (command == course_track) return write_course_track(*source, input, output) ? nullptr : "Invalid export course range";
        if (command == heading_track) return write_heading_track(raw, input, output) ? nullptr : "Invalid export heading track";
        if (command == fit || command == fit_export) return fit_dataset(request, *source, input, output);
        if (command == timeline) {
            // The timeline thread owns both the raw speed index and the derived views.
            auto& raw_metrics = source->raw_timeline->metrics;
            const auto& photos = source->source->photos.timestamps;
            if (!raw_metrics) raw_metrics = std::make_unique<TimelineMetrics>(raw, photos);
            const auto& motion = source->derived;
            if (!motion) return raw_metrics->evaluate(input, output, &source->source->timeline()) ? nullptr : "Invalid timeline query";
            if (!source->metrics) {
                source->metrics = std::make_unique<TimelineMetrics>(raw, photos, &motion->processed,
                    motion->processed_bounds, raw_metrics.get());
            }
            return source->metrics->evaluate(input, output, &motion->timeline) ? nullptr : "Invalid timeline query";
        }
        if (command == footprint) {
            std::array<double, 8> query;
            std::array<double, 1> count;
            if (!read(input, query) || !read(input, count) || !valid_count(count[0], 100'000)) return "Invalid footprint viewport";
            std::vector<footprint_ranges::Interval> excluded(static_cast<std::size_t>(count[0]));
            for (auto& range : excluded) {
                if (!read(input, range) || !std::isfinite(range[0]) || !std::isfinite(range[1]) ||
                    range[1] < range[0]) return "Invalid footprint interval";
            }
            std::array<double, 1> paths{};
            if (input.peek() != std::char_traits<char>::eof() &&
                (!read(input, paths) || (paths[0] != 0 && paths[0] != 1))) return "Invalid footprint geometry flag";
            const auto* columns = &raw;
            if (!excluded.empty()) {
                if (excluded != source->footprint_exclusions) {
                    LocationColumns filtered;
                    filtered.timestamps.reserve(raw.timestamps.size());
                    filtered.coordinates.reserve(raw.coordinates.size());
                    footprint_ranges::retained(raw.timestamps.size(), [&](std::size_t i) { return raw.timestamps[i]; },
                        excluded, [&](std::size_t first, std::size_t last) {
                            filtered.timestamps.insert(filtered.timestamps.end(), raw.timestamps.begin() + first, raw.timestamps.begin() + last);
                            filtered.coordinates.insert(filtered.coordinates.end(),
                                raw.coordinates.begin() + first * 2, raw.coordinates.begin() + last * 2);
                        });
                    source->filtered_footprint = std::move(filtered);
                    source->footprint_exclusions = std::move(excluded);
                }
                columns = &source->filtered_footprint;
            }
            return evaluate_footprint_lod(output, columns->coordinates, columns->timestamps, query, paths[0] == 1)
                ? nullptr : "Invalid footprint viewport";
        }
        if (command == ground_screen) {
            const auto& columns = source->derived ? source->derived->timeline : source->source->timeline();
            return screen_flights(request, columns, input, output);
        }
        if (command == select_trajectory) {
            std::array<double, 2> times;
            if (!read(input, times) || !std::isfinite(times[0]) || !std::isfinite(times[1]) || times[1] < 0) {
                return "Invalid trajectory selection";
            }
            write(output, trajectory_input_range(raw.timestamps, times[0], times[1]));
            return nullptr;
        }
        return "Unsupported dataset operation";
    }

    const char* screen_flights(const Request& request, const LocationColumns& columns, std::istream& input, std::ostream& output) {
        std::array<double, 5> numbers;
        std::string resume, checkpoint, cache_path, metadata_url;
        if (!read(input, numbers) || !std::getline(input, resume, '\0') || !std::getline(input, checkpoint, '\0') ||
            !std::getline(input, cache_path, '\0') || !std::getline(input, metadata_url, '\0') || input.eof() ||
            input.peek() != std::char_traits<char>::eof() || checkpoint.empty()) return "无效的飞行识别请求。";
        const auto [count, dataset_start, through, watermark, threshold] = numbers;
        if (columns.timestamps.empty() || !std::isfinite(threshold) || std::isnan(watermark)) return "无效的飞行识别范围。";
        FlightGround ground;
        std::vector<FlightGround::Day> days;
        if (!ground.begin(columns, count, dataset_start, through, resume, days)) return "识别缓存与当前轨迹不匹配，请全量重新识别。";
        size_t completed = 0;
        while (completed < days.size() && days[completed].end <= static_cast<size_t>(count)) ++completed;
        const auto progress = [&](double stamp, double end, double watermark_at) {
            std::ostringstream event;
            write(event, std::array<double, 5>{stamp, double(completed), double(days.size()), end, watermark_at});
            reply(request.id, 2, event.str());
        };
        if (*request.cancelled) return "飞行识别已取消。";
        progress(days[completed ? completed - 1 : 0].timestamp, 0., 0.);
        if (completed == days.size() && resume != checkpoint && !ground.checkpoint(columns, checkpoint))
            return "无法保存地形采样进度。";
        if (completed < days.size()) {
            constexpr std::string_view prefix = "https://api.maptiler.com/tiles/terrain-rgb-v2/tiles.json?key=";
            if (metadata_url.compare(0, prefix.size(), prefix) != 0 || metadata_url.size() > 64 * 1024)
                return "无效的地形数据源。";
            std::optional<map_resource_store::Cached> metadata;
            std::unique_ptr<map_resource_store::Store> store;
            const auto now = std::chrono::duration<double, std::milli>(std::chrono::system_clock::now().time_since_epoch()).count();
            try {
                store = std::make_unique<map_resource_store::Store>(std::filesystem::u8path(cache_path));
                metadata = store->read(metadata_url, static_cast<int64_t>(now));
            } catch (const std::exception&) {}
            const bool downloaded = !metadata;
            if (downloaded) {
                map_background_http::Client http;
                auto response = http.get(metadata_url, [&] { return request.cancelled->load(); }, {2'000'000, 30'000, false, true});
                if (!response || response->status != 200) return "无法读取地形图块索引。";
                metadata = map_resource_store::Cached{now, std::make_shared<const std::string>(std::move(response->body))};
            }
            const auto json = std::string_view(*metadata->data).substr(native_json::skip_space(*metadata->data, 0));
            const auto tiles = native_json::json_member(json, "tiles");
            const auto offset = native_json::skip_space(tiles, 1);
            if (tiles.empty() || tiles.front() != '[' || offset >= tiles.size() || tiles[offset] != '"') return "地形服务未返回图块地址。";
            const auto end = native_json::value_end(tiles, offset);
            if (end <= offset + 2) return "地形服务未返回图块地址。";
            const auto tile_url = tiles.substr(offset + 1, end - offset - 2);
            const auto maxzoom = native_json::json_member(json, "maxzoom");
            unsigned zoom = 12;
            if (!maxzoom.empty()) {
                unsigned value = 12;
                if (std::from_chars(maxzoom.data(), maxzoom.data() + maxzoom.size(), value).ec == std::errc{}) zoom = std::min(zoom, value);
            }
            if (store && downloaded) try { store->write(metadata_url, *metadata, false); } catch (const std::exception&) {}
            while (completed < days.size()) {
                const auto current = days[completed];
                if (!ground.day(columns, current.end, zoom, tile_url, store.get(), *request.cancelled)) return "无法完成地形采样。";
                if (!ground.checkpoint(columns, checkpoint)) return "无法保存地形采样进度。";
                ++completed;
                progress(current.timestamp, double(current.end), columns.timestamps[current.end - 1]);
            }
        }
        if (!ground.complete() || *request.cancelled) return "地形采样未完成或识别已取消。";
        const double replace = std::isfinite(watermark) ? watermark - 8 * 3600'000. : -std::numeric_limits<double>::infinity();
        const auto first = static_cast<size_t>(std::lower_bound(columns.timestamps.begin(), columns.timestamps.end(), replace) - columns.timestamps.begin());
        const auto& elevations = ground.samples();
        write(output, std::array<double, 1>{replace});
        return detect_dataset_flights(columns, first, elevations.data() + first, elevations.size() - first, threshold, output) &&
            !*request.cancelled ? nullptr : "飞行识别已取消或输入无效。";
    }

    const char* fit_dataset(const Request& request, const Dataset& source, std::istream& input, std::ostream& output) {
        std::array<double, 5> parameters;
        if (!read(input, parameters)) return "Invalid trajectory request";
        const auto [result_id, start, requested_end, rate, supplied] = parameters;
        std::string revision;
        if (!std::getline(input, revision, '\0') || !valid_count(supplied, 1)) return "Invalid camera orientation request";
        if (supplied == 1) {
            std::string bytes(std::istreambuf_iterator<char>(input), {});
            if (bytes.size() % 40 || bytes.size() > 160'000'000) return "Invalid camera orientation samples";
            orientation_revision = std::move(revision);
            orientation_samples = std::move(bytes);
        } else if (revision != orientation_revision) return "Camera orientation is not loaded";
        auto end = requested_end;
        if (requested_end == start && std::isfinite(start)) {
            const auto& times = source.source->footprint.timestamps;
            const auto range = trajectory_input_range(times, start, 0);
            if (range[1] > 0) end = times[static_cast<std::size_t>(range[1]) - 1] / 1000;
        }
        if (result_id < 1 || !valid_count(result_id, max_id) || !std::isfinite(start) ||
            !(end > start && end - start <= 49992) || rate < 1 || !valid_count(rate, 60)) return "无效的轨迹时间范围。";
        if (*request.cancelled) return "轨迹处理已取消。";
        std::ostringstream fit_input;
        write(fit_input, std::array<double, 5>{3, start, end, rate, 0});
        write(fit_input, orientation_samples);
        std::istringstream fit_request(fit_input.str());
        std::ostringstream fit_result;
        const auto result = fit_trajectory(fit_request, fit_result, &source.source->footprint,
            [&](std::size_t completed, std::size_t total) {
                if (*request.cancelled) return false;
                std::ostringstream event;
                write(event, std::array<double, 2>{double(completed), double(total)});
                reply(request.id, 2, event.str());
                return true;
            });
        if (result == 4 || *request.cancelled) return "轨迹处理已取消。";
        if (result != 0) return "GPS 与视频时间不重叠，或匹配样本范围过大。";
        std::istringstream fitted(fit_result.str());
        std::array<double, 8> stats;
        if (!read(fitted, stats)) return "Invalid fitted trajectory";
        const auto points = static_cast<std::size_t>(stats[1]);
        const auto context = static_cast<std::size_t>(stats[2]);
        const auto before = context / 2;
        FittedRows rows(points + context);
        std::vector<std::uint8_t> altitudes((rows.size() + 7) / 8);
        for (std::size_t row = 0; row < rows.size(); ++row) {
            std::array<double, 6> point;
            if (!read(fitted, point)) return "Invalid fitted trajectory row";
            const auto index = row < before ? points + row : row < before + points ? row - before : row;
            rows[index] = {point[0], point[1], point[2], point[3], point[5]};
            if (point[4] == 1) altitudes[index / 8] |= 1 << (index % 8);
        }
        const auto derived = derive_trajectory_rows(source.source->timeline(), rows, altitudes, points, start, end);
        if (!derived) return "无法整理拟合轨迹。";
        {
            std::lock_guard<std::mutex> lock(datasets_mutex);
            if (*request.cancelled) return "轨迹处理已取消。";
            datasets[static_cast<Id>(result_id)] = std::make_shared<Dataset>(Dataset{source.source, derived, nullptr, source.raw_timeline});
        }
        write(output, stats);
        write(output, std::array<double, 1>{end});
        if (request.command == fit) write_trajectory_columns(output, *derived);
        return nullptr;
    }

    void reply(Id id, int status, const std::string& payload) {
        std::lock_guard<std::mutex> lock(output_mutex);
        write(std::cout, std::array<double, 3>{double(id), double(status), double(payload.size())});
        write(std::cout, payload);
        std::cout.flush();
    }

    std::mutex output_mutex, datasets_mutex, jobs_mutex;
    std::unordered_map<Id, std::shared_ptr<const Dataset>> datasets;
    std::unordered_map<Id, std::shared_ptr<std::atomic_bool>> jobs;
    // Accessed only by the trajectory worker.
    std::string orientation_revision, orientation_samples;
    // Destroy and join workers before releasing the datasets they read.
    std::array<std::unique_ptr<Worker>, export_slice + 1> workers;
};
} // namespace

int serve_datasets() {
#ifdef _WIN32
    if (_setmode(_fileno(stdin), _O_BINARY) == -1 || _setmode(_fileno(stdout), _O_BINARY) == -1) return 1;
#endif
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    DatasetService service;
    std::array<double, 4> header;
    while (read(std::cin, header)) {
        const auto [request, command, dataset, size] = header;
        if (request < 1 || !valid_count(request, max_id) || !valid_count(command, restore_legacy) ||
            dataset < 1 || !valid_count(dataset, max_id) || !valid_count(size, max_frame)) return 2;
        std::string bytes(static_cast<std::size_t>(size), '\0');
        if (!read(std::cin, bytes)) return 2;
        service.post(static_cast<Command>(command), {static_cast<Id>(request), static_cast<Id>(dataset), static_cast<Command>(command), std::move(bytes), nullptr});
    }
    return std::cin.eof() && std::cin.gcount() == 0 ? 0 : 2;
}
