#include <windows.h>
#include <d3d11_1.h>
#include <d3d11_4.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <dxgi1_4.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mftransform.h>
#include <codecapi.h>
#include <psapi.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <ctime>
#include <fstream>
#include <iostream>
#include <memory>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>
#include <filesystem>
#ifdef REPLAYMOD_AMF
#include <deque>
#include "core/Factory.h"
#include "components/VideoEncoderVCE.h"
#include "components/VideoEncoderHEVC.h"
#endif

template<class T>
struct Release {
    void operator()(T* value) const { value->Release(); }
};
template<class T>
using Com = std::unique_ptr<T, Release<T>>;

struct CloseHandleDeleter {
    void operator()(void* value) const { CloseHandle(value); }
};
using Handle = std::unique_ptr<void, CloseHandleDeleter>;

void check(HRESULT status, const char* operation) {
    if (FAILED(status)) throw std::runtime_error(std::string(operation) + " HRESULT=" + std::to_string(status));
}

#include "instrument-overlay-win.h"
#ifdef REPLAYMOD_NATIVE_MAP
#include "interactive-map-renderer.h"
#endif
#include "minimap-trail.h"
#include "core/location_dataset.h"
#include "core/timeline_metrics.h"

Com<ID3D11Device1> device(IDXGIAdapter* adapter = nullptr) {
    ID3D11Device* raw = nullptr;
    check(D3D11CreateDevice(adapter, adapter ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE,
                            nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
                            &raw, nullptr, nullptr), "D3D11CreateDevice");
    Com<ID3D11Device> base(raw);
    ID3D11Device1* result = nullptr;
    check(base->QueryInterface(IID_PPV_ARGS(&result)), "ID3D11Device1");
    return Com<ID3D11Device1>(result);
}

Com<ID3D11Texture2D> open_texture(ID3D11Device1* target, HANDLE handle) {
    ID3D11Texture2D* texture = nullptr;
    check(target->OpenSharedResource1(handle, IID_PPV_ARGS(&texture)), "OpenSharedResource1");
    return Com<ID3D11Texture2D>(texture);
}

class TextureConversion {
public:
    enum class Completion { Wait, Queue };
    struct Surface {
        Com<ID3D11Texture2D> texture;
        Com<ID3D11VideoProcessorOutputView> view;
    };

    TextureConversion(ID3D11Device1* target, ID3D11Texture2D* texture, UINT width, UINT height, DXGI_FORMAT format, const RECT* source_rect = nullptr, const RECT* destination_rect = nullptr)
        : target(target) {
        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        width = width ? width : desc.Width;
        height = height ? height : desc.Height;
        if (width % 2 || height % 2 || (!source_rect && (width > desc.Width || height > desc.Height))) {
            throw std::runtime_error("NV12 requires even dimensions within the source texture");
        }
        input_desc = desc;
        const auto input_format = desc.Format;
        desc.ArraySize = 1;
        desc.MipLevels = 1;
        desc.BindFlags = 0;
        desc.MiscFlags = 0;
        ID3D11DeviceContext* raw_context = nullptr;
        target->GetImmediateContext(&raw_context);
        context.reset(raw_context);
        ID3D11VideoDevice* raw_video = nullptr;
        check(target->QueryInterface(IID_PPV_ARGS(&raw_video)), "ID3D11VideoDevice");
        video.reset(raw_video);
        ID3D11VideoContext* raw_processing = nullptr;
        check(context->QueryInterface(IID_PPV_ARGS(&raw_processing)), "ID3D11VideoContext");
        processing.reset(raw_processing);

        D3D11_VIDEO_PROCESSOR_CONTENT_DESC content{};
        content.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        content.InputFrameRate = content.OutputFrameRate = {60, 1};
        content.InputWidth = desc.Width;
        content.InputHeight = desc.Height;
        content.OutputWidth = width;
        content.OutputHeight = height;
        content.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
        ID3D11VideoProcessorEnumerator* raw_modes = nullptr;
        check(video->CreateVideoProcessorEnumerator(&content, &raw_modes), "CreateVideoProcessorEnumerator");
        modes.reset(raw_modes);
        UINT source_flags = 0, output_flags = 0;
        check(modes->CheckVideoProcessorFormat(input_format, &source_flags), "CheckVideoProcessorFormat input");
        check(modes->CheckVideoProcessorFormat(format, &output_flags), "CheckVideoProcessorFormat output");
        if (!(source_flags & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT) ||
            !(output_flags & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT)) {
            throw std::runtime_error("GPU does not support this texture format conversion");
        }
        ID3D11VideoProcessor* raw_processor = nullptr;
        check(video->CreateVideoProcessor(modes.get(), 0, &raw_processor), "CreateVideoProcessor");
        processor.reset(raw_processor);
        desc.Format = format;
        desc.BindFlags = D3D11_BIND_RENDER_TARGET;
        desc.Width = width;
        desc.Height = height;
        output_desc = desc;
        processing->VideoProcessorSetStreamAutoProcessingMode(processor.get(), 0, FALSE);
        const RECT visible{0, 0, static_cast<LONG>(width), static_cast<LONG>(height)};
        processing->VideoProcessorSetStreamSourceRect(processor.get(), 0, TRUE, source_rect ? source_rect : &visible);
        processing->VideoProcessorSetStreamDestRect(processor.get(), 0, TRUE, destination_rect ? destination_rect : &visible);
        if (destination_rect) {
            const D3D11_VIDEO_COLOR black{{0.f, 0.f, 0.f, 1.f}};
            processing->VideoProcessorSetOutputBackgroundColor(processor.get(), FALSE, &black);
        }
        ID3D11VideoContext1* raw_colors = nullptr;
        check(processing->QueryInterface(IID_PPV_ARGS(&raw_colors)), "ID3D11VideoContext1");
        const Com<ID3D11VideoContext1> colors(raw_colors);
        const auto input_color = input_format == DXGI_FORMAT_NV12 || input_format == DXGI_FORMAT_P010
            ? DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709 : DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;
        colors->VideoProcessorSetStreamColorSpace1(processor.get(), 0, input_color);
        colors->VideoProcessorSetOutputColorSpace1(processor.get(), format == DXGI_FORMAT_NV12
            ? DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709 : DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
        ID3D11Device5* raw_device5 = nullptr;
        ID3D11DeviceContext4* raw_context4 = nullptr;
        target->QueryInterface(IID_PPV_ARGS(&raw_device5));
        context->QueryInterface(IID_PPV_ARGS(&raw_context4));
        const Com<ID3D11Device5> device5(raw_device5);
        context4.reset(raw_context4);
        ID3D11Fence* raw_fence = nullptr;
        if (device5 && context4 &&
            SUCCEEDED(device5->CreateFence(0, D3D11_FENCE_FLAG_NONE, IID_PPV_ARGS(&raw_fence)))) {
            fence.reset(raw_fence);
            completion_event.reset(CreateEventW(nullptr, FALSE, FALSE, nullptr));
        }
        if (!completion_event) {
            fence.reset();
            const D3D11_QUERY_DESC query_desc{D3D11_QUERY_EVENT, 0};
            ID3D11Query* raw_query = nullptr;
            check(target->CreateQuery(&query_desc, &raw_query), "CreateQuery");
            complete.reset(raw_query);
        }
    }

    Surface make_output() const {
        ID3D11Texture2D* raw = nullptr;
        check(target->CreateTexture2D(&output_desc, nullptr, &raw), "Create converted texture");
        return bind_output(Com<ID3D11Texture2D>(raw));
    }

    Surface bind_output(Com<ID3D11Texture2D> texture, UINT subresource = 0) const {
        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC desc{};
        D3D11_TEXTURE2D_DESC actual{};
        texture->GetDesc(&actual);
        if (actual.Width != output_desc.Width || actual.Height != output_desc.Height ||
            actual.Format != output_desc.Format || actual.MipLevels != 1 || subresource >= actual.ArraySize) {
            throw std::runtime_error("Unexpected encoder surface");
        }
        if (actual.ArraySize == 1) desc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
        else {
            desc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2DARRAY;
            desc.Texture2DArray.FirstArraySlice = subresource;
            desc.Texture2DArray.ArraySize = 1;
        }
        ID3D11VideoProcessorOutputView* view = nullptr;
        check(video->CreateVideoProcessorOutputView(texture.get(), modes.get(), &desc, &view), "CreateVideoProcessorOutputView");
        return {std::move(texture), Com<ID3D11VideoProcessorOutputView>(view)};
    }

    Com<ID3D11VideoProcessorInputView> bind_local_input(ID3D11Texture2D* texture) const {
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC desc{};
        desc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
        ID3D11VideoProcessorInputView* view = nullptr;
        if (FAILED(video->CreateVideoProcessorInputView(texture, modes.get(), &desc, &view))) return {};
        return Com<ID3D11VideoProcessorInputView>(view);
    }

    void process(ID3D11Texture2D* texture, UINT subresource, const Surface& output,
                 Completion completion = Completion::Wait) {
        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        if (desc.Width != input_desc.Width || desc.Height != input_desc.Height || desc.Format != input_desc.Format) {
            throw std::runtime_error("Video conversion input changed during export");
        }
        if (!copy) {
            desc.ArraySize = 1;
            desc.MipLevels = 1;
            desc.BindFlags = 0;
            desc.MiscFlags = 0;
            ID3D11Texture2D* raw = nullptr;
            check(target->CreateTexture2D(&desc, nullptr, &raw), "Create video conversion copy");
            copy.reset(raw);
            input_view = bind_local_input(copy.get());
            if (!input_view) throw std::runtime_error("Cannot bind video conversion copy");
        }
        IDXGIKeyedMutex* raw_mutex = nullptr;
        texture->QueryInterface(IID_PPV_ARGS(&raw_mutex));
        const Com<IDXGIKeyedMutex> mutex(raw_mutex);
        if (mutex && mutex->AcquireSync(0, 1000) != S_OK) throw std::runtime_error("AcquireSync failed");
        context->CopySubresourceRegion(copy.get(), 0, 0, 0, 0, texture, subresource, nullptr);
        if (mutex) {
            context->Flush();
            check(mutex->ReleaseSync(0), "ReleaseSync");
        }
        process_local(input_view.get(), output, completion);
    }

    void process_local(ID3D11VideoProcessorInputView* input, const Surface& output,
                       Completion completion = Completion::Wait) {
        D3D11_VIDEO_PROCESSOR_STREAM stream{};
        stream.Enable = TRUE;
        stream.pInputSurface = input;
        check(processing->VideoProcessorBlt(processor.get(), output.view.get(), 0, 1, &stream), "VideoProcessorBlt");
        if (completion == Completion::Queue) return;
        wait_for_completion();
    }

    void wait_for_completion() {
        if (fence) {
            const auto value = ++fence_value;
            check(context4->Signal(fence.get(), value), "Signal video conversion fence");
            check(fence->SetEventOnCompletion(value, completion_event.get()), "Register video conversion completion");
            context->Flush();
            if (WaitForSingleObject(completion_event.get(), 3000) != WAIT_OBJECT_0) {
                throw std::runtime_error("GPU texture conversion fence wait failed");
            }
            check(target->GetDeviceRemovedReason(), "Video conversion device");
            return;
        }
        context->End(complete.get());
        context->Flush();
        const auto deadline = GetTickCount64() + 3000;
        for (;;) {
            const auto status = context->GetData(complete.get(), nullptr, 0, D3D11_ASYNC_GETDATA_DONOTFLUSH);
            if (status == S_OK) break;
            check(status, "GetData");
            if (GetTickCount64() >= deadline) throw std::runtime_error("GPU texture conversion timed out");
            Sleep(1);
        }
    }

private:
    ID3D11Device1* target;
    D3D11_TEXTURE2D_DESC input_desc{}, output_desc{};
    Com<ID3D11Texture2D> copy;
    Com<ID3D11DeviceContext> context;
    Com<ID3D11VideoDevice> video;
    Com<ID3D11VideoContext> processing;
    Com<ID3D11VideoProcessorEnumerator> modes;
    Com<ID3D11VideoProcessor> processor;
    Com<ID3D11VideoProcessorInputView> input_view;
    Com<ID3D11Query> complete;
    Com<ID3D11DeviceContext4> context4;
    Com<ID3D11Fence> fence;
    Handle completion_event;
    UINT64 fence_value = 0;
};

Com<ID3D11Texture2D> convert_texture(ID3D11Device1* target, ID3D11Texture2D* texture, UINT subresource = 0,
                                     UINT width = 0, UINT height = 0, DXGI_FORMAT format = DXGI_FORMAT_NV12) {
    TextureConversion conversion(target, texture, width, height, format);
    auto output = conversion.make_output();
    conversion.process(texture, subresource, output);
    return std::move(output.texture);
}

Com<ID3DBlob> shader(const char* source, const char* profile) {
    ID3DBlob* raw = nullptr;
    ID3DBlob* raw_error = nullptr;
    const auto status = D3DCompile(source, std::strlen(source), nullptr, nullptr, nullptr, "main", profile,
                                   D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &raw, &raw_error);
    const Com<ID3DBlob> error(raw_error);
    if (FAILED(status) && error) throw std::runtime_error(static_cast<const char*>(error->GetBufferPointer()));
    check(status, "D3DCompile");
    return Com<ID3DBlob>(raw);
}

#include "hdr10-overlay-win.h"

class MapDisplayPass {
public:
    explicit MapDisplayPass(ID3D11Device1* device) : gpu(device) {
        const auto code = shader(R"(
            Texture2D<float4> source : register(t0);
            RWTexture2D<float4> destination : register(u0);
            cbuffer Display : register(b0) { float headroom; float minimap; };
            float linearize(float channel) {
                return channel <= .04045 ? channel / 12.92 : pow((channel + .055) / 1.055, 2.4);
            }
            [numthreads(8, 8, 1)]
            void main(uint3 id : SV_DispatchThreadID) {
                uint width, height;
                destination.GetDimensions(width, height);
                if (id.x >= width || id.y >= height) return;
                float4 pixel = source.Load(int3(id.xy, 0));
                if (minimap > 0) {
                    float radius = length((float2(id.xy) + .5) / float2(width, height) * 2 - 1);
                    float alpha = radius < .91333
                        ? lerp(1., .85, saturate((radius - .86667) / (.91333 - .86667)))
                        : radius < .96
                        ? lerp(.85, .35, (radius - .91333) / (.96 - .91333))
                        : lerp(.35, 0., saturate((radius - .96) / .04));
                    pixel *= alpha;
                }
                if (headroom <= 1) {
                    destination[id.xy] = pixel;
                    return;
                }
                float3 rgb = pixel.rgb / max(pixel.a, .00001);
                float3 rgb_linear = float3(linearize(rgb.r), linearize(rgb.g), linearize(rgb.b));
                float peak = max(max(rgb_linear.r, rgb_linear.g), rgb_linear.b);
                destination[id.xy] = float4(rgb_linear * (1 + (headroom - 1) * peak * peak) * pixel.a, pixel.a);
            })", "cs_5_0");
        ID3D11ComputeShader* raw_shader = nullptr;
        check(gpu->CreateComputeShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, &raw_shader), "Create native map display shader");
        compute.reset(raw_shader);
        D3D11_BUFFER_DESC description{};
        description.ByteWidth = 16;
        description.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        ID3D11Buffer* raw_buffer = nullptr;
        check(gpu->CreateBuffer(&description, nullptr, &raw_buffer), "Create native map display parameters");
        constants.reset(raw_buffer);
        ID3D11DeviceContext* raw_context = nullptr;
        gpu->GetImmediateContext(&raw_context);
        context.reset(raw_context);
    }

    struct Surface {
        Com<ID3D11Texture2D> texture;
        Com<ID3D11UnorderedAccessView> view;
        Handle shared;
        UINT width, height;
        DXGI_FORMAT format;
    };

    Surface make_surface(UINT width, UINT height, DXGI_FORMAT format = DXGI_FORMAT_R16G16B16A16_FLOAT) {
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
        desc.Format = format;
        desc.BindFlags = D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE;
        desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
        ID3D11Texture2D* raw_texture = nullptr;
        check(gpu->CreateTexture2D(&desc, nullptr, &raw_texture), "Create native map display texture");
        Com<ID3D11Texture2D> texture(raw_texture);
        ID3D11UnorderedAccessView* raw_view = nullptr;
        check(gpu->CreateUnorderedAccessView(texture.get(), nullptr, &raw_view), "Create native map display texture view");
        Com<ID3D11UnorderedAccessView> view(raw_view);
        IDXGIResource1* resource = nullptr;
        check(texture->QueryInterface(IID_PPV_ARGS(&resource)), "Open native map display sharing interface");
        Com<IDXGIResource1> shared(resource);
        HANDLE handle = nullptr;
        check(shared->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ, nullptr, &handle), "Share native map display texture");
        return {std::move(texture), std::move(view), Handle(handle), width, height, format};
    }

    void draw(ID3D11Texture2D* source, const Surface& target, float headroom, bool minimap = false) {
        ID3D11ShaderResourceView* raw_source = nullptr;
        check(gpu->CreateShaderResourceView(source, nullptr, &raw_source), "Create native map display source view");
        const Com<ID3D11ShaderResourceView> source_view(raw_source);
        IDXGIKeyedMutex* raw_mutex = nullptr;
        check(target.texture->QueryInterface(IID_PPV_ARGS(&raw_mutex)), "Get native map display texture mutex");
        const Com<IDXGIKeyedMutex> mutex(raw_mutex);
        if (mutex->AcquireSync(0, 1000) != S_OK) throw std::runtime_error("Native HDR texture is still in use");
        auto* output = target.view.get();
        auto* params = constants.get();
        const float values[]{std::clamp(headroom, 1.f, 16.f), minimap ? 1.f : 0.f, 0, 0};
        context->UpdateSubresource(params, 0, nullptr, values, 0, 0);
        context->CSSetShader(compute.get(), nullptr, 0);
        context->CSSetShaderResources(0, 1, &raw_source);
        context->CSSetUnorderedAccessViews(0, 1, &output, nullptr);
        context->CSSetConstantBuffers(0, 1, &params);
        context->Dispatch((target.width + 7) / 8, (target.height + 7) / 8, 1);
        raw_source = nullptr;
        output = nullptr;
        context->CSSetShaderResources(0, 1, &raw_source);
        context->CSSetUnorderedAccessViews(0, 1, &output, nullptr);
        context->Flush();
        check(mutex->ReleaseSync(0), "Release native map display texture");
    }

private:
    ID3D11Device1* gpu;
    Com<ID3D11ComputeShader> compute;
    Com<ID3D11Buffer> constants;
    Com<ID3D11DeviceContext> context;
};

class OverlayBlend {
public:
    OverlayBlend(ID3D11Device1* device, ID3D11Texture2D* overlay, UINT width, UINT height)
        : device(device), viewport{0, 0, static_cast<float>(width), static_cast<float>(height), 0, 1} {
        const auto vertex_code = shader(R"(
            struct Vertex {float4 position : SV_Position; float2 uv : TEXCOORD0;};
            Vertex main(uint id : SV_VertexID) {
                Vertex vertex;
                vertex.uv = float2(id == 1 ? 2 : 0, id == 2 ? 2 : 0);
                vertex.position = float4(vertex.uv * float2(2, -2) + float2(-1, 1), 0, 1);
                return vertex;
            })", "vs_4_0");
        const auto pixel_code = shader(R"(
            Texture2D<float4> overlay : register(t0);
            SamplerState overlaySampler : register(s0);
            // Match the vertex shader's output register layout, including SV_Position.
            struct Vertex {float4 position : SV_Position; float2 uv : TEXCOORD0;};
            float4 main(Vertex input) : SV_Target {
                float4 pixel = overlay.Sample(overlaySampler, input.uv);
                if (pixel.a == 0.0) discard;
                return pixel;
            })", "ps_4_0");
        ID3D11VertexShader* raw_vertex = nullptr;
        check(device->CreateVertexShader(vertex_code->GetBufferPointer(), vertex_code->GetBufferSize(),
                                         nullptr, &raw_vertex), "Create overlay vertex shader");
        vertex.reset(raw_vertex);
        ID3D11PixelShader* raw_pixel = nullptr;
        check(device->CreatePixelShader(pixel_code->GetBufferPointer(), pixel_code->GetBufferSize(),
                                        nullptr, &raw_pixel), "Create overlay pixel shader");
        pixel.reset(raw_pixel);
        D3D11_SAMPLER_DESC sampler_desc{};
        sampler_desc.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
        sampler_desc.AddressU = sampler_desc.AddressV = sampler_desc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        sampler_desc.ComparisonFunc = D3D11_COMPARISON_NEVER;
        ID3D11SamplerState* raw_sampler = nullptr;
        check(device->CreateSamplerState(&sampler_desc, &raw_sampler), "Create overlay sampler");
        sampler.reset(raw_sampler);
        D3D11_BLEND_DESC desc{};
        // Chromium paints premultiplied RGB. Transparent pixels contribute zero.
        desc.RenderTarget[0] = {TRUE, D3D11_BLEND_ONE, D3D11_BLEND_INV_SRC_ALPHA, D3D11_BLEND_OP_ADD,
                              D3D11_BLEND_ONE, D3D11_BLEND_INV_SRC_ALPHA, D3D11_BLEND_OP_ADD,
                              D3D11_COLOR_WRITE_ENABLE_ALL};
        ID3D11BlendState* raw_blend = nullptr;
        check(device->CreateBlendState(&desc, &raw_blend), "Create premultiplied blend state");
        blend.reset(raw_blend);
        D3D11_RASTERIZER_DESC raster_desc{};
        raster_desc.FillMode = D3D11_FILL_SOLID;
        raster_desc.CullMode = D3D11_CULL_NONE;
        raster_desc.DepthClipEnable = TRUE;
        raster_desc.ScissorEnable = TRUE;
        ID3D11RasterizerState* raw_raster = nullptr;
        check(device->CreateRasterizerState(&raster_desc, &raw_raster), "Create overlay rasterizer");
        raster.reset(raw_raster);
        if (overlay) set_overlay(overlay);
        ID3D11DeviceContext* raw_context = nullptr;
        device->GetImmediateContext(&raw_context);
        context.reset(raw_context);
    }

    void set_overlay(ID3D11Texture2D* overlay) {
        clear_overlay();
        ID3D11ShaderResourceView* raw = nullptr;
        check(device->CreateShaderResourceView(overlay, nullptr, &raw), "Create overlay shader view");
        overlay_view.reset(raw);
        ++views_created;
    }

    void clear_overlay() {
        shared_source = nullptr;
        shared_mutex.reset();
        overlay_view.reset();
    }

    UINT overlay_views_created() const { return views_created; }

    bool draw_shared(ID3D11Texture2D* source, ID3D11Texture2D* background, UINT top, bool cropped, UINT band, UINT rows) {
        if (source != shared_source) {
            clear_overlay();
            ID3D11ShaderResourceView* raw_view = nullptr;
            if (FAILED(device->CreateShaderResourceView(source, nullptr, &raw_view))) return false;
            overlay_view.reset(raw_view);
            IDXGIKeyedMutex* raw_mutex = nullptr;
            source->QueryInterface(IID_PPV_ARGS(&raw_mutex));
            shared_mutex.reset(raw_mutex);
            shared_source = source;
            ++views_created;
        }
        auto* mutex = shared_mutex.get();
        if (mutex && mutex->AcquireSync(0, 1000) != S_OK) throw std::runtime_error("Acquire shared overlay failed");
        try {
            draw(background, top, cropped, band, rows);
        } catch (...) {
            if (mutex) mutex->ReleaseSync(0);
            throw;
        }
        // Without a mutex, the caller keeps the producer handle alive until NV12 conversion completes.
        if (mutex) {
            context->Flush();
            check(mutex->ReleaseSync(0), "Release shared overlay");
        }
        return true;
    }

    void draw(ID3D11Texture2D* background, UINT top = 0, bool cropped = false, UINT band = 0, UINT rows = 1) {
        if (background != background_texture) {
            ID3D11RenderTargetView* raw = nullptr;
            check(device->CreateRenderTargetView(background, nullptr, &raw), "Create composite render target");
            background_target.reset(raw);
            background_texture = background;
        }
        auto* raw_target = background_target.get();
        context->OMSetRenderTargets(1, &raw_target, nullptr);
        context->OMSetBlendState(blend.get(), nullptr, 0xffffffff);
        auto view_port = viewport;
        if (cropped) {
            view_port.TopLeftY = static_cast<float>(top);
            view_port.Height -= view_port.TopLeftY;
            view_port.TopLeftY -= view_port.Height * band;
            view_port.Height *= rows;
        }
        context->RSSetViewports(1, &view_port);
        const D3D11_RECT region{0, static_cast<LONG>(top), static_cast<LONG>(viewport.Width), static_cast<LONG>(viewport.Height)};
        context->RSSetState(raster.get());
        context->RSSetScissorRects(1, &region);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vertex.get(), nullptr, 0);
        context->PSSetShader(pixel.get(), nullptr, 0);
        auto* view = overlay_view.get();
        auto* sampled = sampler.get();
        context->PSSetSamplers(0, 1, &sampled);
        context->PSSetShaderResources(0, 1, &view);
        context->Draw(3, 0);
        view = nullptr;
        context->PSSetShaderResources(0, 1, &view);
        context->OMSetRenderTargets(0, nullptr, nullptr);
        context->RSSetState(nullptr);
    }

private:
    ID3D11Device1* device;
    D3D11_VIEWPORT viewport;
    Com<ID3D11DeviceContext> context;
    Com<ID3D11VertexShader> vertex;
    Com<ID3D11PixelShader> pixel;
    Com<ID3D11BlendState> blend;
    Com<ID3D11RasterizerState> raster;
    Com<ID3D11SamplerState> sampler;
    Com<ID3D11ShaderResourceView> overlay_view;
    ID3D11Texture2D* shared_source = nullptr;
    Com<IDXGIKeyedMutex> shared_mutex;
    UINT views_created = 0;
    ID3D11Texture2D* background_texture = nullptr;
    Com<ID3D11RenderTargetView> background_target;
};

Com<ID3D11Texture2D> test_overlay(ID3D11Device1* target, UINT width, UINT height) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
    ID3D11Texture2D* raw = nullptr;
    check(target->CreateTexture2D(&desc, nullptr, &raw), "Create diagnostic overlay texture");
    Com<ID3D11Texture2D> texture(raw);
    ID3D11RenderTargetView* raw_view = nullptr;
    check(target->CreateRenderTargetView(texture.get(), nullptr, &raw_view), "Create diagnostic overlay surface");
    Com<ID3D11RenderTargetView> view(raw_view);
    ID3D11DeviceContext1* raw_context = nullptr;
    target->GetImmediateContext1(&raw_context);
    Com<ID3D11DeviceContext1> context(raw_context);
    constexpr float transparent[]{0, 0, 0, 0};
    constexpr float half_red[]{0.5f, 0, 0, 0.5f};
    constexpr float opaque_green[]{0, 1, 0, 1};
    const RECT left{0, 0, static_cast<LONG>(width / 3), static_cast<LONG>(height)};
    const RECT middle{left.right, 0, static_cast<LONG>(2 * width / 3), left.bottom};
    context->ClearRenderTargetView(view.get(), transparent);
    context->ClearView(view.get(), half_red, &left, 1);
    context->ClearView(view.get(), opaque_green, &middle, 1);
    return texture;
}

struct MediaFoundation {
    MediaFoundation() {
        check(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
        const auto status = MFStartup(MF_VERSION);
        if (FAILED(status)) CoUninitialize();
        check(status, "MFStartup");
    }
    ~MediaFoundation() { MFShutdown(); CoUninitialize(); }
};

Com<IMFMediaType> video_type(REFGUID subtype, UINT width, UINT height, UINT rate, UINT rate_denominator) {
    IMFMediaType* raw = nullptr;
    check(MFCreateMediaType(&raw), "MFCreateMediaType");
    Com<IMFMediaType> type(raw);
    check(type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), "Set major type");
    check(type->SetGUID(MF_MT_SUBTYPE, subtype), "Set video subtype");
    check(MFSetAttributeSize(type.get(), MF_MT_FRAME_SIZE, width, height), "Set frame size");
    check(MFSetAttributeRatio(type.get(), MF_MT_FRAME_RATE, rate, rate_denominator), "Set frame rate");
    check(MFSetAttributeRatio(type.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1), "Set pixel aspect");
    check(type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive), "Set progressive scan");
    check(type->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709), "Set YUV matrix");
    check(type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235), "Set nominal range");
    return type;
}

Com<IMFAttributes> media_settings(ID3D11Device1* target) {
    ID3D11Multithread* raw_lock = nullptr;
    check(target->QueryInterface(IID_PPV_ARGS(&raw_lock)), "ID3D11Multithread");
    const Com<ID3D11Multithread> lock(raw_lock);
    lock->SetMultithreadProtected(TRUE);
    UINT token = 0;
    IMFDXGIDeviceManager* raw_manager = nullptr;
    check(MFCreateDXGIDeviceManager(&token, &raw_manager), "MFCreateDXGIDeviceManager");
    const Com<IMFDXGIDeviceManager> manager(raw_manager);
    check(manager->ResetDevice(target, token), "ResetDevice");
    IMFAttributes* raw_settings = nullptr;
    check(MFCreateAttributes(&raw_settings, 4), "MFCreateAttributes");
    Com<IMFAttributes> settings(raw_settings);
    check(settings->SetUnknown(MF_SINK_WRITER_D3D_MANAGER, manager.get()), "Set D3D manager");
    check(settings->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE), "Enable hardware transforms");
    return settings;
}

class EncoderSurfaces {
public:
    static constexpr UINT capacity = 12;

    EncoderSurfaces(ID3D11Device1* target, UINT width, UINT height, UINT fps) {
        const auto settings = media_settings(target);
        IMFDXGIDeviceManager* raw_manager = nullptr;
        check(settings->GetUnknown(MF_SINK_WRITER_D3D_MANAGER, IID_PPV_ARGS(&raw_manager)), "Get allocator D3D manager");
        const Com<IMFDXGIDeviceManager> manager(raw_manager);
        IMFVideoSampleAllocatorEx* raw_allocator = nullptr;
        check(MFCreateVideoSampleAllocatorEx(IID_PPV_ARGS(&raw_allocator)), "MFCreateVideoSampleAllocatorEx");
        allocator.reset(raw_allocator);
        check(allocator->SetDirectXManager(manager.get()), "Set allocator D3D manager");
        IMFAttributes* raw_attributes = nullptr;
        check(MFCreateAttributes(&raw_attributes, 2), "Create allocator attributes");
        const Com<IMFAttributes> attributes(raw_attributes);
        check(attributes->SetUINT32(MF_SA_D3D11_USAGE, D3D11_USAGE_DEFAULT), "Set GPU allocator usage");
        check(attributes->SetUINT32(MF_SA_D3D11_BINDFLAGS, D3D11_BIND_RENDER_TARGET), "Set allocator render-target binding");
        const auto type = video_type(MFVideoFormat_NV12, width, height, fps, 1);
        check(allocator->InitializeSampleAllocatorEx(capacity, capacity, attributes.get(), type.get()), "Initialize encoder surface pool");
    }

    template<class OnFull>
    Com<IMFSample> acquire(OnFull on_full) {
        const auto deadline = GetTickCount64() + 3000;
        for (;;) {
            IMFSample* raw = nullptr;
            const auto status = allocator->AllocateSample(&raw);
            if (status != MF_E_SAMPLEALLOCATOR_EMPTY) {
                check(status, "Allocate encoder sample");
                return Com<IMFSample>(raw);
            }
            if (GetTickCount64() >= deadline) throw std::runtime_error("Encoder did not release an NV12 surface");
            on_full();
            Sleep(1);
        }
    }

private:
    Com<IMFVideoSampleAllocatorEx> allocator;
};

void set_hdr10_media_type(IMFMediaType* type) {
    check(type->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT2020), "Set HDR10 primaries");
    check(type->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_2084), "Set HDR10 transfer");
    check(type->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT2020_10), "Set HDR10 matrix");
    check(type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235), "Set HDR10 nominal range");
}

Com<IMFSinkWriter> create_probe_writer(ID3D11Device1* target, const wchar_t* filename, UINT width, UINT height,
                                      UINT rate, UINT rate_denominator, DWORD& stream, bool throttle = false, UINT bitrate = 8000000,
                                      bool hdr10 = false) {
    const auto settings = media_settings(target);
    // MF_READWRITE_USE_ONLY_HARDWARE_TRANSFORMS is absent from older headers.
    constexpr GUID only_hardware{0xf9074427, 0xbf8b, 0x4f69, {0xbb, 0xaf, 0x52, 0x49, 0x69, 0x05, 0x6f, 0xb6}};
    check(settings->SetUINT32(only_hardware, TRUE), "Require hardware transforms");
    check(settings->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, !throttle), "Set writer throttling");
    if (GetFileAttributesW(filename) != INVALID_FILE_ATTRIBUTES) throw std::runtime_error("Probe output already exists");
    IMFSinkWriter* raw_writer = nullptr;
    check(MFCreateSinkWriterFromURL(filename, nullptr, settings.get(), &raw_writer), "MFCreateSinkWriterFromURL");
    Com<IMFSinkWriter> writer(raw_writer);
    auto encoded = video_type(hdr10 ? MFVideoFormat_HEVC : MFVideoFormat_H264, width, height, rate, rate_denominator);
    if (hdr10) {
        check(encoded->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH265VProfile_Main_420_10), "Set HEVC Main 10 profile");
        set_hdr10_media_type(encoded.get());
    }
    check(encoded->SetUINT32(MF_MT_AVG_BITRATE, bitrate), "Set bitrate");
    check(writer->AddStream(encoded.get(), &stream), hdr10 ? "Add HEVC Main 10 stream" : "Add H.264 stream");
    const auto input = video_type(hdr10 ? MFVideoFormat_P010 : MFVideoFormat_NV12, width, height, rate, rate_denominator);
    if (hdr10) set_hdr10_media_type(input.get());
    IMFAttributes* raw_parameters = nullptr;
    check(MFCreateAttributes(&raw_parameters, 2), "Create encoder parameters");
    const Com<IMFAttributes> parameters(raw_parameters);
    check(parameters->SetUINT32(CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR), "Set encoder rate mode");
    check(parameters->SetUINT32(CODECAPI_AVEncCommonMeanBitRate, bitrate), "Set encoder mean bitrate");
    check(writer->SetInputMediaType(stream, input.get(), parameters.get()), hdr10 ? "Set P010 HDR10 input type" : "Set NV12 input type");
    check(writer->BeginWriting(), "BeginWriting");
    return writer;
}

void write_texture(IMFSinkWriter* writer, DWORD stream, ID3D11Texture2D* texture, UINT subresource,
                   LONGLONG time, LONGLONG duration) {
    IMFMediaBuffer* raw_buffer = nullptr;
    check(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), texture, subresource, FALSE, &raw_buffer), "MFCreateDXGISurfaceBuffer");
    const Com<IMFMediaBuffer> buffer(raw_buffer);
    DWORD length = 0;
    check(buffer->GetMaxLength(&length), "Get video surface length");
    check(buffer->SetCurrentLength(length), "Set video surface length");
    IMFSample* raw_sample = nullptr;
    check(MFCreateSample(&raw_sample), "MFCreateSample");
    const Com<IMFSample> sample(raw_sample);
    check(sample->AddBuffer(buffer.get()), "Attach DXGI texture");
    check(sample->SetSampleTime(time), "Set frame timestamp");
    check(sample->SetSampleDuration(duration), "Set frame duration");
    check(writer->WriteSample(stream, sample.get()), "WriteSample");
}

struct EncoderMediaType {
    double input_rate = 0;
    double output_rate = 0;
    UINT bitrate = 0;
};

EncoderMediaType encoder_media_type(IMFSinkWriter* writer, DWORD stream) {
    EncoderMediaType result;
    IMFTransform* raw = nullptr;
    if (FAILED(writer->GetServiceForStream(stream, GUID_NULL, __uuidof(IMFTransform),
                                           reinterpret_cast<void**>(&raw)))) return result;
    const Com<IMFTransform> encoder(raw);
    const auto frame_rate = [](IMFMediaType* type) {
        UINT numerator = 0, denominator = 0;
        if (FAILED(MFGetAttributeRatio(type, MF_MT_FRAME_RATE, &numerator, &denominator)) || !denominator) return 0.0;
        return static_cast<double>(numerator) / denominator;
    };
    IMFMediaType* type = nullptr;
    if (SUCCEEDED(encoder->GetInputCurrentType(0, &type))) {
        const Com<IMFMediaType> input(type);
        result.input_rate = frame_rate(input.get());
    }
    if (SUCCEEDED(encoder->GetOutputCurrentType(0, &type))) {
        const Com<IMFMediaType> output(type);
        result.output_rate = frame_rate(output.get());
        output->GetUINT32(MF_MT_AVG_BITRATE, &result.bitrate);
    }
    return result;
}

void encode_probe(ID3D11Device1* target, ID3D11Texture2D* texture, const wchar_t* filename) {
    const MediaFoundation mf;
    D3D11_TEXTURE2D_DESC desc{};
    texture->GetDesc(&desc);
    DWORD stream = 0;
    const auto writer = create_probe_writer(target, filename, desc.Width, desc.Height, 60, 1, stream);
    for (LONGLONG frame = 0; frame < 60; ++frame) {
        const auto time = frame * 10000000 / 60;
        write_texture(writer.get(), stream, texture, 0, time, (frame + 1) * 10000000 / 60 - time);
    }
    check(writer->Finalize(), "Finalize H.264 MP4");
}

struct SharedTexture {
    Com<ID3D11Device1> device;
    Com<ID3D11Texture2D> texture;
    UINT adapter;
};

SharedTexture import_texture(HANDLE handle);

void update_overlay(ID3D11Device1* target, ID3D11Texture2D* source,
                    Com<ID3D11Texture2D>& texture) {
    D3D11_TEXTURE2D_DESC desc{};
    source->GetDesc(&desc);
    if (!desc.Width || !desc.Height || desc.MipLevels != 1 || desc.ArraySize != 1 ||
        desc.SampleDesc.Count != 1 || (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM && desc.Format != DXGI_FORMAT_R8G8B8A8_UNORM)) {
        throw std::runtime_error("Unsupported shared overlay texture");
    }
    if (!texture) {
        desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        desc.MiscFlags = 0;
        ID3D11Texture2D* raw_texture = nullptr;
        check(target->CreateTexture2D(&desc, nullptr, &raw_texture), "Create overlay copy");
        texture.reset(raw_texture);
    } else {
        D3D11_TEXTURE2D_DESC previous{};
        texture->GetDesc(&previous);
        if (previous.Format != desc.Format || previous.Width != desc.Width || previous.Height != desc.Height) {
            throw std::runtime_error("Shared overlay dimensions or format changed during export");
        }
    }
    ID3D11DeviceContext* raw_context = nullptr;
    target->GetImmediateContext(&raw_context);
    const Com<ID3D11DeviceContext> context(raw_context);
    IDXGIKeyedMutex* raw_mutex = nullptr;
    source->QueryInterface(IID_PPV_ARGS(&raw_mutex));
    const Com<IDXGIKeyedMutex> mutex(raw_mutex);
    if (mutex && mutex->AcquireSync(0, 1000) != S_OK) throw std::runtime_error("Acquire shared overlay failed");
    context->CopyResource(texture.get(), source);
    if (mutex) {
        context->Flush();
        check(mutex->ReleaseSync(0), "Release shared overlay");
    }
}

Com<ID3D11Texture2D> copy_overlay(ID3D11Device1* target, ID3D11Texture2D* source) {
    Com<ID3D11Texture2D> texture;
    update_overlay(target, source, texture);
    return texture;
}

struct DecodedFrame {
    Com<IMFSample> sample;
    Com<ID3D11Texture2D> texture;
    LONGLONG timestamp;
    LONGLONG duration;
    UINT subresource;
    DXGI_FORMAT format;
};

class VideoInput {
public:
    enum class ColorMode { Sdr, Hdr10 };

    VideoInput(ID3D11Device1* device, const wchar_t* source, ColorMode mode = ColorMode::Sdr) : mode(mode) {
        const auto settings = media_settings(device);
        IMFSourceReader* raw = nullptr;
        check(MFCreateSourceReaderFromURL(source, settings.get(), &raw), "MFCreateSourceReaderFromURL");
        reader.reset(raw);
        check(reader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE), "Disable other input streams");
        check(reader->SetStreamSelection(video, TRUE), "Select video input stream");
        IMFMediaType* raw_native_type = nullptr;
        check(reader->GetNativeMediaType(video, 0, &raw_native_type), "Get source video color information");
        const Com<IMFMediaType> native_type(raw_native_type);
        IMFMediaType* raw_request = nullptr;
        check(MFCreateMediaType(&raw_request), "Create decoder output type");
        const Com<IMFMediaType> request(raw_request);
        check(request->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), "Set decoder major type");
        check(request->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_P010), "Request P010");
        if (FAILED(reader->SetCurrentMediaType(video, nullptr, request.get()))) {
            if (mode == ColorMode::Hdr10) throw std::runtime_error("HDR10 requires hardware P010 decoding");
            check(request->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12), "Request NV12");
            check(reader->SetCurrentMediaType(video, nullptr, request.get()), "Set decoder output type");
        }
        const auto input = current_type();
        check(MFGetAttributeSize(input.get(), MF_MT_FRAME_SIZE, &width, &height), "Read input dimensions");
        check(MFGetAttributeRatio(input.get(), MF_MT_FRAME_RATE, &rate, &denominator), "Read input frame rate");
        if (!width || !height || !rate || !denominator) throw std::runtime_error("Invalid source video format");
        const auto color = [&](REFGUID key) {
            UINT32 value = 0;
            if (FAILED(native_type->GetUINT32(key, &value)) || !value) input->GetUINT32(key, &value);
            return value;
        };
        const auto transfer = color(MF_MT_TRANSFER_FUNCTION);
        if (mode == ColorMode::Hdr10) {
            if (transfer != MFVideoTransFunc_2084 || color(MF_MT_VIDEO_PRIMARIES) != MFVideoPrimaries_BT2020)
                throw std::runtime_error("HDR10 requires a source tagged with PQ and BT.2020");
            const auto matrix = color(MF_MT_YUV_MATRIX);
            const auto range = color(MF_MT_VIDEO_NOMINAL_RANGE);
            if ((matrix && matrix != MFVideoTransferMatrix_BT2020_10) || (range && range != MFNominalRange_16_235))
                throw std::runtime_error("HDR10 requires limited-range BT.2020 nonconstant-luminance YUV");
        } else if (transfer == MFVideoTransFunc_2084 || transfer == MFVideoTransFunc_HLG) {
            throw std::runtime_error("HDR sources are not supported by the GPU compositor");
        }
    }

    void seek(LONGLONG timestamp) {
        PROPVARIANT position{};
        position.vt = VT_I8;
        position.hVal.QuadPart = timestamp;
        check(reader->SetCurrentPosition(GUID_NULL, position), "Seek source video");
    }

    std::optional<DecodedFrame> next() {
        for (;;) {
            DWORD flags = 0;
            LONGLONG timestamp = 0;
            IMFSample* raw_sample = nullptr;
            check(reader->ReadSample(video, 0, nullptr, &flags, &timestamp, &raw_sample), "Decode video frame");
            Com<IMFSample> sample(raw_sample);
            if (flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED) {
                const auto changed = current_type();
                UINT changed_width = 0, changed_height = 0;
                check(MFGetAttributeSize(changed.get(), MF_MT_FRAME_SIZE, &changed_width, &changed_height), "Read updated dimensions");
                MFVideoArea aperture{};
                const bool padded = changed_width >= width && changed_height >= height &&
                    SUCCEEDED(changed->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE, reinterpret_cast<UINT8*>(&aperture), sizeof(aperture), nullptr)) &&
                    aperture.OffsetX.value == 0 && aperture.OffsetX.fract == 0 &&
                    aperture.OffsetY.value == 0 && aperture.OffsetY.fract == 0 &&
                    aperture.Area.cx == static_cast<LONG>(width) && aperture.Area.cy == static_cast<LONG>(height);
                if ((changed_width != width || changed_height != height) && !padded) {
                    throw std::runtime_error("Source video dimensions changed from " + std::to_string(width) + "x"
                        + std::to_string(height) + " to " + std::to_string(changed_width) + "x" + std::to_string(changed_height));
                }
            }
            if (!sample) {
                if (flags & MF_SOURCE_READERF_ENDOFSTREAM) return {};
                continue;
            }
            IMFMediaBuffer* raw_buffer = nullptr;
            check(sample->GetBufferByIndex(0, &raw_buffer), "Get decoded video buffer");
            const Com<IMFMediaBuffer> buffer(raw_buffer);
            IMFDXGIBuffer* raw_dxgi = nullptr;
            check(buffer->QueryInterface(IID_PPV_ARGS(&raw_dxgi)), "Decode did not return a GPU texture");
            const Com<IMFDXGIBuffer> dxgi(raw_dxgi);
            ID3D11Texture2D* raw_texture = nullptr;
            check(dxgi->GetResource(IID_PPV_ARGS(&raw_texture)), "Open decoded video texture");
            Com<ID3D11Texture2D> texture(raw_texture);
            D3D11_TEXTURE2D_DESC desc{};
            texture->GetDesc(&desc);
            if (desc.Format != DXGI_FORMAT_NV12 && desc.Format != DXGI_FORMAT_P010) throw std::runtime_error("Unsupported decoder texture format");
            if (mode == ColorMode::Hdr10 && desc.Format != DXGI_FORMAT_P010) throw std::runtime_error("HDR10 decoder did not return P010");
            UINT subresource = 0;
            check(dxgi->GetSubresourceIndex(&subresource), "Read decoder surface index");
            LONGLONG duration = 0;
            if (FAILED(sample->GetSampleDuration(&duration)) || duration <= 0) duration = 10000000LL * denominator / rate;
            return DecodedFrame{std::move(sample), std::move(texture), timestamp, duration, subresource, desc.Format};
        }
    }

    UINT width = 0, height = 0, rate = 0, denominator = 0;

private:
    Com<IMFMediaType> current_type() {
        IMFMediaType* raw = nullptr;
        check(reader->GetCurrentMediaType(video, &raw), "Get decoder output type");
        return Com<IMFMediaType>(raw);
    }

    static constexpr DWORD video = MF_SOURCE_READER_FIRST_VIDEO_STREAM;
    ColorMode mode;
    Com<IMFSourceReader> reader;
};

void transcode_hdr10(const wchar_t* source, const wchar_t* destination, bool probe_overlay = false) {
    const MediaFoundation media;
    const auto target = device();
    VideoInput input(target.get(), source, VideoInput::ColorMode::Hdr10);
    auto frame = input.next();
    if (!frame) throw std::runtime_error("No HDR10 video frames decoded");
    const auto start = frame->timestamp;
    DWORD stream = 0;
    const auto writer = create_probe_writer(target.get(), destination, input.width, input.height,
        input.rate, input.denominator, stream, false, 8'000'000, true);
    std::optional<Hdr10Overlay> blend;
    Com<ID3D11Texture2D> artwork;
    if (probe_overlay) {
        blend.emplace(target.get());
        std::vector<uint32_t> pixels(static_cast<size_t>(input.width) * input.height);
        for (UINT y = input.height / 4; y < input.height / 2; ++y)
            for (UINT x = input.width / 4; x < input.width / 2; ++x)
                pixels[y * input.width + x] = 0xff00ff00;
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = input.width;
        desc.Height = input.height;
        desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        const D3D11_SUBRESOURCE_DATA data{pixels.data(), input.width * 4, 0};
        ID3D11Texture2D* raw = nullptr;
        check(target->CreateTexture2D(&desc, &data, &raw), "Create HDR10 probe artwork");
        artwork.reset(raw);
    }
    size_t frames = 0;
    do {
        auto composited = blend ? blend->draw(frame->texture.get(), frame->subresource, artwork.get(), input.width, input.height) : nullptr;
        write_texture(writer.get(), stream, composited ? composited.get() : frame->texture.get(),
            composited ? 0 : frame->subresource, frame->timestamp - start, frame->duration);
        ++frames;
        frame.reset();
        frame = input.next();
    } while (frame);
    check(writer->Finalize(), "Finalize HDR10 transcode");
    std::cout << "Native HDR10 transcode finished " << frames << " P010 frames.\n";
}

void transcode_probe(const wchar_t* source, const wchar_t* output, bool composite, HANDLE handle = nullptr) {
    const MediaFoundation mf;
    auto shared = handle ? import_texture(handle) : SharedTexture{device(), nullptr, 0};
    const auto& target = shared.device;
    VideoInput input(target.get(), source);
    std::optional<OverlayBlend> overlay;
    if (composite) {
        const auto texture = shared.texture ? copy_overlay(target.get(), shared.texture.get())
                                            : test_overlay(target.get(), input.width, input.height);
        overlay.emplace(target.get(), texture.get(), input.width, input.height);
    }
    DWORD stream = 0;
    const auto writer = create_probe_writer(target.get(), output, input.width, input.height, input.rate, input.denominator, stream);
    LONGLONG first_time = 0;
    UINT frames = 0;
    DXGI_FORMAT source_format = DXGI_FORMAT_UNKNOWN;
    while (frames < 60) {
        const auto frame = input.next();
        if (!frame) break;
        source_format = frame->format;
        auto converted = convert_texture(target.get(), frame->texture.get(), frame->subresource, input.width, input.height,
                                         overlay ? DXGI_FORMAT_B8G8R8A8_UNORM : DXGI_FORMAT_NV12);
        if (overlay) {
            overlay->draw(converted.get());
            converted = convert_texture(target.get(), converted.get());
        }
        if (!frames) first_time = frame->timestamp;
        write_texture(writer.get(), stream, converted.get(), 0, frame->timestamp - first_time, frame->duration);
        ++frames;
    }
    if (!frames) throw std::runtime_error("No source video frames decoded");
    check(writer->Finalize(), "Finalize transcoded H.264 MP4");
    std::cout << "{\"decodedGpuFrames\":" << frames << ",\"sourceDxgiFormat\":" << source_format
              << ",\"width\":" << input.width << ",\"height\":" << input.height
              << ",\"gpuComposite\":" << (composite ? "true" : "false")
              << ",\"sharedOverlay\":" << (handle ? "true" : "false") << "}\n";
}

SharedTexture import_texture(HANDLE handle) {
    IDXGIFactory1* raw = nullptr;
    check(CreateDXGIFactory1(IID_PPV_ARGS(&raw)), "CreateDXGIFactory1");
    Com<IDXGIFactory1> factory(raw);
    std::string last_error = "No DXGI adapter";
    for (UINT index = 0;; ++index) {
        IDXGIAdapter1* candidate = nullptr;
        const auto status = factory->EnumAdapters1(index, &candidate);
        if (status == DXGI_ERROR_NOT_FOUND) break;
        check(status, "EnumAdapters1");
        Com<IDXGIAdapter1> adapter(candidate);
        try {
            auto target = device(adapter.get());
            auto texture = open_texture(target.get(), handle);
            return {std::move(target), std::move(texture), index};
        } catch (const std::exception& error) {
            last_error = error.what();
        }
    }
    throw std::runtime_error(last_error);
}

void inspect(HANDLE handle, const wchar_t* output) {
    const auto shared = import_texture(handle);
    const auto converted = convert_texture(shared.device.get(), shared.texture.get());
    if (output) encode_probe(shared.device.get(), converted.get(), output);
    D3D11_TEXTURE2D_DESC desc{};
    shared.texture->GetDesc(&desc);
    std::cout << "{\"adapter\":" << shared.adapter << ",\"width\":" << desc.Width
              << ",\"height\":" << desc.Height << ",\"format\":" << desc.Format
              << ",\"convertedFormat\":\"NV12\"";
    if (output) std::cout << ",\"encodedFrames\":60";
    std::cout << "}\n";
}

struct TestTexture {
    Com<ID3D11Texture2D> texture;
    Handle handle;
};

TestTexture shared_test_texture(ID3D11Device1* source, const float* color, bool scaled = false,
                                UINT top = 0, bool cropped = false, UINT rows = 1) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = scaled ? 2880 : 1920;
    const UINT full_height = scaled ? 1620 : 1080;
    const UINT scaled_top = top * full_height / 1080;
    desc.Height = cropped ? full_height - scaled_top : full_height;
    desc.Height *= rows;
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.SampleDesc.Count = 1;
    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
    desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
    ID3D11Texture2D* texture = nullptr;
    check(source->CreateTexture2D(&desc, nullptr, &texture), "CreateTexture2D");
    Com<ID3D11Texture2D> owned(texture);
    ID3D11RenderTargetView* raw_view = nullptr;
    check(source->CreateRenderTargetView(owned.get(), nullptr, &raw_view), "CreateRenderTargetView");
    const Com<ID3D11RenderTargetView> view(raw_view);
    IDXGIKeyedMutex* raw_mutex = nullptr;
    check(owned->QueryInterface(IID_PPV_ARGS(&raw_mutex)), "IDXGIKeyedMutex");
    const Com<IDXGIKeyedMutex> mutex(raw_mutex);
    ID3D11DeviceContext* raw_context = nullptr;
    source->GetImmediateContext(&raw_context);
    const Com<ID3D11DeviceContext> context(raw_context);
    if (mutex->AcquireSync(0, 1000) != S_OK) throw std::runtime_error("AcquireSync test texture failed");
    context->ClearRenderTargetView(view.get(), color);
    if (top || rows > 1) {
        ID3D11DeviceContext1* raw_context1 = nullptr;
        check(context->QueryInterface(IID_PPV_ARGS(&raw_context1)), "Get test ClearView context");
        const Com<ID3D11DeviceContext1> context1(raw_context1);
        const auto origin = static_cast<LONG>(cropped ? 0 : scaled_top);
        const auto remaining = static_cast<LONG>(full_height - scaled_top);
        const auto width = static_cast<LONG>(desc.Width);
        const float band_colors[][4] = {{.75f, 0, 0, 1}, {0, 0, .75f, 1}, {.75f, .75f, 0, 1}};
        for (LONG band = 1; band < static_cast<LONG>(rows); ++band) {
            const D3D11_RECT rect{0, remaining * band, width, remaining * (band + 1)};
            context1->ClearView(view.get(), band_colors[band - 1], &rect, 1);
        }
        const D3D11_RECT translucent{width / 8, origin + remaining / 8, width / 2, origin + remaining / 3};
        const D3D11_RECT transparent{width / 2, origin + remaining / 2, width * 7 / 8, origin + remaining * 7 / 8};
        const float half_blue[]{0.0f, 0.0f, 0.5f, 0.5f};
        const float empty[]{0.0f, 0.0f, 0.0f, 0.0f};
        context1->ClearView(view.get(), half_blue, &translucent, 1);
        context1->ClearView(view.get(), empty, &transparent, 1);
    }
    context->Flush();
    check(mutex->ReleaseSync(0), "ReleaseSync test texture");
    IDXGIResource1* resource = nullptr;
    check(owned->QueryInterface(IID_PPV_ARGS(&resource)), "IDXGIResource1");
    Com<IDXGIResource1> shared(resource);
    HANDLE handle = nullptr;
    check(shared->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ, nullptr, &handle), "CreateSharedHandle");
    return {std::move(owned), Handle(handle)};
}

void self_test(const wchar_t* output, const wchar_t* source_video = nullptr, UINT frame_count = 0,
               UINT overlay_top = 0, bool cropped = false, bool mixed = false, bool reuse = false, UINT rows = 1) {
    if (frame_count > 3600) throw std::runtime_error("Diagnostic frame count exceeds 3600");
    if (overlay_top >= 1080) throw std::runtime_error("Diagnostic overlay top must be below 1080");
    const bool stream = frame_count != 0;
    const auto source = device();
    const float green[]{0.0f, 0.75f, 0.0f, 1.0f};
    const float red[]{0.75f, 0.0f, 0.0f, 1.0f};
    const auto exported = shared_test_texture(source.get(), green, stream, overlay_top, cropped, rows);
    const auto alternate = stream && rows == 1 ? shared_test_texture(source.get(), red, true, overlay_top, cropped) : TestTexture{};
    wchar_t executable[32768];
    const auto length = GetModuleFileNameW(nullptr, executable, ARRAYSIZE(executable));
    if (length == 0 || length >= ARRAYSIZE(executable)) throw std::runtime_error("GetModuleFileNameW failed");
    const auto share = std::to_wstring(GetCurrentProcessId()) + L" "
        + std::to_wstring(reinterpret_cast<std::uintptr_t>(exported.handle.get()));
    std::wstring command = L"\"" + std::wstring(executable, length) + L"\" ";
    if (stream) command += L"--stream-composite \"" + std::wstring(source_video) + L"\" \"" + output + L"\" "
        + std::to_wstring(GetCurrentProcessId()) + L" 60 " + std::to_wstring(frame_count) + L" 4000000";
    else if (source_video) command += L"--composite-shared-probe \"" + std::wstring(source_video) + L"\" \"" + output + L"\" " + share;
    else {
        command += share;
        if (output) command += L" \"" + std::wstring(output) + L"\"";
    }
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    Handle pipe_reader, pipe_writer;
    if (stream) {
        SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        HANDLE reader = nullptr, writer = nullptr;
        if (!CreatePipe(&reader, &writer, &attributes, 0)) throw std::runtime_error("CreatePipe failed");
        pipe_reader.reset(reader);
        pipe_writer.reset(writer);
        if (!SetHandleInformation(writer, HANDLE_FLAG_INHERIT, 0)) throw std::runtime_error("SetHandleInformation failed");
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = reader;
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    }
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(executable, command.data(), nullptr, nullptr, TRUE, 0, nullptr, nullptr, &startup, &process)) {
        throw std::runtime_error("CreateProcessW failed: " + std::to_string(GetLastError()));
    }
    const Handle child(process.hProcess);
    const Handle thread(process.hThread);
    if (stream) {
        pipe_reader.reset();
        std::string commands;
        for (UINT frame = 0; frame < frame_count; ++frame) {
            const auto& overlay = frame % 2 && rows == 1 ? alternate : exported;
            const auto handle = mixed && frame % 3 == 0 ? 0 : reinterpret_cast<std::uintptr_t>(overlay.handle.get());
            commands += "frame " + std::to_string(frame) + " "
                + ((rows > 1 ? frame % rows != 0 : reuse && frame % 2) ? "reuse" : std::to_string(handle)) + " "
                + std::to_string(overlay_top)
                + (rows > 1 ? " cropped " + std::to_string(rows) + " " + std::to_string(frame % rows) + "\n"
                            : cropped ? " cropped\n" : "\n");
        }
        DWORD written = 0;
        if (!WriteFile(pipe_writer.get(), commands.data(), static_cast<DWORD>(commands.size()), &written, nullptr)
            || written != commands.size()) {
            TerminateProcess(child.get(), 1);
            throw std::runtime_error("Cannot send test frame commands");
        }
        pipe_writer.reset();
    }
    if (WaitForSingleObject(child.get(), stream ? 60000 : 10000) != WAIT_OBJECT_0) {
        TerminateProcess(child.get(), 1);
        throw std::runtime_error("Shared texture probe timed out");
    }
    DWORD exit = 1;
    if (!GetExitCodeProcess(child.get(), &exit) || exit != 0) throw std::runtime_error("Shared texture child failed");
}

Handle duplicate_texture(const wchar_t* owner_id, const wchar_t* value) {
    const auto pid = std::stoul(owner_id);
    const Handle owner(OpenProcess(PROCESS_DUP_HANDLE, FALSE, pid));
    if (!owner) throw std::runtime_error("OpenProcess failed: " + std::to_string(GetLastError()));
    HANDLE imported = nullptr;
    if (!DuplicateHandle(owner.get(), reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(std::stoull(value))),
                         GetCurrentProcess(), &imported, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
        throw std::runtime_error("DuplicateHandle failed: " + std::to_string(GetLastError()));
    }
    return Handle(imported);
}

Handle read_overlay_handle(const std::string& line, const wchar_t* owner, UINT expected_frame, UINT& top, bool& cropped, bool& reuse, UINT& band, UINT& rows) {
    std::istringstream command(line);
    std::string operation, handle, row, mode, extra;
    UINT frame = 0;
    if (!(command >> operation >> frame >> handle) || operation != "frame" || frame != expected_frame ||
        (handle != "reuse" && (handle.size() > 20 || handle.find_first_not_of("0123456789") != std::string::npos))) {
        throw std::runtime_error("Invalid or out-of-order overlay command");
    }
    top = 0;
    cropped = false;
    band = 0;
    rows = 1;
    if (command >> row) {
        if (row.size() > 5 || row.find_first_not_of("0123456789") != std::string::npos) {
            throw std::runtime_error("Invalid overlay bounds");
        }
        top = static_cast<UINT>(std::stoul(row));
        if (command >> mode) {
            if (mode != "cropped") throw std::runtime_error("Invalid overlay viewport mode");
            if (command >> extra) {
                std::string index, trailing;
                if ((extra != "2" && extra != "4") || !(command >> index) || index.size() != 1 ||
                    index[0] < '0' || index[0] >= extra[0] || command >> trailing) {
                    throw std::runtime_error("Invalid overlay texture band");
                }
                rows = static_cast<UINT>(extra[0] - '0');
                band = static_cast<UINT>(index[0] - '0');
            }
            cropped = true;
        }
    }
    reuse = handle == "reuse";
    if (reuse || handle == "0") return {};
    return duplicate_texture(owner, std::wstring(handle.begin(), handle.end()).c_str());
}

class ExportMemory {
public:
    explicit ExportMemory(ID3D11Device1* device) {
        IDXGIDevice* raw_device = nullptr;
        if (FAILED(device->QueryInterface(IID_PPV_ARGS(&raw_device)))) return;
        const Com<IDXGIDevice> dxgi(raw_device);
        IDXGIAdapter* raw_adapter = nullptr;
        if (FAILED(dxgi->GetAdapter(&raw_adapter))) return;
        const Com<IDXGIAdapter> base(raw_adapter);
        IDXGIAdapter3* raw_extended = nullptr;
        if (SUCCEEDED(base->QueryInterface(IID_PPV_ARGS(&raw_extended)))) adapter.reset(raw_extended);
    }

    void sample() {
        if (!adapter) return;
        auto local = usage(DXGI_MEMORY_SEGMENT_GROUP_LOCAL);
        auto nonlocal = usage(DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL);
        if (local) local_peak = std::max(local_peak.value_or(0), *local);
        if (nonlocal) nonlocal_peak = std::max(nonlocal_peak.value_or(0), *nonlocal);
    }

    void report(std::ostream& log) {
        PROCESS_MEMORY_COUNTERS_EX counters{};
        if (GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&counters), sizeof(counters))) {
            log << ",\"peakWorkingSetBytes\":" << counters.PeakWorkingSetSize
                << ",\"peakCommitBytes\":" << counters.PeakPagefileUsage;
        }
        if (local_peak) log << ",\"sampledPeakLocalGpuBytes\":" << *local_peak;
        if (nonlocal_peak) log << ",\"sampledPeakNonlocalGpuBytes\":" << *nonlocal_peak;
    }

private:
    std::optional<UINT64> usage(DXGI_MEMORY_SEGMENT_GROUP segment) {
        DXGI_QUERY_VIDEO_MEMORY_INFO info{};
        if (FAILED(adapter->QueryVideoMemoryInfo(0, segment, &info))) return {};
        return info.CurrentUsage;
    }

    Com<IDXGIAdapter3> adapter;
    std::optional<UINT64> local_peak, nonlocal_peak;
};

#ifdef REPLAYMOD_AMF
class AmfVideoWriter {
public:
    AmfVideoWriter(ID3D11Device1* device, const wchar_t* output, UINT width, UINT height, UINT rate, UINT bitrate,
                   bool hevc, std::optional<unsigned> quantizer)
        : library(LoadLibraryExW(L"amfrt64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32), FreeLibrary) {
        if (!library) throw std::runtime_error("Cannot load AMD AMF runtime");
        const auto init = reinterpret_cast<AMFInit_Fn>(GetProcAddress(library.get(), AMF_INIT_FUNCTION_NAME));
        amf::AMFFactory* factory = nullptr;
        if (!init) throw std::runtime_error("AMD AMF initializer is missing");
        require(init(AMF_FULL_VERSION, &factory), "Initialize AMD AMF");
        require(factory->CreateContext(&context), "Create AMD AMF context");
        require(context->InitDX11(device), "Attach AMD AMF to D3D11");
        require(factory->CreateComponent(context, hevc ? AMFVideoEncoder_HEVC : AMFVideoEncoderVCE_AVC, &encoder), "Create AMD encoder");
        require(encoder->SetProperty(hevc ? AMF_VIDEO_ENCODER_HEVC_USAGE : AMF_VIDEO_ENCODER_USAGE, amf_int64{0}), "Set AMF transcoding usage");
        require(encoder->SetProperty(hevc ? AMF_VIDEO_ENCODER_HEVC_FRAMERATE : AMF_VIDEO_ENCODER_FRAMERATE,
                                     AMFConstructRate(rate, 1)), "Set AMF frame rate");
        const auto qp_mode = hevc ? amf_int64{AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_CONSTANT_QP}
                                  : amf_int64{AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD_CONSTANT_QP};
        const auto bitrate_mode = hevc ? amf_int64{AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_LATENCY_CONSTRAINED_VBR}
                                       : amf_int64{AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD_LATENCY_CONSTRAINED_VBR};
        require(encoder->SetProperty(hevc ? AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD : AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD,
                                     quantizer ? qp_mode : bitrate_mode), "Set AMF rate control");
        if (quantizer) {
            require(encoder->SetProperty(hevc ? AMF_VIDEO_ENCODER_HEVC_QP_I : AMF_VIDEO_ENCODER_QP_I,
                                         static_cast<amf_int64>(*quantizer)), "Set AMF intra QP");
            require(encoder->SetProperty(hevc ? AMF_VIDEO_ENCODER_HEVC_QP_P : AMF_VIDEO_ENCODER_QP_P,
                                         static_cast<amf_int64>(*quantizer)), "Set AMF predictive QP");
        } else {
            require(encoder->SetProperty(hevc ? AMF_VIDEO_ENCODER_HEVC_TARGET_BITRATE : AMF_VIDEO_ENCODER_TARGET_BITRATE,
                                         static_cast<amf_int64>(bitrate)), "Set AMF bitrate");
        }
        if (!hevc) require(encoder->SetProperty(AMF_VIDEO_ENCODER_B_PIC_PATTERN, amf_int64{0}), "Disable AMF B-frames");
        require(encoder->Init(amf::AMF_SURFACE_NV12, width, height), "Start AMD encoder");
        if (GetFileAttributesW(output) != INVALID_FILE_ATTRIBUTES) throw std::runtime_error("AMF output already exists");
        file.open(std::filesystem::path(output), std::ios::binary);
        if (!file) throw std::runtime_error("Cannot open AMF output");
    }

    ~AmfVideoWriter() {
        if (encoder) encoder->Terminate();
        if (context) context->Terminate();
    }

    void write(IMFSample* sample, ID3D11Texture2D* texture, LONGLONG time, LONGLONG duration) {
        amf::AMFSurfacePtr surface;
        require(context->CreateSurfaceFromDX11Native(texture, &surface, nullptr), "Wrap D3D11 encoder surface");
        surface->SetPts(time);
        surface->SetDuration(duration);
        const auto deadline = GetTickCount64() + 3000;
        for (;;) {
            const auto status = encoder->SubmitInput(surface);
            if (status != AMF_INPUT_FULL) { require(status, "Submit AMF frame"); break; }
            read();
            if (GetTickCount64() >= deadline) throw std::runtime_error("AMF input queue timed out");
            Sleep(1);
        }
        sample->AddRef();
        pending.emplace_back(sample);
        read();
    }

    void poll() { read(); }

    void finish() {
        const auto deadline = GetTickCount64() + 5000;
        for (;;) {
            const auto status = encoder->Drain();
            if (status != AMF_INPUT_FULL) { require(status, "Drain AMF encoder"); break; }
            read();
            if (GetTickCount64() >= deadline) throw std::runtime_error("AMF drain timed out");
            Sleep(1);
        }
        while (read() != AMF_EOF) {
            if (GetTickCount64() >= deadline) throw std::runtime_error("AMF output timed out");
            Sleep(1);
        }
        file.close();
        if (!pending.empty() || !file) throw std::runtime_error("AMF output is incomplete");
    }

private:
    static void require(AMF_RESULT status, const char* operation) {
        if (status != AMF_OK) throw std::runtime_error(std::string(operation) + " (" + std::to_string(status) + ")");
    }
    AMF_RESULT read() {
        amf::AMFDataPtr packet;
        const auto status = encoder->QueryOutput(&packet);
        if (status != AMF_REPEAT && status != AMF_EOF && status != AMF_NEED_MORE_INPUT) require(status, "Read AMF packet");
        if (packet) {
            amf::AMFBufferPtr buffer(packet);
            if (!buffer || pending.empty()) throw std::runtime_error("Unexpected AMF output packet");
            file.write(static_cast<const char*>(buffer->GetNative()), buffer->GetSize());
            if (!file) throw std::runtime_error("Write AMF packet failed");
            pending.pop_front();
        }
        return status;
    }
    std::unique_ptr<std::remove_pointer_t<HMODULE>, decltype(&FreeLibrary)> library;
    amf::AMFContextPtr context;
    amf::AMFComponentPtr encoder;
    std::deque<Com<IMFSample>> pending;
    std::ofstream file;
};
#endif

std::wstring quote_windows_argument(const std::wstring& argument) {
    std::wstring result = L"\"";
    size_t backslashes = 0;
    for (wchar_t character : argument) {
        if (character == L'\\') {
            ++backslashes;
            continue;
        }
        result.append(character == L'"' ? backslashes * 2 + 1 : backslashes, L'\\');
        backslashes = 0;
        result += character;
    }
    result.append(backslashes * 2, L'\\');
    return result + L'"';
}

class ExportFfmpegProcess {
public:
    ExportFfmpegProcess(const wchar_t* ffmpeg, const std::vector<std::wstring>& arguments, HANDLE input = nullptr)
        : job(CreateJobObjectW(nullptr, nullptr)) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!job || !SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
            throw std::runtime_error("Could not configure FFmpeg process lifetime: " + std::to_string(GetLastError()));
        }
        std::wstring command = quote_windows_argument(ffmpeg) + L" -hide_banner -loglevel error -nostdin -n";
        for (const auto& argument : arguments) command += L" " + quote_windows_argument(argument);
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        if (input) {
            startup.dwFlags = STARTF_USESTDHANDLES;
            startup.hStdInput = input;
            startup.hStdOutput = startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        }
        PROCESS_INFORMATION process{};
        if (!CreateProcessW(ffmpeg, command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED,
                            nullptr, nullptr, &startup, &process)) {
            throw std::runtime_error("Could not start FFmpeg: " + std::to_string(GetLastError()));
        }
        child.reset(process.hProcess);
        const Handle thread(process.hThread);
        if (!AssignProcessToJobObject(job.get(), child.get()) || ResumeThread(thread.get()) == static_cast<DWORD>(-1)) {
            const auto error = GetLastError();
            TerminateProcess(child.get(), 1);
            WaitForSingleObject(child.get(), INFINITE);
            throw std::runtime_error("Could not launch FFmpeg in the export job: " + std::to_string(error));
        }
    }

    void wait(const char* operation) const {
        DWORD status = 0;
        if (WaitForSingleObject(child.get(), INFINITE) != WAIT_OBJECT_0 || !GetExitCodeProcess(child.get(), &status) || status != 0) {
            throw std::runtime_error(std::string(operation) + ": " + std::to_string(status));
        }
    }

private:
    Handle job;
    Handle child;
};

struct SoftwareVideoOptions {
    const wchar_t* ffmpeg;
    std::wstring codec;
    std::wstring rate_control;
    std::wstring preset;
    UINT width, height;
    std::vector<std::wstring> hardware_arguments;
};

class SoftwareVideoWriter {
public:
    SoftwareVideoWriter(ID3D11Device1* device, UINT width, UINT height, UINT fps, UINT bitrate,
                        const wchar_t* output, const SoftwareVideoOptions& options, UINT transparent_top)
        : width(width), input_height(height - transparent_top), transparent(options.codec == L"libvpx-vp9"),
          pixels(static_cast<size_t>(width) * (transparent ? input_height * 4 : input_height + input_height / 2)) {
        if ((width | height) & 1) throw std::runtime_error("Software export requires even video dimensions");
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = input_height;
        desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
        desc.Format = transparent ? DXGI_FORMAT_B8G8R8A8_UNORM : DXGI_FORMAT_NV12;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        ID3D11Texture2D* raw = nullptr;
        check(device->CreateTexture2D(&desc, nullptr, &raw), "Create software encode readback surface");
        staging.reset(raw);
        SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        HANDLE read = nullptr, write = nullptr;
        if (!CreatePipe(&read, &write, &attributes, 1024 * 1024))
            throw std::runtime_error("Could not create software encoder pipe");
        const Handle input(read);
        pipe.reset(write);
        if (!SetHandleInformation(pipe.get(), HANDLE_FLAG_INHERIT, 0))
            throw std::runtime_error("Could not protect software encoder pipe");
        const bool fixed_rate = options.rate_control == L"-";
        if ((!transparent && options.codec != L"libx264" && options.codec != L"libx265") ||
            (options.preset != L"veryfast" && options.preset != L"medium" && options.preset != L"slow"))
            throw std::runtime_error("Invalid software encoder settings");
        if (!fixed_rate) {
            size_t parsed = 0;
            const auto crf = std::stoul(options.rate_control, &parsed);
            if (parsed != options.rate_control.size() || crf > (transparent ? 63u : 51u))
                throw std::runtime_error("Invalid software encoder CRF");
        }
        std::vector<std::wstring> arguments{L"-f", L"rawvideo", L"-pixel_format", transparent ? L"bgra" : L"nv12",
            L"-video_size", std::to_wstring(width) + L"x" + std::to_wstring(input_height),
            L"-framerate", std::to_wstring(fps), L"-i", L"pipe:0", L"-an"};
        if (!options.hardware_arguments.empty()) {
            if (transparent) throw std::runtime_error("Transparent export requires the VP9 encoder");
            arguments.insert(arguments.end(), options.hardware_arguments.begin(), options.hardware_arguments.end());
            if (options.codec == L"libx265") arguments.insert(arguments.end(), {L"-tag:v", L"hvc1"});
        } else if (transparent) {
            if (transparent_top) arguments.insert(arguments.end(), {L"-vf",
                L"format=yuva420p,pad=" + std::to_wstring(width) + L":" + std::to_wstring(height) +
                L":0:" + std::to_wstring(transparent_top) + L":color=black@0"});
            arguments.insert(arguments.end(), {L"-c:v", options.codec});
            arguments.insert(arguments.end(), {L"-pix_fmt", L"yuva420p", L"-auto-alt-ref", L"0",
                L"-row-mt", L"1", L"-deadline", L"good", L"-cpu-used",
                options.preset == L"veryfast" ? L"5" : options.preset == L"slow" ? L"2" : L"4",
                L"-b:v", std::to_wstring(fixed_rate ? bitrate : 0)});
            if (!fixed_rate) arguments.insert(arguments.end(), {L"-crf", options.rate_control});
        } else {
            arguments.insert(arguments.end(), {L"-c:v", options.codec, L"-preset", options.preset,
                fixed_rate ? L"-b:v" : L"-crf", fixed_rate ? std::to_wstring(bitrate) : options.rate_control,
                L"-pix_fmt", L"yuv420p"});
            if (options.codec == L"libx265") arguments.insert(arguments.end(), {L"-tag:v", L"hvc1", L"-x265-params", L"log-level=error"});
        }
        arguments.insert(arguments.end(), {L"-f", transparent ? L"webm" : L"mp4", output});
        encoder.emplace(options.ffmpeg, arguments, input.get());
    }

    void write(ID3D11DeviceContext* context, ID3D11Texture2D* texture, UINT subresource) {
        context->CopySubresourceRegion(staging.get(), 0, 0, 0, 0, texture, subresource, nullptr);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped), "Read frame for FFmpeg encode");
        const auto* data = static_cast<const char*>(mapped.pData);
        const UINT row_bytes = transparent ? width * 4 : width;
        const UINT rows = transparent ? input_height : input_height + input_height / 2;
        for (UINT row = 0; row < rows; ++row)
            std::memcpy(pixels.data() + static_cast<size_t>(row) * row_bytes, data + static_cast<size_t>(row) * mapped.RowPitch, row_bytes);
        context->Unmap(staging.get(), 0);
        if (transparent) {
            auto* bgra = reinterpret_cast<unsigned char*>(pixels.data());
            for (size_t index = 0; index < pixels.size(); index += 4) {
                const unsigned alpha = bgra[index + 3];
                if (alpha == 0 || alpha == 255) continue;
                for (size_t channel = 0; channel < 3; ++channel)
                    bgra[index + channel] = static_cast<unsigned char>(std::min(255u, (bgra[index + channel] * 255u + alpha / 2) / alpha));
            }
        }
        DWORD written = 0;
        if (!WriteFile(pipe.get(), pixels.data(), static_cast<DWORD>(pixels.size()), &written, nullptr) || written != pixels.size())
            throw std::runtime_error("Could not send native frame to FFmpeg: " + std::to_string(GetLastError()));
    }

    void finish() {
        pipe.reset();
        encoder->wait("FFmpeg could not encode the native video");
    }

    size_t frame_bytes() const { return pixels.size(); }

private:
    UINT width, input_height;
    const bool transparent;
    std::vector<char> pixels;
    Com<ID3D11Texture2D> staging;
    Handle pipe;
    std::optional<ExportFfmpegProcess> encoder;
};

void stream_composite(const wchar_t* source, const wchar_t* output, const wchar_t* owner, UINT rate,
                      UINT count, LONGLONG start, UINT bitrate, bool plain_video, bool native_hud = false, bool native_map = false,
                      std::istream& scene = std::cin, bool hdr10 = false, bool hud_grid = false, const SoftwareVideoOptions* software = nullptr) {
    if (!rate || rate > 120 || !count || count > 10000000 || start < 0 || start > 864000000000LL ||
        bitrate < 100000 || bitrate > 200000000) {
        throw std::runtime_error("Invalid GPU export frame range");
    }
    const bool transparent = software && software->codec == L"libvpx-vp9";
    if (hdr10 && !native_map && !plain_video && !hud_grid)
        throw std::runtime_error("HDR10 export requires a native scene");
    using Clock = std::chrono::steady_clock;
    const auto started = Clock::now();
    auto checkpoint = started;
    const auto elapsed = [&] {
        const auto now = Clock::now();
        const auto ms = std::chrono::duration<double, std::milli>(now - checkpoint).count();
        checkpoint = now;
        return ms;
    };
    double overlay_wait_ms = 0, source_ms = 0, blend_ms = 0, conversion_ms = 0, write_ms = 0;
    const MediaFoundation mf;
    const double mf_setup_ms = elapsed();
    UINT overlay_top = 0;
    bool cropped = false;
    bool reuse = false;
    UINT band = 0;
    UINT rows = 1;
    std::optional<InstrumentFrame> instruments;
    std::optional<CompassFrame> compass;
#ifdef REPLAYMOD_NATIVE_MAP
    std::string map_style;
    std::optional<NativeMapRenderer::Camera> rendered_camera;
    std::optional<NativeMapRenderer> map_renderer;
    std::optional<NativeMapRenderer::Frame> map_frame;
    terrain_meter::Meter map_meter;
    std::optional<UINT> last_meter_frame;
#else
    if (native_map) throw std::runtime_error("Build with the MapLibre Native SDK to render maps");
#endif
    std::array<double, 5> map_camera{};
    MinimapTrail map_trail;
    std::vector<TrailSegment> trail_segments;
    bool has_trail_header = false;
    bool draw_map_trail = false;
    MinimapTrail course_track;
    MinimapAttitude attitude;
    bool has_heading_track = false;
    std::optional<std::vector<double>> map_altitudes;
    LocationColumns raw_speed, processed_speed;
    const std::vector<double> no_photos;
    std::optional<TimelineMetrics> speed_metrics;
    std::optional<double> grid_start;
    bool grid_stats = false;
    bool grid_meter_terrain = false;
    double map_timestamp = 0;
#ifdef REPLAYMOD_NATIVE_MAP
    if (native_map && (!std::getline(scene, map_style) || map_style.empty() || map_style.size() > 8 * 1024 * 1024))
        throw std::runtime_error("Missing or invalid native map style");
#endif
    const auto read_instruments = [&](std::istream& fields) {
        std::string clock, speed, altitude, grade, extra;
        if (!(fields >> clock)) throw std::runtime_error("Missing instrument values");
        if (clock == "-") {
            if (fields >> extra) throw std::runtime_error("Unexpected instrument values");
            return;
        }
        if (clock.size() != 8 || clock[2] != ':' || clock[5] != ':' || clock.find_first_not_of("0123456789:") != std::string::npos ||
            !(fields >> speed >> altitude >> grade) || (fields >> extra)) throw std::runtime_error("Invalid instrument values");
        instruments = InstrumentFrame{{clock.begin(), clock.end()}, std::stod(speed), std::stod(altitude), std::stod(grade)};
    };
    const auto read_frame = [&](UINT expected_frame) -> Handle {
        instruments.reset();
        compass.reset();
        const auto generate_grid_frame = [&]() {
            if (map_trail.timeline.empty()) return;
            map_timestamp = *grid_start + expected_frame * 1000. / rate;
            const auto [measured, covered] = speed_metrics->frame(map_timestamp);
            if (!covered) return;
            const auto [altitude, grade, fallback] = map_trail.metrics(map_timestamp, *map_altitudes);
            const double speed = map_trail.timeline.size() == 1 ? 0. : std::isfinite(measured) ? measured : fallback;
            if (native_map) {
                const auto position = map_trail.position(map_timestamp);
                const double course = course_track.course(map_timestamp);
                compass = CompassFrame{attitude.bearing(map_timestamp, course), course};
                map_camera = {position.x, position.y, 16.8 - std::min(speed, 140.) / 42., course, 0.};
            }
            if (grid_stats) {
                const __time64_t timestamp = static_cast<__time64_t>(std::floor(map_timestamp / 1000.));
                std::tm local{};
                if (_localtime64_s(&local, &timestamp))
                    throw std::runtime_error("Could not format native export clock");
                wchar_t clock[9]{};
                std::swprintf(clock, 9, L"%02d:%02d:%02d", local.tm_hour, local.tm_min, local.tm_sec);
                instruments = InstrumentFrame{clock, speed, altitude, grade};
            }
        };
        if (grid_start) {
            generate_grid_frame();
            return {};
        }
        std::string line;
        if (!std::getline(scene, line)) throw std::runtime_error("Overlay stream ended early");
        if (native_map || hud_grid) {
            if (expected_frame == 0 && (line.rfind("trail ", 0) == 0 || line.rfind("camera-track ", 0) == 0)) {
                draw_map_trail = line.rfind("trail ", 0) == 0;
                map_trail.read(scene, line.substr(line.find(' ') + 1));
                if (!std::getline(scene, line)) throw std::runtime_error("Native trail stream ended early");
                has_trail_header = true;
            }
            if (expected_frame == 0 && line == "altitude-track") {
                auto& altitudes = map_altitudes.emplace();
                altitudes.reserve(map_trail.timeline.size());
                for (size_t i = 0; i < map_trail.timeline.size(); ++i) {
                    if (!std::getline(scene, line)) throw std::runtime_error("Native altitude stream ended early");
                    if (line == "-") altitudes.push_back(std::numeric_limits<double>::quiet_NaN());
                    else {
                        size_t parsed;
                        const auto altitude = std::stod(line, &parsed);
                        if (parsed != line.size() || !std::isfinite(altitude)) throw std::runtime_error("Invalid native altitude");
                        altitudes.push_back(altitude);
                    }
                }
                if (!std::getline(scene, line)) throw std::runtime_error("Native altitude stream ended early");
            }
            if (expected_frame == 0 && line.rfind("course-track ", 0) == 0) {
                course_track.read(scene, line.substr(13));
                if (!std::getline(scene, line)) throw std::runtime_error("Native course stream ended early");
            }
            if (expected_frame == 0 && line.rfind("speed-track ", 0) == 0) {
                std::istringstream header(line.substr(12));
                size_t raw_count, processed_count;
                std::array<double, 2> bounds;
                if (!(header >> raw_count >> processed_count >> bounds[0] >> bounds[1]) ||
                    raw_count > 2'000'000 || processed_count > 2'000'000 || !std::isfinite(bounds[0]) ||
                    !std::isfinite(bounds[1]) || bounds[1] < bounds[0] || !map_altitudes)
                    throw std::runtime_error("Invalid native speed header");
                const auto read_points = [&](LocationColumns& points, size_t count) {
                    points.timestamps.resize(count);
                    points.coordinates.resize(count * 2);
                    for (size_t i = 0; i < count; ++i) {
                        auto& time = points.timestamps[i];
                        auto& lon = points.coordinates[i * 2];
                        auto& lat = points.coordinates[i * 2 + 1];
                        if (!(scene >> time >> lon >> lat) || !std::isfinite(time) || !std::isfinite(lon) ||
                            !std::isfinite(lat) || (i && time < points.timestamps[i - 1]))
                            throw std::runtime_error("Invalid native speed point");
                    }
                };
                read_points(raw_speed, raw_count);
                read_points(processed_speed, processed_count);
                if (raw_count || processed_count) scene.ignore(std::numeric_limits<std::streamsize>::max(), '\n');
                if (bounds[0] == 0. && bounds[1] == 0. && !processed_count)
                    bounds.fill(std::numeric_limits<double>::quiet_NaN());
                speed_metrics.emplace(raw_speed, no_photos, &processed_speed, bounds);
                if (!std::getline(scene, line)) throw std::runtime_error("Native speed stream ended early");
            }
            if (expected_frame == 0 && line.rfind("heading-track ", 0) == 0) {
                attitude.read(scene, line.substr(14));
                if (!std::getline(scene, line)) throw std::runtime_error("Native heading stream ended early");
                has_heading_track = true;
            }
            if (expected_frame == 0 && line.rfind("frame-grid ", 0) == 0) {
                std::istringstream header(line.substr(11));
                double first;
                unsigned stats;
                std::string extra;
                if (!(header >> first >> stats) || !std::isfinite(first) || first < -11644473600000. || first > 253402300799999. ||
                    stats > 1 || !speed_metrics || (native_map && map_trail.timeline.empty()))
                    throw std::runtime_error("Invalid native frame grid");
                header >> std::ws;
                if (!header.eof()) {
                    unsigned meter;
                    if (!(header >> meter) || meter > 1 || header >> extra) throw std::runtime_error("Invalid native terrain metering option");
                    grid_meter_terrain = meter != 0;
                }
                grid_start = first;
                grid_stats = stats != 0;
                generate_grid_frame();
                return {};
            }
            if (hud_grid) throw std::runtime_error("Missing native HUD frame grid");
            std::istringstream fields(line);
            std::string operation, longitude;
            UINT frame;
            double heading;
            if (!(fields >> operation >> frame >> longitude) || operation != "map" || frame != expected_frame)
                throw std::runtime_error("Invalid or out-of-order map frame");
            if (longitude == "sample" || longitude == "pose") {
                double speed, course;
                if (!(fields >> map_timestamp) || !std::isfinite(map_timestamp))
                    throw std::runtime_error("Invalid sampled map frame");
                std::array<double, 3> telemetry{};
                if (longitude == "pose" && speed_metrics) {
                    const auto [measured, covered] = speed_metrics->frame(map_timestamp);
                    if (!covered) return {};
                    telemetry = map_trail.metrics(map_timestamp, *map_altitudes);
                    speed = map_trail.timeline.size() == 1 ? 0. : std::isfinite(measured) ? measured : telemetry[2];
                } else if (!(fields >> speed) || !std::isfinite(speed)) throw std::runtime_error("Invalid sampled map speed");
                if (longitude == "pose") {
                    if (course_track.timeline.empty()) throw std::runtime_error("Invalid map pose");
                    course = course_track.course(map_timestamp);
                    if (has_heading_track) heading = attitude.bearing(map_timestamp, course);
                    else {
                        std::string absolute_heading;
                        if (!(fields >> absolute_heading)) throw std::runtime_error("Invalid map pose");
                        size_t parsed = 0;
                        heading = absolute_heading == "-" ? course : std::stod(absolute_heading, &parsed);
                        if (absolute_heading != "-" && parsed != absolute_heading.size()) throw std::runtime_error("Invalid absolute heading");
                    }
                } else if (!(fields >> course >> heading)) throw std::runtime_error("Invalid sampled map frame");
                if (!std::isfinite(course) || !std::isfinite(heading))
                    throw std::runtime_error("Invalid sampled map frame");
                const auto position = map_trail.position(map_timestamp);
                map_camera = {position.x, position.y, 16.8 - std::min(speed, 140.) / 42., course, 0.};
                compass = CompassFrame{heading, course};
                if (longitude == "pose" && map_altitudes) {
                    std::string clock, extra;
                    if (!(fields >> clock) || fields >> extra) throw std::runtime_error("Invalid native instrument clock");
                    if (clock != "-") {
                        if (clock.size() != 8 || clock[2] != ':' || clock[5] != ':' ||
                            clock.find_first_not_of("0123456789:") != std::string::npos) throw std::runtime_error("Invalid native instrument clock");
                        if (!speed_metrics) telemetry = map_trail.metrics(map_timestamp, *map_altitudes);
                        instruments = InstrumentFrame{{clock.begin(), clock.end()}, speed, telemetry[0], telemetry[1]};
                    }
                } else read_instruments(fields);
                return {};
            }
            if (longitude == "-") {
                std::string extra;
                if (fields >> extra) throw std::runtime_error("Unexpected values on a blank map frame");
                return {};
            }
            size_t parsed = 0;
            map_camera[0] = std::stod(longitude, &parsed);
            if (parsed != longitude.size() || !(fields >> map_camera[1] >> map_camera[2] >> map_camera[3] >> map_camera[4] >> heading) || !std::isfinite(heading) ||
                !std::all_of(map_camera.begin(), map_camera.end(), [](double value) { return std::isfinite(value); }))
                throw std::runtime_error("Invalid or out-of-order map frame");
            compass = CompassFrame{heading, map_camera[3]};
            if (has_trail_header && (!(fields >> map_timestamp) || !std::isfinite(map_timestamp)))
                throw std::runtime_error("Invalid map frame timestamp");
            read_instruments(fields);
            return {};
        }
        if (!native_hud) {
            const auto suffix = line.find(" | ");
            if (suffix != std::string::npos) {
                std::istringstream fields(line.substr(suffix + 3));
                CompassFrame value;
                if (plain_video || !(fields >> value.bearing >> value.course) || !std::isfinite(value.bearing) || !std::isfinite(value.course)) {
                    throw std::runtime_error("Invalid compass values");
                }
                compass = value;
                read_instruments(fields);
                line.resize(suffix);
            }
            return read_overlay_handle(line, owner, expected_frame, overlay_top, cropped, reuse, band, rows);
        }
        std::string command;
        UINT frame = 0;
        std::istringstream fields(line);
        if (!(fields >> command >> frame) || command != "hud" || frame != expected_frame)
            throw std::runtime_error("Invalid or out-of-order instrument command");
        read_instruments(fields);
        return {};
    };
    auto handle = plain_video ? decltype(read_frame(0)){} : read_frame(0);
    if (reuse) throw std::runtime_error("Cannot reuse the first overlay frame");
    if (plain_video && handle) throw std::runtime_error("Plain video export cannot accept overlays");
    overlay_wait_ms += elapsed();
    auto shared = handle ? import_texture(handle.get()) : SharedTexture{device(), nullptr, 0};
    const auto& target = shared.device;
    ExportMemory memory(target.get());
    std::optional<VideoInput> input;
    if (!transparent) {
        input.emplace(target.get(), source, hdr10 ? VideoInput::ColorMode::Hdr10 : VideoInput::ColorMode::Sdr);
        if (start) input->seek(start);
    }
    auto current = input ? input->next() : decltype(input->next()){};
    if (input && !current) throw std::runtime_error("No source video frames decoded");
    auto next = input ? input->next() : decltype(current){};

    const UINT width = software ? software->width : input->width;
    const UINT height = software ? software->height : input->height;
    if (width < 2 || height < 2 || width > 8192 || height > 8192 || ((width | height) & 1))
        throw std::runtime_error("Invalid native export dimensions");
    const bool resized = input && (width != input->width || height != input->height);
    const UINT transparent_top = transparent ? (plain_video ? height - 2 : InstrumentOverlay::transparent_top(height, native_map)) : 0;
    const bool direct_video = plain_video && !resized && !transparent;
    Com<ID3D11Texture2D> overlay_texture;
    std::optional<OverlayBlend> overlay;
    std::optional<TextureConversion> decode_to_bgra;
    TextureConversion::Surface base;
    if (resized) {
        const double scale = std::min(static_cast<double>(width) / input->width, static_cast<double>(height) / input->height);
        const auto fitted_width = static_cast<LONG>(std::max(2u, static_cast<UINT>(std::floor(input->width * scale + 1e-6)) & ~1u));
        const auto fitted_height = static_cast<LONG>(std::max(2u, static_cast<UINT>(std::floor(input->height * scale + 1e-6)) & ~1u));
        const auto left = (static_cast<LONG>(width) - fitted_width) / 2;
        const auto top = (static_cast<LONG>(height) - fitted_height) / 2;
        const RECT source_rect{0, 0, static_cast<LONG>(input->width), static_cast<LONG>(input->height)};
        const RECT destination_rect{left, top, left + fitted_width, top + fitted_height};
        decode_to_bgra.emplace(target.get(), current->texture.get(), width, height, DXGI_FORMAT_B8G8R8A8_UNORM,
                               &source_rect, &destination_rect);
        base = decode_to_bgra->make_output();
    } else if (!transparent && !plain_video && !hdr10) {
        decode_to_bgra.emplace(target.get(), current->texture.get(), width, height, DXGI_FORMAT_B8G8R8A8_UNORM);
        base = decode_to_bgra->make_output();
    }
    TextureConversion::Surface background;
    std::optional<InstrumentOverlay> instrument_overlay;
    std::optional<TextureConversion> composite_to_nv12;
    std::optional<Hdr10Overlay> hdr_blend;
    std::optional<EncoderSurfaces> surfaces;
    if (hdr10) hdr_blend.emplace(target.get());
    else if (!transparent) {
        composite_to_nv12.emplace(target.get(), direct_video ? current->texture.get() : base.texture.get(),
                                  width, height, DXGI_FORMAT_NV12);
        surfaces.emplace(target.get(), width, height, rate);
    }
    std::optional<TextureConversion::Surface> cached_video;
    if (direct_video && static_cast<UINT64>(rate) * input->denominator > input->rate) {
        cached_video.emplace(composite_to_nv12->make_output());
    }
    const auto base_input = direct_video || hdr10 || transparent ? Com<ID3D11VideoProcessorInputView>{} :
        composite_to_nv12->bind_local_input(base.texture.get());
    Com<ID3D11VideoProcessorInputView> background_input;
    struct EncoderView {
        UINT subresource;
        TextureConversion::Surface surface;
    };
    std::array<std::optional<EncoderView>, EncoderSurfaces::capacity> encoder_views;
    ID3D11DeviceContext* raw_context = nullptr;
    target->GetImmediateContext(&raw_context);
    const Com<ID3D11DeviceContext> context(raw_context);
    bool update_base = true;
    bool copied_previous_overlay = false;
    std::optional<UINT> previous_overlay_top;
    UINT base_conversions = 0, direct_overlays = 0, copied_overlays = 0, direct_conversions = 0;
    UINT partial_background_copies = 0, encoder_views_created = 0, reused_video_frames = 0, reused_overlay_frames = 0;
    UINT instrument_frames = 0, compass_frames = 0, native_map_frames = 0, native_trail_frames = 0;
    DWORD stream = 0;
    Com<IMFSinkWriter> writer;
    std::optional<SoftwareVideoWriter> software_writer;
#ifdef REPLAYMOD_AMF
    std::optional<AmfVideoWriter> amf;
    const auto extension = std::filesystem::path(output).extension();
    if (!hdr10 && (extension == L".h264" || extension == L".hevc")) {
        std::optional<unsigned> quantizer;
        if (software && software->rate_control != L"-") {
            size_t parsed = 0;
            const auto qp = std::stoul(software->rate_control, &parsed);
            if (qp > 51 || parsed != software->rate_control.size()) throw std::runtime_error("Invalid AMF quantizer");
            quantizer = static_cast<unsigned>(qp);
        }
        amf.emplace(target.get(), output, width, height, rate, bitrate, extension == L".hevc", quantizer);
    }
    if (software && !amf)
#else
    if (software)
#endif
        software_writer.emplace(target.get(), width, height, rate, bitrate, output, *software, transparent_top);
    if (!software &&
#ifdef REPLAYMOD_AMF
        !amf
#else
        true
#endif
    ) writer = create_probe_writer(target.get(), output, width, height, rate, 1, stream, true, bitrate, hdr10);
    const double setup_ms = mf_setup_ms + elapsed();
    for (UINT frame = 0; frame < count; ++frame) {
        checkpoint = Clock::now();
        if (frame && !plain_video) {
            handle = read_frame(frame);
            if (plain_video && handle) throw std::runtime_error("Plain video export cannot accept overlays");
            if (reuse && !shared.texture) throw std::runtime_error("Cannot reuse an empty overlay frame");
            if (!reuse) shared.texture.reset();
        }
        overlay_wait_ms += elapsed();
        const auto time = frame * 10000000LL / rate;
        const auto source_time = start + time;
        while (next && next->timestamp <= source_time) {
            current = std::move(next);
            next = input->next();
            update_base = true;
        }
        if (input && !next && source_time >= current->timestamp + current->duration) {
            throw std::runtime_error("Requested export frame is past the end of the source video");
        }
        if (decode_to_bgra && update_base) {
            // Compositing and the final NV12 conversion use this same immediate context.
            decode_to_bgra->process(current->texture.get(), current->subresource, base, TextureConversion::Completion::Queue);
            update_base = false;
            previous_overlay_top.reset();
            ++base_conversions;
        }
        source_ms += elapsed();
        if (native_map) overlay_top = height * 640 / 1080;
        if (frame && handle) shared.texture = open_texture(target.get(), handle.get());
        auto* composite = base.texture.get();
        if (!transparent && !hdr10 && (shared.texture || compass || instruments)) {
            if (overlay_top >= height) throw std::runtime_error("Overlay bounds exceed video height");
            if (!background.texture) {
                background = decode_to_bgra->make_output();
                background_input = composite_to_nv12->bind_local_input(background.texture.get());
            }
            if (previous_overlay_top && *previous_overlay_top) {
                const D3D11_BOX dirty{0, *previous_overlay_top, 0, width, height, 1};
                context->CopySubresourceRegion(background.texture.get(), 0, 0, dirty.top, 0, composite, 0, &dirty);
                ++partial_background_copies;
            } else {
                context->CopyResource(background.texture.get(), composite);
            }
            previous_overlay_top = overlay_top;
        }
        if (shared.texture) {
            if (!overlay) overlay.emplace(target.get(), nullptr, width, height);
            if (reuse) ++reused_overlay_frames;
            if (reuse && copied_previous_overlay) {
                overlay->draw(background.texture.get(), overlay_top, cropped, band, rows);
            } else if (overlay->draw_shared(shared.texture.get(), background.texture.get(), overlay_top, cropped, band, rows)) {
                copied_previous_overlay = false;
                ++direct_overlays;
            } else {
                update_overlay(target.get(), shared.texture.get(), overlay_texture);
                overlay->set_overlay(overlay_texture.get());
                overlay->draw(background.texture.get(), overlay_top, cropped, band, rows);
                copied_previous_overlay = true;
                ++copied_overlays;
            }
            composite = background.texture.get();
        } else if (overlay) {
            overlay->clear_overlay();
        }
        if (transparent || compass || instruments) {
            if (!instrument_overlay) {
                if (hdr10 || transparent) {
                    D3D11_TEXTURE2D_DESC desc{};
                    desc.Width = width;
                    desc.Height = height - transparent_top;
                    desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
                    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
                    desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
                    ID3D11Texture2D* raw = nullptr;
                    check(target->CreateTexture2D(&desc, nullptr, &raw), "Create native transparent artwork surface");
                    background.texture.reset(raw);
                }
                const D2D1_POINT_2F crop{0, static_cast<float>(transparent_top)};
                instrument_overlay.emplace(background.texture.get(), width, height, hdr10 || transparent ? &crop : nullptr);
            }
            const std::vector<TrailSegment>* trail = nullptr;
#ifdef REPLAYMOD_NATIVE_MAP
            const NativeMapRenderer::Camera camera{map_camera[0], map_camera[1], map_camera[2], map_camera[3], map_camera[4]};
            if (native_map && compass && (!rendered_camera || NativeMapRenderer::needs_redraw(*rendered_camera, camera, 180, width / 1920.0))) {
                if (!map_renderer) {
                    map_renderer.emplace(360, 360, width / 1920.0);
                    if (map_style.rfind("https://", 0) == 0) map_renderer->load_style_url(map_style);
                    else map_renderer->load_style(map_style);
                    if (grid_meter_terrain) map_meter.enable(*map_renderer, true);
                }
                map_frame.emplace(map_renderer->render(camera));
                if (grid_meter_terrain && (!last_meter_frame || (frame - *last_meter_frame) * 5 >= rate)) {
                    last_meter_frame = frame;
                    if (map_meter.update(*map_renderer, 360, 360)) {
                        map_frame.reset();
                        map_frame.emplace(map_renderer->render(camera));
                    }
                }
                const auto texture = open_texture(target.get(), map_frame->dxgi().handle);
                instrument_overlay->set_map_texture(texture.get());
                rendered_camera = camera;
                ++native_map_frames;
            }
            if (native_map && compass) {
                compass->course = rendered_camera->bearing;
                if (draw_map_trail) {
                    map_trail.sample(map_timestamp, camera.longitude, camera.latitude, rendered_camera->longitude,
                        rendered_camera->latitude, rendered_camera->zoom, rendered_camera->bearing, trail_segments);
                    trail = &trail_segments;
                    if (!trail_segments.empty()) ++native_trail_frames;
                }
            }
#endif
            instrument_overlay->draw(instruments ? &*instruments : nullptr, compass ? &*compass : nullptr, trail);
            if (instruments) ++instrument_frames;
            if (compass) ++compass_frames;
            composite = background.texture.get();
        }
        blend_ms += elapsed();
        if (transparent) {
            software_writer->write(context.get(), composite, 0);
        } else if (hdr10) {
            auto composed = composite ? hdr_blend->draw(current->texture.get(), current->subresource, composite,
                width, height) : nullptr;
            conversion_ms += elapsed();
            write_texture(writer.get(), stream, composed ? composed.get() : current->texture.get(),
                composed ? 0 : current->subresource, time, (frame + 1) * 10000000LL / rate - time);
        } else {
            const auto sample = surfaces->acquire([&] {
#ifdef REPLAYMOD_AMF
                if (amf) amf->poll();
#endif
            });
            IMFMediaBuffer* raw_buffer = nullptr;
            check(sample->GetBufferByIndex(0, &raw_buffer), "Get encoder surface buffer");
            const Com<IMFMediaBuffer> buffer(raw_buffer);
            IMFDXGIBuffer* raw_dxgi = nullptr;
            check(buffer->QueryInterface(IID_PPV_ARGS(&raw_dxgi)), "Get encoder DXGI buffer");
            const Com<IMFDXGIBuffer> dxgi(raw_dxgi);
            ID3D11Texture2D* raw_output = nullptr;
            check(dxgi->GetResource(IID_PPV_ARGS(&raw_output)), "Get encoder NV12 texture");
            Com<ID3D11Texture2D> output_texture(raw_output);
            UINT subresource = 0;
            check(dxgi->GetSubresourceIndex(&subresource), "Get encoder surface index");
            const auto cached = std::find_if(encoder_views.begin(), encoder_views.end(), [&](const auto& entry) {
                return entry && entry->subresource == subresource && entry->surface.texture.get() == output_texture.get();
            });
            TextureConversion::Surface temporary;
            auto* converted = cached != encoder_views.end() ? &cached->value().surface : nullptr;
            if (!converted) {
                auto view = composite_to_nv12->bind_output(std::move(output_texture), subresource);
                ++encoder_views_created;
                const auto slot = std::find_if(encoder_views.begin(), encoder_views.end(), [](const auto& entry) { return !entry; });
                if (slot == encoder_views.end()) {
                    temporary = std::move(view);
                    converted = &temporary;
                } else {
                    converted = &slot->emplace(EncoderView{subresource, std::move(view)}).surface;
                }
            }
            auto* direct_input = (shared.texture || instruments || compass) ? background_input.get() : base_input.get();
            if (cached_video) {
                if (update_base) {
                    composite_to_nv12->process(current->texture.get(), current->subresource, *cached_video,
                                             TextureConversion::Completion::Queue);
                    update_base = false;
                    ++base_conversions;
                } else {
                    ++reused_video_frames;
                }
                context->CopySubresourceRegion(converted->texture.get(), subresource, 0, 0, 0, cached_video->texture.get(), 0, nullptr);
                composite_to_nv12->wait_for_completion();
            } else if (direct_video) {
                composite_to_nv12->process(current->texture.get(), current->subresource, *converted);
            } else if (direct_input) {
                composite_to_nv12->process_local(direct_input, *converted);
                ++direct_conversions;
            } else {
                composite_to_nv12->process(composite, 0, *converted);
            }
            // Includes completion of GPU work previously queued for this frame.
            conversion_ms += elapsed();
            handle.reset();
            DWORD length = 0;
            check(buffer->GetMaxLength(&length), "Get NV12 length");
            check(buffer->SetCurrentLength(length), "Set NV12 length");
            check(sample->SetSampleTime(time), "Set frame timestamp");
            check(sample->SetSampleDuration((frame + 1) * 10000000LL / rate - time), "Set frame duration");
            if (software_writer) software_writer->write(context.get(), converted->texture.get(), subresource);
            else
#ifdef REPLAYMOD_AMF
            if (amf) {
                D3D11_TEXTURE2D_DESC description{};
                converted->texture->GetDesc(&description);
                if (subresource || description.ArraySize != 1) throw std::runtime_error("AMF requires an individual NV12 surface");
                amf->write(sample.get(), converted->texture.get(), time, (frame + 1) * 10000000LL / rate - time);
            } else
#endif
                check(writer->WriteSample(stream, sample.get()), "Write pooled NV12 sample");
        }
        write_ms += elapsed();
        if (frame % 60 == 0 || frame + 1 == count) memory.sample();
        std::cout << "{\"frame\":" << frame << "}" << std::endl;
    }
    const auto negotiated = writer ? encoder_media_type(writer.get(), stream) : EncoderMediaType{};
    checkpoint = Clock::now();
    if (software_writer) software_writer->finish();
    else
#ifdef REPLAYMOD_AMF
    if (amf) amf->finish();
    else
#endif
        check(writer->Finalize(), "Finalize GPU export");
    const double finalize_ms = elapsed();
    memory.sample();
    std::cout << "{\"complete\":" << count << ",\"sourceConversions\":" << base_conversions
              << ",\"directOverlayFrames\":" << direct_overlays << ",\"copiedOverlayFrames\":" << copied_overlays
              << ",\"directConversionFrames\":" << direct_conversions
              << ",\"partialBackgroundCopies\":" << partial_background_copies
              << ",\"instrumentFrames\":" << instrument_frames
              << ",\"compassFrames\":" << compass_frames
              << ",\"nativeMapFrames\":" << native_map_frames
              << ",\"nativeTrailFrames\":" << native_trail_frames
              << ",\"reusedVideoFrames\":" << reused_video_frames
              << ",\"reusedOverlayFrames\":" << reused_overlay_frames
              << ",\"nativeElapsedMs\":" << std::chrono::duration<double, std::milli>(Clock::now() - started).count()
              << ",\"setupMs\":" << setup_ms << ",\"overlayWaitMs\":" << overlay_wait_ms
              << ",\"decodeAndSourceConversionMs\":" << source_ms << ",\"blendSubmissionMs\":" << blend_ms
              << (hdr10 ? ",\"p010CompositionMs\":" : ",\"nv12ConversionMs\":") << conversion_ms
              << ",\"encoderWriteMs\":" << write_ms
              << ",\"encoderFinalizeMs\":" << finalize_ms
              << ",\"encoderViewsCreated\":" << encoder_views_created
              << ",\"overlayViewsCreated\":" << (overlay ? overlay->overlay_views_created() : 0)
              << ",\"encoderSurfaceCapacity\":" << (hdr10 || transparent ? 0 : EncoderSurfaces::capacity);
    if (negotiated.input_rate) std::cout << ",\"encoderInputFps\":" << negotiated.input_rate;
    if (negotiated.output_rate) std::cout << ",\"encoderOutputFps\":" << negotiated.output_rate;
    if (negotiated.bitrate) std::cout << ",\"encoderNegotiatedBitrate\":" << negotiated.bitrate;
    if (software_writer) std::cout << ",\"encoderPipeBytes\":" << static_cast<UINT64>(software_writer->frame_bytes()) * count;
#ifdef REPLAYMOD_AMF
    if (amf) std::cout << ",\"directAmfFrames\":" << count;
#endif
    WIN32_FILE_ATTRIBUTE_DATA file{};
    if (GetFileAttributesExW(output, GetFileExInfoStandard, &file)) {
        const auto bytes = (static_cast<UINT64>(file.nFileSizeHigh) << 32) | file.nFileSizeLow;
        if (!software || software->rate_control == L"-") std::cout << ",\"targetVideoBitrate\":" << bitrate;
        std::cout << ",\"videoFileBytes\":" << bytes
                  << ",\"videoFileBitsPerSecond\":" << (bytes * 8 * rate / count);
    }
    memory.report(std::cout);
    std::cout << "}" << std::endl;
}

void stream_composite_file(const wchar_t* source, const wchar_t* video, const wchar_t* output, const wchar_t* ffmpeg,
                     UINT fps, UINT frames, LONGLONG start, UINT bitrate, const wchar_t* audio = nullptr,
                     std::istream& scene = std::cin, bool hdr10 = false, bool native_map = true, bool hud_grid = false,
                     const SoftwareVideoOptions* software = nullptr) {
    const auto duration = std::to_wstring(static_cast<double>(frames) / std::max(1u, fps));
    const auto offset = std::to_wstring(start / 10000000.0);
    std::optional<ExportFfmpegProcess> audio_process;
    if (audio) audio_process.emplace(ffmpeg, std::vector<std::wstring>{L"-ss", offset, L"-i", source,
        L"-map", L"0:a", L"-t", duration, L"-c:a", L"aac", L"-b:a", L"192k", L"-f", L"mp4", audio});
    stream_composite(source, video, L"0", fps, frames, start, bitrate, !native_map && !hud_grid, false,
                     native_map, scene, hdr10, hud_grid, software);
    if (audio_process) audio_process->wait("FFmpeg could not encode the source audio");

    std::vector<std::wstring> args;
    const auto extension = std::filesystem::path(video).extension();
    const bool annex_b = extension == L".h264" || extension == L".hevc";
    const auto rate = std::to_wstring(fps);
    if (annex_b) args.insert(args.end(), {L"-framerate", rate});
    args.insert(args.end(), {L"-i", video});
    if (audio) args.insert(args.end(), {L"-i", audio});
    else args.insert(args.end(), {L"-ss", offset, L"-i", source});
    args.insert(args.end(), {L"-map", L"0:v:0", L"-map", L"1:a?", L"-t", duration, L"-c:v", L"copy"});
    if (annex_b) {
        const auto timestamps = L"setts=pts=N:dts=N:duration=1:time_base=1/" + rate;
        args.insert(args.end(), {L"-bsf:v", extension == L".h264" ? L"h264_metadata=tick_rate=" +
            std::to_wstring(2 * fps) + L"/1:fixed_frame_rate_flag=1," + timestamps : timestamps});
    }
    if (hdr10 || (software && software->codec == L"libx265")) args.insert(args.end(), {L"-tag:v", L"hvc1"});
    if (audio) args.insert(args.end(), {L"-c:a", L"copy"});
    else args.insert(args.end(), {L"-c:a", L"aac", L"-b:a", L"192k"});
    args.insert(args.end(), {L"-movflags", L"+faststart", L"-f", L"mp4", output});
    ExportFfmpegProcess(ffmpeg, args).wait("FFmpeg could not mux the exported video");
}

#ifdef REPLAYMOD_NATIVE_MAP
void interactive_map(UINT width, UINT height, double scale, DWORD display_pid, bool reuse_camera, float hdr_headroom = 0) {
    if (!width || !height || width > 8192 || height > 8192 || !std::isfinite(scale) || scale < 1 || scale > 4) {
        throw std::runtime_error("Invalid interactive map dimensions");
    }
    const Handle display(OpenProcess(PROCESS_DUP_HANDLE, FALSE, display_pid));
    if (!display) throw std::runtime_error("Could not open map display process");
    std::string line;
    if (!std::getline(std::cin, line) || line.empty() || line.size() > 8 * 1024 * 1024) {
        throw std::runtime_error("Invalid interactive map style");
    }
    InteractiveMapRenderer renderer(width, height, scale, std::move(line), reuse_camera);
    std::optional<std::string> annotations;
    std::map<std::string, std::string> overlays;
    std::optional<std::string> footprints;
    std::optional<std::string> stations;
    std::optional<bool> transit_visible;
    bool select_transit = false;
    bool meter_terrain = false;
    bool refresh_output = false;
    std::optional<InteractiveMapRenderer::LayerVisibility> basemap_visibility;
    struct Lease {
        std::shared_ptr<const InteractiveMapRenderer::PresentedFrame> frame;
        HANDLE remote = nullptr;
        std::optional<MapDisplayPass::Surface> output;
    };
    std::array<Lease, 2> leases;
    Com<ID3D11Device1> display_gpu;
    std::optional<MapDisplayPass> display_pass;
    const auto release = [&](Lease& lease) {
        if (lease.remote) {
            HANDLE local = nullptr;
            DuplicateHandle(display.get(), lease.remote, GetCurrentProcess(), &local, 0, FALSE,
                DUPLICATE_CLOSE_SOURCE | DUPLICATE_SAME_ACCESS);
            const Handle closed(local);
            lease.remote = nullptr;
        }
        lease.frame.reset();
    };
    uint64_t delivered = 0;
    try {
        while (std::getline(std::cin, line)) {
            if (const auto failure = renderer.failure()) std::rethrow_exception(failure);
            if (line.rfind("release ", 0) == 0) {
                const auto revision = std::stoull(line.substr(8));
                for (auto& lease : leases) if (lease.frame && lease.frame->revision == revision) release(lease);
            } else if (line == "poll") {
                const auto slot = std::find_if(leases.begin(), leases.end(), [](const auto& lease) { return !lease.remote; });
                auto [frame, completed] = renderer.snapshot();
                if (!frame || delivered == frame->revision || slot == leases.end()) {
                    std::cout << "{\"frame\":null,\"completed\":" << (frame && delivered < frame->revision ? delivered : completed)
                              << "}" << std::endl;
                    continue;
                }
                const auto& image = frame->frame.dxgi();
                HANDLE handle = image.handle;
                UINT format = image.format;
                if (hdr_headroom > 1 || reuse_camera) {
                    if (!display_pass) {
                        display_gpu = device();
                        display_pass.emplace(display_gpu.get());
                    }
                    const auto sync = frame->frame.producer_sync();
                    if (sync.kind != MLN_GPU_SYNC_CPU_COMPLETE)
                        throw std::runtime_error("Unsupported native map producer synchronization");
                    const auto output_format = hdr_headroom > 1 ? DXGI_FORMAT_R16G16B16A16_FLOAT : DXGI_FORMAT_R8G8B8A8_UNORM;
                    if (!slot->output || slot->output->width != image.width || slot->output->height != image.height || slot->output->format != output_format)
                        slot->output.emplace(display_pass->make_surface(image.width, image.height, output_format));
                    const auto input = open_texture(display_gpu.get(), image.handle);
                    display_pass->draw(input.get(), *slot->output, hdr_headroom, reuse_camera);
                    handle = slot->output->shared.get();
                    format = output_format;
                }
                if (!DuplicateHandle(GetCurrentProcess(), handle, display.get(), &slot->remote, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
                    throw std::runtime_error("Could not share interactive map texture");
                }
                delivered = frame->revision;
                slot->frame = std::move(frame);
                std::cout << "{\"frame\":" << delivered << ",\"handle\":\"" << reinterpret_cast<uintptr_t>(slot->remote)
                          << "\",\"width\":" << image.width << ",\"height\":" << image.height
                          << ",\"format\":" << format << ",\"completed\":" << completed << "}" << std::endl;
            } else if (line.rfind("annotations ", 0) == 0) {
                if (line.size() > 8 * 1024 * 1024) throw std::runtime_error("Too much interactive map annotation data");
                annotations = line.substr(12);
            } else if (line.rfind("footprints ", 0) == 0) {
                if (line.size() > 8 * 1024 * 1024) throw std::runtime_error("Too much interactive footprint data");
                footprints = line.substr(11);
            } else if (line.rfind("stations ", 0) == 0) {
                if (line.size() > 8 * 1024 * 1024) throw std::runtime_error("Too much interactive station data");
                stations = line.substr(9);
            } else if (line.rfind("cursor ", 0) == 0 || line.rfind("flights ", 0) == 0 || line.rfind("airports ", 0) == 0) {
                if (line.size() > 8 * 1024 * 1024) throw std::runtime_error("Too much interactive overlay data");
                const auto separator = line.find(' ');
                overlays.insert_or_assign("replaymod-" + line.substr(0, separator), line.substr(separator + 1));
            } else if (line == "transit-visibility 0" || line == "transit-visibility 1") {
                transit_visible = line.back() == '1';
            } else if (line == "select-transit 1") {
                select_transit = true;
            } else if (line == "meter-terrain 1") {
                meter_terrain = true;
            } else if (line.rfind("hdr-headroom ", 0) == 0) {
                std::istringstream value(line.substr(13));
                float headroom;
                std::string extra;
                if (!(value >> headroom) || !std::isfinite(headroom) || headroom < 1 || headroom > 16 || value >> extra)
                    throw std::runtime_error("Invalid interactive HDR headroom");
                refresh_output |= hdr_headroom != headroom;
                hdr_headroom = headroom;
            } else if (line.rfind("basemap-visibility ", 0) == 0) {
                if (line.size() > 65536) throw std::runtime_error("Too many native basemap layers");
                std::istringstream fields(line.substr(19));
                auto& layers = basemap_visibility.emplace();
                std::string entry;
                while (std::getline(fields, entry, '\t')) {
                    if (entry.size() < 2 || (entry.front() != '0' && entry.front() != '1'))
                        throw std::runtime_error("Invalid native basemap visibility");
                    layers.insert_or_assign(entry.substr(1), entry.front() == '1');
                }
            } else {
                std::istringstream fields(line);
                std::string camera, extra;
                InteractiveMapRenderer::Camera pose{};
                if (!(fields >> camera >> pose.longitude >> pose.latitude >> pose.zoom >> pose.bearing >> pose.pitch) ||
                    camera != "camera" || fields >> extra) throw std::runtime_error("Invalid interactive map command");
                renderer.submit(pose, std::exchange(annotations, std::nullopt), std::exchange(footprints, std::nullopt),
                    std::exchange(stations, std::nullopt), std::exchange(transit_visible, std::nullopt),
                    std::exchange(select_transit, false), std::exchange(basemap_visibility, std::nullopt),
                    std::exchange(meter_terrain, false), std::exchange(refresh_output, false), std::exchange(overlays, {}));
            }
        }
    } catch (...) {
        for (auto& lease : leases) release(lease);
        throw;
    }
    for (auto& lease : leases) release(lease);
}

void export_map_file(const wchar_t* source, const wchar_t* output, const wchar_t* ffmpeg,
                     UINT fps, UINT frames, LONGLONG start, UINT bitrate, std::istream& scene, bool hdr10 = false) {
    if (std::filesystem::exists(output)) throw std::runtime_error("Export destination already exists");
    GUID id{};
    if (FAILED(CoCreateGuid(&id))) throw std::runtime_error("Could not allocate export file names");
    wchar_t uuid[40]{};
    StringFromGUID2(id, uuid, ARRAYSIZE(uuid));
    const auto prefix = std::filesystem::path(output).parent_path() / (L".replay-gpu-" + std::wstring(uuid));
    struct ExportFiles {
        std::filesystem::path video, muxed;
        ~ExportFiles() {
            DeleteFileW(video.c_str());
            DeleteFileW(muxed.c_str());
        }
    } files{prefix, prefix};
#ifdef REPLAYMOD_AMF
    files.video += hdr10 ? L".video.mp4" : L".h264";
#else
    files.video += L".video.mp4";
#endif
    files.muxed += L".muxed.mp4";
    stream_composite_file(source, files.video.c_str(), files.muxed.c_str(), ffmpeg, fps, frames, start, bitrate, nullptr, scene, hdr10);
    if (!MoveFileExW(files.muxed.c_str(), output, MOVEFILE_WRITE_THROUGH)) {
        throw std::runtime_error("Could not publish exported video: " + std::to_string(GetLastError()));
    }
}
#endif

void interactive_hud(DWORD display_pid) {
    const Handle display(OpenProcess(PROCESS_DUP_HANDLE, FALSE, display_pid));
    if (!display) throw std::runtime_error("Could not open instrument display process");
    const auto gpu = device();
    ID3D11DeviceContext* raw_context = nullptr;
    gpu->GetImmediateContext(&raw_context);
    const Com<ID3D11DeviceContext> context(raw_context);
    const D3D11_QUERY_DESC query_desc{D3D11_QUERY_EVENT, 0};
    ID3D11Query* raw_query = nullptr;
    check(gpu->CreateQuery(&query_desc, &raw_query), "Create instrument completion query");
    const Com<ID3D11Query> completed(raw_query);
    struct Surface {
        Com<ID3D11Texture2D> texture;
        Handle shared;
        std::unique_ptr<InstrumentOverlay> overlay;
        HANDLE remote = nullptr;
        uint64_t revision = 0;
        UINT width = 0;
        UINT height = 0;
    };
    std::array<Surface, 2> surfaces;
    const auto release = [&](Surface& surface) {
        if (!surface.remote) return;
        HANDLE local = nullptr;
        DuplicateHandle(display.get(), surface.remote, GetCurrentProcess(), &local, 0, FALSE,
                        DUPLICATE_CLOSE_SOURCE | DUPLICATE_SAME_ACCESS);
        const Handle closed(local);
        surface.remote = nullptr;
    };
    std::optional<InstrumentFrame> value;
    std::optional<CompassFrame> compass;
    MinimapTrail trail;
    std::optional<std::array<double, 4>> trail_camera;
    std::vector<TrailSegment> segments;
    uint64_t revision = 0, delivered = 0;
    std::string line;
    try {
        while (std::getline(std::cin, line)) {
            if (line.rfind("release ", 0) == 0) {
                const auto released = std::stoull(line.substr(8));
                for (auto& surface : surfaces) if (surface.revision == released) release(surface);
            } else if (line == "poll") {
                const auto slot = std::find_if(surfaces.begin(), surfaces.end(), [](const auto& surface) { return !surface.remote; });
                if (delivered == revision || slot == surfaces.end()) {
                    std::cout << "{\"frame\":null}" << std::endl;
                    continue;
                }
                const D2D1_POINT_2F crop{compass ? 0.f : 480.f, compass ? 630.f : 860.f};
                const UINT width = compass ? (value ? 1920 : 450) : 1440;
                const UINT height = compass ? 450 : 220;
                if (slot->width != width || slot->height != height) {
                    slot->overlay.reset();
                    slot->shared.reset();
                    slot->texture.reset();
                    D3D11_TEXTURE2D_DESC desc{};
                    desc.Width = width; desc.Height = height;
                    desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
                    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
                    desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
                    desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED;
                    ID3D11Texture2D* raw = nullptr;
                    check(gpu->CreateTexture2D(&desc, nullptr, &raw), "Create shared instrument texture");
                    slot->texture.reset(raw);
                    IDXGIResource1* raw_resource = nullptr;
                    check(raw->QueryInterface(IID_PPV_ARGS(&raw_resource)), "Get shared instrument resource");
                    const Com<IDXGIResource1> resource(raw_resource);
                    HANDLE shared = nullptr;
                    check(resource->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ, nullptr, &shared), "Share instrument texture");
                    slot->shared.reset(shared);
                    slot->overlay = std::make_unique<InstrumentOverlay>(raw, 1920, 1080, &crop);
                    slot->width = width;
                    slot->height = height;
                }
                if (trail_camera && compass) {
                    const auto [lon, lat, zoom, time] = *trail_camera;
                    trail.sample(time, lon, lat, lon, lat, zoom, compass->course, segments);
                }
                slot->overlay->draw(value ? &*value : nullptr, compass ? &*compass : nullptr,
                                    trail_camera && compass ? &segments : nullptr);
                context->End(completed.get());
                context->Flush();
                const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
                HRESULT ready;
                while ((ready = context->GetData(completed.get(), nullptr, 0, D3D11_ASYNC_GETDATA_DONOTFLUSH)) == S_FALSE) {
                    if (std::chrono::steady_clock::now() >= deadline) throw std::runtime_error("Instrument GPU draw timed out");
                    Sleep(1);
                }
                check(ready, "Finish instrument GPU draw");
                if (!DuplicateHandle(GetCurrentProcess(), slot->shared.get(), display.get(), &slot->remote, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
                    throw std::runtime_error("Could not share instrument texture with display");
                }
                delivered = slot->revision = revision;
                std::cout << "{\"frame\":" << revision << ",\"handle\":\"" << reinterpret_cast<uintptr_t>(slot->remote)
                          << "\",\"width\":" << width << ",\"height\":" << height << ",\"format\":87,\"left\":"
                          << crop.x << ",\"top\":" << crop.y << "}" << std::endl;
            } else if (line == "hud -") {
                value.reset();
                compass.reset();
                trail_camera.reset();
                ++revision;
            } else if (line.rfind("trail ", 0) == 0) {
                trail.read(std::cin, line.substr(6));
            } else {
                std::istringstream fields(line);
                std::string command, clock, speed, altitude, grade, bearing, course, extra;
                if (!(fields >> command >> clock >> speed >> altitude >> grade >> bearing >> course) || command != "hud" || clock.size() > 8) {
                    throw std::runtime_error("Invalid preview instrument values");
                }
                value.reset();
                compass.reset();
                trail_camera.reset();
                if (clock != "-") value = InstrumentFrame{{clock.begin(), clock.end()}, std::stod(speed), std::stod(altitude), std::stod(grade)};
                if (bearing != "-") compass = CompassFrame{std::stod(bearing), std::stod(course)};
                if (fields >> extra) {
                    std::array<double, 4> camera{};
                    if (extra != "trail" || !(fields >> camera[0] >> camera[1] >> camera[2] >> camera[3]) || fields >> extra ||
                        !std::all_of(camera.begin(), camera.end(), [](double number) { return std::isfinite(number); })) {
                        throw std::runtime_error("Invalid preview trail camera");
                    }
                    trail_camera = camera;
                }
                ++revision;
            }
        }
    } catch (...) {
        for (auto& surface : surfaces) release(surface);
        throw;
    }
    for (auto& surface : surfaces) release(surface);
}

void self_test_map_hdr() {
    const auto producer = device(), consumer = device();
    MapDisplayPass tone(producer.get());
    auto output = tone.make_surface(3, 1);
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = 3;
    desc.Height = 1;
    desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
    desc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    const uint32_t pixels[]{0xffffffffu, 0xff808080u, 0u};
    const D3D11_SUBRESOURCE_DATA initial{pixels, sizeof(pixels), sizeof(pixels)};
    ID3D11Texture2D* raw = nullptr;
    check(producer->CreateTexture2D(&desc, &initial, &raw), "Create HDR probe source");
    const Com<ID3D11Texture2D> input(raw);
    tone.draw(input.get(), output, 3);
    const auto shared = open_texture(consumer.get(), output.shared.get());
    IDXGIKeyedMutex* raw_mutex = nullptr;
    check(shared->QueryInterface(IID_PPV_ARGS(&raw_mutex)), "Get HDR probe consumer mutex");
    const Com<IDXGIKeyedMutex> mutex(raw_mutex);
    shared->GetDesc(&desc);
    if (desc.Format != DXGI_FORMAT_R16G16B16A16_FLOAT) throw std::runtime_error("HDR texture lost its FP16 format");
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.BindFlags = desc.MiscFlags = 0;
    check(consumer->CreateTexture2D(&desc, nullptr, &raw), "Create HDR probe readback");
    const Com<ID3D11Texture2D> readback(raw);
    ID3D11DeviceContext* raw_context = nullptr;
    consumer->GetImmediateContext(&raw_context);
    const Com<ID3D11DeviceContext> context(raw_context);
    if (mutex->AcquireSync(0, 1000) != S_OK) throw std::runtime_error("Could not acquire the HDR probe texture");
    context->CopyResource(readback.get(), shared.get());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    const auto status = context->Map(readback.get(), 0, D3D11_MAP_READ, 0, &mapped);
    bool valid = false;
    if (SUCCEEDED(status)) {
        const auto* values = static_cast<const uint16_t*>(mapped.pData);
        valid = values[0] == 0x4200 && values[1] == 0x4200 && values[2] == 0x4200 && values[3] == 0x3c00 &&
            values[4] > 0 && values[4] < 0x3c00 && values[4] == values[5] && values[5] == values[6] &&
            values[7] == 0x3c00 && values[8] == 0 && values[9] == 0 && values[10] == 0 && values[11] == 0;
        context->Unmap(readback.get(), 0);
    }
    check(mutex->ReleaseSync(0), "Release HDR probe consumer texture");
    check(status, "Read HDR probe");
    if (!valid) throw std::runtime_error("Native HDR output clipped highlights or changed alpha");
    constexpr UINT size = 33;
    auto minimap = tone.make_surface(size, size, DXGI_FORMAT_R8G8B8A8_UNORM);
    const std::vector<uint32_t> white(size * size, 0xffffffffu);
    const D3D11_SUBRESOURCE_DATA map_data{white.data(), size * sizeof(uint32_t), 0};
    desc.Width = desc.Height = size;
    desc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    desc.Usage = D3D11_USAGE_IMMUTABLE;
    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    desc.CPUAccessFlags = 0;
    check(producer->CreateTexture2D(&desc, &map_data, &raw), "Create minimap mask probe source");
    const Com<ID3D11Texture2D> map_input(raw);
    tone.draw(map_input.get(), minimap, 1, true);
    const auto map_shared = open_texture(consumer.get(), minimap.shared.get());
    IDXGIKeyedMutex* raw_map_mutex = nullptr;
    check(map_shared->QueryInterface(IID_PPV_ARGS(&raw_map_mutex)), "Get minimap mask consumer mutex");
    const Com<IDXGIKeyedMutex> map_mutex(raw_map_mutex);
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    check(consumer->CreateTexture2D(&desc, nullptr, &raw), "Create minimap mask readback");
    const Com<ID3D11Texture2D> map_readback(raw);
    if (map_mutex->AcquireSync(0, 1000) != S_OK) throw std::runtime_error("Could not acquire the minimap mask probe texture");
    context->CopyResource(map_readback.get(), map_shared.get());
    const auto map_status = context->Map(map_readback.get(), 0, D3D11_MAP_READ, 0, &mapped);
    valid = false;
    if (SUCCEEDED(map_status)) {
        const auto* corner = static_cast<const uint32_t*>(mapped.pData);
        const auto* middle = reinterpret_cast<const uint32_t*>(static_cast<const uint8_t*>(mapped.pData) + mapped.RowPitch * (size / 2));
        const auto edge = middle[0] >> 24;
        valid = corner[0] == 0 && middle[size / 2] == 0xffffffffu && edge > 0 && edge < 255 && (middle[0] & 0xff) == edge;
        context->Unmap(map_readback.get(), 0);
    }
    check(map_mutex->ReleaseSync(0), "Release minimap mask probe texture");
    check(map_status, "Read minimap mask probe");
    if (!valid) throw std::runtime_error("Native minimap mask lost its circular feather");
    std::cout << "Native HDR shared FP16 texture preserves 3x highlights, midtones and transparency.\n";
    std::cout << "Native SDR minimap is opaque in the center, feathered at the edge and transparent at the corners.\n";
}

void self_test_hdr10_encoder(const wchar_t* filename) {
    const MediaFoundation media;
    const auto target = device();
    constexpr UINT width = 320, height = 240, rate = 25;
    std::vector<uint16_t> planes(static_cast<size_t>(width) * height * 3 / 2, 512u << 6);
    for (UINT row = 0; row < height; ++row) {
        for (UINT column = 0; column < width; ++column)
            planes[row * width + column] = static_cast<uint16_t>((column < width / 2 ? 509u : 723u) << 6);
    }
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
    desc.Format = DXGI_FORMAT_P010;
    desc.BindFlags = D3D11_BIND_RENDER_TARGET;
    const D3D11_SUBRESOURCE_DATA data{planes.data(), width * sizeof(uint16_t), 0};
    ID3D11Texture2D* raw = nullptr;
    check(target->CreateTexture2D(&desc, &data, &raw), "Create HDR10 encoder probe source");
    const Com<ID3D11Texture2D> texture(raw);
    DWORD stream = 0;
    const auto writer = create_probe_writer(target.get(), filename, width, height, rate, 1, stream, false, 2'000'000, true);
    constexpr LONGLONG duration = 10'000'000 / rate;
    for (UINT index = 0; index < rate; ++index) write_texture(writer.get(), stream, texture.get(), 0, index * duration, duration);
    check(writer->Finalize(), "Finalize HDR10 HEVC probe");
    std::cout << "Native encoder finished 25 P010 HDR10 frames.\n";
}

void self_test_hud_surface() {
    const auto target = device();
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = 1440;
    desc.Height = 220;
    desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    ID3D11Texture2D* raw = nullptr;
    check(target->CreateTexture2D(&desc, nullptr, &raw), "Create transparent instrument texture");
    const Com<ID3D11Texture2D> texture(raw);
    desc.BindFlags = 0;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    check(target->CreateTexture2D(&desc, nullptr, &raw), "Create instrument test readback");
    const Com<ID3D11Texture2D> staging(raw);
    ID3D11DeviceContext* raw_context = nullptr;
    target->GetImmediateContext(&raw_context);
    const Com<ID3D11DeviceContext> context(raw_context);
    const D2D1_POINT_2F crop{480, 860};
    InstrumentOverlay overlay(texture.get(), 1920, 1080, &crop);
    const auto opaque_pixels = [&] {
        context->CopyResource(staging.get(), texture.get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped), "Read instrument test surface");
        const auto* bytes = static_cast<const uint8_t*>(mapped.pData);
        size_t painted = 0;
        for (UINT y = 0; y < desc.Height; ++y) for (UINT x = 0; x < desc.Width; ++x) {
            painted += bytes[y * mapped.RowPitch + x * 4 + 3] != 0;
        }
        context->Unmap(staging.get(), 0);
        return painted;
    };
    const InstrumentFrame frame{L"14:06:36", 35.4, 493, 1.2};
    overlay.draw(&frame, nullptr);
    const auto painted = opaque_pixels();
    if (painted < 1000 || painted > desc.Width * desc.Height / 4) throw std::runtime_error("Unexpected transparent HUD coverage");
    overlay.draw(nullptr, nullptr);
    if (opaque_pixels() != 0) throw std::runtime_error("HUD surface did not clear to transparency");
    std::cout << "Transparent native HUD pixels: " << painted << std::endl;
}

int wmain(int argc, wchar_t** argv) {
    try {
#ifdef REPLAYMOD_NATIVE_MAP
        if (argc == 5 && (std::wstring(argv[1]) == L"--export-job" || std::wstring(argv[1]) == L"--export-hdr10-job")) {
            std::ifstream job{std::filesystem::path(argv[2])};
            std::string version, source, range, extra;
            if (!std::getline(job, version) || version != "replaymod-map-job 1" ||
                !std::getline(job, source) || source.empty() || !std::getline(job, range))
                throw std::runtime_error("Missing or invalid native export job");
            std::istringstream fields(range);
            UINT fps, frames, bitrate;
            LONGLONG start;
            if (!(fields >> fps >> frames >> start >> bitrate) || fields >> extra)
                throw std::runtime_error("Invalid native export job range");
            export_map_file(std::filesystem::u8path(source).c_str(), argv[3], argv[4], fps, frames, start, bitrate, job,
                std::wstring(argv[1]) == L"--export-hdr10-job");
            return 0;
        }
        if ((argc == 6 || argc == 7 || argc == 8) && std::wstring(argv[1]) == L"--interactive-map") {
            if (argc == 7 && std::wstring(argv[6]) != L"preview") throw std::runtime_error("Invalid interactive map mode");
            float hdr_headroom = 0;
            if (argc == 8) {
                if (std::wstring(argv[6]) != L"hdr") throw std::runtime_error("Invalid interactive HDR mode");
                hdr_headroom = std::stof(argv[7]);
                if (!std::isfinite(hdr_headroom) || hdr_headroom <= 1 || hdr_headroom > 16)
                    throw std::runtime_error("Invalid interactive HDR headroom");
            }
            interactive_map(std::stoul(argv[2]), std::stoul(argv[3]), std::stod(argv[4]), std::stoul(argv[5]), argc == 7, hdr_headroom);
            return 0;
        }
        if ((argc == 9 || argc == 10) && std::wstring(argv[1]) == L"--export-map") {
            std::ifstream scene;
            if (argc == 10) {
                scene.open(std::filesystem::path(argv[9]));
                if (!scene) throw std::runtime_error("Could not open native export scene file");
            }
            std::istream& input = argc == 10 ? scene : std::cin;
            export_map_file(argv[2], argv[3], argv[4], std::stoul(argv[5]), std::stoul(argv[6]),
                            std::stoll(argv[7]), std::stoul(argv[8]), input);
            return 0;
        }
#endif
        const std::wstring mode = argc >= 2 ? argv[1] : L"";
        if ((argc == 10 || argc == 11) &&
            (mode == L"--stream-map-file" || mode == L"--stream-hdr10-map-file" ||
             mode == L"--stream-hdr10-video-file" || mode == L"--stream-hdr10-hud-file" ||
             mode == L"--stream-video-file" || mode == L"--stream-hud-file")) {
            const bool map = mode == L"--stream-map-file" || mode == L"--stream-hdr10-map-file";
            stream_composite_file(argv[2], argv[3], argv[4], argv[5], std::stoul(argv[6]), std::stoul(argv[7]),
                                  std::stoll(argv[8]), std::stoul(argv[9]), argc == 11 ? argv[10] : nullptr, std::cin,
                                  mode.rfind(L"--stream-hdr10-", 0) == 0, map,
                                  mode == L"--stream-hdr10-hud-file" || mode == L"--stream-hud-file");
            return 0;
        }
        const bool software_mux = mode == L"--stream-software-file";
        if ((argc >= 17 && software_mux) || (argc >= 15 && mode == L"--stream-software")) {
            const std::wstring scene_mode(argv[9]);
            if (scene_mode != L"video" && scene_mode != L"hud" && scene_mode != L"map")
                throw std::runtime_error("Invalid software export scene mode");
            const SoftwareVideoOptions options{argv[4], argv[10], argv[11], argv[12],
                                                static_cast<UINT>(std::stoul(argv[13])), static_cast<UINT>(std::stoul(argv[14])),
                                                std::vector<std::wstring>(argv + (software_mux ? 17 : 15), argv + argc)};
            const auto fps = std::stoul(argv[5]), frames = std::stoul(argv[6]), bitrate = std::stoul(argv[8]);
            const auto start = std::stoll(argv[7]);
            if (software_mux) {
                if (options.codec == L"libvpx-vp9") throw std::runtime_error("Transparent export does not accept audio");
                stream_composite_file(argv[2], argv[3], argv[15], argv[4], fps, frames, start, bitrate,
                                      *argv[16] ? argv[16] : nullptr, std::cin, false,
                                      scene_mode == L"map", scene_mode == L"hud", &options);
            } else {
                stream_composite(argv[2], argv[3], L"0", fps, frames, start, bitrate, scene_mode == L"video", false,
                                 scene_mode == L"map", std::cin, false, scene_mode == L"hud", &options);
            }
            return 0;
        }
        if (argc == 3 && std::wstring(argv[1]) == L"--interactive-hud") {
            interactive_hud(std::stoul(argv[2]));
        } else if (argc == 2 && std::wstring(argv[1]) == L"--map-hdr-self-test") {
            self_test_map_hdr();
        } else if (argc == 3 && std::wstring(argv[1]) == L"--hdr10-encoder-self-test") {
            self_test_hdr10_encoder(argv[2]);
        } else if (argc == 4 && std::wstring(argv[1]) == L"--transcode-hdr10") {
            transcode_hdr10(argv[2], argv[3]);
        } else if (argc == 4 && std::wstring(argv[1]) == L"--hdr10-overlay-probe") {
            transcode_hdr10(argv[2], argv[3], true);
        } else if (argc == 2 && std::wstring(argv[1]) == L"--hud-surface-self-test") {
            self_test_hud_surface();
        } else if (argc >= 4 && argc <= 7 && std::wstring(argv[1]) == L"--stream-self-test") {
            const auto mode = argc == 7 ? std::wstring(argv[6]) : L"";
            if (argc == 7 && mode != L"cropped" && mode != L"cropped-mixed" && mode != L"cropped-reuse" &&
                mode != L"cropped-paired" && mode != L"cropped-four") {
                throw std::runtime_error("Invalid stream test mode");
            }
            self_test(argv[3], argv[2], argc >= 5 ? std::stoul(argv[4]) : 60, argc >= 6 ? std::stoul(argv[5]) : 0,
                      !mode.empty(), mode == L"cropped-mixed", mode == L"cropped-reuse",
                      mode == L"cropped-four" ? 4 : mode == L"cropped-paired" ? 2 : 1);
        } else if ((argc == 8 || argc == 9) &&
                   (std::wstring(argv[1]) == L"--stream-composite" || std::wstring(argv[1]) == L"--stream-video" ||
                    std::wstring(argv[1]) == L"--stream-hud" || std::wstring(argv[1]) == L"--stream-hud-grid" ||
                    std::wstring(argv[1]) == L"--stream-map")) {
            stream_composite(argv[2], argv[3], argv[4], std::stoul(argv[5]), std::stoul(argv[6]), std::stoll(argv[7]),
                             argc == 9 ? std::stoul(argv[8]) : 8000000, std::wstring(argv[1]) == L"--stream-video",
                             std::wstring(argv[1]) == L"--stream-hud", std::wstring(argv[1]) == L"--stream-map",
                             std::cin, false, std::wstring(argv[1]) == L"--stream-hud-grid");
        } else if (argc == 6 && std::wstring(argv[1]) == L"--composite-shared-probe") {
            const auto texture = duplicate_texture(argv[4], argv[5]);
            transcode_probe(argv[2], argv[3], true, texture.get());
        } else if (argc == 4 && std::wstring(argv[1]) == L"--composite-probe") {
            transcode_probe(argv[2], argv[3], true);
        } else if (argc == 4 && std::wstring(argv[1]) == L"--transcode-probe") {
            transcode_probe(argv[2], argv[3], false);
        } else if (argc >= 2 && argc <= 4 && std::wstring(argv[1]) == L"--self-test") {
            self_test(argc >= 3 ? argv[2] : nullptr, argc == 4 ? argv[3] : nullptr);
        } else if (argc == 3 || argc == 4) {
            const auto texture = duplicate_texture(argv[1], argv[2]);
            inspect(texture.get(), argc == 4 ? argv[3] : nullptr);
        } else {
            throw std::runtime_error("Expected --composite-probe, --composite-shared-probe, --transcode-probe, --self-test, or a shared handle");
        }
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
