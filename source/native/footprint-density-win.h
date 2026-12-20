#pragma once

// The interactive map uses the same coverage and P99 exposure model as
// FootprintDensityPass, including the 128×128 nearest-neighbor meter.
class NativeFootprintDensity {
    using Projected = footprint::Geometry::Projected;
    static constexpr UINT meter_size = 128;
    static constexpr auto meter_interval = std::chrono::milliseconds(200);

public:
    explicit NativeFootprintDensity(ID3D11Device1* device) : gpu(device) {
        const char* code = R"(
            StructuredBuffer<float4> vertices : register(t0);
            cbuffer Viewport : register(b0) { float2 extent; float radius; float lines; };
            struct Vertex { float4 position : SV_Position; float2 offset : TEXCOORD; };
            float2 normal(float2 delta) { return delta / max(length(delta), 1e-5); }
            Vertex vs(uint vertex : SV_VertexID, uint i : SV_InstanceID) {
                const uint indices[6] = {0, 1, 2, 2, 1, 3};
                uint corner = indices[vertex];
                float2 side = float2((corner & 1) ? 1 : -1, (corner & 2) ? 1 : -1);
                float2 position;
                Vertex result;
                if (lines > 0) {
                    float4 first = vertices[i];
                    uint j = i + ((corner & 1) && !first.w ? 1 : 0);
                    float4 center = vertices[j];
                    float2 incoming = center.z ? 0 : center.xy - vertices[max(1, j) - 1].xy;
                    float2 outgoing = center.w ? 0 : vertices[j + (center.w ? 0 : 1)].xy - center.xy;
                    float2 a = normal(incoming);
                    float2 b = normal(outgoing);
                    if (length(incoming) < 1e-5) a = b;
                    if (length(outgoing) < 1e-5) b = a;
                    float2 tangent = length(a + b) < 1e-5 ? a : normalize(a + b);
                    float2 perpendicular = float2(-tangent.y, tangent.x);
                    position = center.xy + perpendicular * (side.y * radius / max(.25, dot(a, tangent)));
                    if (first.w) position = first.xy;
                    result.offset = float2(0, side.y * radius);
                } else {
                    position = vertices[i].xy + side * radius;
                    result.offset = side * radius;
                }
                result.position = float4(position / extent * float2(2, -2) + float2(-1, 1), 0, 1);
                return result;
            }
            float ps(Vertex vertex) : SV_Target {
                if (lines > 0) {
                    float edge = clamp(radius * .35, .35, 1.);
                    return 1 - smoothstep(radius - edge, radius + edge, abs(vertex.offset.y));
                }
                return 1 - smoothstep(.75, 1., length(vertex.offset) / radius);
            }
        )";
        auto vs = shader(code, "vs_5_0", "vs");
        auto ps = shader(code, "ps_5_0", "ps");
        ID3D11VertexShader* v = nullptr;
        check(gpu->CreateVertexShader(vs->GetBufferPointer(), vs->GetBufferSize(), nullptr, &v), "Create footprint vertex shader");
        vertex_shader.reset(v);
        ID3D11PixelShader* p = nullptr;
        check(gpu->CreatePixelShader(ps->GetBufferPointer(), ps->GetBufferSize(), nullptr, &p), "Create footprint pixel shader");
        pixel_shader.reset(p);
        auto cs = shader(R"(
            Texture2D<float> density : register(t0);
            RWBuffer<float> samples : register(u0);
            [numthreads(8, 8, 1)]
            void main(uint3 id : SV_DispatchThreadID) {
                uint width, height;
                density.GetDimensions(width, height);
                uint2 pixel = ((id.xy * 2 + 1) * uint2(width, height)) / 256;
                // WebGL's nearest-neighbor blit measures from the bottom edge.
                pixel.y = height - 1 - pixel.y;
                samples[id.y * 128 + id.x] = density.Load(int3(pixel, 0));
            })", "cs_5_0");
        ID3D11ComputeShader* h = nullptr;
        check(gpu->CreateComputeShader(cs->GetBufferPointer(), cs->GetBufferSize(), nullptr, &h), "Create footprint meter shader");
        meter_shader.reset(h);
        D3D11_BLEND_DESC b{};
        b.RenderTarget[0] = {TRUE, D3D11_BLEND_ONE, D3D11_BLEND_ONE, D3D11_BLEND_OP_ADD,
            D3D11_BLEND_ONE, D3D11_BLEND_ONE, D3D11_BLEND_OP_ADD, D3D11_COLOR_WRITE_ENABLE_RED};
        ID3D11BlendState* blend = nullptr;
        check(gpu->CreateBlendState(&b, &blend), "Create footprint coverage blend");
        coverage_blend.reset(blend);
        D3D11_RASTERIZER_DESC r{};
        r.FillMode = D3D11_FILL_SOLID;
        r.CullMode = D3D11_CULL_NONE;
        r.DepthClipEnable = TRUE;
        ID3D11RasterizerState* raster = nullptr;
        check(gpu->CreateRasterizerState(&r, &raster), "Create footprint rasterizer");
        rasterizer.reset(raster);
        params = buffer(16, D3D11_BIND_CONSTANT_BUFFER, D3D11_USAGE_DEFAULT);
        constexpr auto sample_count = meter_size * meter_size;
        meter = buffer(sample_count * sizeof(float), D3D11_BIND_UNORDERED_ACCESS, D3D11_USAGE_DEFAULT);
        staging = buffer(sample_count * sizeof(float), 0, D3D11_USAGE_STAGING, D3D11_CPU_ACCESS_READ);
        D3D11_UNORDERED_ACCESS_VIEW_DESC uav{};
        uav.Format = DXGI_FORMAT_R32_FLOAT;
        uav.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
        uav.Buffer.NumElements = sample_count;
        ID3D11UnorderedAccessView* view = nullptr;
        check(gpu->CreateUnorderedAccessView(meter.get(), &uav, &view), "Create footprint meter view");
        meter_view.reset(view);
        ID3D11DeviceContext* raw = nullptr;
        gpu->GetImmediateContext(&raw);
        context.reset(raw);
    }

    void set_geometry(const std::shared_ptr<const Projected>& geometry, UINT width, UINT height, double zoom) {
        const auto changed = geometry != current;
        if (geometry && (!current || geometry->data_revision != current->data_revision)) last_meter.reset();
        current = geometry;
        read_meter();
        advance();
        if (!changed) return;
        if (!geometry) {
            exposure = target = 0;
            return;
        }
        if (!density) {
            D3D11_TEXTURE2D_DESC desc{};
            desc.Width = width; desc.Height = height;
            desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
            desc.Format = DXGI_FORMAT_R16_FLOAT;
            desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
            ID3D11Texture2D* raw_texture = nullptr;
            check(gpu->CreateTexture2D(&desc, nullptr, &raw_texture), "Create footprint coverage texture");
            density.reset(raw_texture);
            ID3D11RenderTargetView* raw_target = nullptr;
            ID3D11ShaderResourceView* raw_source = nullptr;
            check(gpu->CreateRenderTargetView(density.get(), nullptr, &raw_target), "Create footprint coverage target");
            target_view.reset(raw_target);
            check(gpu->CreateShaderResourceView(density.get(), nullptr, &raw_source), "Create footprint coverage view");
            density_view.reset(raw_source);
        }
        auto vertices = buffer(static_cast<UINT>(geometry->vertices.size() * sizeof(footprint::Vertex)),
            D3D11_BIND_SHADER_RESOURCE, D3D11_USAGE_IMMUTABLE, 0, geometry->vertices.data(), sizeof(footprint::Vertex));
        D3D11_SHADER_RESOURCE_VIEW_DESC vertex_view{};
        vertex_view.ViewDimension = D3D11_SRV_DIMENSION_BUFFER;
        vertex_view.Buffer.NumElements = static_cast<UINT>(geometry->vertices.size());
        ID3D11ShaderResourceView* source = nullptr;
        check(gpu->CreateShaderResourceView(vertices.get(), &vertex_view, &source), "Create footprint geometry view");
        const Com<ID3D11ShaderResourceView> source_view(source);
        const float z = static_cast<float>(zoom);
        const auto ramp = [z](float a, float b, float c) {
            return z < 8 ? a + (b - a) * std::clamp((z - 1) / 7, 0.f, 1.f)
                         : b + (c - b) * std::min(1.f, (z - 8) / 6);
        };
        const float radius = geometry->lines ? ramp(.7f, 1.4f, 2.4f) / 2 : ramp(.6f, 1.1f, 2.f);
        const float values[]{float(width), float(height), radius, geometry->lines ? 1.f : 0.f};
        const float zero[4]{};
        auto* constant = params.get();
        auto* rt = target_view.get();
        const D3D11_VIEWPORT viewport{0, 0, float(width), float(height), 0, 1};
        context->UpdateSubresource(constant, 0, nullptr, values, 0, 0);
        context->ClearRenderTargetView(rt, zero);
        context->RSSetViewports(1, &viewport);
        context->RSSetState(rasterizer.get());
        context->OMSetBlendState(coverage_blend.get(), nullptr, UINT_MAX);
        context->OMSetRenderTargets(1, &rt, nullptr);
        context->IASetInputLayout(nullptr);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vertex_shader.get(), nullptr, 0);
        context->VSSetShaderResources(0, 1, &source);
        context->VSSetConstantBuffers(0, 1, &constant);
        context->PSSetShader(pixel_shader.get(), nullptr, 0);
        context->PSSetConstantBuffers(0, 1, &constant);
        context->DrawInstanced(6, static_cast<UINT>(geometry->vertices.size()), 0, 0);
        source = nullptr;
        context->VSSetShaderResources(0, 1, &source);
        context->OMSetRenderTargets(0, nullptr, nullptr);
        meter_dirty = true;
    }

    bool settling() const { return current && (meter_pending || meter_dirty || std::abs(exposure - target) > .005f); }
    float scale() const { return static_cast<float>(std::exp2(exposure)); }
    ID3D11ShaderResourceView* coverage() {
        if (!current) return nullptr;
        const auto now = std::chrono::steady_clock::now();
        if (!meter_pending && meter_dirty && (!last_meter || now - *last_meter >= meter_interval)) {
            auto* source = density_view.get();
            auto* output = meter_view.get();
            context->CSSetShader(meter_shader.get(), nullptr, 0);
            context->CSSetShaderResources(0, 1, &source);
            context->CSSetUnorderedAccessViews(0, 1, &output, nullptr);
            context->Dispatch(meter_size / 8, meter_size / 8, 1);
            source = nullptr; output = nullptr;
            context->CSSetShaderResources(0, 1, &source);
            context->CSSetUnorderedAccessViews(0, 1, &output, nullptr);
            context->CopyResource(staging.get(), meter.get());
            meter_dirty = false;
            meter_pending = true;
            last_meter = now;
        }
        return density_view.get();
    }

private:
    Com<ID3D11Buffer> buffer(UINT bytes, UINT bind, D3D11_USAGE usage, UINT access = 0,
                            const void* data = nullptr, UINT stride = 0) {
        D3D11_BUFFER_DESC desc{bytes, usage, bind, access, stride ? D3D11_RESOURCE_MISC_BUFFER_STRUCTURED : 0U, stride};
        D3D11_SUBRESOURCE_DATA initial{data, 0, 0};
        ID3D11Buffer* raw = nullptr;
        check(gpu->CreateBuffer(&desc, data ? &initial : nullptr, &raw), "Create footprint buffer");
        return Com<ID3D11Buffer>(raw);
    }

    void read_meter() {
        if (!meter_pending) return;
        D3D11_MAPPED_SUBRESOURCE data{};
        const auto status = context->Map(staging.get(), 0, D3D11_MAP_READ, D3D11_MAP_FLAG_DO_NOT_WAIT, &data);
        if (status == DXGI_ERROR_WAS_STILL_DRAWING) return;
        check(status, "Read footprint exposure samples");
        if (current && last_meter) {
            const auto* samples = static_cast<const float*>(data.pData);
            std::vector<float> occupied;
            occupied.reserve(meter_size * meter_size);
            for (UINT i = 0; i < meter_size * meter_size; ++i)
                if (std::isfinite(samples[i]) && samples[i] >= .25f) occupied.push_back(samples[i]);
            target = 0;
            if (!occupied.empty()) {
                const auto rank = occupied.begin() + (occupied.size() - 1) * 99 / 100;
                std::nth_element(occupied.begin(), rank, occupied.end());
                target = std::clamp(std::log2(4. / *rank), -10., 0.);
            }
        }
        context->Unmap(staging.get(), 0);
        meter_pending = false;
    }

    void advance() {
        const auto now = std::chrono::steady_clock::now();
        const double elapsed = std::chrono::duration<double>(now - previous).count();
        previous = now;
        exposure += (target - exposure) * (1 - std::exp(-std::min(elapsed, .1) / .2));
    }

    ID3D11Device1* gpu;
    Com<ID3D11DeviceContext> context;
    Com<ID3D11VertexShader> vertex_shader;
    Com<ID3D11PixelShader> pixel_shader;
    Com<ID3D11ComputeShader> meter_shader;
    Com<ID3D11BlendState> coverage_blend;
    Com<ID3D11RasterizerState> rasterizer;
    Com<ID3D11Buffer> params, meter, staging;
    Com<ID3D11Texture2D> density;
    Com<ID3D11RenderTargetView> target_view;
    Com<ID3D11ShaderResourceView> density_view;
    Com<ID3D11UnorderedAccessView> meter_view;
    std::shared_ptr<const Projected> current;
    std::optional<std::chrono::steady_clock::time_point> last_meter;
    std::chrono::steady_clock::time_point previous = std::chrono::steady_clock::now();
    bool meter_pending = false, meter_dirty = false;
    double exposure = 0, target = 0;
};
