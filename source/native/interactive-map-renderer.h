#pragma once

#include "map-renderer.h"
#include "transit-selector.h"
#include "terrain-meter.h"
#include <array>
#include <condition_variable>
#include <map>
#include <mutex>
#include <optional>
#include <thread>

class InteractiveMapRenderer {
public:
    using Camera = NativeMapRenderer::Camera;
    using LayerVisibility = std::map<std::string, bool>;

    struct PresentedFrame {
        // Keep the session alive until the consumer releases the texture.
        std::shared_ptr<NativeMapRenderer> renderer;
        NativeMapRenderer::Frame frame;
        uint64_t revision;
    };

    InteractiveMapRenderer(uint32_t width, uint32_t height, double scale, std::string style, bool reuse_camera = false)
        : worker([this, width, height, scale, style = std::move(style), reuse_camera] {
            run(width, height, scale, style, reuse_camera);
        }) {}

    ~InteractiveMapRenderer() {
        {
            std::lock_guard lock(mutex);
            stopping = true;
        }
        changed.notify_one();
        worker.join();
    }

    uint64_t submit(Camera camera, std::optional<std::string> annotations = {}, std::optional<std::string> footprints = {},
                    std::optional<std::string> stations = {}, std::optional<bool> transit_visible = {},
                    bool select_transit = false, std::optional<LayerVisibility> basemap_visibility = {}, bool meter_terrain = false,
                    bool refresh_output = false, std::map<std::string, std::string> overlays = {}) {
        uint64_t revision;
        {
            std::lock_guard lock(mutex);
            revision = ++submitted;
            pending = Request{camera, revision};
            if (annotations) pending_annotations = std::move(annotations);
            if (footprints) pending_footprints = std::move(footprints);
            if (stations) pending_stations = std::move(stations);
            if (transit_visible) pending_transit_visible = transit_visible;
            pending_transit_selection |= select_transit;
            if (basemap_visibility) pending_basemap_visibility = std::move(basemap_visibility);
            pending_terrain_meter |= meter_terrain;
            pending_output_refresh |= refresh_output;
            for (auto& [source, features] : overlays) pending_overlays.insert_or_assign(source, std::move(features));
        }
        changed.notify_one();
        return revision;
    }

    // The display consumer holds at most one frame, releasing it after GPU use.
    std::shared_ptr<const PresentedFrame> latest() const {
        return snapshot().first;
    }

    std::pair<std::shared_ptr<const PresentedFrame>, uint64_t> snapshot() const {
        std::lock_guard lock(mutex);
        return {ready, completed};
    }

    std::exception_ptr failure() const {
        std::lock_guard lock(mutex);
        return error;
    }

private:
    struct Request { Camera camera; uint64_t revision; };

    void run(uint32_t width, uint32_t height, double scale, const std::string& style, bool reuse_camera) noexcept {
        try {
            auto renderer = std::make_shared<NativeMapRenderer>(width, height, scale, 4);
            if (style.rfind("https://", 0) == 0) renderer->load_style_url(style);
            else renderer->load_style(style);

            TransitSelector transit_selector;
            TransitSelector::Filters applied_filters;
            LayerVisibility applied_basemap_visibility;
            terrain_meter::Meter terrain_meter;
            std::optional<Camera> rendered_camera;
            const auto each_loom_layer = [](const char* source, const auto& apply) {
                for (const auto* suffix : {"-lines", "-lines-casing", "-inner-connections", "-inner-connections-casing"})
                    apply(std::string(source) + suffix);
            };
            for (;;) {
                Request request;
                std::optional<std::string> annotations;
                std::optional<std::string> footprints;
                std::optional<std::string> stations;
                std::optional<bool> transit_visible;
                bool select_transit;
                bool meter_terrain;
                bool refresh_output;
                std::optional<LayerVisibility> basemap_visibility;
                std::map<std::string, std::string> overlays;
                {
                    std::unique_lock lock(mutex);
                    changed.wait(lock, [&] { return stopping || pending.has_value(); });
                    if (stopping) return;
                    request = *pending;
                    pending.reset();
                    annotations.swap(pending_annotations);
                    footprints.swap(pending_footprints);
                    stations.swap(pending_stations);
                    transit_visible.swap(pending_transit_visible);
                    select_transit = std::exchange(pending_transit_selection, false);
                    basemap_visibility.swap(pending_basemap_visibility);
                    meter_terrain = std::exchange(pending_terrain_meter, false);
                    refresh_output = std::exchange(pending_output_refresh, false);
                    overlays.swap(pending_overlays);
                }
                if (reuse_camera && rendered_camera && !annotations && !footprints && !stations && !transit_visible &&
                    !select_transit && !basemap_visibility && !meter_terrain && !refresh_output && overlays.empty() &&
                    !NativeMapRenderer::needs_redraw(*rendered_camera, request.camera, std::hypot(width, height) / 2., scale)) {
                    std::lock_guard lock(mutex);
                    completed = request.revision;
                    continue;
                }
                if (annotations) renderer->set_features("replaymod-annotations", *annotations);
                if (footprints) renderer->set_features("replaymod-footprints", *footprints);
                if (stations) renderer->set_features("urban-transit-station-points", *stations);
                for (const auto& [source, features] : overlays) renderer->set_features(source, features);
                if (basemap_visibility) {
                    for (const auto& [layer, visible] : *basemap_visibility) {
                        const auto before = applied_basemap_visibility.find(layer);
                        if (before != applied_basemap_visibility.end() && before->second == visible) continue;
                        renderer->set_layer_property(layer, "visibility", visible ? "\"visible\"" : "\"none\"");
                        applied_basemap_visibility.insert_or_assign(layer, visible);
                    }
                    const auto elevation = basemap_visibility->find("replaymod-land-elevation");
                    if (elevation != basemap_visibility->end() && !elevation->second) {
                        meter_terrain = false;
                        terrain_meter.enable(*renderer, false);
                    }
                }
                if (transit_visible) {
                    const auto visibility = *transit_visible ? "\"visible\"" : "\"none\"";
                    for (const auto* layer : {"urban-transit-native-entrances-labels", "urban-transit-current-casing",
                        "urban-transit-current-lines", "urban-transit-stations", "urban-transit-station-labels"})
                        renderer->set_layer_property(layer, "visibility", visibility);
                    for (const auto* source : loom_transit_sources) each_loom_layer(source, [&](const auto& layer) {
                        renderer->set_layer_property(layer, "visibility", visibility);
                    });
                }
                if (meter_terrain) terrain_meter.enable(*renderer, true);
                std::optional<NativeMapRenderer::Frame> texture(renderer->render(request.camera));
                bool viewport_updated = false;
                if (select_transit && request.camera.zoom >= 6.) {
                    auto filters = transit_selector.select(*renderer, width, height, request.camera.zoom);
                    if (filters.current != applied_filters.current) {
                        for (const auto* layer : {"urban-transit-current-casing", "urban-transit-current-lines"})
                            renderer->set_layer_property(layer, "filter", filters.current);
                        viewport_updated = true;
                    }
                    for (size_t index = 0; index < loom_transit_sources.size(); ++index) {
                        if (filters.loom[index] == applied_filters.loom[index]) continue;
                        each_loom_layer(loom_transit_sources[index], [&](const auto& layer) {
                            renderer->set_layer_property(layer, "filter", filters.loom[index]);
                        });
                        viewport_updated = true;
                    }
                    if (filters.stations != applied_filters.stations) {
                        renderer->set_features("urban-transit-station-points", filters.stations);
                        viewport_updated = true;
                    }
                    applied_filters = std::move(filters);
                }
                if (meter_terrain) viewport_updated |= terrain_meter.update(*renderer, width, height);
                if (viewport_updated) {
                    texture.reset();
                    texture.emplace(renderer->render(request.camera));
                }
                auto frame = std::make_shared<PresentedFrame>(PresentedFrame{renderer, std::move(*texture), request.revision});
                rendered_camera = request.camera;
                {
                    std::lock_guard lock(mutex);
                    // Release the previous ring slot outside the submission lock.
                    ready.swap(frame);
                    completed = request.revision;
                }
            }
        } catch (...) {
            std::lock_guard lock(mutex);
            error = std::current_exception();
        }
    }

    mutable std::mutex mutex;
    std::condition_variable changed;
    bool stopping = false;
    uint64_t submitted = 0;
    uint64_t completed = 0;
    std::optional<Request> pending;
    std::optional<std::string> pending_annotations;
    std::optional<std::string> pending_footprints;
    std::optional<std::string> pending_stations;
    std::map<std::string, std::string> pending_overlays;
    std::optional<bool> pending_transit_visible;
    bool pending_transit_selection = false;
    bool pending_terrain_meter = false;
    bool pending_output_refresh = false;
    std::optional<LayerVisibility> pending_basemap_visibility;
    std::shared_ptr<PresentedFrame> ready;
    std::exception_ptr error;
    std::thread worker;
};
