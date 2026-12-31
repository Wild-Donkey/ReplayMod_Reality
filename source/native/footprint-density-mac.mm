#import <Metal/Metal.h>

#include "footprint-density-mac.h"
#include "footprint-density.h"
#include <cstring>

namespace footprint {
namespace {
const char metal_entry_points[] = R"(
    struct Viewport { float2 extent; float radius; float lines; };
    struct Vertex { float4 position [[position]]; float2 offset; };

    vertex Vertex rasterize(uint vertex_id [[vertex_id]], uint index [[instance_id]],
                            const device float4* vertices [[buffer(0)]], constant Viewport& view [[buffer(1)]]) {
        FootprintCorner corner = footprint_corner(vertices, vertex_id, index, view.extent, view.radius, view.lines > 0);
        return {corner.clip, corner.offset};
    }

    fragment half density_fragment(Vertex input [[stage_in]], constant Viewport& view [[buffer(1)]]) {
        return half(footprint_coverage(input.offset, view.radius, view.lines > 0));
    }

    kernel void meter(texture2d<float, access::read> density [[texture(0)]], device float* samples [[buffer(0)]],
                      uint2 id [[thread_position_in_grid]]) {
        uint2 pixel = footprint_meter_pixel(id, uint2(density.get_width(), density.get_height()));
        samples[id.y * 128 + id.x] = density.read(pixel).r;
    }

    kernel void composite(texture2d<float, access::read> base [[texture(0)]],
                          texture2d<float, access::read> density [[texture(1)]],
                          device uchar4* output [[buffer(0)]], constant float& exposure_scale [[buffer(1)]],
                          uint2 id [[thread_position_in_grid]]) {
        float4 pixel = footprint_composite(base.read(id), density.read(id).r, exposure_scale);
        output[id.y * base.get_width() + id.x] = uchar4(round(clamp(pixel, 0.0f, 1.0f) * 255.0f));
    }
)";

void check_metal(bool ok, const char* operation, NSError* error = nil) {
    if (!ok) {
        const char* message = error.localizedDescription.UTF8String;
        throw std::runtime_error(message ? std::string(operation) + ": " + message : operation);
    }
}
}

struct MetalDensity::Backend {
    using Clock = std::chrono::steady_clock;
    uint32_t width, height;
    float logical_width, logical_height;
    id<MTLDevice> device;
    id<MTLCommandQueue> queue;
    id<MTLRenderPipelineState> raster;
    id<MTLComputePipelineState> meter, composite;
    id<MTLTexture> density;
    id<MTLBuffer> samples, output;
    std::shared_ptr<const Geometry::Projected> current;
    std::optional<Clock::time_point> last_meter;
    Exposure exposure;
    bool meter_dirty = false;

    Backend(uint32_t width, uint32_t height, uint32_t logical_width, uint32_t logical_height)
        : width(width), height(height), logical_width(logical_width), logical_height(logical_height) {
        device = MTLCreateSystemDefaultDevice();
        queue = [device newCommandQueue];
        check_metal(queue != nil, "Create Metal footprint command queue");
        const std::string shader = std::string("#include <metal_stdlib>\nusing namespace metal;\n"
            "#define FOOTPRINT_VERTICES const device float4*\n") + geometry_shader + meter_shader + composite_shader + metal_entry_points;
        NSError* error = nil;
        MTLCompileOptions* options = [MTLCompileOptions new];
        options.fastMathEnabled = NO;
        id<MTLLibrary> library = [device newLibraryWithSource:@(shader.c_str()) options:options error:&error];
        check_metal(library != nil, "Compile Metal footprint shaders", error);

        MTLRenderPipelineDescriptor* pipeline = [MTLRenderPipelineDescriptor new];
        pipeline.vertexFunction = [library newFunctionWithName:@"rasterize"];
        pipeline.fragmentFunction = [library newFunctionWithName:@"density_fragment"];
        auto attachment = pipeline.colorAttachments[0];
        attachment.pixelFormat = MTLPixelFormatR16Float;
        attachment.blendingEnabled = YES;
        attachment.sourceRGBBlendFactor = MTLBlendFactorOne;
        attachment.destinationRGBBlendFactor = MTLBlendFactorOne;
        raster = [device newRenderPipelineStateWithDescriptor:pipeline error:&error];
        check_metal(raster != nil, "Create Metal footprint raster pipeline", error);
        meter = [device newComputePipelineStateWithFunction:[library newFunctionWithName:@"meter"] error:&error];
        check_metal(meter != nil, "Create Metal footprint meter", error);
        composite = [device newComputePipelineStateWithFunction:[library newFunctionWithName:@"composite"] error:&error];
        check_metal(composite != nil, "Create Metal footprint composite pipeline", error);

        auto target = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatR16Float
            width:width height:height mipmapped:NO];
        target.storageMode = MTLStorageModePrivate;
        target.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
        density = [device newTextureWithDescriptor:target];
        samples = [device newBufferWithLength:meter_size * meter_size * sizeof(float) options:MTLResourceStorageModeShared];
        output = [device newBufferWithLength:size_t(width) * height * 4 options:MTLResourceStorageModeShared];
        check_metal(density && samples && output, "Allocate Metal footprint surfaces");
    }

    void rasterize(id<MTLCommandBuffer> commands, const Geometry::Projected& geometry, double zoom) {
        id<MTLBuffer> vertices = [device newBufferWithBytes:geometry.vertices.data()
            length:geometry.vertices.size() * sizeof(Vertex) options:MTLResourceStorageModeShared];
        check_metal(vertices != nil, "Upload Metal footprint vertices");
        const float viewport[]{logical_width, logical_height, radius(zoom, geometry.lines), geometry.lines ? 1.f : 0.f};
        auto pass = [MTLRenderPassDescriptor renderPassDescriptor];
        pass.colorAttachments[0].texture = density;
        pass.colorAttachments[0].loadAction = MTLLoadActionClear;
        pass.colorAttachments[0].storeAction = MTLStoreActionStore;
        id<MTLRenderCommandEncoder> encoder = [commands renderCommandEncoderWithDescriptor:pass];
        [encoder setRenderPipelineState:raster];
        [encoder setVertexBuffer:vertices offset:0 atIndex:0];
        [encoder setVertexBytes:viewport length:sizeof(viewport) atIndex:1];
        [encoder setFragmentBytes:viewport length:sizeof(viewport) atIndex:1];
        [encoder drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6 instanceCount:geometry.vertices.size()];
        [encoder endEncoding];
    }
};

MetalDensity::MetalDensity(uint32_t width, uint32_t height, uint32_t logical_width, uint32_t logical_height) {
    @autoreleasepool {
        backend = std::make_unique<Backend>(width, height, logical_width, logical_height);
    }
}
MetalDensity::~MetalDensity() = default;

bool MetalDensity::settling() const {
    return backend->current && (backend->meter_dirty || backend->exposure.settling());
}

void MetalDensity::clear() {
    backend->current.reset();
    backend->last_meter.reset();
    backend->meter_dirty = false;
    backend->exposure = {};
}

void MetalDensity::render(const NativeMapRenderer::Frame& frame, const std::shared_ptr<const Geometry::Projected>& geometry,
                          double zoom, char* rgba) {
    @autoreleasepool {
        auto& b = *backend;
        auto surface = static_cast<IOSurfaceRef>(frame.surface());
        const auto sync = frame.producer_sync();
        auto input = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
            width:b.width height:b.height mipmapped:NO];
        input.storageMode = MTLStorageModeShared;
        input.usage = MTLTextureUsageShaderRead;
        id<MTLTexture> base = [b.device newTextureWithDescriptor:input iosurface:surface plane:0];
        check_metal(base != nil, "Open native map IOSurface in Metal");
        id<MTLCommandBuffer> commands = [b.queue commandBuffer];
        check_metal(commands != nil, "Create Metal footprint command buffer");
        if (sync.kind == MLN_GPU_SYNC_METAL_SHARED_EVENT) {
            [commands encodeWaitForEvent:(__bridge id<MTLSharedEvent>)(reinterpret_cast<void*>(sync.handle)) value:sync.value];
        } else if (sync.kind != MLN_GPU_SYNC_CPU_COMPLETE) {
            throw std::runtime_error("Unsupported Metal map producer synchronization");
        }

        if (b.current != geometry) {
            if (!b.current || b.current->data_revision != geometry->data_revision) b.last_meter.reset();
            b.rasterize(commands, *geometry, zoom);
            b.current = geometry;
            b.meter_dirty = true;
        }
        b.exposure.advance();
        const auto now = Backend::Clock::now();
        const bool measure = b.meter_dirty && (!b.last_meter || now - *b.last_meter >= meter_interval);
        if (measure) {
            id<MTLComputeCommandEncoder> encoder = [commands computeCommandEncoder];
            [encoder setComputePipelineState:b.meter];
            [encoder setTexture:b.density atIndex:0];
            [encoder setBuffer:b.samples offset:0 atIndex:0];
            [encoder dispatchThreads:MTLSizeMake(meter_size, meter_size, 1) threadsPerThreadgroup:MTLSizeMake(8, 8, 1)];
            [encoder endEncoding];
        }
        const float scale = b.exposure.scale();
        id<MTLComputeCommandEncoder> encoder = [commands computeCommandEncoder];
        [encoder setComputePipelineState:b.composite];
        [encoder setTexture:base atIndex:0];
        [encoder setTexture:b.density atIndex:1];
        [encoder setBuffer:b.output offset:0 atIndex:0];
        [encoder setBytes:&scale length:sizeof(scale) atIndex:1];
        [encoder dispatchThreads:MTLSizeMake(b.width, b.height, 1) threadsPerThreadgroup:MTLSizeMake(16, 8, 1)];
        [encoder endEncoding];
        [commands commit];
        // The current protocol sends RGBA bytes. Wait before reading the buffer and releasing the IOSurface.
        [commands waitUntilCompleted];
        check_metal(commands.status == MTLCommandBufferStatusCompleted, "Render Metal footprint frame", commands.error);
        std::memcpy(rgba, b.output.contents, b.output.length);
        if (measure) {
            b.exposure.measure(static_cast<const float*>(b.samples.contents));
            b.last_meter = now;
            b.meter_dirty = false;
        }
    }
}
}
