#pragma once

#include "footprint-geometry.h"

namespace footprint {
class MetalDensity {
public:
    MetalDensity(uint32_t width, uint32_t height, uint32_t logical_width, uint32_t logical_height);
    ~MetalDensity();

    bool settling() const;
    void clear();
    void render(const NativeMapRenderer::Frame& frame,
                const std::shared_ptr<const Geometry::Projected>& geometry, double zoom, char* rgba);

private:
    struct Backend;
    std::unique_ptr<Backend> backend;
};
}
