#include <iostream>
#include <string>
#include <string_view>
#include "dataset_service.h"
#include "map_resource_service.h"
#include "flight_detection.h"
#include "footprint_lod.h"
#include "trajectory_columns.h"
#include "trajectory_fit.h"
#include "timeline_metrics.h"

// Version 1 uses one ASCII command and one response per line.
// EOF on stdin also shuts down the sidecar when its parent exits.
int main(int argc, char** argv) {
    if (argc == 2 && std::string_view(argv[1]) == "--fit-trajectory") return fit_trajectory_stream();
    if (argc == 2 && std::string_view(argv[1]) == "--footprint-lod") return serve_footprint_lod();
    if (argc == 2 && std::string_view(argv[1]) == "--detect-flights") return detect_flights_stream();
    if (argc == 2 && std::string_view(argv[1]) == "--timeline-metrics") return serve_timeline_metrics();
    if (argc == 2 && std::string_view(argv[1]) == "--trajectory-columns") return process_trajectory_columns();
    if (argc == 2 && std::string_view(argv[1]) == "--datasets") return serve_datasets();
    if (argc == 2 && std::string_view(argv[1]) == "--map-resources") return serve_map_resources();
    if (argc != 1) return 2;
    std::string command;
    bool ready = false;
    while (std::getline(std::cin, command)) {
        if (!command.empty() && command.back() == '\r') command.pop_back();
        if (command == "hello 1") {
            ready = true;
            std::cout << "ready 1" << std::endl;
        } else if (command == "ping" && ready) {
            std::cout << "pong" << std::endl;
        } else {
            std::cout << "error unsupported-command" << std::endl;
        }
        if (!std::cout) return 1;
    }
    return std::cin.eof() ? 0 : 1;
}
