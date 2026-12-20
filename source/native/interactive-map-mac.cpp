#include "interactive-map-renderer.h"
#include <IOSurface/IOSurface.h>
#include <cerrno>
#include <iomanip>
#include <unistd.h>
#include <sstream>

namespace {
class SurfaceReadLock {
public:
    explicit SurfaceReadLock(IOSurfaceRef surface) : surface(surface) {
        if (!surface || IOSurfaceLock(surface, kIOSurfaceLockReadOnly, nullptr) != 0)
            throw std::runtime_error("Could not read the map IOSurface");
    }

    ~SurfaceReadLock() { IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr); }

private:
    IOSurfaceRef surface;
};

void write_camera(const char* key, InteractiveMapRenderer::Camera camera) {
    std::cout << ",\"" << key << "\":[" << std::setprecision(17) << camera.longitude << ','
              << camera.latitude << ',' << camera.zoom << ',' << camera.bearing << ',' << camera.pitch << ']';
}

void run(uint32_t width, uint32_t height, double scale) {
    if (!width || !height || width > 4096 || height > 4096 || scale != 1)
        throw std::runtime_error("Invalid macOS map dimensions");
    std::string line;
    if (!std::getline(std::cin, line) || line.empty() || line.size() > 8 * 1024 * 1024)
        throw std::runtime_error("Invalid interactive map style");
    InteractiveMapRenderer renderer(width, height, scale, std::move(line));
    std::optional<std::string> annotations, stations;
    std::map<std::string, std::string> overlays;
    std::optional<bool> transit_visible;
    std::optional<InteractiveMapRenderer::LayerVisibility> basemap_visibility;
    bool select_transit = false, meter_terrain = false;
    uint64_t delivered = 0;
    std::vector<char> rgba(static_cast<size_t>(width) * height * 4);
    while (std::getline(std::cin, line)) {
      if (const auto failure = renderer.failure()) std::rethrow_exception(failure);
      if (line.rfind("release ", 0) == 0) {
        // Pixel data has been copied before returning to the command loop.
      } else if (line == "poll") {
        auto [frame, completed] = renderer.snapshot();
        if (!frame || delivered == frame->sequence) {
            std::cout << "{\"frame\":null,\"completed\":" << completed << "}" << std::endl;
            continue;
        }
        auto surface = static_cast<IOSurfaceRef>(frame->frame.surface());
        {
            const SurfaceReadLock lock(surface);
            const auto* pixels = static_cast<const char*>(IOSurfaceGetBaseAddress(surface));
            const auto stride = IOSurfaceGetBytesPerRow(surface);
            const size_t row_bytes = width * 4;
            if (!pixels || IOSurfaceGetWidth(surface) != width || IOSurfaceGetHeight(surface) != height ||
                stride < row_bytes || IOSurfaceGetBytesPerElement(surface) != 4)
                throw std::runtime_error("Unexpected map IOSurface layout");
            for (uint32_t row = 0; row < height; ++row) {
                const auto* bgra = pixels + row * stride;
                auto* target = rgba.data() + row * row_bytes;
                for (size_t x = 0; x < row_bytes; x += 4) {
                    target[x] = bgra[x + 2];
                    target[x + 1] = bgra[x + 1];
                    target[x + 2] = bgra[x];
                    target[x + 3] = bgra[x + 3];
                }
            }
        }
        delivered = frame->sequence;
        std::cout << "{\"frame\":" << delivered << ",\"width\":" << width << ",\"height\":" << height
                  << ",\"format\":87,\"completed\":" << completed;
        write_camera("camera", frame->camera);
        write_camera("inputCamera", frame->input_camera);
        if (const auto& terrain = frame->terrain) {
            const auto write_range = [](const auto& range) {
                if (range) std::cout << '[' << (*range)[0] << ',' << (*range)[1] << ']';
                else std::cout << "null";
            };
            std::cout << ",\"terrain\":{\"land\":" << (terrain->land.expression.empty() ? "null" : terrain->land.expression)
                      << ",\"ocean\":" << (terrain->ocean.expression.empty() ? "null" : terrain->ocean.expression)
                      << ",\"landRange\":";
            write_range(terrain->land.range);
            std::cout << ",\"depthRange\":";
            write_range(terrain->ocean.range);
            std::cout << '}';
        }
        std::cout << '}' << std::endl;
        frame.reset();
        size_t offset = 0;
        while (offset < rgba.size()) {
            const auto written = write(3, rgba.data() + offset, rgba.size() - offset);
            if (written < 0 && errno == EINTR) continue;
            if (written <= 0) throw std::runtime_error("Could not send rendered map pixels");
            offset += written;
        }
      } else if (line.rfind("annotations ", 0) == 0) {
        if (line.size() > 8 * 1024 * 1024) throw std::runtime_error("Too much interactive map annotation data");
        annotations = line.substr(12);
      } else if (line.rfind("footprints ", 0) == 0) {
        if (line.size() > 8 * 1024 * 1024) throw std::runtime_error("Too much interactive footprint data");
        overlays.insert_or_assign("replaymod-footprints", line.substr(11));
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
        // This presenter uses SDR pixels.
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
        renderer.submit(pose, std::exchange(annotations, std::nullopt), std::nullopt,
          std::exchange(stations, std::nullopt), std::exchange(transit_visible, std::nullopt),
          std::exchange(select_transit, false), std::exchange(basemap_visibility, std::nullopt),
          std::exchange(meter_terrain, false), false, std::exchange(overlays, {}));
      }
    }
}
}

int main(int argc, char** argv) {
    try {
        if (argc != 6 || std::string_view(argv[1]) != "--interactive-map")
            throw std::runtime_error("Expected an interactive map request");
        run(std::stoul(argv[2]), std::stoul(argv[3]), std::stod(argv[4]));
    } catch (const std::exception& error) {
        std::cerr << error.what() << std::endl;
        return 1;
    }
}
