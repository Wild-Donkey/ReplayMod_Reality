#pragma once

#include "core/geography.h"
#include "map-tile-retention.h"

#include <maplibre_native_c.h>
#include <array>
#include <chrono>
#include <algorithm>
#include <cmath>
#include <future>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

class NativeMapRenderer {
public:
    struct SourceFeature {
        std::string geojson;
        std::string source_layer;
    };

    struct Camera { double longitude; double latitude; double zoom; double bearing; double pitch; };

    static bool needs_redraw(const Camera& previous, const Camera& next, double radius, double pixel_scale) {
        constexpr double radians = .017453292519943295;
        const double pixels_per_degree = (512. / 360.) * std::exp2(next.zoom);
        const double dx = std::remainder(next.longitude - previous.longitude, 360.) * pixels_per_degree;
        const double dy = (geography::mercator_northing(next.latitude) - geography::mercator_northing(previous.latitude)) / radians * pixels_per_degree;
        const double scale = std::exp2(next.zoom - previous.zoom);
        const double angle = std::abs(std::remainder(next.bearing - previous.bearing, 360.)) * radians;
        const double drift = std::hypot(dx, dy) + radius * (std::abs(scale - 1) + 2 * std::sin(angle / 2));
        return previous.pitch != next.pitch || !std::isfinite(drift) || drift * pixel_scale > .75;
    }

    class Frame {
    public:
        Frame(const Frame&) = delete;
        Frame& operator=(const Frame&) = delete;
        Frame(Frame&& other) noexcept : frame(std::exchange(other.frame, MLN_HANDLE_NULL)), texture(other.texture) {}
        ~Frame() {
            if (frame != MLN_HANDLE_NULL) {
                const mln_gpu_sync complete{sizeof(mln_gpu_sync), MLN_GPU_SYNC_CPU_COMPLETE, 0, 0};
                mln_acquired_frame_release(frame, &complete, nullptr);
            }
        }
        // Finish GPU reads before returning this frame to the renderer's texture ring.
#ifdef __APPLE__
        void* surface() const { return texture; }
#else
        const mln_dxgi_shared_texture_frame& dxgi() const { return texture; }
#endif
        mln_gpu_sync producer_sync() const {
            mln_gpu_sync sync{sizeof(sync)};
            mln_diagnostic diagnostic{sizeof(diagnostic)};
            const auto status = mln_acquired_frame_get_producer_sync(frame, &sync, &diagnostic);
            NativeMapRenderer::check(status, "Get native map texture synchronization", diagnostic.message);
            return sync;
        }

    private:
        friend class NativeMapRenderer;
        explicit Frame(mln_acquired_frame acquired) : frame(acquired) {}
        mln_acquired_frame frame;
#ifdef __APPLE__
        void* texture = nullptr;
#else
        mln_dxgi_shared_texture_frame texture{sizeof(mln_dxgi_shared_texture_frame)};
#endif
    };

    NativeMapRenderer(uint32_t width, uint32_t height, double scale = 1, uint32_t textures = 2,
                      mln_map_mode mode = MLN_MAP_MODE_STATIC) {
        try {
            mln_diagnostic diagnostic{sizeof(mln_diagnostic)};
#ifdef _WIN32
            const auto* configured_cache = _wgetenv(L"REPLAYMOD_NATIVE_MAP_CACHE");
#else
            const auto* configured_cache = std::getenv("REPLAYMOD_NATIVE_MAP_CACHE");
#endif
            mln_runtime_options runtime_options{sizeof(mln_runtime_options)};
            std::string cache;
            if (configured_cache && *configured_cache) {
                const std::filesystem::path path(configured_cache);
                std::error_code error;
                if (path.has_parent_path()) std::filesystem::create_directories(path.parent_path(), error);
                if (!error) cache = path.u8string();
                else std::cerr << "Native map cache directory is unavailable; using memory\n";
            }
            runtime_options.cache_path = {cache.data(), cache.size()};
            if (!cache.empty() && mln_runtime_create(&runtime_options, &runtime, &diagnostic) != MLN_STATUS_OK) {
                std::cerr << "Native map cache could not be opened; using memory\n";
            }
            if (runtime == MLN_HANDLE_NULL) {
                check(mln_runtime_create(nullptr, &runtime, &diagnostic), "Create map runtime", diagnostic.message);
            } else if (!cache.empty()) {
                try {
                    configure_tile_retention(std::filesystem::u8path(cache));
                    cache_file = std::filesystem::u8path(cache);
                } catch (const std::exception& error) {
                    std::cerr << "Native map tile retention unavailable: " << error.what() << '\n';
                }
            }
            mln_map_options options{sizeof(mln_map_options)};
            options.fields = MLN_MAP_OPTION_SYSTEM_FONTS_ENABLED;
            options.system_fonts_enabled = true;
            options.initial_extent = {width, height, scale};
            options.map_mode = mode;
            wait("Create native map", [&](auto completion, auto error) {
                return mln_runtime_create_map(runtime, &options, &map, completion, error);
            });
            mln_render_target target{sizeof(mln_render_target)};
            target.kind = MLN_RENDER_TARGET_KIND_EXPORTED_RING;
            target.data.exported_ring.logical_size = {width, height};
            target.data.exported_ring.texture_count = textures;
#ifdef __APPLE__
            target.data.exported_ring.export_kinds = MLN_GPU_EXPORT_KIND_FLAG_IO_SURFACE;
#else
            target.data.exported_ring.export_kinds = MLN_GPU_EXPORT_KIND_FLAG_DXGI_SHARED_HANDLE;
#endif
            mln_render_session_attach_options attach{sizeof(mln_render_session_attach_options)};
            attach.driver = MLN_RENDER_DRIVER_CORE_WORKER;
            wait("Attach native map texture target", [&](auto completion, auto error) {
                return mln_map_attach(map, &target, MLN_HANDLE_NULL, &attach, &session, completion, error);
            });
        } catch (...) {
            dispose();
            throw;
        }
    }

    NativeMapRenderer(const NativeMapRenderer&) = delete;
    NativeMapRenderer& operator=(const NativeMapRenderer&) = delete;
    ~NativeMapRenderer() { dispose(); }

    void load_style(const std::string& json) {
        wait("Load native map style", [&](auto completion, auto error) {
            return mln_map_set_style_json(map, {json.data(), json.size()}, completion, error);
        });
    }

    void load_style_url(const std::string& url) {
        wait("Load native map style URL", [&](auto completion, auto error) {
            return mln_map_set_style_url(map, {url.data(), url.size()}, completion, error);
        });
    }

    void set_tile_prefetch(uint32_t zoom_delta) {
        mln_map_tile_options options{sizeof(mln_map_tile_options)};
        options.fields = MLN_MAP_TILE_OPTION_PREFETCH_ZOOM_DELTA;
        options.prefetch_zoom_delta = zoom_delta;
        wait("Configure native map tile prefetch", [&](auto completion, auto error) {
            return mln_map_set_tile_options(map, &options, completion, error);
        });
    }

    const std::filesystem::path& cache_path() const { return cache_file; }

    std::optional<std::array<mln_lat_lng, 4>> viewport_corners(uint32_t width, uint32_t height) {
        const std::array<mln_screen_point, 4> points{{{0., 0.}, {double(width), 0.},
            {double(width), double(height)}, {0., double(height)}}};
        std::array<mln_lat_lng, 4> coordinates{};
        Projection projection;
        if (mln_map_projection_create(map, nullptr, &projection.handle, nullptr) != MLN_STATUS_OK ||
            mln_map_projection_lat_lngs_for_pixels(projection.handle, points.data(), points.size(), coordinates.data(), nullptr) != MLN_STATUS_OK)
            return {};
        return coordinates;
    }

    void set_features(const std::string& source, const std::string& json) {
        wait("Update native map features", [&](auto completion, auto error) {
            return mln_map_set_geo_json_source_data(map, {source.data(), source.size()}, {json.data(), json.size()}, completion, error);
        });
    }

    void set_layer_property(std::string_view layer, std::string_view property, std::string_view json) {
        wait("Update native map layer", [&](auto completion, auto error) {
            return mln_map_set_style_layer_property(map, {layer.data(), layer.size()}, {property.data(), property.size()},
                {json.data(), json.size()}, completion, error);
        });
    }

    std::vector<SourceFeature> source_features(std::string_view source, std::string_view layer = {},
                                               std::string_view filter = {}) {
        const mln_buffer_view layer_id{layer.data(), layer.size()};
        mln_source_feature_query_options options{sizeof(options)};
        if (!layer.empty()) {
            options.fields = MLN_SOURCE_FEATURE_QUERY_OPTION_SOURCE_LAYER_IDS;
            options.source_layer_ids = &layer_id;
            options.source_layer_id_count = 1;
        }
        options.filter = {filter.data(), filter.size()};
        return await_result<std::vector<SourceFeature>>("Query native map source", [&](auto completion, auto error) {
            return mln_render_session_query_source_features(session, {source.data(), source.size()}, &options, completion, error);
        }, [](const mln_completion_result& response) {
            const auto copy = [](mln_buffer_view bytes) {
                return bytes.size ? std::string(static_cast<const char*>(bytes.data), bytes.size) : std::string{};
            };
            std::vector<SourceFeature> features;
            features.reserve(response.value_count);
            for (size_t i = 0; i < response.value_count; ++i) {
                const auto* feature = MLN_STRIDED_AT(mln_source_feature, response.value, response.value_size, i);
                features.push_back({copy(feature->feature), copy(feature->source_layer_id)});
            }
            return features;
        });
    }

    std::vector<mln_screen_point> project(const std::vector<mln_lat_lng>& coordinates) {
        if (coordinates.empty()) return {};
        Projection projection;
        mln_diagnostic diagnostic{sizeof(mln_diagnostic)};
        check(mln_map_projection_create(map, nullptr, &projection.handle, &diagnostic), "Create native map projection", diagnostic.message);
        std::vector<mln_screen_point> pixels(coordinates.size());
        check(mln_map_projection_pixels_for_lat_lngs(projection.handle, coordinates.data(), coordinates.size(), pixels.data(), &diagnostic),
            "Project native map points", diagnostic.message);
        return pixels;
    }

    std::vector<double> terrain_heights(const std::vector<mln_screen_point>& pixels) {
        if (pixels.empty()) return {};
        Projection projection;
        mln_diagnostic diagnostic{sizeof(mln_diagnostic)};
        check(mln_map_projection_create(map, nullptr, &projection.handle, &diagnostic),
            "Create native terrain projection", diagnostic.message);
        std::vector<mln_lat_lng> coordinates(pixels.size());
        if (mln_map_projection_lat_lngs_for_pixels(projection.handle, pixels.data(), pixels.size(), coordinates.data(), &diagnostic)
            != MLN_STATUS_OK) return {};
        std::vector<double> heights;
        heights.reserve(pixels.size());
        for (const auto point : coordinates) {
            mln_map_projection_terrain_elevation_result result{sizeof(result)};
            if (mln_map_projection_get_terrain_elevation(projection.handle, point, &result, &diagnostic) == MLN_STATUS_OK
                && result.has_elevation && std::isfinite(result.elevation_meters))
                heights.push_back(result.elevation_meters);
        }
        return heights;
    }

    void set_style_property(std::string_view property, std::string_view json) {
        wait("Update native map style property", [&](auto completion, auto error) {
            return mln_map_set_style_root_property(map, {property.data(), property.size()}, {json.data(), json.size()},
                completion, error);
        });
    }

    void set_camera(const Camera& camera) {
        mln_camera_update update{sizeof(mln_camera_update)};
        update.camera.size = sizeof(mln_camera_options);
        update.camera.fields = MLN_CAMERA_OPTION_CENTER | MLN_CAMERA_OPTION_ZOOM |
                               MLN_CAMERA_OPTION_BEARING | MLN_CAMERA_OPTION_PITCH;
        update.camera.center = {camera.latitude, camera.longitude};
        update.camera.zoom = camera.zoom;
        update.camera.bearing = camera.bearing;
        update.camera.pitch = camera.pitch;
        wait("Set native map camera", [&](auto completion, auto error) {
            return mln_map_update_camera(map, &update, completion, error);
        });
    }

    Frame render(const Camera& camera) {
        set_camera(camera);
        wait("Render native map frame", [&](auto completion, auto error) {
            return mln_map_request_still_image(map, completion, error);
        });
        auto frame = acquire_frame();
        if (!frame) throw std::runtime_error("Native map did not return a frame");
        return std::move(*frame);
    }

    struct LiveFrame {
        Frame texture;
        Camera camera;
        mln_frame_projection projection;
        bool full;
    };

    std::optional<LiveFrame> render_available(bool force) {
        mln_diagnostic diagnostic{sizeof(mln_diagnostic)};
        const mln_frame_demand demand{sizeof(demand), force ? MLN_FRAME_DEMAND_FORCE : 0U, 1};
        check(mln_render_session_demand_frame(session, &demand, &diagnostic),
            "Demand interactive map frame", diagnostic.message);
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
        do {
            mln_render_frame_batch batch = MLN_HANDLE_NULL;
            mln_render_frame_batch_view view{sizeof(view)};
            check(mln_render_session_drain_frame_results(session, &batch, &view, &diagnostic),
                "Read interactive map frame result", diagnostic.message);
            if (batch != MLN_HANDLE_NULL) {
                const auto result = view.results[0];
                mln_render_frame_batch_release(batch);
                if (result.disposition == MLN_RENDER_RESULT_FAILED) throw std::runtime_error("Interactive map rendering failed");
                if (result.disposition != MLN_RENDER_RESULT_RENDERED) return {};
                auto texture = acquire_frame();
                if (!texture) return {};
                const auto& camera = result.view.camera;
                return LiveFrame{std::move(*texture), {camera.center.longitude, camera.center.latitude,
                    camera.zoom, camera.bearing, camera.pitch}, result.frame_projection, result.mode == MLN_RENDER_MODE_FULL};
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        } while (std::chrono::steady_clock::now() < deadline);
        throw std::runtime_error("Interactive map frame demand timed out");
    }

private:
    void configure_tile_retention(const std::filesystem::path& cache) {
        const auto name = map_tile_retention::region_name;
        auto region = await_result<std::optional<int64_t>>("List native map cache regions", [&](auto completion, auto diagnostic) {
            return mln_runtime_list_offline_regions(runtime, completion, diagnostic);
        }, [name](const mln_completion_result& result) -> std::optional<int64_t> {
            for (size_t i = 0; i < result.value_count; ++i) {
                const auto* entry = MLN_STRIDED_AT(mln_offline_region_info, result.value, result.value_size, i);
                if (entry->metadata_size == name.size() &&
                    std::string_view(reinterpret_cast<const char*>(entry->metadata), name.size()) == name) return entry->id;
            }
            return {};
        });
        if (!region) {
            constexpr std::string_view style = "asset://replaymod-global-cache.json";
            mln_offline_region_definition definition{sizeof(mln_offline_region_definition)};
            definition.type = MLN_OFFLINE_REGION_DEFINITION_TILE_PYRAMID;
            definition.data.tile_pyramid = {{style.data(), style.size()}, {{-85.05112878, -180.}, {85.05112878, 180.}},
                0., 7., 1., false};
            region = await_result<int64_t>("Create inactive native map cache region", [&](auto completion, auto diagnostic) {
                return mln_runtime_create_offline_region(runtime, &definition,
                    reinterpret_cast<const uint8_t*>(name.data()), name.size(), completion, diagnostic);
            }, [](const mln_completion_result& result) {
                return static_cast<const mln_offline_region_info*>(result.value)->id;
            });
        }
        map_tile_retention::install(cache, *region);
    }

    std::optional<Frame> acquire_frame() {
        mln_diagnostic diagnostic{sizeof(mln_diagnostic)};
        mln_acquired_frame acquired = MLN_HANDLE_NULL;
        check(mln_render_session_acquire_frame(session, &acquired, &diagnostic), "Acquire map frame", diagnostic.message);
        if (acquired == MLN_HANDLE_NULL) return {};
        Frame frame(acquired);
#ifdef __APPLE__
        mln_io_surface_frame texture{sizeof(texture)};
        check(mln_acquired_frame_get_io_surface(acquired, &texture, &diagnostic), "Get map IOSurface", diagnostic.message);
        frame.texture = texture.surface;
#else
        check(mln_acquired_frame_get_dxgi_shared_texture(acquired, &frame.texture, &diagnostic), "Get map DXGI texture", diagnostic.message);
#endif
        return frame;
    }

    struct Projection {
        mln_map_projection handle = MLN_HANDLE_NULL;
        ~Projection() { if (handle != MLN_HANDLE_NULL) mln_map_projection_release(handle); }
    };
    static void check(mln_status status, const char* operation, const std::string& diagnostic) {
        if (status != MLN_STATUS_OK) {
            throw std::runtime_error(std::string(operation) + " (" + std::to_string(status) + "): " + diagnostic);
        }
    }

    template<class Command>
    static void wait(const char* operation, Command command) {
        await_result<bool>(operation, command, [](const auto&) { return true; });
    }

    template<class Value, class Command, class Decode>
    static Value await_result(const char* operation, Command command, Decode decode) {
        struct State {
            std::promise<Value> result;
            const char* operation;
            Decode decode;
        };
        auto state = std::unique_ptr<State>(new State{{}, operation, std::move(decode)});
        auto future = state->result.get_future();
        mln_completion completion{sizeof(mln_completion)};
        completion.user_data = state.get();
        completion.callback = [](void* data, const mln_completion_result* response) noexcept {
            auto& state = *static_cast<State*>(data);
            try {
                const auto message = response->diagnostic;
                check(response->status, state.operation,
                    message.size ? std::string(static_cast<const char*>(message.data), message.size) : "");
                state.result.set_value(state.decode(*response));
            } catch (...) { state.result.set_exception(std::current_exception()); }
        };
        completion.release_user_data = [](void* data) { delete static_cast<State*>(data); };
        mln_diagnostic diagnostic{sizeof(mln_diagnostic)};
        check(command(&completion, &diagnostic), operation, diagnostic.message);
        state.release();
        if (future.wait_for(std::chrono::seconds(30)) != std::future_status::ready) {
            throw std::runtime_error(std::string(operation) + " timed out");
        }
        return future.get();
    }

    void dispose() noexcept {
        if (session != MLN_HANDLE_NULL) mln_render_session_dispose(session, nullptr);
        if (map != MLN_HANDLE_NULL) mln_map_dispose(map, nullptr);
        if (runtime != MLN_HANDLE_NULL) mln_runtime_dispose(runtime, nullptr);
    }

    mln_runtime runtime = MLN_HANDLE_NULL;
    mln_map map = MLN_HANDLE_NULL;
    mln_render_session session = MLN_HANDLE_NULL;
    std::filesystem::path cache_file;
};
