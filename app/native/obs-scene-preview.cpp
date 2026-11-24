#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <array>
#include <cstdint>
#include <cwchar>

using Microsoft::WRL::ComPtr;
namespace {
constexpr int kD3D11 = 2;
constexpr size_t kSlots = 3;

// Local pipe, little endian Windows x64. A byte from the reader releases its slot.
struct Frame {
    uint64_t texture;
    uint64_t timestampUs;
    uint32_t pid, width, height, slot, format, reserved;
};
static_assert(sizeof(Frame) == 40);

struct Slot {
    ComPtr<ID3D11Texture2D> texture;
    ComPtr<IDXGIKeyedMutex> mutex;
    HANDLE handle = nullptr;
    bool borrowed = false;
    void clear() {
        if (handle) CloseHandle(handle);
        handle = nullptr;
        texture.Reset();
        mutex.Reset();
        borrowed = false;
    }
};

using Callback = void (*)(void*);
using Register = void (*)(Callback, void*);
Register addRendered, removeRendered;
void* (*renderTarget)();
void* (*mainTexture)();
void* (*textureObject)(void*);
int (*deviceType)();
std::array<Slot, kSlots> slots;
HANDLE pipe = INVALID_HANDLE_VALUE;
wchar_t pipeName[128];
DWORD serverPid;
std::array<uint8_t, 16> token;
ULONGLONG retryAt;
bool registered;

template<typename T>
T obsFunction(const char* name) {
    return reinterpret_cast<T>(GetProcAddress(GetModuleHandleW(L"obs.dll"), name));
}

void disconnect() {
    if (pipe != INVALID_HANDLE_VALUE) CloseHandle(pipe);
    pipe = INVALID_HANDLE_VALUE;
    for (auto& slot : slots) slot.clear();
}

bool ready() {
    if (pipe == INVALID_HANDLE_VALUE) {
        const auto now = GetTickCount64();
        if (now < retryAt) return false;
        retryAt = now + 250;
        pipe = CreateFileW(pipeName, GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
        if (pipe == INVALID_HANDLE_VALUE) return false;
        ULONG pid = 0;
        DWORD mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
        DWORD written = 0;
        if (!GetNamedPipeServerProcessId(pipe, &pid) || pid != serverPid ||
            !SetNamedPipeHandleState(pipe, &mode, nullptr, nullptr) ||
            !WriteFile(pipe, token.data(), token.size(), &written, nullptr) || written != token.size()) {
            disconnect();
            return false;
        }
    }
    unsigned char acknowledgements[kSlots];
    DWORD available = 0, read = 0;
    if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr) ||
        (available && !ReadFile(pipe, acknowledgements, sizeof acknowledgements, &read, nullptr))) {
        disconnect();
        return false;
    }
    for (DWORD i = 0; i < read; ++i)
        if (acknowledgements[i] < kSlots) slots[acknowledgements[i]].borrowed = false;
    return true;
}

bool matchSlot(Slot& slot, ID3D11Device* device, const D3D11_TEXTURE2D_DESC& source) {
    if (slot.texture) {
        D3D11_TEXTURE2D_DESC previous{};
        ComPtr<ID3D11Device> previousDevice;
        slot.texture->GetDesc(&previous);
        slot.texture->GetDevice(&previousDevice);
        if (device == previousDevice.Get() && previous.Width == source.Width &&
            previous.Height == source.Height && previous.Format == source.Format) return true;
        slot.clear();
    }
    auto shared = source;
    shared.ArraySize = shared.MipLevels = 1;
    shared.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    shared.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
    ComPtr<IDXGIResource1> resource;
    if (FAILED(device->CreateTexture2D(&shared, nullptr, &slot.texture)) ||
        FAILED(slot.texture.As(&slot.mutex)) || FAILED(slot.texture.As(&resource)) ||
        FAILED(resource->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ, nullptr, &slot.handle))) {
        slot.clear();
        return false;
    }
    return true;
}

void rendered(void*) {
    if (!ready() || deviceType() != kD3D11) return;
    size_t index = 0;
    while (index < slots.size() && slots[index].borrowed) ++index;
    if (index == slots.size()) return;
    auto* texture = renderTarget();
    // The isolated host has one share mix created by VideoFactory and the
    // separate default canvas. OBS invokes this callback for both mixes.
    if (!texture || texture == mainTexture()) return;
    auto* source = static_cast<ID3D11Texture2D*>(textureObject(texture));
    if (!source) return;
    D3D11_TEXTURE2D_DESC desc{};
    source->GetDesc(&desc);
    if (desc.Format == DXGI_FORMAT_B8G8R8A8_TYPELESS || desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB)
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    if (desc.Format == DXGI_FORMAT_R8G8B8A8_TYPELESS || desc.Format == DXGI_FORMAT_R8G8B8A8_UNORM_SRGB)
        desc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    const uint32_t format = desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM ? 1 :
        desc.Format == DXGI_FORMAT_R8G8B8A8_UNORM ? 2 : 0;
    if (!format) return;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    source->GetDevice(&device);
    auto& slot = slots[index];
    if (!matchSlot(slot, device.Get(), desc) || slot.mutex->AcquireSync(0, 0) != S_OK) return;
    device->GetImmediateContext(&context);
    context->CopySubresourceRegion(slot.texture.Get(), 0, 0, 0, 0, source, 0, nullptr);
    context->Flush();
    if (FAILED(slot.mutex->ReleaseSync(0))) { slot.clear(); return; }
    FILETIME time;
    GetSystemTimePreciseAsFileTime(&time);
    const auto ticks = (uint64_t(time.dwHighDateTime) << 32) | time.dwLowDateTime;
    const Frame frame{reinterpret_cast<uint64_t>(slot.handle), (ticks - 116444736000000000ULL) / 10,
        GetCurrentProcessId(), desc.Width, desc.Height, static_cast<uint32_t>(index), format, 0};
    DWORD written = 0;
    if (!WriteFile(pipe, &frame, sizeof frame, &written, nullptr) || written != sizeof frame) {
        disconnect();
        return;
    }
    slot.borrowed = true;
}
}

extern "C" {
__declspec(dllexport) void obs_module_set_pointer(void*) {}
__declspec(dllexport) uint32_t obs_module_ver() {
    const auto version = obsFunction<uint32_t (*)()>("obs_get_version");
    return version ? version() : 0;
}
__declspec(dllexport) bool obs_module_load() {
    const auto length = GetEnvironmentVariableW(L"SCREENSH_SCENE_PREVIEW_PIPE", pipeName, std::size(pipeName));
    if (!length || length >= std::size(pipeName)) return true;
    wchar_t pid[11], secret[33];
    const auto pidLength = GetEnvironmentVariableW(L"SCREENSH_SCENE_PREVIEW_SERVER_PID", pid, std::size(pid));
    if (!pidLength || pidLength >= std::size(pid) ||
        GetEnvironmentVariableW(L"SCREENSH_SCENE_PREVIEW_TOKEN", secret, std::size(secret)) != 32)
        return false;
    serverPid = std::wcstoul(pid, nullptr, 10);
    for (size_t i = 0; i < token.size(); ++i) {
        const wchar_t byte[] = {secret[2*i], secret[2*i+1], L'\0'};
        token[i] = static_cast<uint8_t>(std::wcstoul(byte, nullptr, 16));
    }
    if (!serverPid) return false;
    addRendered = obsFunction<Register>("obs_add_main_rendered_callback");
    removeRendered = obsFunction<Register>("obs_remove_main_rendered_callback");
    renderTarget = obsFunction<decltype(renderTarget)>("gs_get_render_target");
    mainTexture = obsFunction<decltype(mainTexture)>("obs_get_main_texture");
    textureObject = obsFunction<decltype(textureObject)>("gs_texture_get_obj");
    deviceType = obsFunction<decltype(deviceType)>("gs_get_device_type");
    if (!addRendered || !removeRendered || !renderTarget || !mainTexture || !textureObject || !deviceType) return false;
    addRendered(rendered, nullptr);
    registered = true;
    return true;
}
__declspec(dllexport) void obs_module_unload() {
    if (registered) removeRendered(rendered, nullptr);
    disconnect();
}
}
