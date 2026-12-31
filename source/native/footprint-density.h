#pragma once

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <vector>

namespace footprint {
inline constexpr unsigned meter_size = 128;
inline constexpr auto meter_interval = std::chrono::milliseconds(200);

inline float radius(double zoom, bool lines) {
    const auto ramp = [z = static_cast<float>(zoom)](float low, float middle, float high) {
        return z < 8 ? low + (middle - low) * std::clamp((z - 1) / 7, 0.f, 1.f)
                     : middle + (high - middle) * std::min(1.f, (z - 8) / 6);
    };
    return lines ? ramp(.7f, 1.4f, 2.4f) / 2 : ramp(.6f, 1.1f, 2.f);
}

class Exposure {
public:
    void measure(const float* samples) {
        std::vector<float> occupied;
        occupied.reserve(meter_size * meter_size);
        for (std::size_t i = 0; i < meter_size * meter_size; ++i)
            if (std::isfinite(samples[i]) && samples[i] >= .25f) occupied.push_back(samples[i]);
        target = 0;
        if (!occupied.empty()) {
            const auto rank = occupied.begin() + (occupied.size() - 1) * 99 / 100;
            std::nth_element(occupied.begin(), rank, occupied.end());
            target = std::clamp(std::log2(4. / *rank), -10., 0.);
        }
    }

    void advance() {
        const auto now = std::chrono::steady_clock::now();
        const double elapsed = std::chrono::duration<double>(now - previous).count();
        previous = now;
        value += (target - value) * (1 - std::exp(-std::min(elapsed, .1) / .2));
    }

    bool settling() const { return std::abs(value - target) > .005; }
    float scale() const { return static_cast<float>(std::exp2(value)); }

private:
    std::chrono::steady_clock::time_point previous = std::chrono::steady_clock::now();
    double value = 0, target = 0;
};

// These functions use the common subset of HLSL and Metal shading language.
// Each backend supplies the vertex buffers, resource bindings and entry points.
inline constexpr char geometry_shader[] = R"(
    float2 footprint_normal(float2 delta) { return delta / max(length(delta), 1e-5f); }

    float2 footprint_line_corner(float2 center, float2 incoming, float2 outgoing, float edge) {
        float2 a = footprint_normal(incoming);
        float2 b = footprint_normal(outgoing);
        if (length(incoming) < 1e-5f) a = b;
        if (length(outgoing) < 1e-5f) b = a;
        float2 tangent = length(a + b) < 1e-5f ? a : normalize(a + b);
        return center + float2(-tangent.y, tangent.x) * (edge / max(.25f, dot(a, tangent)));
    }

    float2 footprint_quad_side(uint vertex_id) {
        uint corner = vertex_id == 3 ? 2 : (vertex_id == 4 ? 1 : (vertex_id == 5 ? 3 : vertex_id));
        return float2((corner & 1) ? 1.0f : -1.0f, (corner & 2) ? 1.0f : -1.0f);
    }

    float4 footprint_clip(float2 position, float2 extent) {
        return float4(position / extent * float2(2.0f, -2.0f) + float2(-1.0f, 1.0f), 0.0f, 1.0f);
    }

    struct FootprintCorner {
        float4 clip;
        float2 offset;
    };

    FootprintCorner footprint_corner(FOOTPRINT_VERTICES vertices, uint vertex_id, uint i,
                                     float2 extent, float radius, bool lines) {
        float2 side = footprint_quad_side(vertex_id);
        float4 first = vertices[i];
        FootprintCorner result;
        if (!all(isfinite(first.xy)) || (lines && first.w > 0)) {
            result.clip = float4(-2.0f, -2.0f, 0.0f, 1.0f);
            result.offset = float2(0.0f, 0.0f);
            return result;
        }
        float2 position = first.xy + side * radius;
        result.offset = side * radius;
        if (lines) {
            float4 next = vertices[i + 1];
            if (!all(isfinite(next.xy))) {
                result.clip = float4(-2.0f, -2.0f, 0.0f, 1.0f);
                return result;
            }
            uint j = i + (side.x > 0 ? 1 : 0);
            float4 center = vertices[j];
            float4 before = vertices[center.z > 0 ? j : j - 1];
            float4 after = vertices[center.w > 0 ? j : j + 1];
            float2 incoming = all(isfinite(before.xy)) ? center.xy - before.xy : float2(0.0f, 0.0f);
            float2 outgoing = all(isfinite(after.xy)) ? after.xy - center.xy : float2(0.0f, 0.0f);
            position = footprint_line_corner(center.xy, incoming, outgoing, side.y * radius);
            result.offset = float2(0.0f, side.y * radius);
        }
        result.clip = footprint_clip(position, extent);
        return result;
    }

    float footprint_coverage(float2 offset, float radius, bool lines) {
        if (lines) {
            float edge = clamp(radius * .35f, .35f, 1.0f);
            return 1.0f - smoothstep(radius - edge, radius + edge, abs(offset.y));
        }
        return 1.0f - smoothstep(.75f, 1.0f, length(offset) / radius);
    }
)";

inline constexpr char meter_shader[] = R"(
    uint2 footprint_meter_pixel(uint2 sample_id, uint2 extent) {
        uint2 pixel = ((sample_id * 2 + 1) * extent) / 256;
        pixel.y = extent.y - 1 - pixel.y;
        return pixel;
    }
)";

inline constexpr char composite_shader[] = R"(
    float4 footprint_composite(float4 base, float count, float exposure_scale) {
        float exposed = min(count, 1.0f) + max(0.0f, count - 1.0f) * exposure_scale;
        float intensity = (2.0f / 3.141592653589793f) * atan(exposed / 3.077684f);
        float highlight = smoothstep(.72f, 1.0f, intensity);
        float3 mint = float3(70.0f, 225.0f, 135.0f) / 255.0f;
        float3 rgb = mint + (float3(1.0f, 1.0f, 1.0f) - mint) * highlight;
        return base * (1.0f - intensity) + float4(rgb, 1.0f) * intensity;
    }
)";
}
