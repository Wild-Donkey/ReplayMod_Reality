#include "map_resource_service.h"
#include "map_resource_store.h"
#include "binary_columns.h"

#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <deque>
#include <iostream>
#include <list>
#include <memory>
#include <mutex>
#include <regex>
#include <thread>
#include <unordered_map>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {
using Id = uint64_t;
using Clock = std::chrono::steady_clock;
constexpr size_t data_limit = 32 * 1024 * 1024;
constexpr size_t url_limit = 64 * 1024;
constexpr double ttl = 7 * 86400'000.;
constexpr std::string_view black_tile = "https://djlorenz.github.io/astronomy/image_tiles/tiles2025/black.png";
constexpr std::string_view airports_csv = "https://davidmegginson.github.io/ourairports-data/airports.csv";
constexpr std::string_view sparql_endpoint = "https://query.wikidata.org/sparql?query=";
enum Input { load, cancel, open_cache, limit_cache, airport_catalog, airport_name };
enum Reply { bytes, failure, timing };
enum Mode { persistent, catalog_mode };
enum class Provider { base, transit, atlas, atlas_samples, airport_list, airport_names };
enum Lane { basemap, transit, refresh, catalog };

double now() {
    return std::chrono::duration<double, std::milli>(std::chrono::system_clock::now().time_since_epoch()).count();
}

std::string_view address_path(std::string_view url) {
    return url.substr(0, url.find_first_of("?#"));
}

std::string airport_query(std::string_view code) {
    std::string query = "SELECT ?hans ?zh ?hant WHERE { ?airport wdt:P239 \"";
    query += code;
    query += R"SPARQL(" . OPTIONAL { ?airport rdfs:label ?hans FILTER(LANG(?hans)="zh-hans") }
          OPTIONAL { ?airport rdfs:label ?zh FILTER(LANG(?zh)="zh") }
          OPTIONAL { ?airport rdfs:label ?hant FILTER(LANG(?hant)="zh-hant") } })SPARQL";
    constexpr std::string_view hex = "0123456789ABCDEF";
    std::string url(sparql_endpoint);
    for (unsigned char c : query) {
        if (std::isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') url += static_cast<char>(c);
        else { url += '%'; url += hex[c >> 4]; url += hex[c & 15]; }
    }
    return url;
}

std::vector<std::string> csv_fields(std::string_view line) {
    std::vector<std::string> fields(1);
    bool quoted = false;
    for (size_t i = 0; i < line.size(); ++i) {
        const char c = line[i];
        if (c == '"') {
            if (quoted && i + 1 < line.size() && line[i + 1] == '"') { fields.back() += '"'; ++i; }
            else quoted = !quoted;
        } else if (c == ',' && !quoted) fields.emplace_back();
        else if (c != '\r') fields.back() += c;
    }
    return fields;
}

std::string chinese_name(std::string_view csv) {
    const auto newline = csv.find('\n');
    if (newline == csv.npos) return {};
    const auto fields = csv_fields(csv.substr(0, newline));
    csv.remove_prefix(newline + 1);
    const auto data = csv_fields(csv.substr(0, csv.find('\n')));
    for (std::string_view label : {"hans", "zh", "hant"}) {
        const auto index = static_cast<size_t>(std::find(fields.begin(), fields.end(), label) - fields.begin());
        if (index < fields.size() && index < data.size() && !data[index].empty()) return data[index];
    }
    return {};
}

bool retain_tile(const std::string& url, Provider provider) {
    static const std::regex xyz(R"(^https://(?:api\.maptiler\.com/tiles/[^/]+|loom\.cs\.uni-freiburg\.de/tiles/[^/]+/geo)/([0-7])/([0-9]{1,3})/([0-9]{1,3})(?:@2x)?\.[a-zA-Z0-9]+$)");
    if (provider == Provider::atlas) return url != black_tile;
    if (provider != Provider::base && provider != Provider::transit) return false;
    const std::string path(address_path(url));
    std::smatch match;
    return std::regex_match(path, match, xyz) && std::stoi(match[2]) < (1 << std::stoi(match[1])) &&
        std::stoi(match[3]) < (1 << std::stoi(match[1]));
}

std::optional<Provider> provider_for(const std::string& url, Mode mode) {
    if (url.find_first_of("\0\r\n", 0, 3) != url.npos) return {};
    if (mode == catalog_mode) {
        if (url == airports_csv) return Provider::airport_list;
        if (url.compare(0, sparql_endpoint.size(), sparql_endpoint) == 0) return Provider::airport_names;
        return {};
    }
    if (url.compare(0, 25, "https://api.maptiler.com/") == 0) return Provider::base;
    static const std::regex rails(
        R"(^https://loom\.cs\.uni-freiburg\.de/tiles/(?:subway-lightrail|tram|rail-commuter)/geo/([0-9]{1,2})/(0|[1-9][0-9]{0,5})/(0|[1-9][0-9]{0,5})\.mvt$)");
    static const std::regex atlas(
        R"(^https://djlorenz\.github\.io/astronomy/image_tiles/tiles2025/(?:black|tile_[0-6]_[0-9]{1,2}_[0-9]{1,2})\.png$)");
    static const std::regex samples(
        R"(^https://djlorenz\.github\.io/astronomy/binary_tiles/2025/binary_tile_([1-9][0-9]?)_([1-9][0-9]?)\.dat\.gz$)");
    std::smatch match;
    if (std::regex_match(url, match, rails)) {
        const auto zoom = std::stoi(match[1]);
        if (zoom >= 6 && zoom <= 17 && std::stoi(match[2]) < (1 << zoom) && std::stoi(match[3]) < (1 << zoom))
            return Provider::transit;
    }
    if (std::regex_match(url, atlas)) return Provider::atlas;
    if (std::regex_match(url, match, samples) && std::stoi(match[1]) <= 72 && std::stoi(match[2]) <= 28)
        return Provider::atlas_samples;
    return {};
}

using map_resource_store::Cached;

double catalog_ttl(Provider provider, const Cached& entry) {
    return provider == Provider::airport_names && entry.data->empty() ? ttl : 30 * 86400'000.;
}

struct Work {
    Id leader;
    std::string url;
    Provider provider;
    Lane lane;
    std::vector<Id> consumers;
    std::atomic<bool> cancelled{false};
    bool force_catalog = false;
    std::optional<Cached> stale_catalog;
    Clock::time_point queued;
};

class Service {
public:
    explicit Service(MapResourceTransport transport) : transport(std::move(transport)) {
        debug = std::getenv("REPLAYMOD_PERFORMANCE_DEBUG") && std::string_view(std::getenv("REPLAYMOD_PERFORMANCE_DEBUG")) == "1";
        constexpr int limits[] = {8, 4, 2, 2};
        try {
            for (size_t lane = 0; lane < queues.size(); ++lane)
                for (int i = 0; i < limits[lane]; ++i) workers.emplace_back([this, lane] { run(lane); });
        } catch (...) {
            stop();
            throw;
        }
    }

    ~Service() { stop(); }

    void configure(const std::string& filename, int64_t limit) {
        try { disk = std::make_unique<map_resource_store::Store>(std::filesystem::u8path(filename), limit); }
        catch (const std::exception&) { std::cerr << "Native map resource disk cache unavailable\n"; }
    }

    void set_limit(int64_t limit) {
        if (disk) try { disk->set_limit(limit); }
        catch (const std::exception&) { std::cerr << "Cannot trim native map resource cache\n"; }
    }

    void request_airports(Id id, bool force) { request(id, std::string(airports_csv), catalog_mode, force); }

    void request_airport_name(Id id, std::string code) {
        if (code.size() < 2 || code.size() > 6 || !std::all_of(code.begin(), code.end(), [](unsigned char c) {
            return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        })) {
            send(id, failure, "非法 ICAO");
            return;
        }
        for (auto& c : code) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
        request(id, airport_query(code), catalog_mode);
    }

    void request(Id id, std::string url, Mode mode, bool force_catalog = false) {
        const auto provider = provider_for(url, mode);
        if (!provider) {
            send(id, failure, "不支持的地图资源地址");
            return;
        }
        std::lock_guard lock(mutex);
        std::optional<Cached> stale_catalog;
        if (const auto hit = memory.find(url); hit != memory.end()) {
            recent.splice(recent.end(), recent, hit->second.position);
            const auto& cached = hit->second.cached;
            if (mode == catalog_mode && (force_catalog || now() - cached.fetched >= catalog_ttl(*provider, cached))) {
                stale_catalog = cached;
            } else {
                send_cached(id, *provider, cached);
                if (mode == persistent) schedule_refresh(id, url, *provider, cached.fetched);
                return;
            }
        }
        if (const auto existing = jobs.find(url); existing != jobs.end()) {
            existing->second->force_catalog |= force_catalog;
            existing->second->consumers.push_back(id);
            consumers.emplace(id, existing->second);
            return;
        }
        const auto lane = mode == catalog_mode ? catalog : *provider == Provider::transit ? transit : basemap;
        auto work = enqueue_job(id, std::move(url), *provider, lane);
        work->force_catalog = force_catalog;
        work->stale_catalog = std::move(stale_catalog);
        work->consumers.push_back(id);
        consumers.emplace(id, work);
        schedule(work);
    }

    void cancel_request(Id id) {
        std::lock_guard lock(mutex);
        const auto found = consumers.find(id);
        if (found == consumers.end()) return;
        auto work = found->second;
        consumers.erase(found);
        auto& listeners = work->consumers;
        listeners.erase(std::remove(listeners.begin(), listeners.end(), id), listeners.end());
        if (listeners.empty() && work->lane != refresh) {
            work->cancelled = true;
            jobs.erase(work->url);
            auto& queue = queues[work->lane];
            queue.erase(std::remove(queue.begin(), queue.end(), work), queue.end());
        }
    }

private:
    struct MemoryEntry { Cached cached; std::list<std::string>::iterator position; double retry_after = 0.; };

    void stop() {
        {
            std::lock_guard lock(mutex);
            stopping = true;
            for (auto& [url, work] : jobs) work->cancelled = true;
        }
        for (auto& worker : available) worker.notify_all();
        for (auto& worker : workers) worker.join();
        workers.clear();
    }

    void send(Id id, Reply type, std::string_view body) {
        std::lock_guard lock(output);
        binary_columns::write(std::cout, std::array<double, 3>{double(id), double(type), double(body.size())});
        std::cout.write(body.data(), body.size());
        std::cout.flush();
    }

    void send_cached(Id id, Provider provider, const Cached& cached) {
        if (provider != Provider::airport_list) {
            send(id, bytes, *cached.data);
            return;
        }
        std::lock_guard lock(output);
        binary_columns::write(std::cout, std::array<double, 4>{double(id), double(bytes), double(sizeof(double) + cached.data->size()), cached.fetched});
        std::cout.write(cached.data->data(), cached.data->size());
        std::cout.flush();
    }

    std::shared_ptr<Work> enqueue_job(Id id, std::string url, Provider provider, Lane lane) {
        auto work = std::make_shared<Work>();
        work->leader = id;
        work->url = std::move(url);
        work->provider = provider;
        work->lane = lane;
        jobs.emplace(work->url, work);
        return work;
    }

    void schedule(const std::shared_ptr<Work>& work) {
        auto& queue = queues[work->lane];
        if (queue.size() >= 256) {
            finish(work, nullptr, "地图请求繁忙，请稍后重试");
            return;
        }
        work->queued = Clock::now();
        const auto path = address_path(work->url);
        if (path.size() >= 5 && path.substr(path.size() - 5) == ".json" && work->lane != refresh)
            queue.push_front(work);
        else queue.push_back(work);
        available[work->lane].notify_one();
    }

    void schedule_refresh(Id id, const std::string& url, Provider provider, double fetched) {
        if (now() - fetched < ttl || jobs.count(url)) return;
        if (const auto hit = memory.find(url); hit != memory.end() && now() < hit->second.retry_after) return;
        schedule(enqueue_job(id, url, provider, refresh));
    }

    void remember(const std::string& url, Cached cached) {
        if (const auto found = memory.find(url); found != memory.end()) {
            memory_size -= found->second.cached.data->size();
            recent.erase(found->second.position);
            memory.erase(found);
        }
        memory_size += cached.data->size();
        memory.emplace(url, MemoryEntry{std::move(cached), recent.insert(recent.end(), url)});
        while (memory_size > 64 * 1024 * 1024 || memory.size() > 512) {
            const auto oldest = memory.find(recent.front());
            memory_size -= oldest->second.cached.data->size();
            memory.erase(oldest);
            recent.pop_front();
        }
    }

    void finish(const std::shared_ptr<Work>& work, const Cached* cached, std::string_view error = {}) {
        if (work->cancelled) return;
        if (cached) remember(work->url, *cached);
        else if (work->lane == refresh) {
            if (const auto hit = memory.find(work->url); hit != memory.end()) hit->second.retry_after = now() + 60'000.;
        }
        for (const Id id : work->consumers) {
            consumers.erase(id);
            if (cached) send_cached(id, work->provider, *cached);
            else send(id, failure, error);
        }
        jobs.erase(work->url);
    }

    std::optional<map_background_http::Response> download(const map_background_http::Client& client, const Work& work) {
        const map_background_http::Cancelled cancelled = [&] { return work.cancelled.load(); };
        const map_background_http::Options options{data_limit, 30'000, work.lane == refresh,
            work.provider == Provider::base || work.lane == catalog, work.provider == Provider::airport_names};
        const auto get = [&](const std::string& url) {
            return transport ? transport(client, url, cancelled, options) : client.get(url, cancelled, options);
        };
        auto response = get(work.url);
        if (response && response->status == 404) {
            if (work.provider == Provider::atlas && work.url != black_tile && !cancelled())
                response = get(std::string(black_tile));
            else if (work.provider == Provider::transit) {
                response->status = 200;
                response->body.clear();
            }
        }
        return response;
    }

    void run(size_t lane) {
        map_background_http::Client client;
        for (;;) {
            std::shared_ptr<Work> work;
            {
                std::unique_lock lock(mutex);
                available[lane].wait(lock, [&] { return stopping || !queues[lane].empty(); });
                if (stopping) return;
                work = std::move(queues[lane].front());
                queues[lane].pop_front();
            }
            auto stale_catalog = work->stale_catalog;
            if (disk && work->lane != refresh && !work->cancelled) {
                std::optional<Cached> hit;
                try { hit = disk->read(work->url, static_cast<int64_t>(now())); }
                catch (const std::exception&) {}
                if (hit) {
                    std::lock_guard lock(mutex);
                    if (work->cancelled) continue;
                    if (work->lane == catalog && (work->force_catalog || now() - hit->fetched >= catalog_ttl(work->provider, *hit))) {
                        if (!stale_catalog || hit->fetched > stale_catalog->fetched) stale_catalog = std::move(hit);
                    } else {
                        finish(work, &*hit);
                        if (work->lane != catalog) schedule_refresh(work->leader, work->url, work->provider, hit->fetched);
                        continue;
                    }
                }
            }
            std::optional<map_background_http::Response> response;
            const auto start = Clock::now();
            try { if (!work->cancelled) response = download(client, *work); }
            catch (const std::exception&) {}
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - work->queued).count();
            const int status = response ? response->status : 0;
            const bool ok = status >= 200 && status < 300;
            std::optional<Cached> cached;
            if (ok) {
                if (work->provider == Provider::airport_names) response->body = chinese_name(response->body);
                cached = Cached{now(), std::make_shared<const std::string>(std::move(response->body))};
            }
            {
                std::lock_guard lock(mutex);
                if (work->cancelled) continue;
                if (cached) finish(work, &*cached);
                else if (stale_catalog) finish(work, &*stale_catalog);
                else finish(work, nullptr, status ? "地图请求失败 (" + std::to_string(status) + ")" : "地图资源下载失败");
            }
            if (cached && disk) {
                const bool retained = retain_tile(work->url, work->provider);
                try { disk->write(work->url, *cached, retained); }
                catch (const std::exception&) {}
            }
            if (debug && elapsed >= 1000) {
                const auto queued = std::chrono::duration_cast<std::chrono::milliseconds>(start - work->queued).count();
                const auto path = address_path(work->url);
                const char* names[] = {"basemap", "transit", "refresh", "catalog"};
                const auto headers = response ? response->header_ms : -1;
                send(work->leader, timing, std::string(path.substr(8)) + '\t' + names[work->lane] + '\t' +
                    std::to_string(queued) + '\t' + std::to_string(elapsed) + '\t' + std::to_string(headers) + '\t' + std::to_string(status) +
                    '\t' + (ok ? "completed" : "failed"));
            }
        }
    }

    MapResourceTransport transport;
    std::unique_ptr<map_resource_store::Store> disk;
    std::mutex mutex, output;
    std::array<std::condition_variable, 4> available;
    std::array<std::deque<std::shared_ptr<Work>>, 4> queues;
    std::unordered_map<std::string, std::shared_ptr<Work>> jobs;
    std::unordered_map<Id, std::shared_ptr<Work>> consumers;
    std::unordered_map<std::string, MemoryEntry> memory;
    std::list<std::string> recent;
    size_t memory_size = 0;
    bool stopping = false;
    bool debug = false;
    std::vector<std::thread> workers;
};
}

int serve_map_resources(MapResourceTransport transport) {
#ifdef _WIN32
    if (_setmode(_fileno(stdin), _O_BINARY) < 0 || _setmode(_fileno(stdout), _O_BINARY) < 0) return 1;
#endif
    std::cin.tie(nullptr);
    Service service(std::move(transport));
    bool configured = false;
    std::array<double, 4> header;
    while (std::cin.peek() != std::char_traits<char>::eof()) {
        if (!binary_columns::read(std::cin, header)) return 2;
        const auto [id, type, argument, size] = header;
        if (!binary_columns::valid_count(id, 9'007'199'254'740'991.) || id == 0 ||
            !binary_columns::valid_count(type, airport_name) || !binary_columns::valid_count(size, url_limit)) return 2;
        std::string payload(static_cast<size_t>(size), '\0');
        if (!payload.empty() && !std::cin.read(payload.data(), payload.size())) return 2;
        if (type == open_cache) {
            if (configured || payload.empty() || payload.find('\0') != std::string::npos ||
                !binary_columns::valid_count(argument, 32768. * 1024 * 1024)) return 2;
            service.configure(payload, static_cast<int64_t>(argument));
            configured = true;
        } else if (!configured) return 2;
        else if (type == load) {
            if (argument != 0) return 2;
            service.request(static_cast<Id>(id), std::move(payload), persistent);
        }
        else if (type == cancel) service.cancel_request(static_cast<Id>(id));
        else if (type == airport_catalog) service.request_airports(static_cast<Id>(id), argument != 0);
        else if (type == airport_name) service.request_airport_name(static_cast<Id>(id), std::move(payload));
        else {
            if (!payload.empty() || !binary_columns::valid_count(argument, 32768. * 1024 * 1024)) return 2;
            service.set_limit(static_cast<int64_t>(argument));
        }
    }
    return std::cin.eof() ? 0 : 2;
}
