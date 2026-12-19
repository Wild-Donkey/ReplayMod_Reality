#include <d3d11_1.h>
#include <array>
#include <iostream>
#include <wrl/client.h>
#include "interactive-map-renderer.h"

using Microsoft::WRL::ComPtr;

static void require(HRESULT status, const char* operation) {
    if (FAILED(status)) throw std::runtime_error(std::string(operation) + " (HRESULT " + std::to_string(status) + ")");
}

// Diagnostic only: read a single pixel to verify what the shared GPU texture contains.
static std::array<unsigned char, 4> center_pixel(ID3D11Device1* device, ID3D11DeviceContext* context,
                                                 const NativeMapRenderer::Frame& frame, int offset_x = 0, int offset_y = 0) {
    const auto& shared = frame.dxgi();
    ComPtr<ID3D11Texture2D> texture;
    require(device->OpenSharedResource1(shared.handle, IID_PPV_ARGS(texture.GetAddressOf())), "Open native map texture in D3D11");
    D3D11_TEXTURE2D_DESC desc{};
    texture->GetDesc(&desc);
    const bool bgra = desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM;
    if ((!bgra && desc.Format != DXGI_FORMAT_R8G8B8A8_UNORM) || desc.Width != shared.width || desc.Height != shared.height)
        throw std::runtime_error("Unexpected native map texture format " + std::to_string(desc.Format));
    const UINT x = desc.Width / 2 + offset_x, y = desc.Height / 2 + offset_y;
    desc.Width = 1;
    desc.Height = 1;
    desc.BindFlags = 0;
    desc.MiscFlags = 0;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ComPtr<ID3D11Texture2D> staging;
    require(device->CreateTexture2D(&desc, nullptr, staging.GetAddressOf()), "Create diagnostic readback");
    const D3D11_BOX rect{x, y, 0, x + 1, y + 1, 1};
    context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, texture.Get(), 0, &rect);
    D3D11_MAPPED_SUBRESOURCE pixels{};
    require(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &pixels), "Read native map sample");
    const auto* source = static_cast<const unsigned char*>(pixels.pData);
    const std::array<unsigned char, 4> sample{source[bgra ? 2 : 0], source[1], source[bgra ? 0 : 2], source[3]};
    context->Unmap(staging.Get(), 0);
    return sample;
}

int main(int argc, char** argv) {
    try {
        ComPtr<ID3D11Device> base;
        ComPtr<ID3D11DeviceContext> context;
        require(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            nullptr, 0, D3D11_SDK_VERSION, base.GetAddressOf(), nullptr, context.GetAddressOf()), "Create D3D11 consumer");
        ComPtr<ID3D11Device1> device;
        require(base.As(&device), "Get D3D11.1 device");
        NativeMapRenderer renderer(128, 128);
        const auto style = R"({"version":8,"sources":{"replaymod-annotations":{"type":"geojson","data":
            {"type":"Feature","properties":{"network":"probe"},"geometry":{"type":"Polygon","coordinates":[[[-1,-1],[1,-1],[1,1],[-1,1],[-1,-1]]]} }},
            "replaymod-cursor":{"type":"geojson","data":{"type":"FeatureCollection","features":[]}},
            "replaymod-airports":{"type":"geojson","data":{"type":"FeatureCollection","features":[]}},
            "replaymod-flights":{"type":"geojson","data":{"type":"FeatureCollection","features":[]}}},
            "layers":[{"id":"background","type":"background","paint":{"background-color":"#0000ff"}},
            {"id":"polygon","type":"fill","source":"replaymod-annotations","paint":{"fill-color":"#ff0000"}},
            {"id":"flight","type":"line","source":"replaymod-flights","paint":{"line-color":"#ffff00","line-width":5}},
            {"id":"airport","type":"symbol","source":"replaymod-airports","minzoom":10,
              "layout":{"text-field":"\u2708\ufe0e","text-font":["Segoe UI Symbol"],"text-size":22,"text-allow-overlap":true},
              "paint":{"text-color":"#c9f7ff"}},
            {"id":"cursor","type":"circle","source":"replaymod-cursor","paint":{"circle-color":"#00ff00","circle-radius":5}}]})";
        renderer.load_style(style);
        // More frames than ring slots verifies that consumed surfaces are returned.
        for (int index = 0; index < 6; ++index) {
            const bool inside = index % 2 == 0;
            const auto color = center_pixel(device.Get(), context.Get(), renderer.render({inside ? 0. : 10., 0, 8, index * 15., 0}));
            if (color[inside ? 0 : 2] < 240 || color[inside ? 2 : 0] > 15)
                throw std::runtime_error("Native map pixels did not follow the camera");
        }
        renderer.render({0, 0, 8, 0, 0});
        const auto features = renderer.source_features("replaymod-annotations", {}, R"(["==",["get","network"],"probe"])");
        if (features.empty() || features.front().geojson.find("\"probe\"") == std::string::npos ||
            !renderer.source_features("replaymod-annotations", {}, R"(["==",["get","network"],"missing"])").empty())
            throw std::runtime_error("Native source query did not respect its filter");
        const auto pixels = renderer.project({{0, 0}, {0, .01}});
        if (std::abs(pixels[0].x - 64.) > .01 || std::abs(pixels[0].y - 64.) > .01 || pixels[1].x <= pixels[0].x)
            throw std::runtime_error("Native projection did not match the displayed viewport");
        if (argc == 2) {
            renderer.load_style(std::string(R"({"version":8,"sources":{"terrain":{"type":"raster-dem","encoding":"mapbox","tiles":[")")
                + argv[1] + R"("],"tileSize":512,"maxzoom":0}},"layers":[
                {"id":"background","type":"background","paint":{"background-color":"#0000ff"}},
                {"id":"terrain","type":"color-relief","source":"terrain","paint":{"color-relief-color":
                  ["interpolate",["linear"],["elevation"],0,"#0000ff",1000,"#ff0000"]}}]})");
            const auto color = center_pixel(device.Get(), context.Get(), renderer.render({0, 0, 0, 0, 0}));
            if (color[0] < 240 || color[2] > 15) throw std::runtime_error("Native color-relief did not display the DEM elevation");
            renderer.set_style_property("terrain", R"({"source":"terrain","exaggeration":0.00001})");
            renderer.render({0, 0, 0, 0, 0});
            const auto terrain_heights = renderer.terrain_heights({{64, 64}});
            if (terrain_heights.size() != 1 || std::abs(terrain_heights.front() / terrain_meter::land_exaggeration - 1000.) > 1.)
                throw std::runtime_error("Native terrain projection did not recover the loaded DEM height");
            const auto ramp = terrain_meter::measure_land(renderer, 128, 128);
            if (ramp.empty()) throw std::runtime_error("Land meter did not sample the native viewport");
            renderer.set_layer_property("terrain", "color-relief-color", ramp);
            const auto metered = center_pixel(device.Get(), context.Get(), renderer.render({0, 0, 0, 0, 0}));
            if (metered[0] < 22 || metered[0] > 32 || metered[1] != metered[0] || metered[2] != metered[0])
                throw std::runtime_error("Land meter did not anchor the loaded DEM to its gray floor");
            renderer.set_style_property("terrain", "null");
            renderer.render({0, 0, 0, 0, 0});
            if (!renderer.terrain_heights({{64, 64}}).empty()) throw std::runtime_error("Native terrain did not turn off");
            std::cout << "Native land meter sampled and toned the 1000 m DEM.\n";
        }
        InteractiveMapRenderer interactive(128, 128, 1, style);
        const auto await_frame = [&](uint64_t revision) {
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
            do {
                if (const auto error = interactive.failure()) std::rethrow_exception(error);
                auto frame = interactive.latest();
                if (frame && frame->revision == revision) return frame;
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            } while (std::chrono::steady_clock::now() < deadline);
            throw std::runtime_error("Latest interactive camera did not reach the display");
        };
        auto previous = await_frame(interactive.submit({0, 0, 8, 0, 0}));
        uint64_t revision = 0;
        for (int index = 0; index < 1000; ++index) revision = interactive.submit({10., 0, 8, index * .01, 0});
        auto current = await_frame(revision);
        if (center_pixel(device.Get(), context.Get(), previous->frame)[0] < 240 ||
            center_pixel(device.Get(), context.Get(), current->frame)[2] < 240)
            throw std::runtime_error("Interactive snapshots did not preserve the displayed texture");
        previous.reset();
        for (int index = 0; index < 6; ++index) {
            const bool inside = index % 2 == 0;
            current = await_frame(interactive.submit({inside ? 0. : 10., 0, 8, 0, 0}));
            if (center_pixel(device.Get(), context.Get(), current->frame)[inside ? 0 : 2] < 240)
                throw std::runtime_error("Interactive renderer could not recycle completed textures");
        }
        current = await_frame(interactive.submit({0, 0, 8, 0, 0}, R"({"type":"FeatureCollection","features":[]})"));
        if (center_pixel(device.Get(), context.Get(), current->frame)[2] < 240)
            throw std::runtime_error("Interactive map did not update its annotations in place");
        InteractiveMapRenderer preview(128, 128, 1, style, true);
        const auto await_preview = [&](uint64_t revision) {
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
            do {
                if (const auto error = preview.failure()) std::rethrow_exception(error);
                auto [frame, completed] = preview.snapshot();
                if (completed == revision) return frame;
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            } while (std::chrono::steady_clock::now() < deadline);
            throw std::runtime_error("Preview map did not acknowledge camera");
        };
        const auto first_preview = await_preview(preview.submit({0, 0, 8, 0, 0}));
        const auto reused = await_preview(preview.submit({.001, 0, 8, 0, 0}));
        if (reused != first_preview) throw std::runtime_error("Subpixel preview move redrew the map");
        const auto advanced = await_preview(preview.submit({.003, 0, 8, 0, 0}));
        if (advanced == first_preview) throw std::runtime_error("Accumulated preview drift did not redraw the map");
        const auto edited = await_preview(preview.submit({.003, 0, 8, 0, 0}, R"({"type":"FeatureCollection","features":[]})"));
        if (edited == advanced || center_pixel(device.Get(), context.Get(), edited->frame)[2] < 240)
            throw std::runtime_error("Preview annotations did not invalidate the reused map");
        const InteractiveMapRenderer::Camera origin{0, 0, 8, 0, 0};
        const auto submit_overlays = [&](std::map<std::string, std::string> overlays) {
            return interactive.submit(origin, {}, {}, {}, {}, false, {}, false, false, std::move(overlays));
        };
        current = await_frame(submit_overlays({
            {"replaymod-flights", R"({"type":"LineString","coordinates":[[-1,0],[1,0]]})"},
            {"replaymod-cursor", R"({"type":"Point","coordinates":[0,0]})"},
        }));
        const auto cursor = center_pixel(device.Get(), context.Get(), current->frame);
        if (cursor[1] < 240 || cursor[0] > 15) throw std::runtime_error("Native cursor pixel was missing");
        current = await_frame(submit_overlays({{"replaymod-cursor", R"({"type":"FeatureCollection","features":[]})"}}));
        const auto flight = center_pixel(device.Get(), context.Get(), current->frame);
        if (flight[0] < 240 || flight[1] < 240 || flight[2] > 15)
            throw std::runtime_error("Clearing the native cursor unexpectedly changed the flight source");
        current = await_frame(interactive.submit({0, 0, 12, 0, 0}, {}, {}, {}, {}, false, {}, false, false, {
            {"replaymod-airports", R"({"type":"Point","coordinates":[0,0]})"},
        }));
        bool airport_visible = false;
        for (const int x : {-4, 0, 4}) for (const int y : {-4, 0, 4}) {
            const auto pixel = center_pixel(device.Get(), context.Get(), current->frame, x, y);
            airport_visible |= pixel[0] > 140 && pixel[1] > 180 && pixel[2] > 180;
        }
        if (!airport_visible) throw std::runtime_error("Offline map did not render the airport symbol from system fonts");
        std::cout << "Native map verified reusable DXGI textures, latest-camera frames, annotations, source queries and viewport projection.\n";
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
