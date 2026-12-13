#pragma once

// Composite SDR artwork at 203 nits in linear BT.2020 and keep the source in P010.
class Hdr10Overlay {
public:
    explicit Hdr10Overlay(ID3D11Device1* target) {
        ID3D11Device3* raw_device = nullptr;
        check(target->QueryInterface(IID_PPV_ARGS(&raw_device)), "Get HDR10 planar texture device");
        device.reset(raw_device);
        ID3D11DeviceContext* raw_context = nullptr;
        device->GetImmediateContext(&raw_context);
        context.reset(raw_context);
        const auto code = shader(R"(
            Texture2DArray<uint> videoY : register(t0);
            Texture2DArray<uint2> videoUV : register(t1);
            Texture2D<float4> overlay : register(t2);
            RWTexture2D<uint> outY : register(u0);
            RWTexture2D<uint2> outUV : register(u1);
            float3 pq_decode(float3 v) {
                float3 p = pow(saturate(v), 1.0 / 78.84375);
                return pow(max(p - .8359375, 0) / max(18.8515625 - 18.6875 * p, 1e-6), 1.0 / .1593017578);
            }
            float3 pq_encode(float3 v) {
                float3 p = pow(saturate(v), .1593017578);
                return pow((.8359375 + 18.8515625 * p) / (1 + 18.6875 * p), 78.84375);
            }
            float srgb_decode(float v) {
                return v <= .04045 ? v / 12.92 : pow((v + .055) / 1.055, 2.4);
            }
            float3 blend_pixel(float y, float2 uv, float4 art) {
                const float kr = .2627, kb = .0593, kg = .6780;
                float r = y + 2 * (1 - kr) * uv.y, b = y + 2 * (1 - kb) * uv.x;
                float3 picture = pq_decode(float3(r, (y - kr * r - kb * b) / kg, b));
                float3 s = saturate(art.rgb / max(art.a, .00001));
                float3 rgb709 = float3(srgb_decode(s.r), srgb_decode(s.g), srgb_decode(s.b));
                float3 rgb2020 = mul(float3x3(.627404,.329283,.043313, .069097,.91954,.011362, .016391,.088013,.895595), rgb709);
                float3 result = pq_encode(lerp(picture, rgb2020 * .0203, art.a));
                float luma = dot(result, float3(kr,kg,kb));
                return float3(luma, (result.b - luma) / (2 * (1 - kb)), (result.r - luma) / (2 * (1 - kr)));
            }
            [numthreads(8, 8, 1)]
            void main(uint3 id : SV_DispatchThreadID) {
                uint w,h;
                outUV.GetDimensions(w,h);
                if (id.x >= w || id.y >= h) return;
                uint2 p = id.xy * 2;
                uint2 code = videoUV.Load(int4(id.xy,0,0));
                float2 uv = (float2(code >> 6) - 512) / 896;
                float2 summed = 0;
                bool blended = false;
                [unroll] for (uint i = 0; i < 4; ++i) {
                    uint2 px = p + uint2(i & 1, i >> 1);
                    uint y_code = videoY.Load(int4(px,0,0));
                    float4 art = overlay.Load(int3(px,0));
                    if (art.a <= 0) {
                        outY[px] = y_code;
                        summed += uv;
                    } else {
                        float3 v = blend_pixel((float(y_code >> 6) - 64) / 876, uv, art);
                        outY[px] = uint(round(clamp(v.x * 876 + 64, 64, 940))) << 6;
                        summed += v.yz;
                        blended = true;
                    }
                }
                outUV[id.xy] = blended ? uint2(round(clamp(summed * 224 + 512, 64, 960))) << 6 : code;
            })", "cs_5_0");
        ID3D11ComputeShader* raw_shader = nullptr;
        check(device->CreateComputeShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, &raw_shader), "Create P010 composition shader");
        compute.reset(raw_shader);
    }

    Com<ID3D11Texture2D> draw(ID3D11Texture2D* video, UINT slice, ID3D11Texture2D* artwork, UINT width, UINT height) {
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
        desc.Format = DXGI_FORMAT_P010;
        desc.BindFlags = D3D11_BIND_UNORDERED_ACCESS;
        ID3D11Texture2D* raw = nullptr;
        check(device->CreateTexture2D(&desc, nullptr, &raw), "Create P010 composition surface");
        Com<ID3D11Texture2D> result(raw);
        auto y = source_view(video, slice, 0, DXGI_FORMAT_R16_UINT);
        auto uv = source_view(video, slice, 1, DXGI_FORMAT_R16G16_UINT);
        auto out_y = output_view(result.get(), 0, DXGI_FORMAT_R16_UINT);
        auto out_uv = output_view(result.get(), 1, DXGI_FORMAT_R16G16_UINT);
        ID3D11ShaderResourceView* raw_artwork = nullptr;
        check(device->CreateShaderResourceView(artwork, nullptr, &raw_artwork), "Create HDR10 artwork view");
        const Com<ID3D11ShaderResourceView> overlay(raw_artwork);
        ID3D11ShaderResourceView* sources[]{y.get(), uv.get(), overlay.get()};
        ID3D11UnorderedAccessView* outputs[]{out_y.get(), out_uv.get()};
        context->CSSetShader(compute.get(), nullptr, 0);
        context->CSSetShaderResources(0, 3, sources);
        context->CSSetUnorderedAccessViews(0, 2, outputs, nullptr);
        context->Dispatch((width + 15) / 16, (height + 15) / 16, 1);
        ID3D11ShaderResourceView* clear_sources[3]{};
        ID3D11UnorderedAccessView* clear_outputs[2]{};
        context->CSSetShaderResources(0, 3, clear_sources);
        context->CSSetUnorderedAccessViews(0, 2, clear_outputs, nullptr);
        return result;
    }

private:
    Com<ID3D11ShaderResourceView1> source_view(ID3D11Texture2D* texture, UINT slice, UINT plane, DXGI_FORMAT format) {
        D3D11_SHADER_RESOURCE_VIEW_DESC1 desc{};
        desc.Format = format;
        desc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2DARRAY;
        desc.Texture2DArray = {0, 1, slice, 1, plane};
        ID3D11ShaderResourceView1* raw = nullptr;
        check(device->CreateShaderResourceView1(texture, &desc, &raw), "Create HDR10 source plane view");
        return Com<ID3D11ShaderResourceView1>(raw);
    }

    Com<ID3D11UnorderedAccessView1> output_view(ID3D11Texture2D* texture, UINT plane, DXGI_FORMAT format) {
        D3D11_UNORDERED_ACCESS_VIEW_DESC1 desc{};
        desc.Format = format;
        desc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
        desc.Texture2D.PlaneSlice = plane;
        ID3D11UnorderedAccessView1* raw = nullptr;
        check(device->CreateUnorderedAccessView1(texture, &desc, &raw), "Create HDR10 destination plane view");
        return Com<ID3D11UnorderedAccessView1>(raw);
    }

    Com<ID3D11Device3> device;
    Com<ID3D11DeviceContext> context;
    Com<ID3D11ComputeShader> compute;
};
