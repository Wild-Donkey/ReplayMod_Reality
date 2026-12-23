#pragma once

#include "../map-cache-database.h"
#include <algorithm>
#include <memory>
#include <mutex>
#include <optional>

namespace map_resource_store {
struct Cached {
    double fetched;
    std::shared_ptr<const std::string> data;
};

class Store {
public:
    explicit Store(const std::filesystem::path& file, std::optional<int64_t> limit = {})
        : database(file, map_cache::Database::Mode::Create) {
        database.exec(R"SQL(
PRAGMA busy_timeout = 1000;
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS resources (
    url TEXT PRIMARY KEY,
    fetched INTEGER NOT NULL,
    accessed INTEGER NOT NULL,
    retained INTEGER NOT NULL CHECK (retained IN (0, 1)),
    data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS ordinary_resource_lru ON resources (accessed) WHERE retained = 0;
CREATE TABLE IF NOT EXISTS ordinary_cache_usage (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cache_configuration (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    budget INTEGER NOT NULL
);
INSERT OR IGNORE INTO cache_configuration VALUES (1, 4294967296);
INSERT OR IGNORE INTO ordinary_cache_usage
SELECT 1, total(length(data) + length(url) + 256) FROM resources WHERE retained = 0;
CREATE TRIGGER IF NOT EXISTS count_resource AFTER INSERT ON resources WHEN NEW.retained = 0
BEGIN
    UPDATE ordinary_cache_usage SET bytes = bytes + length(NEW.data) + length(NEW.url) + 256;
END;
CREATE TRIGGER IF NOT EXISTS uncount_resource AFTER DELETE ON resources WHEN OLD.retained = 0
BEGIN
    UPDATE ordinary_cache_usage SET bytes = bytes - length(OLD.data) - length(OLD.url) - 256;
END;
CREATE TRIGGER IF NOT EXISTS resize_resource AFTER UPDATE OF data, retained ON resources
BEGIN
    UPDATE ordinary_cache_usage
    SET bytes = bytes + (1 - NEW.retained) * (length(NEW.data) + length(NEW.url) + 256)
                      - (1 - OLD.retained) * (length(OLD.data) + length(OLD.url) + 256);
END;
COMMIT;
)SQL");
        if (limit) set_limit(*limit);
    }

    std::optional<Cached> read(const std::string& url, int64_t time) {
        std::lock_guard lock(mutex);
        std::optional<Cached> value;
        {
            map_cache::Database::Statement query(database, "SELECT fetched, data FROM resources WHERE url = ?");
            query.text(1, url);
            if (query.row()) value = Cached{double(query.number(0)), std::make_shared<const std::string>(query.bytes(1))};
        }
        if (value) try {
            map_cache::Database::Statement touch(database,
                "UPDATE resources SET accessed = ? WHERE url = ? AND retained = 0 AND accessed < ?");
            touch.integer(1, time);
            touch.text(2, url);
            touch.integer(3, time - 1000);
            touch.row();
        } catch (const std::exception&) { /* A busy LRU update must not suppress a cached tile. */ }
        return value;
    }

    void write(const std::string& url, const Cached& value, bool retained) {
        std::lock_guard lock(mutex);
        transaction([&] {
            if (!retained && static_cast<int64_t>(value.data->size() + url.size() + 256) > budget()) return;
            {
                map_cache::Database::Statement put(database, R"SQL(
INSERT INTO resources (url, fetched, accessed, retained, data) VALUES (?, ?, ?, ?, ?)
ON CONFLICT (url) DO UPDATE SET fetched = excluded.fetched, accessed = excluded.accessed,
    retained = excluded.retained, data = excluded.data
WHERE excluded.fetched >= resources.fetched
)SQL");
                put.text(1, url);
                put.integer(2, static_cast<int64_t>(value.fetched));
                put.integer(3, static_cast<int64_t>(value.fetched));
                put.integer(4, retained);
                put.blob(5, *value.data);
                put.row();
            }
            trim();
        });
    }

    void set_limit(int64_t bytes) {
        std::lock_guard lock(mutex);
        transaction([&] {
            map_cache::Database::Statement set(database, "UPDATE cache_configuration SET budget = ? WHERE singleton = 1");
            set.integer(1, bytes);
            set.row();
            trim();
        });
    }

private:
    template<class Action> void transaction(Action action) {
        database.exec("BEGIN IMMEDIATE");
        try {
            action();
            database.exec("COMMIT");
        } catch (...) {
            try { database.exec("ROLLBACK"); } catch (...) {}
            throw;
        }
    }

    int64_t budget() const { return database.number("SELECT budget FROM cache_configuration WHERE singleton = 1"); }

    void trim() {
        const auto limit = budget();
        bool removed = false;
        for (auto excess = database.number("SELECT bytes FROM ordinary_cache_usage") - limit; excess > 0;
            excess = database.number("SELECT bytes FROM ordinary_cache_usage") - limit) {
            map_cache::Database::Statement evict(database, R"SQL(
DELETE FROM resources WHERE rowid IN (
    SELECT rowid FROM (
        SELECT rowid, sum(size) OVER (ORDER BY accessed, rowid) - size AS preceding
        FROM (
            SELECT rowid, accessed, length(data) + length(url) + 256 AS size
            FROM resources WHERE retained = 0 ORDER BY accessed, rowid LIMIT 128
        )
    ) WHERE preceding < ?
)
)SQL");
            evict.integer(1, excess);
            evict.row();
            if (!database.number("SELECT changes()")) break;
            removed = true;
        }
        if (removed) database.exec("PRAGMA incremental_vacuum(128)");
    }

    const map_cache::Database database;
    std::mutex mutex;
};
}
