#pragma once

#include "map-renderer.h"
#include "native-json.h"
#include <array>
#include <cctype>
#include <cstdlib>
#include <iomanip>
#include <limits>
#include <map>
#include <sstream>

inline constexpr std::array loom_transit_sources{"urban-transit-subway-lightrail", "urban-transit-tram", "urban-transit-rail-commuter"};

class TransitSelector {
public:
    struct Filters {
        std::array<std::string, loom_transit_sources.size()> loom;
        std::string current;
        std::string stations;
    };

    Filters select(NativeMapRenderer& renderer, double width, double height, double zoom) {
        constexpr auto matching_colors = R"(["==",["get","color"],["get","line-color"]])";
        constexpr auto operational = R"(["all",["!=",["get","construction"],true],["!=",["get","construction"],"true"],["!",["has","service"]],["==",["get","main"],true]])";
        Filters filters;
        const auto current = zoom >= 10.
            ? renderer.source_features("urban-transit-current", "subway", operational) : std::vector<NativeMapRenderer::SourceFeature>{};
        for (const auto& feature : current) {
            const auto properties = native_json::json_member(feature.geojson, "properties");
            auto key = native_json::json_member(properties, "network");
            if (key.empty() || key == "null") key = native_json::json_member(properties, "operator");
            if (key.empty() || key == "null") key = "\"unnamed\"";
            if (key.front() != '"') continue;
            auto& points = current_boundaries[std::string(key)];
            append_coordinates(native_json::json_member(native_json::json_member(feature.geojson, "geometry"), "coordinates"), points);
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
                    append_coordinates(native_json::json_member(native_json::json_member(feature.geojson, "geometry"), "coordinates"), points);
                }
            }
            loom_keys[i] = visible_keys(renderer, boundaries[i], width, height, i || !prefer_current);
            filters.loom[i] = R"(["all",["==",["get","color"],["get","line-color"]],["in",["to-string",["get","component"]],["literal",[)"
                + loom_keys[i] + "]]]]";
        }
        filters.stations = station_points(renderer, filters.current, loom_keys, prefer_current, !current_keys.empty(), zoom);
        return filters;
    }

private:
    using Coordinates = std::vector<mln_lat_lng>;
    using Boundaries = std::map<std::string, Coordinates>;
    std::array<Boundaries, loom_transit_sources.size()> boundaries;
    Boundaries current_boundaries;

    static std::string visible_keys(NativeMapRenderer& renderer, Boundaries& groups, double width, double height, bool enabled) {
        if (!enabled) return {};
        std::string selected;
        for (auto& [key, points] : groups) {
            points = hull(std::move(points));
            if (!fills_viewport(renderer.project(points), width, height)) continue;
            if (!selected.empty()) selected += ',';
            selected += key;
        }
        return selected;
    }

    static void append_coordinates(std::string_view json, Coordinates& points) {
        // Copy once so strtod can safely read to the end of the coordinate value.
        const std::string coordinates(json);
        for (const char* at = coordinates.c_str(); *at; ++at) {
            if (*at != '[') continue;
            char* end;
            const auto longitude = std::strtod(at + 1, &end);
            if (end == at + 1) continue;
            while (std::isspace(static_cast<unsigned char>(*end))) ++end;
            if (*end != ',') continue;
            const char* second = end + 1;
            const auto latitude = std::strtod(second, &end);
            if (end != second && std::isfinite(longitude) && std::isfinite(latitude)) points.push_back({latitude, longitude});
            at = end - 1;
        }
    }

    static std::vector<std::string_view> elements(std::string_view json) {
        std::vector<std::string_view> result;
        if (json.empty() || json.front() != '[') return result;
        for (size_t at = native_json::skip_space(json, 1); at < json.size() && json[at] != ']';) {
            const size_t end = native_json::value_end(json, at);
            result.push_back(json.substr(at, end - at));
            at = native_json::skip_space(json, end);
            if (at == json.size() || json[at] != ',') break;
            at = native_json::skip_space(json, at + 1);
        }
        return result;
    }

    static std::vector<Coordinates> geometry_parts(std::string_view feature, bool polygons) {
        const auto geometry = native_json::json_member(feature, "geometry");
        const auto coordinates = native_json::json_member(geometry, "coordinates");
        const auto type = native_json::json_member(geometry, "type");
        if (coordinates.empty()) return {};
        const bool multi = type == "\"MultiPolygon\"" || type == "\"MultiLineString\"";
        std::vector<Coordinates> parts;
        for (const auto part : multi ? elements(coordinates) : std::vector<std::string_view>{coordinates}) {
            auto& points = parts.emplace_back();
            if (polygons) {
                const auto rings = elements(part);
                if (!rings.empty()) append_coordinates(rings.front(), points);
            } else if (type == "\"Point\"") {
                append_coordinates(coordinates.substr(0), points);
            } else append_coordinates(part, points);
            if (points.empty()) parts.pop_back();
        }
        return parts;
    }

    static std::string_view quoted(std::string_view value) {
        if (value.size() < 2 || value.front() != '"') return {};
        value.remove_prefix(1);
        value.remove_suffix(1);
        while (!value.empty() && std::isspace(static_cast<unsigned char>(value.front()))) value.remove_prefix(1);
        while (!value.empty() && std::isspace(static_cast<unsigned char>(value.back()))) value.remove_suffix(1);
        return value;
    }

    struct Station {
        std::string name, identity;
        Coordinates centers;
        std::map<std::string, std::string> routes;
        std::string color;
    };
    struct Route {
        std::string id, color;
        std::vector<Coordinates> paths;
        std::array<double, 4> bounds;
        bool connections;
    };
    static void include(std::array<double, 4>& box, mln_lat_lng p) {
        box[0] = std::min(box[0], p.longitude);
        box[1] = std::min(box[1], p.latitude);
        box[2] = std::max(box[2], p.longitude);
        box[3] = std::max(box[3], p.latitude);
    }

    static double cross(mln_lat_lng a, mln_lat_lng b, mln_lat_lng c) {
        return (b.longitude - a.longitude) * (c.latitude - a.latitude) -
            (b.latitude - a.latitude) * (c.longitude - a.longitude);
    }

    static bool inside(mln_lat_lng p, const Coordinates& ring) {
        const auto within = [](double a, double b, double x) {
            return x >= std::min(a, b) - 1e-10 && x <= std::max(a, b) + 1e-10;
        };
        bool result = false;
        for (size_t i = 0, previous = ring.size() - 1; i < ring.size(); previous = i++) {
            const auto a = ring[previous], b = ring[i];
            if (std::abs(cross(a, b, p)) < 1e-12 && within(a.longitude, b.longitude, p.longitude) &&
                within(a.latitude, b.latitude, p.latitude)) return true;
            if ((a.latitude > p.latitude) != (b.latitude > p.latitude) &&
                p.longitude < (b.longitude - a.longitude) * (p.latitude - a.latitude) / (b.latitude - a.latitude) + a.longitude)
                result = !result;
        }
        return result;
    }

    static bool serves(const Route& route, const Coordinates& ring) {
        for (const auto& path : route.paths) {
            if (inside(path.front(), ring) || inside(path.back(), ring)) return true;
            if (!route.connections) continue;
            for (size_t i = 1; i < path.size(); ++i) {
                if (inside(path[i], ring)) return true;
                const auto a = path[i-1], b = path[i];
                for (size_t j = 1; j < ring.size(); ++j) {
                    const auto c = ring[j-1], d = ring[j];
                    if (cross(a,b,c) * cross(a,b,d) < 0 && cross(c,d,a) * cross(c,d,b) < 0) return true;
                }
            }
        }
        return false;
    }

    static double distance(mln_lat_lng p, mln_lat_lng a, mln_lat_lng b) {
        const double scale = 111320. * std::cos(p.latitude * .017453292519943295);
        const double x = (a.longitude - p.longitude) * scale, y = (a.latitude - p.latitude) * 111320.;
        const double dx = (b.longitude - a.longitude) * scale, dy = (b.latitude - a.latitude) * 111320.;
        const double span = dx*dx + dy*dy;
        const double t = span > 0 ? std::clamp(-(x*dx + y*dy) / span, 0., 1.) : 0.;
        return std::hypot(x + dx*t, y + dy*t);
    }

    static void add_route(Station& station, const Route& route) {
        if (station.routes.empty()) station.color = route.color;
        station.routes.insert_or_assign(route.id, route.color);
    }

    static std::string station_points(NativeMapRenderer& renderer, const std::string& current_filter,
        const std::array<std::string, loom_transit_sources.size()>& loom_keys, bool prefer_current, bool show_current, double zoom) {
        std::vector<Station> sites, current_sites;
        constexpr auto subway_station = R"(["all",["==",["get","subclass"],"subway"],["!=",["get","construction"],true],["!=",["get","construction"],"true"],["!=",["get","construction"],1],["!",["has","service"]]])";
        const auto routes_for = [&](std::string_view source, std::string_view layer, const std::string& filter, bool current) {
            std::vector<Route> routes;
            for (const auto& feature : renderer.source_features(source, layer, filter)) {
                const auto properties = native_json::json_member(feature.geojson, "properties");
                auto color = quoted(native_json::json_member(properties, current ? "colour" : "line-color"));
                if (current && !color.empty() && color.front() == '#') color.remove_prefix(1);
                if ((color.size() != 6 && (current || color.size() != 3)) || color.find_first_not_of("0123456789abcdefABCDEF") != std::string_view::npos)
                    continue;
                auto id = native_json::json_member(properties, current ? "ref" : "line");
                if (id.empty() || id == "null") id = native_json::json_member(properties, "class");
                auto paths = geometry_parts(feature.geojson, false);
                paths.erase(std::remove_if(paths.begin(), paths.end(), [](const auto& path) { return path.size() < 2; }), paths.end());
                if (paths.empty()) continue;
                const double inf = std::numeric_limits<double>::infinity();
                std::array<double, 4> box{inf, inf, -inf, -inf};
                for (const auto& path : paths) for (const auto point : path) include(box, point);
                const auto network = current ? native_json::json_member(properties, "network") : std::string_view{};
                routes.push_back({std::string(source) + ':' + std::string(network)
                    + ':' + std::string(id.empty() || id == "null" ? color : id), "#" + std::string(color), std::move(paths), box,
                    layer == "inner-connections"});
            }
            return routes;
        };
        if (zoom >= 11. && show_current) {
            const auto routes = routes_for("urban-transit-current", "subway_label", current_filter, true);
            for (const auto& feature : renderer.source_features("urban-transit-current", "poi_station", subway_station)) {
                const auto name = quoted(native_json::json_member(native_json::json_member(feature.geojson, "properties"), "name"));
                const auto points = geometry_parts(feature.geojson, false);
                if (name.empty() || points.empty()) continue;
                const auto p = points.front().front();
                if (std::any_of(current_sites.begin(), current_sites.end(), [&](const Station& site) {
                    return site.name == name && distance(p, site.centers.front(), site.centers.front()) < 150.;
                })) continue;
                Station site{std::string(name), {}, {p}, {}, {}};
                for (const auto& route : routes) {
                    bool serves_station = false;
                    for (const auto& path : route.paths) for (size_t i = 1; i < path.size() && !serves_station; ++i)
                        serves_station = distance(p, path[i-1], path[i]) <= 120.;
                    if (serves_station) add_route(site, route);
                }
                if (!site.routes.empty()) current_sites.push_back(std::move(site));
            }
        }
        for (size_t index = 0; zoom >= 11. && index < loom_keys.size(); ++index) {
            const bool current_fallback = index == 0 && prefer_current;
            if (current_fallback ? !show_current : loom_keys[index].empty()) continue;
            const auto* source = loom_transit_sources[index];
            const auto component = current_fallback ? std::string{} :
                R"(["in",["to-string",["get","component"]],["literal",[)" + loom_keys[index] + "]]]";
            const std::string colors = R"(["==",["get","color"],["get","line-color"]])";
            const auto filter = component.empty() ? colors : "[\"all\"," + colors + ',' + component + ']';
            auto routes = routes_for(source, "lines", filter, false);
            auto connections = routes_for(source, "inner-connections", filter, false);
            routes.insert(routes.end(), std::make_move_iterator(connections.begin()), std::make_move_iterator(connections.end()));
            for (const auto& feature : renderer.source_features(source, "stations", component)) {
                const auto properties = native_json::json_member(feature.geojson, "properties");
                const auto name = quoted(native_json::json_member(properties, "stationLabel"));
                const auto id = native_json::json_member(properties, "stationId");
                for (const auto& ring : geometry_parts(feature.geojson, true)) {
                    const auto x = std::minmax_element(ring.begin(), ring.end(), [](auto a, auto b) { return a.longitude < b.longitude; });
                    const auto y = std::minmax_element(ring.begin(), ring.end(), [](auto a, auto b) { return a.latitude < b.latitude; });
                    const mln_lat_lng p{(y.first->latitude + y.second->latitude) / 2., (x.first->longitude + x.second->longitude) / 2.};
                    const auto replacement = std::any_of(current_sites.begin(), current_sites.end(), [&](const Station& site) {
                        return site.name == name && distance(p, site.centers.front(), site.centers.front()) < 150.;
                    });
                    if (replacement) continue;
                    const std::string identity(name.empty() ? id : name);
                    auto site = std::find_if(sites.begin(), sites.end(), [&](const Station& candidate) {
                        return !identity.empty() && candidate.identity == identity &&
                            distance(p, candidate.centers.front(), candidate.centers.front()) < 150.;
                    });
                    if (site == sites.end()) {
                        sites.push_back({std::string(name), identity, {}, {}, {}});
                        site = std::prev(sites.end());
                    }
                    if (std::none_of(site->centers.begin(), site->centers.end(), [&](auto center) { return distance(p, center, center) < .01; }))
                        site->centers.push_back(p);
                    for (const auto& route : routes) {
                        const auto& box = route.bounds;
                        if (box[0] <= x.second->longitude && box[2] >= x.first->longitude &&
                            box[1] <= y.second->latitude && box[3] >= y.first->latitude && serves(route, ring))
                            add_route(*site, route);
                    }
                }
            }
        }
        sites.insert(sites.end(), std::make_move_iterator(current_sites.begin()), std::make_move_iterator(current_sites.end()));
        std::ostringstream json;
        json << std::setprecision(15) << R"({"type":"FeatureCollection","features":[)";
        bool first = true;
        for (const auto& site : sites) {
            if (site.routes.empty()) continue;
            mln_lat_lng center{};
            for (const auto point : site.centers) { center.latitude += point.latitude; center.longitude += point.longitude; }
            if (!first) json << ',';
            first = false;
            json << R"({"type":"Feature","geometry":{"type":"Point","coordinates":[)"
                << center.longitude / site.centers.size() << ',' << center.latitude / site.centers.size()
                << R"(]},"properties":{"name":")" << site.name << R"(","color":")" << site.color
                << R"(","interchange":)" << (site.routes.size() > 1 ? "true" : "false") << "}}";
        }
        json << "]}";
        return json.str();
    }

    static Coordinates hull(Coordinates points) {
        const auto less = [](auto a, auto b) { return a.longitude != b.longitude ? a.longitude < b.longitude : a.latitude < b.latitude; };
        std::sort(points.begin(), points.end(), less);
        points.erase(std::unique(points.begin(), points.end(), [](auto a, auto b) {
            return a.latitude == b.latitude && a.longitude == b.longitude;
        }), points.end());
        if (points.size() < 3) return points;
        const auto cross = [](auto a, auto b, auto c) {
            return (b.longitude - a.longitude) * (c.latitude - a.latitude) - (b.latitude - a.latitude) * (c.longitude - a.longitude);
        };
        Coordinates boundary;
        const auto half = [&](auto first, auto last) {
            const auto initial = boundary.size();
            for (; first != last; ++first) {
                while (boundary.size() >= initial + 2 && cross(boundary[boundary.size()-2], boundary.back(), *first) <= 0)
                    boundary.pop_back();
                boundary.push_back(*first);
            }
            boundary.pop_back();
        };
        half(points.begin(), points.end());
        half(points.rbegin(), points.rend());
        return boundary;
    }

    static bool fills_viewport(const std::vector<mln_screen_point>& points, double width, double height) {
        const double threshold = (width * width + height * height) / 4.;
        for (size_t i = 0; i < points.size(); ++i) {
            for (size_t j = i + 1; j < points.size(); ++j) {
                const double x = points[i].x - points[j].x, y = points[i].y - points[j].y;
                if (x*x + y*y >= threshold) return true;
            }
        }
        return false;
    }
};
