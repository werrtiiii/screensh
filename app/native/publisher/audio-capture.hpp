#pragma once
// Stereo PCM ring buffer and WASAPI loopback capture.
#include "prelude.hpp"

namespace screensh_direct {

// --- Stereo PCM Ring Buffer + Independent WASAPI Loopback Thread ---
class AudioRing {
public:
    static constexpr size_t kTargetSamples = 48000 * 2 * 20 / 1000; // 20ms pre-buffer
    static constexpr size_t kMaxSamples = 48000 * 2 * 120 / 1000;   // 120ms cap

    void push(const int16_t* data, size_t count) {
        std::lock_guard lock(mutex_);
        buf_.insert(buf_.end(), data, data + count);
        if (buf_.size() > kMaxSamples) {
            // Trim back to target buffer on stereo sample-pair boundaries to prevent channel swap.
            size_t drop = (buf_.size() - kTargetSamples) & ~size_t(1);
            if (drop >= buf_.size()) buf_.clear();
            else buf_.erase(buf_.begin(), buf_.begin() + drop);
        }
    }

    void pop(int16_t* out, size_t count) {
        std::lock_guard lock(mutex_);
        if (!primed_) {
            if (buf_.size() < kTargetSamples) {
                std::memset(out, 0, count * sizeof(int16_t));
                return;
            }
            primed_ = true;
            underrunStreak_ = 0;
        }
        if (buf_.size() < count) {
            const size_t avail = buf_.size() & ~size_t(1);
            if (avail > 0) {
                std::copy(buf_.begin(), buf_.begin() + avail, out);
                buf_.erase(buf_.begin(), buf_.begin() + avail);
                const size_t frames = avail / 2;
                const size_t tailFrames = std::min<size_t>(frames, 32);
                const size_t fadeStart = frames - tailFrames;
                for (size_t f = 0; f < tailFrames; ++f) {
                    const float gain = static_cast<float>(tailFrames - 1 - f) / static_cast<float>(tailFrames);
                    out[(fadeStart + f) * 2] = static_cast<int16_t>(out[(fadeStart + f) * 2] * gain);
                    out[(fadeStart + f) * 2 + 1] = static_cast<int16_t>(out[(fadeStart + f) * 2 + 1] * gain);
                }
            }
            if (avail < count) {
                std::memset(out + avail, 0, (count - avail) * sizeof(int16_t));
            }
            if (++underrunStreak_ >= 4) {
                primed_ = false;
            }
            return;
        }
        underrunStreak_ = 0;
        std::copy(buf_.begin(), buf_.begin() + count, out);
        buf_.erase(buf_.begin(), buf_.begin() + count);
    }

    void clear() {
        std::lock_guard lock(mutex_);
        buf_.clear();
        primed_ = false;
        underrunStreak_ = 0;
    }

private:
    std::mutex mutex_;
    std::deque<int16_t> buf_;
    bool primed_ = false;
    int underrunStreak_ = 0;
};

class WasapiAudioCapturer : public TestAudioDeviceModule::Capturer {
public:
    explicit WasapiAudioCapturer(std::shared_ptr<AudioRing> ring) : ring_(std::move(ring)) {}
    int SamplingFrequency() const override { return 48000; }
    int NumChannels() const override { return 2; }
    bool Capture(BufferT<int16_t>* buffer) override {
        const size_t samples = 480 * 2;
        buffer->SetSize(samples);
        ring_->pop(buffer->data(), samples);
        return true;
    }
private:
    std::shared_ptr<AudioRing> ring_;
};

class ProcessLoopbackCompletion final : public IActivateAudioInterfaceCompletionHandler {
public:
    ProcessLoopbackCompletion() : event_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
    ~ProcessLoopbackCompletion() { if (event_) CloseHandle(event_); }

    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG v = --refs_;
        if (!v) delete this;
        return v;
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == __uuidof(IActivateAudioInterfaceCompletionHandler) ||
            riid == IID_IAgileObject) {
            *ppv = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* op) override {
        HRESULT hr = E_FAIL;
        ComPtr<IUnknown> unk;
        if (SUCCEEDED(op->GetActivateResult(&hr, &unk)) && SUCCEEDED(hr) && unk) {
            unk.As(&client_);
        }
        result_ = hr;
        SetEvent(event_);
        return S_OK;
    }
    bool wait(ComPtr<IAudioClient>& out, DWORD ms = 3000) {
        if (WaitForSingleObject(event_, ms) != WAIT_OBJECT_0) return false;
        out = client_;
        return SUCCEEDED(result_) && out != nullptr;
    }

private:
    std::atomic<ULONG> refs_{1};
    HANDLE event_ = nullptr;
    HRESULT result_ = E_FAIL;
    ComPtr<IAudioClient> client_;
};

class WasapiCaptureThread {
public:
    WasapiCaptureThread(std::shared_ptr<AudioRing> ring, DWORD targetPid,
                        std::function<void(const float*, size_t)> onPcmFloat = {})
        : ring_(std::move(ring)), targetPid_(targetPid), onPcmFloat_(std::move(onPcmFloat)) {}
    ~WasapiCaptureThread() { stop(); }

    bool start() {
        running_ = true;
        std::mutex m;
        std::condition_variable cv;
        bool ready = false, ok = false;
        thread_ = std::thread([&] {
            const bool initOk = run(m, cv, ready, ok);
            if (!ready) {
                std::lock_guard lock(m);
                ok = initOk;
                ready = true;
                cv.notify_one();
            }
        });
        std::unique_lock lock(m);
        cv.wait(lock, [&] { return ready; });
        if (!ok) stop();
        return ok;
    }

    void stop() {
        running_ = false;
        if (thread_.joinable()) thread_.join();
    }

private:
    bool run(std::mutex& m, std::condition_variable& cv, bool& ready, bool& ok) {
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);

        using AvSetMmThreadCharacteristicsWFn = HANDLE(WINAPI*)(LPCWSTR, LPDWORD);
        using AvRevertMmThreadCharacteristicsFn = BOOL(WINAPI*)(HANDLE);
        struct AvrtGuard {
            HMODULE mod = nullptr;
            AvRevertMmThreadCharacteristicsFn revert = nullptr;
            HANDLE handle = nullptr;
            ~AvrtGuard() {
                if (handle && revert) revert(handle);
                if (mod) FreeLibrary(mod);
            }
        } avrt;
        avrt.mod = LoadLibraryW(L"avrt.dll");
        if (avrt.mod) {
            auto pAvSet = reinterpret_cast<AvSetMmThreadCharacteristicsWFn>(
                GetProcAddress(avrt.mod, "AvSetMmThreadCharacteristicsW"));
            avrt.revert = reinterpret_cast<AvRevertMmThreadCharacteristicsFn>(
                GetProcAddress(avrt.mod, "AvRevertMmThreadCharacteristics"));
            if (pAvSet) {
                DWORD taskIdx = 0;
                avrt.handle = pAvSet(L"Pro Audio", &taskIdx);
            }
        }

        WAVEFORMATEXTENSIBLE wfexFloat{};
        wfexFloat.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
        wfexFloat.Format.nChannels = 2;
        wfexFloat.Format.nSamplesPerSec = 48000;
        wfexFloat.Format.wBitsPerSample = 32;
        wfexFloat.Format.nBlockAlign = 8;
        wfexFloat.Format.nAvgBytesPerSec = 48000 * 8;
        wfexFloat.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
        wfexFloat.Samples.wValidBitsPerSample = 32;
        wfexFloat.dwChannelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
        wfexFloat.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;

        WAVEFORMATEX wfx{};
        wfx.wFormatTag = WAVE_FORMAT_PCM;
        wfx.nChannels = 2;
        wfx.nSamplesPerSec = 48000;
        wfx.wBitsPerSample = 16;
        wfx.nBlockAlign = 4;
        wfx.nAvgBytesPerSec = 48000 * 4;
        DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
            AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;

        bool notifiedReady = false;
        std::vector<int16_t> silenceI16;
        std::vector<float> silenceF32;
        std::vector<int16_t> convI16;
        std::vector<float> convF32;

        while (running_) {
            ComPtr<IAudioClient> client;
            ComPtr<IMMDeviceEnumerator> enumerator;
            std::wstring activeDeviceId;

            if (targetPid_) {
                AUDIOCLIENT_ACTIVATION_PARAMS params{};
                params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
                params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
                params.ProcessLoopbackParams.TargetProcessId = targetPid_;
                PROPVARIANT pv{};
                pv.vt = VT_BLOB;
                pv.blob.cbSize = sizeof(params);
                pv.blob.pBlobData = reinterpret_cast<BYTE*>(&params);
                auto* completion = new ProcessLoopbackCompletion();
                ComPtr<IActivateAudioInterfaceAsyncOperation> op;
                HRESULT hr = ActivateAudioInterfaceAsync(
                    VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &pv, completion, &op);
                bool activated = SUCCEEDED(hr) && completion->wait(client);
                completion->Release();
                if (!activated) {
                    if (!notifiedReady) { CoUninitialize(); return false; }
                    Sleep(200);
                    continue;
                }
            } else {
                ComPtr<IMMDevice> device;
                if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator))) ||
                    FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device)) ||
                    FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(client.GetAddressOf())))) {
                    if (!notifiedReady) { CoUninitialize(); return false; }
                    Sleep(200);
                    continue;
                }
                LPWSTR rawId = nullptr;
                if (SUCCEEDED(device->GetId(&rawId)) && rawId) {
                    activeDeviceId = rawId;
                    CoTaskMemFree(rawId);
                }
            }

            HANDLE event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
            ComPtr<IAudioCaptureClient> capture;
            bool useFloat = false;
            HRESULT hrInit = E_FAIL;
            if (client) {
                wfexFloat.dwChannelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
                WAVEFORMATEX* mixFmt = nullptr;
                if (SUCCEEDED(client->GetMixFormat(&mixFmt)) && mixFmt) {
                    if (mixFmt->nChannels == 2 &&
                        mixFmt->wFormatTag == WAVE_FORMAT_EXTENSIBLE &&
                        mixFmt->cbSize >= 22) {
                        const auto* mixExt = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(mixFmt);
                        wfexFloat.dwChannelMask = mixExt->dwChannelMask;
                    }
                    CoTaskMemFree(mixFmt);
                }
                hrInit = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0,
                    reinterpret_cast<WAVEFORMATEX*>(&wfexFloat), nullptr);
                if (SUCCEEDED(hrInit)) {
                    useFloat = true;
                } else {
                    hrInit = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 100000, 0, &wfx, nullptr);
                    if (FAILED(hrInit)) {
                        hrInit = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &wfx, nullptr);
                    }
                }
            }
            if (!event ||
                FAILED(hrInit) ||
                FAILED(client->SetEventHandle(event)) ||
                FAILED(client->GetService(IID_PPV_ARGS(&capture))) ||
                FAILED(client->Start())) {
                if (event) CloseHandle(event);
                if (!notifiedReady) { CoUninitialize(); return false; }
                Sleep(200);
                continue;
            }

            if (!notifiedReady) {
                std::lock_guard lock(m);
                ok = true;
                ready = true;
                notifiedReady = true;
                cv.notify_one();
            }

            int64_t lastEndpointCheckMs = TimeMillis();
            int64_t lastAudioEmitUs = TimeMicros();
            bool inSilenceKeepalive = false;
            bool needDiscontinuityFade = false;
            while (running_) {
                WaitForSingleObject(event, 15);
                bool deviceLost = false;
                bool emittedPacket = false;
                UINT32 packetFrames = 0;
                for (;;) {
                    if (!running_) break;
                    HRESULT hrNext = capture->GetNextPacketSize(&packetFrames);
                    if (FAILED(hrNext)) { deviceLost = true; break; }
                    if (packetFrames == 0) break;
                    BYTE* data = nullptr;
                    UINT32 frames = 0;
                    DWORD bufFlags = 0;
                    HRESULT hrBuf = capture->GetBuffer(&data, &frames, &bufFlags, nullptr, nullptr);
                    if (FAILED(hrBuf)) { deviceLost = true; break; }
                    if (bufFlags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) {
                        needDiscontinuityFade = true;
                    }
                    const size_t samples = static_cast<size_t>(frames) * 2;
                    if (bufFlags & AUDCLNT_BUFFERFLAGS_SILENT) {
                        if (silenceI16.size() < samples) silenceI16.assign(samples, 0);
                        ring_->push(silenceI16.data(), samples);
                        if (onPcmFloat_) {
                            if (silenceF32.size() < samples) silenceF32.assign(samples, 0.0f);
                            onPcmFloat_(silenceF32.data(), samples);
                        }
                        lastAudioEmitUs = TimeMicros();
                        inSilenceKeepalive = false;
                        emittedPacket = true;
                    } else if (data) {
                        if (useFloat) {
                            const auto* fpcm = reinterpret_cast<const float*>(data);
                            if (needDiscontinuityFade) {
                                if (convF32.size() < samples) convF32.resize(samples);
                                std::memcpy(convF32.data(), fpcm, samples * sizeof(float));
                                const size_t fadeFrames = std::min<size_t>(frames, 96);
                                for (size_t f = 0; f < fadeFrames; ++f) {
                                    const float gain = static_cast<float>(f + 1) / 96.0f;
                                    convF32[f * 2] *= gain;
                                    convF32[f * 2 + 1] *= gain;
                                }
                                needDiscontinuityFade = false;
                                fpcm = convF32.data();
                            }
                            if (onPcmFloat_) onPcmFloat_(fpcm, samples);
                            if (convI16.size() < samples) convI16.resize(samples);
                            for (size_t i = 0; i < samples; ++i) {
                                const float clamped = std::clamp(fpcm[i], -1.0f, 1.0f);
                                convI16[i] = static_cast<int16_t>(clamped * 32767.0f);
                            }
                            ring_->push(convI16.data(), samples);
                        } else {
                            const auto* pcm = reinterpret_cast<const int16_t*>(data);
                            if (needDiscontinuityFade) {
                                if (convI16.size() < samples) convI16.resize(samples);
                                if (convF32.size() < samples) convF32.resize(samples);
                                const size_t fadeFrames = std::min<size_t>(frames, 96);
                                for (size_t i = 0; i < samples; ++i) {
                                    float v = static_cast<float>(pcm[i]) / 32768.0f;
                                    const size_t frameIdx = i / 2;
                                    if (frameIdx < fadeFrames) {
                                        v *= static_cast<float>(frameIdx + 1) / 96.0f;
                                    }
                                    convF32[i] = v;
                                    convI16[i] = static_cast<int16_t>(std::clamp(v, -1.0f, 1.0f) * 32767.0f);
                                }
                                needDiscontinuityFade = false;
                                ring_->push(convI16.data(), samples);
                                if (onPcmFloat_) onPcmFloat_(convF32.data(), samples);
                            } else {
                                ring_->push(pcm, samples);
                                if (onPcmFloat_) {
                                    if (convF32.size() < samples) convF32.resize(samples);
                                    for (size_t i = 0; i < samples; ++i) {
                                        convF32[i] = static_cast<float>(pcm[i]) / 32768.0f;
                                    }
                                    onPcmFloat_(convF32.data(), samples);
                                }
                            }
                        }
                        lastAudioEmitUs = TimeMicros();
                        inSilenceKeepalive = false;
                        emittedPacket = true;
                    }
                    capture->ReleaseBuffer(frames);
                }
                if (deviceLost) break;
                if (!emittedPacket) {
                    const int64_t nowUs = TimeMicros();
                    const int64_t silenceThresholdUs = inSilenceKeepalive ? 5000 : 40000;
                    if (nowUs - lastAudioEmitUs >= silenceThresholdUs) {
                        inSilenceKeepalive = true;
                        constexpr size_t kContinuousSamples = 240 * 2; // 5ms stereo @ 48kHz
                        if (silenceI16.size() < kContinuousSamples) silenceI16.assign(kContinuousSamples, 0);
                        ring_->push(silenceI16.data(), kContinuousSamples);
                        if (onPcmFloat_) {
                            if (silenceF32.size() < kContinuousSamples) silenceF32.assign(kContinuousSamples, 0.0f);
                            onPcmFloat_(silenceF32.data(), kContinuousSamples);
                        }
                        lastAudioEmitUs = (nowUs - lastAudioEmitUs > 20000) ? nowUs : (lastAudioEmitUs + 5000);
                    }
                }
                if (!targetPid_ && enumerator) {
                    const int64_t nowMs = TimeMillis();
                    if (nowMs - lastEndpointCheckMs >= 500) {
                        lastEndpointCheckMs = nowMs;
                        ComPtr<IMMDevice> curDev;
                        if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &curDev))) {
                            LPWSTR curId = nullptr;
                            if (SUCCEEDED(curDev->GetId(&curId)) && curId) {
                                const bool changed = (activeDeviceId != curId);
                                CoTaskMemFree(curId);
                                if (changed) break;
                            }
                        }
                    }
                }
            }
            client->Stop();
            CloseHandle(event);
            if (running_) Sleep(200);
        }
        CoUninitialize();
        return notifiedReady;
    }

    std::shared_ptr<AudioRing> ring_;
    DWORD targetPid_;
    std::function<void(const float*, size_t)> onPcmFloat_;
    std::atomic<bool> running_{false};
    std::thread thread_;
};

} // namespace screensh_direct
