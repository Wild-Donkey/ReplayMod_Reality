#pragma once

#include "../map-background-http.h"

// The transport parameter lets the native service be tested against an isolated origin.
using MapResourceTransport = std::function<std::optional<map_background_http::Response>(
    const map_background_http::Client&, const std::string&, const map_background_http::Cancelled&, map_background_http::Options)>;

int serve_map_resources(MapResourceTransport transport = {});
