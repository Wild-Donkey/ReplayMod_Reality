#pragma once

#include "map-renderer.h"
#include "native-json.h"

namespace footprint {
struct Vertex { float x, y, start, end; };
struct Geometry {
    std::vector<mln_lat_lng> coordinates;
    std::vector<size_t> ends;

    explicit Geometry(const std::string& json) {
        std::string_view geometry = json;
        if (native_json::json_member(geometry, "type") == "\"Feature\"")
            geometry = native_json::json_member(geometry, "geometry");
        const auto points = native_json::json_member(geometry, "coordinates");
        if (points.empty()) return;
        const bool lines = native_json::json_member(geometry, "type") == "\"MultiLineString\"";
        const int point_depth = lines ? 3 : 2;
        int depth = 0;
        for (size_t i = 0; i < points.size(); ++i) {
            if (points[i] == '[' && ++depth == point_depth) {
                const char* start = points.data() + i + 1;
                char* end = nullptr;
                const auto x = std::strtod(start, &end);
                if (end == start || *end != ',') return;
                start = end + 1;
                const auto y = std::strtod(start, &end);
                if (end == start || *end != ']' || !std::isfinite(x) || !std::isfinite(y)) return;
                coordinates.push_back({y, x});
                i = end - points.data() - 1;
            } else if (points[i] == ']' && depth-- == 2 && lines) {
                if (ends.empty() ? !coordinates.empty() : coordinates.size() != ends.back()) ends.push_back(coordinates.size());
            }
        }
    }

    struct Projected {
        std::vector<Vertex> vertices;
        bool lines;
        uint64_t data_revision;
    };

    std::shared_ptr<const Projected> project(NativeMapRenderer& renderer, const NativeMapRenderer::Camera& camera,
        const mln_frame_projection& projection, uint32_t width, uint32_t height, uint64_t data_revision) const {
        if (coordinates.empty()) return {};
        auto wrapped = coordinates;
        if (ends.empty()) for (auto& point : wrapped)
            point.longitude = camera.longitude + std::remainder(point.longitude - camera.longitude, 360.);
        else {
            size_t start = 0;
            for (const auto end : ends) {
                const auto center = wrapped[start].longitude;
                const auto shift = 360. * std::round((camera.longitude - center) / 360.);
                for (auto i = start; i < end; ++i) wrapped[i].longitude += shift;
                start = end;
            }
        }
        auto result = std::make_shared<Projected>();
        result->lines = !ends.empty();
        result->data_revision = data_revision;
        const auto append = [&](const std::vector<mln_screen_point>& pixels) {
            const auto first = result->vertices.size();
            for (const auto& pixel : pixels)
                result->vertices.push_back({static_cast<float>(pixel.x), static_cast<float>(pixel.y), 0.f, 0.f});
            size_t start = first;
            for (const auto end : ends) {
                result->vertices[start].start = 1.f;
                result->vertices[first + end - 1].end = 1.f;
                start = first + end;
            }
        };
        if (projection.globe) {
            append(renderer.project(wrapped));
            return result;
        }
        const auto& m = projection.matrix;
        std::vector<mln_screen_point> pixels;
        pixels.reserve(wrapped.size());
        // At close zoom one copy is enough unless the view spans the far side of the world.
        const double world_size = 512. * std::exp2(camera.zoom);
        const auto adjacent = world_size < 4. * std::hypot(width, height) ? 1 : 0;
        constexpr double radians = .017453292519943295;
        const auto mercator_y = [radians](double latitude) {
            return .5 - std::asinh(std::tan(std::clamp(latitude, -85.051129, 85.051129) * radians)) / (360. * radians);
        };
        const auto clip_y = [&](double x, double y, double w) {
            return (m.x.y * x + m.y.y * y + m.w.y) / w;
        };
        // Use the SDK's screen projection to resolve the backend's clip-space Y orientation.
        const double step = 7200. / world_size;
        const std::vector<mln_lat_lng> references{
            {camera.latitude, camera.longitude + step},
            {camera.latitude + (camera.latitude > 0 ? -step : step), camera.longitude},
        };
        const auto reference_pixels = renderer.project(references);
        double correlation = 0;
        for (size_t i = 0; i < references.size(); ++i) {
            const double x = (references[i].longitude + 180.) / 360.;
            const double y = mercator_y(references[i].latitude);
            const double w = m.x.w * x + m.y.w * y + m.w.w;
            if (w > 0) correlation += clip_y(x, y, w) * (reference_pixels[i].y - height / 2.);
        }
        const double screen_y = correlation < 0 ? -.5 : .5;
        for (int copy = -adjacent; copy <= adjacent; ++copy) {
            pixels.clear();
            for (const auto& point : wrapped) {
                const double x = (point.longitude + 180.) / 360. + copy;
                const double y = mercator_y(point.latitude);
                const double w = m.x.w * x + m.y.w * y + m.w.w;
                pixels.push_back(w > 0 ? mln_screen_point{
                    (.5 + .5 * (m.x.x * x + m.y.x * y + m.w.x) / w) * width,
                    (.5 + screen_y * clip_y(x, y, w)) * height
                } : mln_screen_point{NAN, NAN});
            }
            append(pixels);
        }
        return result;
    }
};
}
