#pragma once

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdint>
#include <chrono>
#include <cwchar>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

#ifdef _WIN32
#include <condition_variable>
#include <mutex>
#include <windows.h>
#include <winhttp.h>
#else
#include <curl/curl.h>
#ifndef CURL_IGNORE_DEPRECATION
#define CURL_IGNORE_DEPRECATION(statements) statements
#endif
#endif

namespace map_background_http {
inline constexpr size_t max_body = 2'000'000;
using Cancelled = std::function<bool()>;
struct Options {
    size_t byte_limit = max_body;
    long timeout_ms = 5000;
    bool background = true;
    bool redirects = true;
    bool csv = false;
};
struct Response {
    std::string body;
    std::map<std::string, std::string> headers;
    int status = 200;
    long header_ms = -1;

    std::string header(const char* name) const {
        const auto it = headers.find(name);
        return it == headers.end() ? std::string{} : it->second;
    }
};

inline bool http_url(std::string_view url) {
    return url.compare(0, 8, "https://") == 0 || url.compare(0, 7, "http://") == 0;
}

#ifdef _WIN32
inline std::wstring to_wide(const std::string& text) {
    if (text.empty()) return {};
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
    if (size <= 0) return {};
    std::wstring output(size, L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), output.data(), size);
    return output;
}

inline std::string to_utf8(const wchar_t* text, int length) {
    const int size = WideCharToMultiByte(CP_UTF8, 0, text, length, nullptr, 0, nullptr, nullptr);
    if (size <= 0) return {};
    std::string output(size, '\0');
    WideCharToMultiByte(CP_UTF8, 0, text, length, output.data(), size, nullptr, nullptr);
    return output;
}

inline int64_t http_date(const std::string& value) {
    SYSTEMTIME time{};
    FILETIME file{};
    if (value.empty() || !WinHttpTimeToSystemTime(to_wide(value).c_str(), &time) || !SystemTimeToFileTime(&time, &file)) return -1;
    const uint64_t ticks = (uint64_t(file.dwHighDateTime) << 32) | file.dwLowDateTime;
    return static_cast<int64_t>(ticks / 10000000) - 11644473600LL;
}

struct RequestState {
    using Clock = std::chrono::steady_clock;
    std::array<char, 16'384> block;
    std::mutex mutex;
    std::condition_variable changed;
    DWORD event = 0, count = 0;

    static void CALLBACK notify(HINTERNET, DWORD_PTR pointer, DWORD event, void*, DWORD size) {
        if (!pointer) return;
        auto* owner = reinterpret_cast<std::shared_ptr<RequestState>*>(pointer);
        if (event == WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING) {
            delete owner;
            return;
        }
        if (event != WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE && event != WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE &&
            event != WINHTTP_CALLBACK_STATUS_READ_COMPLETE && event != WINHTTP_CALLBACK_STATUS_REQUEST_ERROR) return;
        std::lock_guard lock((*owner)->mutex);
        (*owner)->event = event;
        (*owner)->count = size;
        (*owner)->changed.notify_one();
    }

    bool wait(DWORD expected, Clock::time_point deadline, const Cancelled& cancelled) {
        std::unique_lock lock(mutex);
        while (!event && !cancelled() && Clock::now() < deadline)
            changed.wait_until(lock, std::min(deadline, Clock::now() + std::chrono::milliseconds(50)));
        const bool success = event == expected && !cancelled();
        event = 0;
        return success;
    }
};
#else
inline int64_t http_date(const std::string& value) {
    return value.empty() ? -1 : curl_getdate(value.c_str(), nullptr);
}
#endif

class Client {
public:
    Client() {
#ifdef _WIN32
        session.reset(WinHttpOpen(L"ReplayMod Reality", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, WINHTTP_FLAG_ASYNC));
#else
        static const auto initialized = curl_global_init(CURL_GLOBAL_DEFAULT);
        if (initialized == CURLE_OK) connection.reset(curl_easy_init());
#endif
    }

    std::optional<Response> get(const std::string& url, const Cancelled& cancelled, Options options = {}) const {
        if (!http_url(url) || cancelled()) return {};
        Response response;
#ifdef _WIN32
        if (!session) return {};
        auto wide = to_wide(url);
        URL_COMPONENTS components{};
        components.dwStructSize = sizeof(components);
        components.dwHostNameLength = components.dwUrlPathLength = components.dwExtraInfoLength = DWORD(-1);
        if (wide.empty() || !WinHttpCrackUrl(wide.c_str(), 0, 0, &components)) return {};
        const std::wstring host(components.lpszHostName, components.dwHostNameLength);
        std::wstring path(components.lpszUrlPath, components.dwUrlPathLength);
        if (components.dwExtraInfoLength) path.append(components.lpszExtraInfo, components.dwExtraInfoLength);
        Handle server(WinHttpConnect(session.get(), host.c_str(), components.nPort, 0), WinHttpCloseHandle);
        if (!server) return {};
        Handle request(WinHttpOpenRequest(server.get(), L"GET", path.c_str(), nullptr, WINHTTP_NO_REFERER,
            WINHTTP_DEFAULT_ACCEPT_TYPES, components.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0), WinHttpCloseHandle);
        if (!request) return {};
        auto state = std::make_shared<RequestState>();
        auto callback = std::make_unique<std::shared_ptr<RequestState>>(state);
        auto context = reinterpret_cast<DWORD_PTR>(callback.get());
        if (!WinHttpSetOption(request.get(), WINHTTP_OPTION_CONTEXT_VALUE, &context, sizeof(context)) ||
            WinHttpSetStatusCallback(request.get(), RequestState::notify,
                WINHTTP_CALLBACK_FLAG_ALL_COMPLETIONS | WINHTTP_CALLBACK_FLAG_HANDLES, 0) == WINHTTP_INVALID_STATUS_CALLBACK) return {};
        // HANDLE_CLOSING owns the callback state and read buffer after a cancellation.
        callback.release();
        if (!options.redirects) {
            DWORD redirect_policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            if (!WinHttpSetOption(request.get(), WINHTTP_OPTION_REDIRECT_POLICY, &redirect_policy, sizeof(redirect_policy))) return {};
        }
        DWORD decode = WINHTTP_DECOMPRESSION_FLAG_ALL;
        WinHttpSetOption(request.get(), WINHTTP_OPTION_DECOMPRESSION, &decode, sizeof(decode));
        if (options.csv && !WinHttpAddRequestHeaders(request.get(), L"Accept: text/csv\r\nUser-Agent: replaymod-reality\r\n",
            DWORD(-1), WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE)) return {};
        const auto started = RequestState::Clock::now();
        const auto deadline = started + std::chrono::milliseconds(options.timeout_ms);
        const auto submitted = [](BOOL result) { return result || GetLastError() == ERROR_IO_PENDING; };
        if (!submitted(WinHttpSendRequest(request.get(), options.background ? L"Priority: u=7, i\r\n" : WINHTTP_NO_ADDITIONAL_HEADERS,
            options.background ? DWORD(-1) : 0, WINHTTP_NO_REQUEST_DATA, 0, 0, context)) ||
            !state->wait(WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE, deadline, cancelled) ||
            !submitted(WinHttpReceiveResponse(request.get(), nullptr)) ||
            !state->wait(WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE, deadline, cancelled)) return {};
        response.header_ms = static_cast<long>(std::chrono::duration_cast<std::chrono::milliseconds>(RequestState::Clock::now() - started).count());
        DWORD status = 0, size = sizeof(status);
        if (!WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            WINHTTP_HEADER_NAME_BY_INDEX, &status, &size, WINHTTP_NO_HEADER_INDEX)) return {};
        response.status = static_cast<int>(status);
        if (status < 200 || status >= 300) return response;
        const std::pair<const char*, DWORD> headers[] = {{"cache-control", WINHTTP_QUERY_CACHE_CONTROL},
            {"expires", WINHTTP_QUERY_EXPIRES}, {"last-modified", WINHTTP_QUERY_LAST_MODIFIED}, {"etag", WINHTTP_QUERY_ETAG},
            {"age", WINHTTP_QUERY_AGE}};
        for (const auto& [name, query] : headers) {
            wchar_t value[2048]{};
            DWORD bytes = sizeof(value);
            if (WinHttpQueryHeaders(request.get(), query, WINHTTP_HEADER_NAME_BY_INDEX, value, &bytes, WINHTTP_NO_HEADER_INDEX))
                response.headers.emplace(name, to_utf8(value, static_cast<int>(std::wcslen(value))));
        }
        while (!cancelled()) {
            if (!submitted(WinHttpReadData(request.get(), state->block.data(), static_cast<DWORD>(state->block.size()), nullptr)) ||
                !state->wait(WINHTTP_CALLBACK_STATUS_READ_COMPLETE, deadline, cancelled)) return {};
            const auto bytes = state->count;
            if (!bytes) return response;
            if (response.body.size() + bytes > options.byte_limit) return {};
            response.body.append(state->block.data(), bytes);
        }
        return {};
#else
        if (!connection) return {};
        auto* curl = connection.get();
        curl_easy_reset(curl);
        std::unique_ptr<curl_slist, decltype(&curl_slist_free_all)> headers(nullptr, curl_slist_free_all);
        const auto add_header = [&](const char* value) {
            auto* updated = curl_slist_append(headers.get(), value);
            if (!updated) return false;
            headers.release();
            headers.reset(updated);
            return true;
        };
        if (options.background && !add_header("Priority: u=7, i")) return {};
        if (options.csv && !add_header("Accept: text/csv")) return {};
        curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
        curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers.get());
#if LIBCURL_VERSION_NUM >= 0x075500
        if (curl_version_info(CURLVERSION_NOW)->version_num >= 0x075500) {
            curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, "http,https");
            curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");
        } else
#endif
        {
            CURL_IGNORE_DEPRECATION(
                curl_easy_setopt(curl, CURLOPT_PROTOCOLS, CURLPROTO_HTTP | CURLPROTO_HTTPS);
                curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS, CURLPROTO_HTTP | CURLPROTO_HTTPS);
            )
        }
        curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, options.redirects ? 1L : 0L);
        curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 3L);
        curl_easy_setopt(curl, CURLOPT_ACCEPT_ENCODING, "");
        curl_easy_setopt(curl, CURLOPT_USERAGENT, options.csv ? "replaymod-reality" : "ReplayMod Reality");
        curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
        curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, options.background ? 1800L : 5000L);
        curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, options.timeout_ms);
        curl_easy_setopt(curl, CURLOPT_FAILONERROR, 1L);
        curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
        curl_easy_setopt(curl, CURLOPT_XFERINFODATA, &cancelled);
        curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, +[](void* data, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
            return static_cast<int>((*static_cast<const Cancelled*>(data))());
        });
        struct Payload {std::string& body; size_t limit;};
        Payload payload{response.body, options.byte_limit};
        curl_easy_setopt(curl, CURLOPT_WRITEDATA, &payload);
        const auto read_body = +[](char* bytes, size_t size, size_t count, void* data) -> size_t {
            auto& [body, limit] = *static_cast<Payload*>(data);
            const size_t length = size * count;
            if (body.size() + length > limit) return 0;
            try { body.append(bytes, length); } catch (...) { return 0; }
            return length;
        };
        curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, read_body);
        curl_easy_setopt(curl, CURLOPT_HEADERDATA, &response.headers);
        const auto read_header = +[](char* bytes, size_t size, size_t count, void* data) -> size_t {
            const auto length = size * count;
            const std::string_view line(bytes, length);
            auto& fields = *static_cast<std::map<std::string, std::string>*>(data);
            try {
                if (line.compare(0, 5, "HTTP/") == 0) fields.clear();
                else if (const auto colon = line.find(':'); colon != std::string_view::npos) {
                    std::string name(line.substr(0, colon));
                    for (auto& c : name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
                    const auto begin = line.find_first_not_of(" \t\r\n", colon + 1);
                    const auto end = line.find_last_not_of(" \t\r\n");
                    if (begin != std::string_view::npos) fields[name] = std::string(line.substr(begin, end - begin + 1));
                }
            } catch (...) { return 0; }
            return length;
        };
        curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, read_header);
        const auto outcome = curl_easy_perform(curl);
        if ((outcome != CURLE_OK && outcome != CURLE_HTTP_RETURNED_ERROR) || cancelled()) return {};
        long status = 0;
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
        double header_seconds = 0.;
        if (curl_easy_getinfo(curl, CURLINFO_STARTTRANSFER_TIME, &header_seconds) == CURLE_OK)
            response.header_ms = static_cast<long>(header_seconds * 1000);
        response.status = static_cast<int>(status);
        return response;
#endif
    }

private:
#ifdef _WIN32
    using Handle = std::unique_ptr<void, decltype(&WinHttpCloseHandle)>;
    Handle session{nullptr, WinHttpCloseHandle};
#else
    std::unique_ptr<CURL, decltype(&curl_easy_cleanup)> connection{nullptr, curl_easy_cleanup};
#endif
};
}
