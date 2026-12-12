#pragma once
// WASAPI render thread.
#include "prelude.hpp"
#include "audio-ring-buffer.hpp"

namespace screensh_direct {

class AvrtTaskGuard {
public:
    explicit AvrtTaskGuard(const wchar_t* taskName) {
        dll_ = LoadLibraryW(L"avrt.dll");
        if (!dll_) return;
        auto setChars = reinterpret_cast<HANDLE(WINAPI*)(LPCWSTR, LPDWORD)>(
            GetProcAddress(dll_, "AvSetMmThreadCharacteristicsW"));
        revertFn_ = reinterpret_cast<BOOL(WINAPI*)(HANDLE)>(
            GetProcAddress(dll_, "AvRevertMmThreadCharacteristics"));
        if (setChars) {
            DWORD taskIndex = 0;
            handle_ = setChars(taskName, &taskIndex);
        }
    }
    ~AvrtTaskGuard() {
        if (handle_ && revertFn_) revertFn_(handle_);
        if (dll_) FreeLibrary(dll_);
    }
    AvrtTaskGuard(const AvrtTaskGuard&) = delete;
    AvrtTaskGuard& operator=(const AvrtTaskGuard&) = delete;

private:
    HMODULE dll_ = nullptr;
    HANDLE handle_ = nullptr;
    BOOL(WINAPI* revertFn_)(HANDLE) = nullptr;
};

class NativeWasapiRenderer {
public:
    NativeWasapiRenderer() = default;
    ~NativeWasapiRenderer() { stop(); }
    NativeWasapiRenderer(const NativeWasapiRenderer&) = delete;
    NativeWasapiRenderer& operator=(const NativeWasapiRenderer&) = delete;

    bool start() {
        stop();
        stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!stopEvent_) return false;
        ring_.reset(TimeMillis() + 300);
        running_ = true;
        {
            std::lock_guard lock(initMu_);
            initDone_ = false;
            initOk_ = false;
        }
        thread_ = std::thread([this] { renderLoop(); });
        std::unique_lock lock(initMu_);
        initCv_.wait(lock, [this] { return initDone_; });
        if (!initOk_) {
            lock.unlock();
            stop();
            return false;
        }
        return true;
    }

    void stop() {
        running_ = false;
        if (stopEvent_) SetEvent(stopEvent_);
        if (thread_.joinable()) thread_.join();
        if (stopEvent_) {
            CloseHandle(stopEvent_);
            stopEvent_ = nullptr;
        }
    }

    void push(const float* interleaved, int frames) {
        if (frames <= 0) return;
        ring_.push(interleaved, static_cast<size_t>(frames), TimeMillis());
    }

    void setGain(float gain) {
        ring_.setGain(gain);
    }

    // Frames of decoded audio written to the device, and the loudest output sample since the last call.
    uint64_t renderedFrames() const { return renderedFrames_.load(std::memory_order_relaxed); }
    uint64_t underruns() const { return ring_.underruns(); }
    uint64_t discardedFrames() const { return ring_.discardedFrames(); }
    size_t queuedFrames() const { return ring_.queuedFrames(); }
    size_t targetFrames() const { return ring_.targetFrames(); }
    float takePeak() {
        uint32_t bits = peakBits_.exchange(0, std::memory_order_relaxed);
        float peak;
        std::memcpy(&peak, &bits, sizeof(peak));
        return peak;
    }

private:
    std::atomic<uint64_t> renderedFrames_{0};
    std::atomic<uint32_t> peakBits_{0};
    void recordOutput(const float* samples, size_t frames) {
        if (!frames) return;
        renderedFrames_.fetch_add(frames, std::memory_order_relaxed);
        float peak = 0.0f;
        for (size_t i = 0; i < frames * 2; ++i) peak = std::max(peak, std::fabs(samples[i]));
        uint32_t bits;
        std::memcpy(&bits, &peak, sizeof(bits));
        uint32_t previous = peakBits_.load(std::memory_order_relaxed);
        // Non-negative floats order the same as their bit patterns.
        while (bits > previous && !peakBits_.compare_exchange_weak(previous, bits, std::memory_order_relaxed)) {}
    }

    template <typename T>
    static void safeRelease(T*& ptr) {
        if (ptr) {
            ptr->Release();
            ptr = nullptr;
        }
    }

    static std::wstring queryDefaultDeviceId(IMMDeviceEnumerator* enumerator) {
        if (!enumerator) return {};
        IMMDevice* dev = nullptr;
        if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &dev)) || !dev) return {};
        LPWSTR idStr = nullptr;
        std::wstring result;
        if (SUCCEEDED(dev->GetId(&idStr)) && idStr) {
            result = idStr;
            CoTaskMemFree(idStr);
        }
        dev->Release();
        return result;
    }

    bool openDevice(IMMDeviceEnumerator* enumerator,
                    IAudioClient*& audioClient,
                    IAudioRenderClient*& renderClient,
                    HANDLE& audioEvent,
                    UINT32& bufferFrames,
                    bool& isFloat,
                    std::wstring& deviceId) {
        safeRelease(renderClient);
        safeRelease(audioClient);
        if (audioEvent) {
            CloseHandle(audioEvent);
            audioEvent = nullptr;
        }
        deviceId.clear();

        IMMDevice* dev = nullptr;
        if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &dev)) || !dev) return false;
        LPWSTR idStr = nullptr;
        if (SUCCEEDED(dev->GetId(&idStr)) && idStr) {
            deviceId = idStr;
            CoTaskMemFree(idStr);
        }

        HRESULT hr = dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                                   reinterpret_cast<void**>(&audioClient));
        dev->Release();
        if (FAILED(hr) || !audioClient) return false;

        DWORD channelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
        WAVEFORMATEX* mixFormat = nullptr;
        if (SUCCEEDED(audioClient->GetMixFormat(&mixFormat)) && mixFormat) {
            if (mixFormat->nChannels == 2 && mixFormat->wFormatTag == WAVE_FORMAT_EXTENSIBLE) {
                const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(mixFormat);
                if (ext->dwChannelMask != 0) channelMask = ext->dwChannelMask;
            }
            CoTaskMemFree(mixFormat);
        }

        constexpr DWORD kStreamFlags =
            AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
            AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY |
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK;

        WAVEFORMATEXTENSIBLE wf{};
        wf.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
        wf.Format.nChannels = static_cast<WORD>(AudioRingBuffer::kChannels);
        wf.Format.nSamplesPerSec = static_cast<DWORD>(AudioRingBuffer::kSampleRate);
        wf.Format.wBitsPerSample = 32;
        wf.Format.nBlockAlign = 8;
        wf.Format.nAvgBytesPerSec = static_cast<DWORD>(AudioRingBuffer::kSampleRate * 8);
        wf.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
        wf.Samples.wValidBitsPerSample = 32;
        wf.dwChannelMask = channelMask;
        wf.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;

        isFloat = true;
        hr = audioClient->Initialize(AUDCLNT_SHAREMODE_SHARED, kStreamFlags, 0, 0, &wf.Format, nullptr);
        if (FAILED(hr)) {
            wf.Format.wBitsPerSample = 16;
            wf.Format.nBlockAlign = 4;
            wf.Format.nAvgBytesPerSec = static_cast<DWORD>(AudioRingBuffer::kSampleRate * 4);
            wf.Samples.wValidBitsPerSample = 16;
            wf.SubFormat = KSDATAFORMAT_SUBTYPE_PCM;
            isFloat = false;
            hr = audioClient->Initialize(AUDCLNT_SHAREMODE_SHARED, kStreamFlags, 0, 0, &wf.Format, nullptr);
        }
        if (FAILED(hr)) {
            safeRelease(audioClient);
            return false;
        }

        audioEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!audioEvent || FAILED(audioClient->SetEventHandle(audioEvent))) {
            if (audioEvent) {
                CloseHandle(audioEvent);
                audioEvent = nullptr;
            }
            safeRelease(audioClient);
            return false;
        }

        if (FAILED(audioClient->GetBufferSize(&bufferFrames)) || bufferFrames == 0) {
            CloseHandle(audioEvent);
            audioEvent = nullptr;
            safeRelease(audioClient);
            return false;
        }

        if (FAILED(audioClient->GetService(__uuidof(IAudioRenderClient),
                                           reinterpret_cast<void**>(&renderClient))) || !renderClient) {
            CloseHandle(audioEvent);
            audioEvent = nullptr;
            safeRelease(audioClient);
            return false;
        }

        BYTE* data = nullptr;
        if (SUCCEEDED(renderClient->GetBuffer(bufferFrames, &data)) && data) {
            const size_t bytes = static_cast<size_t>(bufferFrames) * 2 * (isFloat ? sizeof(float) : sizeof(int16_t));
            std::memset(data, 0, bytes);
            renderClient->ReleaseBuffer(bufferFrames, AUDCLNT_BUFFERFLAGS_SILENT);
        }

        if (FAILED(audioClient->Start())) {
            safeRelease(renderClient);
            CloseHandle(audioEvent);
            audioEvent = nullptr;
            safeRelease(audioClient);
            return false;
        }
        return true;
    }

    void renderLoop() {
        const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const bool comInit = SUCCEEDED(comHr);
        AvrtTaskGuard mmcss(L"Pro Audio");

        IMMDeviceEnumerator* enumerator = nullptr;
        HRESULT enumHr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                          __uuidof(IMMDeviceEnumerator),
                                          reinterpret_cast<void**>(&enumerator));
        IAudioClient* audioClient = nullptr;
        IAudioRenderClient* renderClient = nullptr;
        HANDLE audioEvent = nullptr;
        UINT32 bufferFrames = 0;
        bool isFloat = true;
        std::wstring deviceId;

        const bool opened = SUCCEEDED(enumHr) && enumerator &&
            openDevice(enumerator, audioClient, renderClient, audioEvent, bufferFrames, isFloat, deviceId);
        {
            std::lock_guard lock(initMu_);
            initOk_ = opened;
            initDone_ = true;
        }
        initCv_.notify_all();

        if (opened) {
            std::vector<float> scratch;
            int64_t lastDeviceCheckMs = TimeMillis();
            while (running_) {
                HANDLE handles[2] = { stopEvent_, audioEvent };
                const DWORD waitRes = WaitForMultipleObjects(audioEvent ? 2u : 1u, handles, FALSE, 100);
                if (!running_ || waitRes == WAIT_OBJECT_0) break;

                const int64_t nowMs = TimeMillis();
                bool needReconnect = false;
                if (!audioClient || !renderClient) {
                    needReconnect = true;
                } else if (nowMs - lastDeviceCheckMs >= 500) {
                    lastDeviceCheckMs = nowMs;
                    const std::wstring latestId = queryDefaultDeviceId(enumerator);
                    if (!latestId.empty() && latestId != deviceId) {
                        needReconnect = true;
                    }
                }

                if (needReconnect) {
                    if (audioClient) audioClient->Stop();
                    if (!openDevice(enumerator, audioClient, renderClient, audioEvent, bufferFrames, isFloat, deviceId)) {
                        Sleep(50);
                    }
                    continue;
                }

                UINT32 padding = 0;
                HRESULT hr = audioClient->GetCurrentPadding(&padding);
                if (FAILED(hr) || padding > bufferFrames) {
                    audioClient->Stop();
                    safeRelease(renderClient);
                    safeRelease(audioClient);
                    continue;
                }

                const UINT32 framesAvail = bufferFrames - padding;
                if (framesAvail == 0) continue;

                BYTE* data = nullptr;
                hr = renderClient->GetBuffer(framesAvail, &data);
                if (FAILED(hr) || !data) {
                    if (hr == AUDCLNT_E_DEVICE_INVALIDATED) {
                        audioClient->Stop();
                        safeRelease(renderClient);
                        safeRelease(audioClient);
                    }
                    continue;
                }

                if (isFloat) {
                    const size_t played = ring_.pop(reinterpret_cast<float*>(data), framesAvail);
                    recordOutput(reinterpret_cast<const float*>(data), played);
                } else {
                    const size_t samples = static_cast<size_t>(framesAvail) * 2;
                    if (scratch.size() < samples) scratch.resize(samples);
                    const size_t played = ring_.pop(scratch.data(), framesAvail);
                    recordOutput(scratch.data(), played);
                    auto* pcm = reinterpret_cast<int16_t*>(data);
                    for (size_t i = 0; i < samples; ++i) {
                        const float clamped = std::clamp(scratch[i], -1.0f, 1.0f);
                        pcm[i] = static_cast<int16_t>(std::lrintf(clamped * 32767.0f));
                    }
                }
                renderClient->ReleaseBuffer(framesAvail, 0);
            }
        }

        if (audioClient) audioClient->Stop();
        safeRelease(renderClient);
        safeRelease(audioClient);
        if (audioEvent) CloseHandle(audioEvent);
        safeRelease(enumerator);
        if (comInit) CoUninitialize();
    }

    AudioRingBuffer ring_;
    HANDLE stopEvent_ = nullptr;
    std::thread thread_;
    std::atomic<bool> running_{false};
    std::mutex initMu_;
    std::condition_variable initCv_;
    bool initDone_ = false;
    bool initOk_ = false;
};

} // namespace screensh_direct
