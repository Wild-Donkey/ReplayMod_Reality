#include "interactive-map-protocol.h"
#include <IOSurface/IOSurface.h>
#include <cerrno>
#include <unistd.h>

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

void run(uint32_t width, uint32_t height, double scale, bool preview) {
    if (!width || !height || width > 4096 || height > 4096 || scale != 1)
        throw std::runtime_error("Invalid macOS map dimensions");
    InteractiveMapRenderer renderer(width, height, scale, interactive_map_protocol::read_style(std::cin), preview);
    interactive_map_protocol::Commands commands(renderer, interactive_map_protocol::FootprintPresentation::style_layer);
    std::string line;
    uint64_t delivered = 0;
    std::vector<char> rgba(static_cast<size_t>(width) * height * 4);
    while (std::getline(std::cin, line)) {
      if (const auto failure = renderer.failure()) std::rethrow_exception(failure);
      if (line == "poll") {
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
                  << ",\"format\":28,\"completed\":" << completed;
        interactive_map_protocol::write_frame_metadata(std::cout, *frame);
        std::cout << '}' << std::endl;
        frame.reset();
        size_t offset = 0;
        while (offset < rgba.size()) {
            const auto written = write(3, rgba.data() + offset, rgba.size() - offset);
            if (written < 0 && errno == EINTR) continue;
            if (written <= 0) throw std::runtime_error("Could not send rendered map pixels");
            offset += written;
        }
      } else {
        commands.read(line);
      }
    }
}
}

int main(int argc, char** argv) {
    try {
        if ((argc != 5 && argc != 6) || std::string_view(argv[1]) != "--interactive-map" ||
            (argc == 6 && std::string_view(argv[5]) != "preview"))
            throw std::runtime_error("Expected an interactive map request");
        run(std::stoul(argv[2]), std::stoul(argv[3]), std::stod(argv[4]), argc == 6);
    } catch (const std::exception& error) {
        std::cerr << error.what() << std::endl;
        return 1;
    }
}
