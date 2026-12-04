#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0600
#endif
#include <windows.h>
#include <node_api.h>
#include <cstdint>

#define NODE_API(name) reinterpret_cast<decltype(&name)>(GetProcAddress(GetModuleHandleW(nullptr), #name))

static SRWLOCK processCacheLock = SRWLOCK_INIT;
static uint32_t cachedPid = 0;
static HANDLE cachedProcessHandle = nullptr;

static napi_value duplicate(napi_env env, napi_callback_info info) {
    size_t count = 2;
    napi_value args[2];
    uint32_t pid = 0;
    uint64_t source = 0;
    bool exact = false;
    if (NODE_API(napi_get_cb_info)(env, info, &count, args, nullptr, nullptr) != napi_ok ||
        count != 2 || NODE_API(napi_get_value_uint32)(env, args[0], &pid) != napi_ok ||
        NODE_API(napi_get_value_bigint_uint64)(env, args[1], &source, &exact) != napi_ok || !exact || !source) {
        NODE_API(napi_throw_type_error)(env, nullptr, "Invalid shared texture handle");
        return nullptr;
    }
    HANDLE copy = nullptr;
    AcquireSRWLockExclusive(&processCacheLock);
    if (pid != cachedPid || cachedProcessHandle == nullptr) {
        if (cachedProcessHandle != nullptr) {
            CloseHandle(cachedProcessHandle);
            cachedProcessHandle = nullptr;
        }
        cachedPid = pid;
        cachedProcessHandle = OpenProcess(PROCESS_DUP_HANDLE, FALSE, pid);
    }
    const BOOL ok = cachedProcessHandle && DuplicateHandle(cachedProcessHandle, reinterpret_cast<HANDLE>(source),
        GetCurrentProcess(), &copy, 0, FALSE, DUPLICATE_SAME_ACCESS);
    if (!ok && cachedProcessHandle != nullptr) {
        CloseHandle(cachedProcessHandle);
        cachedProcessHandle = nullptr;
        cachedPid = 0;
    }
    ReleaseSRWLockExclusive(&processCacheLock);
    if (!ok) {
        NODE_API(napi_throw_error)(env, nullptr, "Shared texture handle is no longer available");
        return nullptr;
    }
    napi_value value;
    if (NODE_API(napi_create_bigint_uint64)(env, reinterpret_cast<uint64_t>(copy), &value) == napi_ok) return value;
    CloseHandle(copy);
    return nullptr;
}

static napi_value closeHandle(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value arg, value;
    uint64_t handle = 0;
    bool exact = false;
    if (NODE_API(napi_get_cb_info)(env, info, &count, &arg, nullptr, nullptr) == napi_ok && count == 1 &&
        NODE_API(napi_get_value_bigint_uint64)(env, arg, &handle, &exact) == napi_ok && exact && handle)
        CloseHandle(reinterpret_cast<HANDLE>(handle));
    NODE_API(napi_get_undefined)(env, &value);
    return value;
}

NAPI_MODULE_INIT() {
    napi_value function;
    NODE_API(napi_create_function)(env, "duplicate", NAPI_AUTO_LENGTH, duplicate, nullptr, &function);
    NODE_API(napi_set_named_property)(env, exports, "duplicate", function);
    NODE_API(napi_create_function)(env, "close", NAPI_AUTO_LENGTH, closeHandle, nullptr, &function);
    NODE_API(napi_set_named_property)(env, exports, "close", function);
    return exports;
}
