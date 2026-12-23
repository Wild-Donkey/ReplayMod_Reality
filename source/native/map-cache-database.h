#pragma once

#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <string_view>

#ifdef _WIN32
#include <windows.h>
struct sqlite3;
struct sqlite3_stmt;
#else
#include <sqlite3.h>
#endif

namespace map_cache {
class Database {
public:
    using Callback = int (*)(void*, int, char**, char**);
    enum class Mode { Existing, Create };

    explicit Database(const std::filesystem::path& path, Mode mode = Mode::Existing) {
        if (!open || !close || !execute || !free_error)
            throw std::runtime_error("System SQLite is unavailable");
        const int flags = mode == Mode::Create ? 2 | 4 : 2;  // SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE
        if (open(path.u8string().c_str(), &database, flags, nullptr) != 0) {
            if (database) close(database);
            throw std::runtime_error("Cannot open native map cache");
        }
    }

    Database(const Database&) = delete;
    Database& operator=(const Database&) = delete;
    ~Database() { close(database); }

    void exec(const std::string& sql, Callback callback = nullptr, void* context = nullptr) const {
        char* error = nullptr;
        if (execute(database, sql.c_str(), callback, context, &error) != 0) {
            const std::string message = error ? error : "Native map cache operation failed";
            free_error(error);
            throw std::runtime_error(message);
        }
    }

    int64_t number(const std::string& sql) const {
        int64_t value = 0;
        exec(sql, [](void* data, int count, char** values, char**) {
            if (count && values[0]) *static_cast<int64_t*>(data) = std::strtoll(values[0], nullptr, 10);
            return 0;
        }, &value);
        return value;
    }

    class Statement {
    public:
        Statement(const Database& owner, const char* sql) : owner(owner) {
            if (!owner.prepare || !owner.finalize || !owner.bind_text || !owner.bind_blob || !owner.bind_number ||
                !owner.column_blob || !owner.column_bytes || !owner.column_number || !owner.step)
                throw std::runtime_error("System SQLite statement support is unavailable");
            check(owner.prepare(owner.database, sql, -1, &statement, nullptr));
        }

        Statement(const Statement&) = delete;
        Statement& operator=(const Statement&) = delete;
        ~Statement() { owner.finalize(statement); }

        void text(int index, std::string_view value) {
            check(owner.bind_text(statement, index, value.data(), static_cast<int>(value.size()), transient()));
        }
        void blob(int index, std::string_view value) {
            check(owner.bind_blob(statement, index, value.empty() ? "" : value.data(), static_cast<int>(value.size()), transient()));
        }
        void integer(int index, int64_t value) { check(owner.bind_number(statement, index, value)); }

        bool row() {
            const int status = owner.step(statement);
            if (status == 100) return true; // SQLITE_ROW
            if (status == 101) return false; // SQLITE_DONE
            check(status);
            return false;
        }
        int64_t number(int column) const { return owner.column_number(statement, column); }
        std::string_view bytes(int column) const {
            const auto* value = static_cast<const char*>(owner.column_blob(statement, column));
            return value ? std::string_view(value, owner.column_bytes(statement, column)) : std::string_view{};
        }

    private:
        using Destructor = void (*)(void*);
        static Destructor transient() { return reinterpret_cast<Destructor>(-1); } // SQLITE_TRANSIENT
        static void check(int status) {
            if (status != 0) throw std::runtime_error("Native SQLite statement failed (" + std::to_string(status) + ")");
        }
        const Database& owner;
        sqlite3_stmt* statement = nullptr;
    };

private:
#ifdef _WIN32
    struct Library {
        HMODULE handle = LoadLibraryExW(L"winsqlite3.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        ~Library() { if (handle) FreeLibrary(handle); }
        template<class Function> Function function(const char* name) const {
            return handle ? reinterpret_cast<Function>(GetProcAddress(handle, name)) : nullptr;
        }
    } library;
    int (*const open)(const char*, sqlite3**, int, const char*) = library.function<decltype(open)>("sqlite3_open_v2");
    int (*const close)(sqlite3*) = library.function<decltype(close)>("sqlite3_close");
    int (*const execute)(sqlite3*, const char*, Callback, void*, char**) = library.function<decltype(execute)>("sqlite3_exec");
    void (*const free_error)(void*) = library.function<decltype(free_error)>("sqlite3_free");
    using Destructor = void (*)(void*);
    int (*const prepare)(sqlite3*, const char*, int, sqlite3_stmt**, const char**) = library.function<decltype(prepare)>("sqlite3_prepare_v2");
    int (*const finalize)(sqlite3_stmt*) = library.function<decltype(finalize)>("sqlite3_finalize");
    int (*const bind_text)(sqlite3_stmt*, int, const char*, int, Destructor) = library.function<decltype(bind_text)>("sqlite3_bind_text");
    int (*const bind_blob)(sqlite3_stmt*, int, const void*, int, Destructor) = library.function<decltype(bind_blob)>("sqlite3_bind_blob");
    int (*const bind_number)(sqlite3_stmt*, int, int64_t) = library.function<decltype(bind_number)>("sqlite3_bind_int64");
    const void* (*const column_blob)(sqlite3_stmt*, int) = library.function<decltype(column_blob)>("sqlite3_column_blob");
    int (*const column_bytes)(sqlite3_stmt*, int) = library.function<decltype(column_bytes)>("sqlite3_column_bytes");
    int64_t (*const column_number)(sqlite3_stmt*, int) = library.function<decltype(column_number)>("sqlite3_column_int64");
    int (*const step)(sqlite3_stmt*) = library.function<decltype(step)>("sqlite3_step");
#else
    static constexpr auto open = sqlite3_open_v2;
    static constexpr auto close = sqlite3_close;
    static constexpr auto execute = sqlite3_exec;
    static constexpr auto free_error = sqlite3_free;
    static constexpr auto prepare = sqlite3_prepare_v2;
    static constexpr auto finalize = sqlite3_finalize;
    static constexpr auto bind_text = sqlite3_bind_text;
    static constexpr auto bind_blob = sqlite3_bind_blob;
    static constexpr auto bind_number = sqlite3_bind_int64;
    static constexpr auto column_blob = sqlite3_column_blob;
    static constexpr auto column_bytes = sqlite3_column_bytes;
    static constexpr auto column_number = sqlite3_column_int64;
    static constexpr auto step = sqlite3_step;
#endif
    sqlite3* database = nullptr;
};
}
