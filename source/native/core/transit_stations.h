#pragma once

#include "transit_feature_geometry.h"
#include "geography.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdlib>
#include <cstdio>
#include <iterator>
#include <limits>
#include <map>
#include <string>
#include <string_view>
#include <vector>

namespace transit_stations {
class Stations {
public:
    void add_route(std::string_view source, std::string_view layer, std::string_view feature, bool current) {
        const auto properties = native_json::json_member(feature, "properties");
        const auto color_value = native_json::json_member(properties, current ? "colour" : "line-color");
        auto color = transit_feature::string_value(color_value);
        if (current) {
            if (color.empty() || color.front() != '#') return;
            color.remove_prefix(1);
        } else if (native_json::json_member(properties, "color") != color_value) return;
        if ((color.size() != 6 && (current || color.size() != 3)) || color.find_first_not_of("0123456789abcdefABCDEF") != std::string_view::npos) return;

        auto paths = geometry_parts(feature, false);
        paths.erase(std::remove_if(paths.begin(), paths.end(), [](const auto& path) { return path.size() < 2; }), paths.end());
        if (paths.empty()) return;
        auto id = native_json::json_member(properties, current ? "ref" : "line");
        if (!current && missing(id)) id = native_json::json_member(properties, "class");
        if (missing(id)) id = color;
        auto network = current ? native_json::json_member(properties, "network") : std::string_view{};
        if (missing(network) && current) network = native_json::json_member(properties, "operator");
        if (missing(network)) network = {};
        auto& routes = routes_by_source[{current, std::string(source)}];
        auto bounds = empty_bounds();
        for (const auto& path : paths) for (const auto point : path) include(bounds, point);
        routes.push_back({{std::string(source), std::string(network), std::string(id)}, "#" + std::string(color),
            std::move(paths), bounds, layer == "inner-connections"});
    }

    void add_station(std::string_view source, std::string_view feature, bool current) {
        const auto found = routes_by_source.find({current, std::string(source)});
        if (found == routes_by_source.end()) return;
        const auto properties = native_json::json_member(feature, "properties");
        // Keep JSON escapes from the input when emitting a station name.
        const auto name = transit_feature::string_value(native_json::json_member(properties, current ? "name" : "stationLabel"));
        const auto id = native_json::json_member(properties, "stationId");
        const auto geometry = native_json::json_member(feature, "geometry");
        if (current && (name.empty() || native_json::json_member(geometry, "type") != "\"Point\"")) return;
        for (const auto& part : geometry_parts(feature, !current)) {
            auto box = empty_bounds();
            for (const auto point : part) include(box, point);
            const Point center{(box[1] + box[3]) / 2., (box[0] + box[2]) / 2.};
            std::vector<const Route*> serving;
            for (const auto& route : found->second) {
                const bool serves_station = current ? serves_point(route, center) :
                    overlaps(route.bounds, box) && serves(route, part);
                if (serves_station) serving.push_back(&route);
            }
            if (current && serving.empty()) continue;

            auto& groups = current ? current_sites : loom_sites;
            // Unnamed LOOM polygons may be adjacent without being the same station.
            const auto key = !name.empty() ? "name:" + std::string(name) :
                !missing(id) ? "id:" + std::string(id) : "position:" + position_key(source, center);
            auto& candidates = groups[key];
            auto site = std::find_if(candidates.begin(), candidates.end(), [&](const Site& candidate) {
                return distance(center, candidate.centers.front(), candidate.centers.front()) < merge_metres;
            });
            if (site == candidates.end()) {
                candidates.push_back({std::string(name), {center}, {}});
                site = std::prev(candidates.end());
            } else if (std::none_of(site->centers.begin(), site->centers.end(), [&](Point point) { return distance(center, point, point) < .01; })) {
                site->centers.push_back(center);
            }
            for (const auto* route : serving) {
                const auto [entry, inserted] = site->routes.try_emplace(route->id, route->color);
                if (!inserted && route->color < entry->second) entry->second = route->color;
            }
        }
    }

    std::string geojson() const {
        std::string json = R"({"type":"FeatureCollection","features":[)";
        bool first = true;
        const auto emit = [&](const Site& site, Point center) {
            if (!first) json += ',';
            first = false;
            json += R"({"type":"Feature","geometry":{"type":"Point","coordinates":[)";
            append_position(json, center);
            json += R"(]},"properties":{"name":")" + site.name + R"(","color":")" + site.routes.begin()->second;
            json += R"(","interchange":)";
            json += site.routes.size() > 1 ? "true}}" : "false}}";
        };

        for (const auto& [key, candidates] : loom_sites) for (const auto& site : candidates) {
            if (site.routes.empty()) continue;
            const auto center = site_center(site);
            const auto fresh = current_sites.find("name:" + site.name);
            if (fresh != current_sites.end() && std::any_of(fresh->second.begin(), fresh->second.end(), [&](const Site& replacement) {
                const auto position = site_center(replacement);
                return !replacement.routes.empty() && distance(center, position, position) < merge_metres;
            })) continue;
            emit(site, center);
        }
        for (const auto& [key, candidates] : current_sites) for (const auto& site : candidates)
            if (!site.routes.empty()) emit(site, site_center(site));
        return json + "]}";
    }

    void add_features(std::string_view input, bool current) {
        for (const auto feature : transit_feature::elements(native_json::json_member(input, "lines")))
            add_route(transit_feature::string_value(native_json::json_member(feature, "source")),
                transit_feature::string_value(native_json::json_member(feature, "sourceLayer")), feature, current);
        for (const auto feature : transit_feature::elements(native_json::json_member(input, "stations")))
            add_station(transit_feature::string_value(native_json::json_member(feature, "source")), feature, current);
    }

private:
    static constexpr double merge_metres = 150.;
    struct Point { double latitude, longitude; };
    using Coordinates = std::vector<Point>;
    using Bounds = std::array<double, 4>;
    using RouteId = std::array<std::string, 3>;

    struct Site {
        std::string name;
        Coordinates centers;
        std::map<RouteId, std::string> routes;
    };

    struct Route {
        RouteId id;
        std::string color;
        std::vector<Coordinates> paths;
        Bounds bounds;
        bool connections;
    };

    std::map<std::pair<bool, std::string>, std::vector<Route>> routes_by_source;
    std::map<std::string, std::vector<Site>> loom_sites, current_sites;

    static bool missing(std::string_view value) {
        return value.empty() || value == "null" || value == "\"\"";
    }

    static Bounds empty_bounds() {
        constexpr auto inf = std::numeric_limits<double>::infinity();
        return {inf, inf, -inf, -inf};
    }

    static bool overlaps(const Bounds& a, const Bounds& b) {
        return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
    }

    static void append_position(std::string& text, Point position, const char* format = "%.15g,%.15g") {
        std::array<char, 660> buffer;
        const auto size = std::snprintf(buffer.data(), buffer.size(), format, position.longitude, position.latitude);
        text.append(buffer.data(), static_cast<std::size_t>(size));
    }

    static std::string position_key(std::string_view source, Point center) {
        auto key = std::string(source) + ':';
        append_position(key, center, "%.7f,%.7f");
        return key;
    }

    static Point site_center(const Site& site) {
        Point center{};
        for (const auto point : site.centers) {
            center.latitude += point.latitude;
            center.longitude += point.longitude;
        }
        return {center.latitude / site.centers.size(), center.longitude / site.centers.size()};
    }

    static bool serves_point(const Route& route, Point point) {
        for (const auto& path : route.paths) for (size_t i = 1; i < path.size(); ++i)
            if (distance(point, path[i - 1], path[i]) <= 120.) return true;
        return false;
    }

    static std::vector<Coordinates> geometry_parts(std::string_view feature, bool polygons) {
        const auto geometry = native_json::json_member(feature, "geometry");
        const auto coordinates = native_json::json_member(geometry, "coordinates");
        const auto type = native_json::json_member(geometry, "type");
        if (coordinates.empty()) return {};
        if (polygons ? type != "\"Polygon\"" && type != "\"MultiPolygon\"" :
            type != "\"Point\"" && type != "\"LineString\"" && type != "\"MultiLineString\"") return {};
        const bool multi = type == "\"MultiPolygon\"" || type == "\"MultiLineString\"";
        std::vector<Coordinates> parts;
        for (const auto part : multi ? transit_feature::elements(coordinates) : std::vector<std::string_view>{coordinates}) {
            auto& points = parts.emplace_back();
            if (polygons) {
                const auto rings = transit_feature::elements(part);
                if (!rings.empty()) transit_feature::append_coordinates(rings.front(), points);
            } else if (type == "\"Point\"") {
                transit_feature::append_coordinates(coordinates, points);
            } else transit_feature::append_coordinates(part, points);
            if (points.empty()) parts.pop_back();
        }
        return parts;
    }

    static void include(std::array<double, 4>& box, Point p) {
        box[0] = std::min(box[0], p.longitude);
        box[1] = std::min(box[1], p.latitude);
        box[2] = std::max(box[2], p.longitude);
        box[3] = std::max(box[3], p.latitude);
    }

    static double cross(Point a, Point b, Point c) {
        return (b.longitude - a.longitude) * (c.latitude - a.latitude) -
            (b.latitude - a.latitude) * (c.longitude - a.longitude);
    }

    static bool inside(Point p, const Coordinates& ring) {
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

    static double distance(Point p, Point a, Point b) {
        const double scale = 111320. * std::cos(p.latitude * geography::radians_per_degree);
        const double x = (a.longitude - p.longitude) * scale, y = (a.latitude - p.latitude) * 111320.;
        const double dx = (b.longitude - a.longitude) * scale, dy = (b.latitude - a.latitude) * 111320.;
        const double span = dx*dx + dy*dy;
        const double t = span > 0 ? std::clamp(-(x*dx + y*dy) / span, 0., 1.) : 0.;
        return std::hypot(x + dx*t, y + dy*t);
    }

};
} // namespace transit_stations
