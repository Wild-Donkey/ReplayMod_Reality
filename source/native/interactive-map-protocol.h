#pragma once

#include "interactive-map-renderer.h"
#include <iomanip>
#include <sstream>

namespace interactive_map_protocol {
inline std::string read_style(std::istream& input) {
    std::string style;
    if (!std::getline(input, style) || style.empty() || style.size() > 8 * 1024 * 1024)
        throw std::runtime_error("Invalid interactive map style");
    return style;
}

enum class FootprintPresentation { density, style_layer };

class Commands {
public:
    Commands(InteractiveMapRenderer& renderer, FootprintPresentation presentation)
        : renderer(renderer), presentation(presentation) {}

    void refresh_display() { refresh_output = true; }

    // Feature updates are applied together with the next camera request.
    void read(const std::string& line) {
        if (line.rfind("annotations ", 0) == 0) {
            annotations = feature_data(line, 12);
        } else if (line.rfind("footprints ", 0) == 0) {
            auto data = feature_data(line, 11);
            if (presentation == FootprintPresentation::style_layer)
                overlays.insert_or_assign("replaymod-footprints", std::move(data));
            else footprints = std::move(data);
        } else if (line.rfind("stations ", 0) == 0) {
            stations = feature_data(line, 9);
        } else if (line.rfind("cursor ", 0) == 0 || line.rfind("flights ", 0) == 0 || line.rfind("airports ", 0) == 0) {
            const auto separator = line.find(' ');
            overlays.insert_or_assign("replaymod-" + line.substr(0, separator), feature_data(line, separator + 1));
        } else if (line == "transit-visibility 0" || line == "transit-visibility 1") {
            transit_visible = line.back() == '1';
        } else if (line == "select-transit 1") {
            select_transit = true;
        } else if (line == "meter-terrain 1") {
            meter_terrain = true;
        } else if (line.rfind("basemap-visibility ", 0) == 0) {
            read_basemap_visibility(line);
        } else {
            submit_camera(line);
        }
    }

private:
    static std::string feature_data(const std::string& line, std::size_t offset) {
        if (line.size() > 8 * 1024 * 1024) throw std::runtime_error("Too much interactive map feature data");
        return line.substr(offset);
    }

    void read_basemap_visibility(const std::string& line) {
        if (line.size() > 65536) throw std::runtime_error("Too many native basemap layers");
        std::istringstream fields(line.substr(19));
        auto& layers = basemap_visibility.emplace();
        std::string entry;
        while (std::getline(fields, entry, '\t')) {
            if (entry.size() < 2 || (entry.front() != '0' && entry.front() != '1'))
                throw std::runtime_error("Invalid native basemap visibility");
            layers.insert_or_assign(entry.substr(1), entry.front() == '1');
        }
    }

    void submit_camera(const std::string& line) {
        std::istringstream fields(line);
        std::string command, extra;
        InteractiveMapRenderer::Camera pose{};
        if (!(fields >> command >> pose.longitude >> pose.latitude >> pose.zoom >> pose.bearing >> pose.pitch) ||
            command != "camera" || fields >> extra) throw std::runtime_error("Invalid interactive map command");
        renderer.submit(pose, std::exchange(annotations, std::nullopt), std::exchange(footprints, std::nullopt),
            std::exchange(stations, std::nullopt), std::exchange(transit_visible, std::nullopt),
            std::exchange(select_transit, false), std::exchange(basemap_visibility, std::nullopt),
            std::exchange(meter_terrain, false), std::exchange(refresh_output, false), std::exchange(overlays, {}));
    }

    InteractiveMapRenderer& renderer;
    FootprintPresentation presentation;
    std::optional<std::string> annotations, footprints, stations;
    std::map<std::string, std::string> overlays;
    std::optional<bool> transit_visible;
    std::optional<InteractiveMapRenderer::LayerVisibility> basemap_visibility;
    bool select_transit = false;
    bool meter_terrain = false;
    bool refresh_output = false;
};

inline void write_frame_metadata(std::ostream& output, const InteractiveMapRenderer::PresentedFrame& frame) {
    const auto write_camera = [&](const char* key, const InteractiveMapRenderer::Camera& camera) {
        output << ",\"" << key << "\":[" << std::setprecision(17) << camera.longitude << ','
               << camera.latitude << ',' << camera.zoom << ',' << camera.bearing << ',' << camera.pitch << ']';
    };
    write_camera("camera", frame.camera);
    write_camera("inputCamera", frame.input_camera);
    if (!frame.terrain) return;
    const auto& terrain = *frame.terrain;
    const auto write_range = [&](const auto& range) {
        if (range) output << '[' << (*range)[0] << ',' << (*range)[1] << ']';
        else output << "null";
    };
    output << ",\"terrain\":{\"land\":" << (terrain.land.expression.empty() ? "null" : terrain.land.expression)
           << ",\"ocean\":" << (terrain.ocean.expression.empty() ? "null" : terrain.ocean.expression)
           << ",\"landRange\":";
    write_range(terrain.land.range);
    output << ",\"depthRange\":";
    write_range(terrain.ocean.range);
    output << '}';
}
}
