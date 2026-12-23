#pragma once

#include "map-cache-database.h"
#include <string_view>

namespace map_tile_retention {
inline constexpr std::string_view region_name = "ReplayMod global tile cache";

// MapLibre's ambient eviction ignores region_tiles. This region is kept
// inactive: only successful writes to the existing tile cache can fill it.
inline void install(const std::filesystem::path& cache, int64_t region) {
    const map_cache::Database database(cache);
    const auto sql = std::string(R"SQL(
PRAGMA busy_timeout = 1000;
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
CREATE TEMP TABLE replaymod_schema_version (version INTEGER CHECK (version = 6));
INSERT INTO replaymod_schema_version SELECT user_version FROM pragma_user_version;
CREATE TABLE IF NOT EXISTS replaymod_tile_retention (
    region_id INTEGER PRIMARY KEY REFERENCES regions(id) ON DELETE CASCADE,
    retained_bytes INTEGER NOT NULL
);
CREATE TEMP TABLE replaymod_retention_migration (region_id INTEGER PRIMARY KEY);
INSERT INTO replaymod_retention_migration
SELECT )SQL") + std::to_string(region) + R"SQL(
WHERE NOT EXISTS (SELECT 1 FROM replaymod_tile_retention)
   OR EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'replaymod_bound_retained_tile_refresh');
DROP TRIGGER IF EXISTS replaymod_retain_new_tile;
DROP TRIGGER IF EXISTS replaymod_bound_retained_tile_refresh;
DROP TRIGGER IF EXISTS replaymod_resize_retained_tile;
INSERT OR IGNORE INTO replaymod_tile_retention
SELECT region_id, 0 FROM replaymod_retention_migration;
CREATE TRIGGER IF NOT EXISTS replaymod_count_retained_tiles
AFTER INSERT ON region_tiles
BEGIN
    UPDATE replaymod_tile_retention
    SET retained_bytes = retained_bytes + (SELECT length(data) FROM tiles WHERE id = NEW.tile_id)
    WHERE region_id = NEW.region_id;
END;
CREATE TRIGGER IF NOT EXISTS replaymod_uncount_retained_tiles
AFTER DELETE ON region_tiles
BEGIN
    UPDATE replaymod_tile_retention
    SET retained_bytes = retained_bytes - coalesce((SELECT length(data) FROM tiles WHERE id = OLD.tile_id), 0)
    WHERE region_id = OLD.region_id;
END;
CREATE TRIGGER IF NOT EXISTS replaymod_retain_low_zoom_tile
AFTER INSERT ON tiles
WHEN NEW.z BETWEEN 0 AND 7 AND length(NEW.data) > 0
BEGIN
    INSERT OR IGNORE INTO region_tiles (region_id, tile_id)
    SELECT region_id, NEW.id FROM replaymod_tile_retention;
END;
CREATE TRIGGER IF NOT EXISTS replaymod_update_low_zoom_tile
AFTER UPDATE OF data ON tiles
WHEN NEW.z BETWEEN 0 AND 7
BEGIN
    UPDATE replaymod_tile_retention
    SET retained_bytes = retained_bytes + coalesce(length(NEW.data), 0) - coalesce(length(OLD.data), 0)
    WHERE region_id IN (SELECT region_id FROM region_tiles WHERE tile_id = NEW.id);
    DELETE FROM region_tiles
    WHERE tile_id = NEW.id AND region_id IN (
        SELECT region_id FROM replaymod_tile_retention
        WHERE coalesce(length(NEW.data), 0) = 0
    );
    INSERT OR IGNORE INTO region_tiles (region_id, tile_id)
    SELECT region_id, NEW.id FROM replaymod_tile_retention
    WHERE length(NEW.data) > 0
      AND NOT EXISTS (SELECT 1 FROM region_tiles WHERE tile_id = NEW.id
                      AND region_id = replaymod_tile_retention.region_id);
END;
INSERT OR IGNORE INTO region_tiles (region_id, tile_id)
SELECT migration.region_id, tiles.id FROM replaymod_retention_migration AS migration
CROSS JOIN tiles WHERE tiles.z BETWEEN 0 AND 7 AND length(tiles.data) > 0;
COMMIT;
)SQL";
    database.exec(sql);
}
}
