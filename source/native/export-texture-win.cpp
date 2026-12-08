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
#include <cstdint>
#include <cstring>
#include <iostream>
#include <memory>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#ifdef REPLAYMOD_AMF
#include <deque>
#include <filesystem>
#include <fstream>
#include "core/Factory.h"
#include "components/VideoEncoderVCE.h"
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

    TextureConversion(ID3D11Device1* target, ID3D11Texture2D* texture, UINT width, UINT height, DXGI_FORMAT format)
        : target(target) {
        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        width = width ? width : desc.Width;
        height = height ? height : desc.Height;
        if (width % 2 || height % 2 || width > desc.Width || height > desc.Height) {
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
        processing->VideoProcessorSetStreamSourceRect(processor.get(), 0, TRUE, &visible);
        processing->VideoProcessorSetStreamDestRect(processor.get(), 0, TRUE, &visible);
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

Com<IMFSinkWriter> create_probe_writer(ID3D11Device1* target, const wchar_t* filename, UINT width, UINT height,
                                      UINT rate, UINT rate_denominator, DWORD& stream, bool throttle = false, UINT bitrate = 8000000) {
    const auto settings = media_settings(target);
    // MF_READWRITE_USE_ONLY_HARDWARE_TRANSFORMS is absent from older headers.
    constexpr GUID only_hardware{0xf9074427, 0xbf8b, 0x4f69, {0xbb, 0xaf, 0x52, 0x49, 0x69, 0x05, 0x6f, 0xb6}};
    check(settings->SetUINT32(only_hardware, TRUE), "Require hardware transforms");
    check(settings->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, !throttle), "Set writer throttling");
    if (GetFileAttributesW(filename) != INVALID_FILE_ATTRIBUTES) throw std::runtime_error("Probe output already exists");
    IMFSinkWriter* raw_writer = nullptr;
    check(MFCreateSinkWriterFromURL(filename, nullptr, settings.get(), &raw_writer), "MFCreateSinkWriterFromURL");
    Com<IMFSinkWriter> writer(raw_writer);
    auto encoded = video_type(MFVideoFormat_H264, width, height, rate, rate_denominator);
    check(encoded->SetUINT32(MF_MT_AVG_BITRATE, bitrate), "Set bitrate");
    check(writer->AddStream(encoded.get(), &stream), "Add H.264 stream");
    const auto input = video_type(MFVideoFormat_NV12, width, height, rate, rate_denominator);
    IMFAttributes* raw_parameters = nullptr;
    check(MFCreateAttributes(&raw_parameters, 2), "Create encoder parameters");
    const Com<IMFAttributes> parameters(raw_parameters);
    check(parameters->SetUINT32(CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR), "Set encoder rate mode");
    check(parameters->SetUINT32(CODECAPI_AVEncCommonMeanBitRate, bitrate), "Set encoder mean bitrate");
    check(writer->SetInputMediaType(stream, input.get(), parameters.get()), "Set NV12 input type");
    check(writer->BeginWriting(), "BeginWriting");
    return writer;
}

void write_texture(IMFSinkWriter* writer, DWORD stream, ID3D11Texture2D* texture, UINT subresource,
                   LONGLONG time, LONGLONG duration) {
    IMFMediaBuffer* raw_buffer = nullptr;
    check(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), texture, subresource, FALSE, &raw_buffer), "MFCreateDXGISurfaceBuffer");
    const Com<IMFMediaBuffer> buffer(raw_buffer);
    DWORD length = 0;
    check(buffer->GetMaxLength(&length), "Get NV12 length");
    check(buffer->SetCurrentLength(length), "Set NV12 length");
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
    VideoInput(ID3D11Device1* device, const wchar_t* source) {
        const auto settings = media_settings(device);
        IMFSourceReader* raw = nullptr;
        check(MFCreateSourceReaderFromURL(source, settings.get(), &raw), "MFCreateSourceReaderFromURL");
        reader.reset(raw);
        check(reader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE), "Disable other input streams");
        check(reader->SetStreamSelection(video, TRUE), "Select video input stream");
        IMFMediaType* raw_request = nullptr;
        check(MFCreateMediaType(&raw_request), "Create decoder output type");
        const Com<IMFMediaType> request(raw_request);
        check(request->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), "Set decoder major type");
        check(request->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_P010), "Request P010");
        if (FAILED(reader->SetCurrentMediaType(video, nullptr, request.get()))) {
            check(request->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12), "Request NV12");
            check(reader->SetCurrentMediaType(video, nullptr, request.get()), "Set decoder output type");
        }
        const auto input = current_type();
        check(MFGetAttributeSize(input.get(), MF_MT_FRAME_SIZE, &width, &height), "Read input dimensions");
        check(MFGetAttributeRatio(input.get(), MF_MT_FRAME_RATE, &rate, &denominator), "Read input frame rate");
        if (!width || !height || !rate || !denominator) throw std::runtime_error("Invalid source video format");
        UINT32 transfer = 0;
        if (SUCCEEDED(input->GetUINT32(MF_MT_TRANSFER_FUNCTION, &transfer))
            && (transfer == MFVideoTransFunc_2084 || transfer == MFVideoTransFunc_HLG)) {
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
    Com<IMFSourceReader> reader;
};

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

Handle read_overlay_handle(const wchar_t* owner, UINT expected_frame, UINT& top, bool& cropped, bool& reuse, UINT& band, UINT& rows) {
    std::string line;
    if (!std::getline(std::cin, line)) throw std::runtime_error("Shared overlay stream ended early");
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
    AmfVideoWriter(ID3D11Device1* device, const wchar_t* output, UINT width, UINT height, UINT rate, UINT bitrate)
        : library(LoadLibraryExW(L"amfrt64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32), FreeLibrary) {
        if (!library) throw std::runtime_error("Cannot load AMD AMF runtime");
        const auto init = reinterpret_cast<AMFInit_Fn>(GetProcAddress(library.get(), AMF_INIT_FUNCTION_NAME));
        amf::AMFFactory* factory = nullptr;
        if (!init) throw std::runtime_error("AMD AMF initializer is missing");
        require(init(AMF_FULL_VERSION, &factory), "Initialize AMD AMF");
        require(factory->CreateContext(&context), "Create AMD AMF context");
        require(context->InitDX11(device), "Attach AMD AMF to D3D11");
        require(factory->CreateComponent(context, AMFVideoEncoderVCE_AVC, &encoder), "Create AMD H.264 encoder");
        require(encoder->SetProperty(AMF_VIDEO_ENCODER_USAGE, AMF_VIDEO_ENCODER_USAGE_TRANSCODING), "Set AMF encoder usage");
        require(encoder->SetProperty(AMF_VIDEO_ENCODER_FRAMERATE, AMFConstructRate(rate, 1)), "Set AMF frame rate");
        require(encoder->SetProperty(AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD, AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD_LATENCY_CONSTRAINED_VBR), "Set AMF rate control");
        require(encoder->SetProperty(AMF_VIDEO_ENCODER_TARGET_BITRATE, static_cast<amf_int64>(bitrate)), "Set AMF bitrate");
        require(encoder->SetProperty(AMF_VIDEO_ENCODER_B_PIC_PATTERN, amf_int64{0}), "Disable AMF B-frames");
        require(encoder->Init(amf::AMF_SURFACE_NV12, width, height), "Start AMD H.264 encoder");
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

void stream_composite(const wchar_t* source, const wchar_t* output, const wchar_t* owner, UINT rate,
                      UINT count, LONGLONG start, UINT bitrate, bool plain_video) {
    if (!rate || rate > 120 || !count || count > 10000000 || start < 0 || start > 864000000000LL ||
        bitrate < 100000 || bitrate > 200000000) {
        throw std::runtime_error("Invalid GPU export frame range");
    }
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
    auto handle = read_overlay_handle(owner, 0, overlay_top, cropped, reuse, band, rows);
    if (reuse) throw std::runtime_error("Cannot reuse the first overlay frame");
    if (plain_video && handle) throw std::runtime_error("Plain video export cannot accept overlays");
    overlay_wait_ms += elapsed();
    auto shared = handle ? import_texture(handle.get()) : SharedTexture{device(), nullptr, 0};
    const auto& target = shared.device;
    ExportMemory memory(target.get());
    VideoInput input(target.get(), source);
    if (start) input.seek(start);
    auto current = input.next();
    if (!current) throw std::runtime_error("No source video frames decoded");
    auto next = input.next();

    Com<ID3D11Texture2D> overlay_texture;
    std::optional<OverlayBlend> overlay;
    std::optional<TextureConversion> decode_to_bgra;
    TextureConversion::Surface base;
    if (!plain_video) {
        decode_to_bgra.emplace(target.get(), current->texture.get(), input.width, input.height, DXGI_FORMAT_B8G8R8A8_UNORM);
        base = decode_to_bgra->make_output();
    }
    TextureConversion::Surface background;
    TextureConversion composite_to_nv12(target.get(), plain_video ? current->texture.get() : base.texture.get(),
                                       input.width, input.height, DXGI_FORMAT_NV12);
    std::optional<TextureConversion::Surface> cached_video;
    if (plain_video && static_cast<UINT64>(rate) * input.denominator > input.rate) {
        cached_video.emplace(composite_to_nv12.make_output());
    }
    const auto base_input = plain_video ? Com<ID3D11VideoProcessorInputView>{} : composite_to_nv12.bind_local_input(base.texture.get());
    Com<ID3D11VideoProcessorInputView> background_input;
    EncoderSurfaces surfaces(target.get(), input.width, input.height, rate);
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
    DWORD stream = 0;
    Com<IMFSinkWriter> writer;
#ifdef REPLAYMOD_AMF
    std::optional<AmfVideoWriter> amf;
    if (std::filesystem::path(output).extension() == L".h264") {
        amf.emplace(target.get(), output, input.width, input.height, rate, bitrate);
    }
#endif
    if (
#ifdef REPLAYMOD_AMF
        !amf
#else
        true
#endif
    ) writer = create_probe_writer(target.get(), output, input.width, input.height, rate, 1, stream, true, bitrate);
    const double setup_ms = mf_setup_ms + elapsed();
    for (UINT frame = 0; frame < count; ++frame) {
        checkpoint = Clock::now();
        if (frame) {
            handle = read_overlay_handle(owner, frame, overlay_top, cropped, reuse, band, rows);
            if (plain_video && handle) throw std::runtime_error("Plain video export cannot accept overlays");
            if (reuse && !shared.texture) throw std::runtime_error("Cannot reuse an empty overlay frame");
            if (!reuse) shared.texture.reset();
        }
        overlay_wait_ms += elapsed();
        const auto time = frame * 10000000LL / rate;
        const auto source_time = start + time;
        while (next && next->timestamp <= source_time) {
            current = std::move(next);
            next = input.next();
            update_base = true;
        }
        if (!next && source_time >= current->timestamp + current->duration) {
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
        if (frame && handle) shared.texture = open_texture(target.get(), handle.get());
        auto* composite = base.texture.get();
        if (shared.texture) {
            if (overlay_top >= input.height) throw std::runtime_error("Overlay bounds exceed video height");
            if (!overlay) {
                background = decode_to_bgra->make_output();
                background_input = composite_to_nv12.bind_local_input(background.texture.get());
                overlay.emplace(target.get(), nullptr, input.width, input.height);
            }
            if (previous_overlay_top && *previous_overlay_top) {
                const D3D11_BOX dirty{0, *previous_overlay_top, 0, input.width, input.height, 1};
                context->CopySubresourceRegion(background.texture.get(), 0, 0, dirty.top, 0, composite, 0, &dirty);
                ++partial_background_copies;
            } else {
                context->CopyResource(background.texture.get(), composite);
            }
            previous_overlay_top = overlay_top;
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
        blend_ms += elapsed();
        const auto sample = surfaces.acquire([&] {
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
            auto view = composite_to_nv12.bind_output(std::move(output_texture), subresource);
            ++encoder_views_created;
            const auto slot = std::find_if(encoder_views.begin(), encoder_views.end(), [](const auto& entry) { return !entry; });
            if (slot == encoder_views.end()) {
                temporary = std::move(view);
                converted = &temporary;
            } else {
                converted = &slot->emplace(EncoderView{subresource, std::move(view)}).surface;
            }
        }
        auto* direct_input = shared.texture ? background_input.get() : base_input.get();
        if (cached_video) {
            if (update_base) {
                composite_to_nv12.process(current->texture.get(), current->subresource, *cached_video,
                                         TextureConversion::Completion::Queue);
                update_base = false;
                ++base_conversions;
            } else {
                ++reused_video_frames;
            }
            context->CopySubresourceRegion(converted->texture.get(), subresource, 0, 0, 0, cached_video->texture.get(), 0, nullptr);
            composite_to_nv12.wait_for_completion();
        } else if (plain_video) {
            composite_to_nv12.process(current->texture.get(), current->subresource, *converted);
        } else if (direct_input) {
            composite_to_nv12.process_local(direct_input, *converted);
            ++direct_conversions;
        } else {
            composite_to_nv12.process(composite, 0, *converted);
        }
        // Includes completion of GPU work previously queued for this frame.
        conversion_ms += elapsed();
        handle.reset();
        DWORD length = 0;
        check(buffer->GetMaxLength(&length), "Get NV12 length");
        check(buffer->SetCurrentLength(length), "Set NV12 length");
        check(sample->SetSampleTime(time), "Set frame timestamp");
        check(sample->SetSampleDuration((frame + 1) * 10000000LL / rate - time), "Set frame duration");
#ifdef REPLAYMOD_AMF
        if (amf) {
            D3D11_TEXTURE2D_DESC description{};
            converted->texture->GetDesc(&description);
            if (subresource || description.ArraySize != 1) throw std::runtime_error("AMF requires an individual NV12 surface");
            amf->write(sample.get(), converted->texture.get(), time, (frame + 1) * 10000000LL / rate - time);
        } else
#endif
            check(writer->WriteSample(stream, sample.get()), "Write pooled NV12 sample");
        write_ms += elapsed();
        if (frame % 60 == 0 || frame + 1 == count) memory.sample();
        std::cout << "{\"frame\":" << frame << "}" << std::endl;
    }
    const auto negotiated = writer ? encoder_media_type(writer.get(), stream) : EncoderMediaType{};
    checkpoint = Clock::now();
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
              << ",\"reusedVideoFrames\":" << reused_video_frames
              << ",\"reusedOverlayFrames\":" << reused_overlay_frames
              << ",\"nativeElapsedMs\":" << std::chrono::duration<double, std::milli>(Clock::now() - started).count()
              << ",\"setupMs\":" << setup_ms << ",\"overlayWaitMs\":" << overlay_wait_ms
              << ",\"decodeAndSourceConversionMs\":" << source_ms << ",\"blendSubmissionMs\":" << blend_ms
              << ",\"nv12ConversionMs\":" << conversion_ms << ",\"encoderWriteMs\":" << write_ms
              << ",\"encoderFinalizeMs\":" << finalize_ms
              << ",\"encoderViewsCreated\":" << encoder_views_created
              << ",\"overlayViewsCreated\":" << (overlay ? overlay->overlay_views_created() : 0)
              << ",\"encoderSurfaceCapacity\":" << EncoderSurfaces::capacity;
    if (negotiated.input_rate) std::cout << ",\"encoderInputFps\":" << negotiated.input_rate;
    if (negotiated.output_rate) std::cout << ",\"encoderOutputFps\":" << negotiated.output_rate;
    if (negotiated.bitrate) std::cout << ",\"encoderNegotiatedBitrate\":" << negotiated.bitrate;
    WIN32_FILE_ATTRIBUTE_DATA file{};
    if (GetFileAttributesExW(output, GetFileExInfoStandard, &file)) {
        const auto bytes = (static_cast<UINT64>(file.nFileSizeHigh) << 32) | file.nFileSizeLow;
        std::cout << ",\"targetVideoBitrate\":" << bitrate << ",\"videoFileBytes\":" << bytes
                  << ",\"videoFileBitsPerSecond\":" << (bytes * 8 * rate / count);
    }
    memory.report(std::cout);
    std::cout << "}" << std::endl;
}

int wmain(int argc, wchar_t** argv) {
    try {
        if (argc >= 4 && argc <= 7 && std::wstring(argv[1]) == L"--stream-self-test") {
            const auto mode = argc == 7 ? std::wstring(argv[6]) : L"";
            if (argc == 7 && mode != L"cropped" && mode != L"cropped-mixed" && mode != L"cropped-reuse" &&
                mode != L"cropped-paired" && mode != L"cropped-four") {
                throw std::runtime_error("Invalid stream test mode");
            }
            self_test(argv[3], argv[2], argc >= 5 ? std::stoul(argv[4]) : 60, argc >= 6 ? std::stoul(argv[5]) : 0,
                      !mode.empty(), mode == L"cropped-mixed", mode == L"cropped-reuse",
                      mode == L"cropped-four" ? 4 : mode == L"cropped-paired" ? 2 : 1);
        } else if ((argc == 8 || argc == 9) &&
                   (std::wstring(argv[1]) == L"--stream-composite" || std::wstring(argv[1]) == L"--stream-video")) {
            stream_composite(argv[2], argv[3], argv[4], std::stoul(argv[5]), std::stoul(argv[6]), std::stoll(argv[7]),
                             argc == 9 ? std::stoul(argv[8]) : 8000000, std::wstring(argv[1]) == L"--stream-video");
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
