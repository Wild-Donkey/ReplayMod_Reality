#include "terrain_tiles.h"

#include <cstdint>
#include <sstream>
#include <string>

namespace {
TerrainTiles terrain;
std::string request;
std::string response;
}

extern "C" char* terrain_request(std::uint32_t size) {
    request.resize(size);
    return request.data();
}

extern "C" std::uint32_t terrain_evaluate() {
    std::istringstream input(std::move(request), std::ios::binary);
    std::ostringstream output(std::ios::binary);
    if (!terrain.evaluate(input, output) || input.peek() != std::char_traits<char>::eof()) return 0;
    response = std::move(output).str();
    return static_cast<std::uint32_t>(response.size()) + 1;
}

extern "C" const char* terrain_response() {
    return response.data();
}
