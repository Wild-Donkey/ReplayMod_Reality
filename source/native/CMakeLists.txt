cmake_minimum_required(VERSION 3.20)
project(ReplayModNative LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")

if(REPLAYMOD_NATIVE_TARGET STREQUAL "replaymod-core")
  enable_language(C)
  add_subdirectory(vendor/libwebp)
  add_executable(replaymod-core
    core/main.cpp
    core/dataset_service.cpp
    core/flight_detection.cpp
    core/flight_ground.cpp
    core/footprint_lod.cpp
    core/location_csv.cpp
    core/map_resource_service.cpp
    core/terrain_tiles.cpp
    core/timeline_metrics.cpp
    core/trajectory_columns.cpp
    core/trajectory_fit.cpp
    core/trajectory_seed.cpp
    core/trajectory_solver.cpp
    vendor/lodepng/lodepng.cpp
  )
  target_compile_options(replaymod-core PRIVATE -O2 -ffp-contract=off)
  target_compile_definitions(replaymod-core PRIVATE REPLAYMOD_NATIVE_WEBP)
  target_link_libraries(replaymod-core PRIVATE replaymod-webp-decoder)
  if(WIN32)
    target_link_options(replaymod-core PRIVATE -static)
    target_link_libraries(replaymod-core PRIVATE winhttp)
  elseif(APPLE)
    find_library(CURL_LIBRARY curl REQUIRED)
    find_library(SQLITE3_LIBRARY sqlite3 REQUIRED)
    target_link_libraries(replaymod-core PRIVATE "${CURL_LIBRARY}" "${SQLITE3_LIBRARY}")
  else()
    find_package(CURL REQUIRED)
    find_package(SQLite3 REQUIRED)
    target_link_libraries(replaymod-core PRIVATE CURL::libcurl SQLite::SQLite3)
  endif()
  if(NOT APPLE)
    target_compile_options(replaymod-core PRIVATE -pthread)
    target_link_options(replaymod-core PRIVATE -pthread)
  endif()
elseif(APPLE AND REPLAYMOD_NATIVE_TARGET STREQUAL "interactive-map-mac")
  enable_language(OBJCXX)
  set(CMAKE_OBJCXX_STANDARD 17)
  set(CMAKE_OBJCXX_STANDARD_REQUIRED ON)
  add_executable(interactive-map-mac interactive-map-mac.cpp footprint-density-mac.mm)
  target_compile_options(interactive-map-mac PRIVATE -O2 $<$<COMPILE_LANGUAGE:OBJCXX>:-fobjc-arc>)
  target_include_directories(interactive-map-mac PRIVATE "${REPLAYMOD_MAP_FRAMEWORK}/Headers")
  find_library(IOSURFACE_FRAMEWORK IOSurface REQUIRED)
  find_library(METAL_FRAMEWORK Metal REQUIRED)
  find_library(FOUNDATION_FRAMEWORK Foundation REQUIRED)
  find_library(SQLITE3_LIBRARY sqlite3 REQUIRED)
  find_library(CURL_LIBRARY curl REQUIRED)
  target_link_libraries(interactive-map-mac PRIVATE "${REPLAYMOD_MAP_FRAMEWORK}" "${IOSURFACE_FRAMEWORK}"
    "${METAL_FRAMEWORK}" "${FOUNDATION_FRAMEWORK}" "${SQLITE3_LIBRARY}" "${CURL_LIBRARY}")
  set_target_properties(interactive-map-mac PROPERTIES
    BUILD_RPATH "@executable_path"
    BUILD_WITH_INSTALL_RPATH TRUE
    INSTALL_RPATH "@executable_path"
  )
elseif(WIN32 AND REPLAYMOD_NATIVE_TARGET MATCHES "^export-texture(-amf)?(-map)?-win$")
  set(exporter "${REPLAYMOD_NATIVE_TARGET}")
  add_executable("${exporter}" export-texture-win.cpp core/timeline_metrics.cpp)
  target_compile_options("${exporter}" PRIVATE -O2 -municode)
  target_link_options("${exporter}" PRIVATE -static -municode)
  if(REPLAYMOD_AMF_INCLUDE)
    target_compile_definitions("${exporter}" PRIVATE REPLAYMOD_AMF)
    target_include_directories("${exporter}" PRIVATE "${REPLAYMOD_AMF_INCLUDE}")
  endif()
  if(REPLAYMOD_MAP_SDK)
    target_compile_definitions("${exporter}" PRIVATE REPLAYMOD_NATIVE_MAP)
    target_include_directories("${exporter}" PRIVATE "${REPLAYMOD_MAP_SDK}/include")
    target_link_libraries("${exporter}" PRIVATE "${REPLAYMOD_MAP_SDK}/lib/maplibre-native-c.lib" winhttp)
  endif()
  target_link_libraries("${exporter}" PRIVATE
    d3d11 dxgi d3dcompiler d2d1 dwrite mfplat mfreadwrite mfuuid ole32 uuid psapi
  )
else()
  message(FATAL_ERROR "Unsupported ReplayMod C++ target: ${REPLAYMOD_NATIVE_TARGET}")
endif()
