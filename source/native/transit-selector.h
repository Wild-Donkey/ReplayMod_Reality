#pragma once

#include "core/transit_network_geometry.h"
#include "core/transit_stations.h"
#include "core/transit_entrances.h"
#include "map-renderer.h"
#include "native-json.h"
#include <array>
#include <map>

inline constexpr std::array loom_transit_sources{"urban-transit-subway-lightrail", "urban-transit-tram", "urban-transit-rail-commuter"};

class TransitSelector {
public:
    struct Filters {
        std::array<std::string, loom_transit_sources.size()> loom;
        std::string current;
        std::string stations;
        std::string entrances;
    };

    explicit TransitSelector(std::string_view style) {
        const auto metadata = native_json::json_member(style, "metadata");
        const auto filters = native_json::json_member(metadata, "replaymod:transit-filters");
        operational = native_json::json_member(filters, "currentLines");
        subway_station = native_json::json_member(filters, "currentStations");
        matching_colors = native_json::json_member(filters, "loomLines");
        entrance_filter = native_json::json_member(filters, "entrances");
        entrance_base = transit_feature::string_value(native_json::json_member(filters, "entranceBase"));
        const std::string zoom(native_json::json_member(filters, "entranceZoom"));
        char* end;
        const auto threshold = std::strtod(zoom.c_str(), &end);
        if (!zoom.empty() && end == zoom.c_str() + zoom.size()) entrance_zoom = threshold;
    }

    Filters select(NativeMapRenderer& renderer, double width, double height, double zoom) {
        Filters filters;
        if (operational.empty() || subway_station.empty() || matching_colors.empty()) return filters;
        const auto current = zoom >= 10.
            ? renderer.source_features("urban-transit-current", "subway", operational) : std::vector<NativeMapRenderer::SourceFeature>{};
        for (const auto& feature : current) {
            const auto properties = native_json::json_member(feature.geojson, "properties");
            auto key = native_json::json_member(properties, "network");
            if (key.empty() || key == "null") key = native_json::json_member(properties, "operator");
            if (key.empty() || key == "null") key = "\"unnamed\"";
            if (key.front() != '"') continue;
            auto& points = current_boundaries[std::string(key)];
            transit_feature::append_coordinates(native_json::json_member(native_json::json_member(feature.geojson, "geometry"), "coordinates"), points);
        }
        const auto current_keys = visible_keys(renderer, current_boundaries, width, height, zoom >= 10.);
        filters.current = std::string(R"(["all",)") + operational +
            R"(,["in",["coalesce",["get","network"],["get","operator"],"unnamed"],["literal",[)"
            + current_keys + "]]]]";
        const bool prefer_current = !current.empty();
        std::array<std::string, loom_transit_sources.size()> loom_keys;
        for (size_t i = 0; i < filters.loom.size(); ++i) {
            if (i || !prefer_current) {
                for (const auto& feature : renderer.source_features(loom_transit_sources[i], "lines", matching_colors)) {
                    auto component = native_json::json_member(native_json::json_member(feature.geojson, "properties"), "component");
                    if (component.empty()) continue;
                    std::string key(component);
                    if (key.front() != '"') {
                        if (key.find_first_not_of("0123456789-") != std::string::npos) continue;
                        key = '"' + key + '"';
                    }
                    auto& points = boundaries[i][key];
                    transit_feature::append_coordinates(native_json::json_member(native_json::json_member(feature.geojson, "geometry"), "coordinates"), points);
                }
            }
            loom_keys[i] = visible_keys(renderer, boundaries[i], width, height, i || !prefer_current);
            filters.loom[i] = "[\"all\"," + matching_colors + R"(,["in",["to-string",["get","component"]],["literal",[)"
                + loom_keys[i] + "]]]]";
        }
        filters.stations = station_points(renderer, filters.current, loom_keys, prefer_current, !current_keys.empty(), zoom);
        if (!entrance_filter.empty()) filters.entrances = entrance_points(renderer, zoom);
        return filters;
    }

private:
    std::string operational, subway_station, matching_colors, entrance_filter, entrance_base;
    double entrance_zoom = std::numeric_limits<double>::infinity();
    using Coordinates = std::vector<mln_lat_lng>;
    using Boundaries = std::map<std::string, Coordinates>;
    std::array<Boundaries, loom_transit_sources.size()> boundaries;
    Boundaries current_boundaries;

    static std::string visible_keys(NativeMapRenderer& renderer, Boundaries& groups, double width, double height, bool enabled) {
        if (!enabled) return {};
        std::string selected;
        for (auto& [key, points] : groups) {
            Coordinates boundary;
            transit_network::hull(points.data(), points.size(), boundary,
                [](const auto& p) { return p.longitude; }, [](const auto& p) { return p.latitude; });
            points = std::move(boundary);
            const auto projected = renderer.project(points);
            if (!transit_network::fills_viewport(projected.data(), projected.size(), width, height)) continue;
            if (!selected.empty()) selected += ',';
            selected += key;
        }
        return selected;
    }

    std::string entrance_points(NativeMapRenderer& renderer, double zoom) {
        transit_entrances::Entrances entrances;
        if (zoom >= entrance_zoom) {
            for (const auto& feature : renderer.source_features("urban-transit-current", "poi_station", entrance_filter))
                entrances.add(feature.geojson, true);
            if (!entrance_base.empty())
                for (const auto& feature : renderer.source_features(entrance_base, "poi", entrance_filter))
                    entrances.add(feature.geojson, false);
        }
        return entrances.geojson();
    }

    std::string station_points(NativeMapRenderer& renderer, const std::string& current_filter,
        const std::array<std::string, loom_transit_sources.size()>& loom_keys, bool prefer_current, bool show_current, double zoom) {
        transit_stations::Stations stations;
        if (zoom < 11.) return stations.geojson();

        const auto add_routes = [&](const char* source, const char* layer, const std::string& filter, bool current) {
            for (const auto& feature : renderer.source_features(source, layer, filter))
                stations.add_route(source, layer, feature.geojson, current);
        };
        if (show_current) {
            constexpr auto source = "urban-transit-current";
            add_routes(source, "subway_label", current_filter, true);
            for (const auto& feature : renderer.source_features(source, "poi_station", subway_station))
                stations.add_station(source, feature.geojson, true);
        }

        for (size_t index = 0; index < loom_keys.size(); ++index) {
            const bool current_fallback = index == 0 && prefer_current;
            if (current_fallback ? !show_current : loom_keys[index].empty()) continue;
            const auto* source = loom_transit_sources[index];
            const auto component = current_fallback ? std::string{} :
                R"(["in",["to-string",["get","component"]],["literal",[)" + loom_keys[index] + "]]]";
            const auto filter = component.empty() ? matching_colors : "[\"all\"," + matching_colors + ',' + component + ']';
            add_routes(source, "lines", filter, false);
            add_routes(source, "inner-connections", filter, false);
            for (const auto& feature : renderer.source_features(source, "stations", component))
                stations.add_station(source, feature.geojson, false);
        }
        return stations.geojson();
    }
};
