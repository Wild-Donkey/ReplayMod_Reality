#pragma once

#include <d2d1.h>
#include <dwrite.h>
#include <iomanip>
#include <locale>
#include "minimap-trail.h"

struct InstrumentFrame {
    std::wstring clock;
    double speed = 0;
    double altitude = 0;
    double grade = 0;
};

struct CompassFrame {
    double bearing = 0;
    double course = 0;
};

// Independent of the window and of the encoder: draw into a caller-owned GPU surface.
class InstrumentOverlay {
public:
    static UINT transparent_top(UINT height, bool minimap) {
        // Keep the band above the compass labels or instrument shadows and align the
        // origin to a chroma row for the final YUVA420 frame.
        return (height * (minimap ? 640u : 860u) / 1080u) & ~1u;
    }

    InstrumentOverlay(ID3D11Texture2D* texture, UINT width, UINT height, const D2D1_POINT_2F* crop = nullptr)
        : scale_x(width / 1920.f), scale_y(height / 1080.f), transparent(crop != nullptr) {
        ID2D1Factory* raw_factory = nullptr;
        check(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, &raw_factory), "Create instrument renderer");
        factory.reset(raw_factory);
        IDXGISurface* raw_surface = nullptr;
        check(texture->QueryInterface(IID_PPV_ARGS(&raw_surface)), "Open instrument render surface");
        const Com<IDXGISurface> surface(raw_surface);
        ID2D1RenderTarget* raw_target = nullptr;
        const auto properties = D2D1::RenderTargetProperties(D2D1_RENDER_TARGET_TYPE_HARDWARE,
            D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, transparent ? D2D1_ALPHA_MODE_PREMULTIPLIED : D2D1_ALPHA_MODE_IGNORE), 96, 96);
        check(factory->CreateDxgiSurfaceRenderTarget(surface.get(), &properties, &raw_target), "Bind instrument render target");
        target.reset(raw_target);
        IUnknown* raw_text_factory = nullptr;
        check(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory), &raw_text_factory), "Create text renderer");
        text_factory.reset(static_cast<IDWriteFactory*>(raw_text_factory));
        label = format(24, DWRITE_FONT_WEIGHT_NORMAL);
        value = format(50, DWRITE_FONT_WEIGHT_SEMI_BOLD);
        label_color = brush(D2D1::ColorF(1, 1, 1, .65f));
        value_color = brush(D2D1::ColorF(1, 1, 1));
        shadow = brush(D2D1::ColorF(0, 0, 0, .85f));
        compass_font = format(22, DWRITE_FONT_WEIGHT_BOLD);
        check(compass_font->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER), "Center compass text");
        check(compass_font->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER), "Center compass line");
        north = brush(D2D1::ColorF(1.f, .29f, .25f));
        pointer = brush(D2D1::ColorF(70.f / 255, 225.f / 255, 135.f / 255));
        ID2D1PathGeometry* raw_pointer = nullptr;
        check(factory->CreatePathGeometry(&raw_pointer), "Create direction arrow");
        arrow.reset(raw_pointer);
        ID2D1GeometrySink* raw_sink = nullptr;
        check(arrow->Open(&raw_sink), "Open direction arrow");
        const Com<ID2D1GeometrySink> sink(raw_sink);
        sink->BeginFigure({0, -14}, D2D1_FIGURE_BEGIN_FILLED);
        sink->AddLine({10, 11});
        sink->AddLine({0, 6});
        sink->AddLine({-10, 11});
        sink->EndFigure(D2D1_FIGURE_END_CLOSED);
        check(sink->Close(), "Close direction arrow geometry");
        D2D1_STROKE_STYLE_PROPERTIES stroke = D2D1::StrokeStyleProperties();
        stroke.startCap = stroke.endCap = D2D1_CAP_STYLE_ROUND;
        ID2D1StrokeStyle* raw_stroke = nullptr;
        check(factory->CreateStrokeStyle(stroke, nullptr, 0, &raw_stroke), "Create trail stroke");
        trail_stroke.reset(raw_stroke);
        target->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
        transform = D2D1::Matrix3x2F::Scale(scale_x, scale_y);
        if (crop) transform = transform * D2D1::Matrix3x2F::Translation(-crop->x, -crop->y);
        target->SetTransform(transform);
    }

    void set_map_texture(ID3D11Texture2D* texture) {
        map_bitmap.reset();
        IDXGISurface* raw_surface = nullptr;
        check(texture->QueryInterface(IID_PPV_ARGS(&raw_surface)), "Get native map surface");
        const Com<IDXGISurface> surface(raw_surface);
        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        ID2D1Bitmap* raw = nullptr;
        const auto options = D2D1::BitmapProperties(D2D1::PixelFormat(desc.Format, D2D1_ALPHA_MODE_PREMULTIPLIED), 96, 96);
        check(target->CreateSharedBitmap(__uuidof(IDXGISurface), surface.get(), &options, &raw), "Bind native map bitmap");
        map_bitmap.reset(raw);
    }

    void prepare_map_mask() {
        if (!map_mask) {
            ID2D1EllipseGeometry* raw_mask = nullptr;
            check(factory->CreateEllipseGeometry(D2D1::Ellipse({240, 842}, 180, 180), &raw_mask), "Create minimap mask");
            map_mask.reset(raw_mask);
            const D2D1_GRADIENT_STOP fade[]{{0, D2D1::ColorF(0, 0, 0, 1)},
                {156.f / 180, D2D1::ColorF(0, 0, 0, 1)}, {164.4f / 180, D2D1::ColorF(0, 0, 0, .85f)},
                {172.8f / 180, D2D1::ColorF(0, 0, 0, .35f)}, {1, D2D1::ColorF(0, 0, 0, 0)}};
            ID2D1GradientStopCollection* raw_fade = nullptr;
            check(target->CreateGradientStopCollection(fade, 5, &raw_fade), "Create minimap feather stops");
            const Com<ID2D1GradientStopCollection> stops(raw_fade);
            ID2D1RadialGradientBrush* raw_feather = nullptr;
            check(target->CreateRadialGradientBrush(D2D1::RadialGradientBrushProperties({240, 842}, {0, 0}, 180, 180),
                stops.get(), &raw_feather), "Create minimap feather");
            map_feather.reset(raw_feather);
        }
    }

    void draw(const InstrumentFrame* frame, const CompassFrame* compass, const std::vector<TrailSegment>* trail = nullptr) {
        if (trail) prepare_map_mask();
        target->BeginDraw();
        if (transparent) target->Clear(D2D1::ColorF(0, 0, 0, 0));
        if (trail) {
            const auto bounds = D2D1::RectF(60, 662, 420, 1022);
            target->PushLayer(D2D1::LayerParameters(bounds, map_mask.get(), D2D1_ANTIALIAS_MODE_PER_PRIMITIVE,
                D2D1::Matrix3x2F::Identity(), 1.f, map_feather.get()), nullptr);
            if (map_bitmap) target->DrawBitmap(map_bitmap.get(), bounds);
            draw_trail(*trail);
            target->PopLayer();
        }
        if (frame) draw_instruments(*frame);
        if (compass) draw_compass(*compass);
        check(target->EndDraw(), "Draw video overlay");
    }

private:
    void draw_trail(const std::vector<TrailSegment>& trail) {
        if (trail.empty()) return;
        const double oldest = trail.front()[0].time, newest = trail.back()[1].time;
        constexpr int steps = 16;
        const auto opacity = [&](double time) {
            return newest > oldest ? static_cast<int>(std::round(steps * std::clamp((time - oldest) / (newest - oldest), 0., 1.))) : steps;
        };
        for (const auto& [a, b] : trail) {
            const int start = opacity(a.time), end = opacity(b.time);
            if (!end) continue;
            auto& brush = trail_brushes[start * (steps + 1) + end];
            if (!brush) {
                const D2D1_GRADIENT_STOP colors[]{
                    {0, D2D1::ColorF(70.f / 255, 225.f / 255, 135.f / 255, static_cast<float>(start) / steps)},
                    {1, D2D1::ColorF(70.f / 255, 225.f / 255, 135.f / 255, static_cast<float>(end) / steps)},
                };
                ID2D1GradientStopCollection* raw_colors = nullptr;
                check(target->CreateGradientStopCollection(colors, 2, &raw_colors), "Create trail colors");
                const Com<ID2D1GradientStopCollection> stops(raw_colors);
                ID2D1LinearGradientBrush* raw_brush = nullptr;
                check(target->CreateLinearGradientBrush(D2D1::LinearGradientBrushProperties({}, {1, 0}), stops.get(), &raw_brush), "Create trail gradient");
                brush.reset(raw_brush);
            }
            const D2D1_POINT_2F from{240 + static_cast<float>(a.x), 842 + static_cast<float>(a.y)};
            const D2D1_POINT_2F to{240 + static_cast<float>(b.x), 842 + static_cast<float>(b.y)};
            brush->SetStartPoint(from);
            brush->SetEndPoint(to);
            target->DrawLine(from, to, brush.get(), 5, trail_stroke.get());
        }
    }

    void draw_instruments(const InstrumentFrame& frame) {
        const std::array<const wchar_t*, 4> names{L"\u65f6\u95f4", L"\u901f\u5ea6", L"\u6d77\u62d4", L"\u5761\u5ea6"};
        const std::array<std::wstring, 4> values{frame.clock, number(frame.speed, 1, L" km/h"),
            number(frame.altitude, 0, L" m"), number(frame.grade, 1, L" %")};
        for (UINT i = 0; i < names.size(); ++i) {
            const float x = 524.f + i * 260.f;
            draw_text(names[i], label.get(), label_color.get(), x, 895.f);
            draw_text(values[i], value.get(), value_color.get(), x, 933.f);
        }
    }

    void draw_compass(const CompassFrame& frame) {
        constexpr float center_x = 240, center_y = 842, radius = 180;
        const float rotation = static_cast<float>(std::remainder(frame.bearing - frame.course, 360.));
        target->SetTransform(D2D1::Matrix3x2F::Rotation(rotation) * D2D1::Matrix3x2F::Translation(center_x, center_y) * transform);
        target->FillGeometry(arrow.get(), pointer.get());
        target->SetTransform(transform);
        constexpr wchar_t directions[] = L"NESW";
        for (UINT index = 0; index < 4; ++index) {
            const double angle = (index * 90. - frame.course - 90.) * .017453292519943295;
            const float x = center_x + radius * static_cast<float>(std::cos(angle));
            const float y = center_y + radius * static_cast<float>(std::sin(angle));
            const auto bounds = D2D1::RectF(x - 20, y - 20, x + 20, y + 20);
            for (const auto offset : {-1.5f, 1.5f}) {
                target->DrawText(directions + index, 1, compass_font.get(), D2D1::RectF(bounds.left + offset,
                    bounds.top + offset, bounds.right + offset, bounds.bottom + offset), shadow.get());
            }
            target->DrawText(directions + index, 1, compass_font.get(), bounds, index == 0 ? north.get() : value_color.get());
        }
    }

    static std::wstring number(double value, int precision, const wchar_t* suffix) {
        if (!std::isfinite(value)) return L"\u2014";
        std::wostringstream text;
        text.imbue(std::locale::classic());
        text << std::fixed << std::setprecision(precision) << value << suffix;
        return text.str();
    }

    Com<IDWriteTextFormat> format(float size, DWRITE_FONT_WEIGHT weight) {
        IDWriteTextFormat* raw = nullptr;
        check(text_factory->CreateTextFormat(L"Segoe UI", nullptr, weight, DWRITE_FONT_STYLE_NORMAL,
            DWRITE_FONT_STRETCH_NORMAL, size, L"zh-CN", &raw), "Create instrument font");
        Com<IDWriteTextFormat> result(raw);
        check(result->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP), "Set instrument text wrapping");
        return result;
    }

    Com<ID2D1SolidColorBrush> brush(D2D1_COLOR_F color) {
        ID2D1SolidColorBrush* raw = nullptr;
        check(target->CreateSolidColorBrush(color, &raw), "Create instrument brush");
        return Com<ID2D1SolidColorBrush>(raw);
    }

    void draw_text(const std::wstring& text, IDWriteTextFormat* font, ID2D1SolidColorBrush* color, float x, float y) {
        target->DrawText(text.c_str(), static_cast<UINT>(text.size()), font, D2D1::RectF(x + 2, y + 2, 1922, 1082), shadow.get());
        target->DrawText(text.c_str(), static_cast<UINT>(text.size()), font, D2D1::RectF(x, y, 1920, 1080), color);
    }

    const float scale_x, scale_y;
    const bool transparent;
    D2D1::Matrix3x2F transform;
    Com<ID2D1Factory> factory;
    Com<ID2D1RenderTarget> target;
    Com<IDWriteFactory> text_factory;
    Com<IDWriteTextFormat> label, value, compass_font;
    Com<ID2D1SolidColorBrush> label_color, value_color, shadow, north, pointer;
    Com<ID2D1PathGeometry> arrow;
    Com<ID2D1Bitmap> map_bitmap;
    Com<ID2D1EllipseGeometry> map_mask;
    Com<ID2D1RadialGradientBrush> map_feather;
    Com<ID2D1StrokeStyle> trail_stroke;
    std::array<Com<ID2D1LinearGradientBrush>, 17 * 17> trail_brushes;
};
