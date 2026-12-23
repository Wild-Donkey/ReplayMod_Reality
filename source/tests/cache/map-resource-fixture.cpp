#include "../../native/core/map_resource_service.h"
#include "../../native/core/map_resource_store.h"
#include <charconv>
#include <cstdlib>
#include <iostream>

// Only the separately built fixture redirects validated provider URLs to loopback.
int main(int argc, char** argv) {
    if (argc == 2 && std::string_view(argv[1]) == "--seed-cache") {
        std::string filename, url, timestamp, value;
        if (!std::getline(std::cin, filename)) return 2;
        map_resource_store::Store store(std::filesystem::u8path(filename), 1024 * 1024);
        while (std::getline(std::cin, url) && std::getline(std::cin, timestamp) && std::getline(std::cin, value)) {
            if (value.size() % 2) return 2;
            std::string bytes;
            for (size_t i = 0; i < value.size(); i += 2) {
                unsigned byte = 0;
                const auto parsed = std::from_chars(value.data() + i, value.data() + i + 2, byte, 16);
                if (parsed.ec != std::errc{} || parsed.ptr != value.data() + i + 2) return 2;
                bytes += static_cast<char>(byte);
            }
            store.write(url, {std::stod(timestamp), std::make_shared<const std::string>(std::move(bytes))}, false);
        }
        return 0;
    }
    const auto* configured = std::getenv("REPLAYMOD_MAP_FIXTURE_PORT");
    const std::string_view value = configured ? configured : "";
    int port = 0;
    if (value.empty()) return 2;
    const auto parsed = std::from_chars(value.data(), value.data() + value.size(), port);
    if (parsed.ec != std::errc{} || parsed.ptr != value.data() + value.size() || port < 1 || port > 65535) return 2;
    return serve_map_resources([port](const auto& client, const auto& url, const auto& cancelled, auto options) {
        constexpr std::string_view hex = "0123456789abcdef";
        std::string address = "http://127.0.0.1:" + std::to_string(port) + "/?provider=";
        for (const unsigned char c : url) {
            address += hex[c >> 4];
            address += hex[c & 15];
        }
        return client.get(address, cancelled, options);
    });
}
