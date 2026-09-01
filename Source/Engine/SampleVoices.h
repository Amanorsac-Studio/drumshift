// DRUMSHIFT replacement voice engine — C++ port of src/engine/sampler.js.
// Four layers (Body / Crack / Room / Sub), four deterministic synthesized
// round-robin variants each, preallocated voice pool. Factory voices are
// generated at prepare() time (off the audio thread); triggering and mixing
// are RT-safe.

#pragma once
#include <array>
#include <vector>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <algorithm>

namespace drumshift {

// mulberry32 — identical to the JS reference for deterministic content.
class Rng {
public:
    explicit Rng (uint32_t seed) : s (seed) {}
    float next() noexcept
    {
        s += 0x6d2b79f5u;
        uint32_t t = s;
        t = (t ^ (t >> 15)) * (t | 1u);
        t ^= t + (t ^ (t >> 7)) * (t | 61u);
        return (float) ((t ^ (t >> 14)) / 4294967296.0);
    }
private:
    uint32_t s;
};

enum class LayerRole { Body = 0, Crack, Room, Sub };

inline const char* roleName (LayerRole r) noexcept
{
    switch (r) {
        case LayerRole::Body:  return "body";
        case LayerRole::Crack: return "crack";
        case LayerRole::Room:  return "room";
        default:               return "sub";
    }
}

// Same synthesis formulas as synthVoice() in the JS sampler.
inline std::vector<float> synthVoice (LayerRole role, int variant, double sampleRate)
{
    const char* name = roleName (role);
    uint32_t seed = 0xd5u + (uint32_t) variant * 977u
                  + (uint32_t) std::strlen (name) * 131u;
    Rng rng (seed);

    double dur = 0.25;
    switch (role) {
        case LayerRole::Body:  dur = 0.28; break;
        case LayerRole::Crack: dur = 0.12; break;
        case LayerRole::Room:  dur = 0.50; break;
        case LayerRole::Sub:   dur = 0.35; break;
    }
    const int n = (int) (sampleRate * dur);
    std::vector<float> out ((size_t) n);
    const double detune = 1.0 + ((double) variant - 1.5) * 0.015;
    const double twoPi = 6.283185307179586;

    for (int i = 0; i < n; ++i)
    {
        const double t = i / sampleRate;
        double v = 0.0;
        switch (role)
        {
            case LayerRole::Body: {
                const double f = 190.0 * detune * (1.0 + 0.6 * std::exp (-t * 60.0));
                v = std::sin (twoPi * f * t) * std::exp (-t * 18.0)
                  + (rng.next() * 2.0 - 1.0) * std::exp (-t * 45.0) * 0.5;
                break;
            }
            case LayerRole::Crack:
                v = (rng.next() * 2.0 - 1.0) * std::exp (-t * 60.0);
                break;
            case LayerRole::Room:
                v = (rng.next() * 2.0 - 1.0) * std::exp (-t * 7.0) * 0.6;
                break;
            case LayerRole::Sub: {
                const double f = 55.0 * detune * (1.0 + 0.4 * std::exp (-t * 30.0));
                v = std::sin (twoPi * f * t) * std::exp (-t * 9.0);
                break;
            }
        }
        const double atk = std::min (1.0, i / (sampleRate * 0.001));
        out[(size_t) i] = (float) (v * atk * 0.9);
    }
    return out;
}

// Dynamics mapping — spec 7.3 (port of mapDynamics, normalized domain).
inline float mapDynamics01 (float v01, float amount, float pivot01 = 100.0f / 127.0f) noexcept
{
    const float out = pivot01 + (v01 - pivot01) * std::clamp (amount, 0.0f, 1.0f);
    return std::clamp (out, 1.0f / 127.0f, 1.0f);
}

class VoiceEngine {
public:
    static constexpr int kLayers = 4;
    static constexpr int kVariants = 4;
    static constexpr int kMaxVoices = 64;

    struct LayerParams {
        bool  enabled = true;
        bool  mute = false;
        bool  solo = false;
        float gainLin = 1.0f;
    };

    void prepare (double sampleRate)
    {
        for (int l = 0; l < kLayers; ++l)
            for (int v = 0; v < kVariants; ++v)
                buffers[l][v] = synthVoice ((LayerRole) l, v, sampleRate);
        for (auto& vc : voices) vc.active = false;
        for (auto& rr : rrIndex) rr = 0;
    }

    void setLayer (int idx, const LayerParams& p) noexcept { layers[(size_t) idx] = p; }

    // Message-thread only. The processor suspends and drains its audio callback
    // before calling these methods, so vectors are never mutated concurrently.
    void setUserSample (int idx, std::vector<float> sample)
    {
        if (idx < 0 || idx >= kLayers || sample.empty()) return;
        userBuffers[(size_t) idx] = std::move (sample);
        hasUserSample[(size_t) idx] = true;
        reset();
    }

    void clearUserSample (int idx)
    {
        if (idx < 0 || idx >= kLayers) return;
        hasUserSample[(size_t) idx] = false;
        userBuffers[(size_t) idx].clear();
        reset();
    }

    // Trigger all enabled layers for one hit. RT-safe.
    void trigger (float velocity01, int, float masterAmp = 0.5f) noexcept
    {
        const bool anySolo = layers[0].solo || layers[1].solo || layers[2].solo || layers[3].solo;
        for (int l = 0; l < kLayers; ++l)
        {
            const auto& lp = layers[(size_t) l];
            if (! lp.enabled || lp.mute) continue;
            if (anySolo && ! lp.solo) continue;

            // Round robin: cycle 0..3 (deterministic, never repeats).
            rrIndex[(size_t) l] = (rrIndex[(size_t) l] + 1) % kVariants;
            const auto& buf = hasUserSample[(size_t) l]
                ? userBuffers[(size_t) l]
                : buffers[l][rrIndex[(size_t) l]];
            if (buf.empty()) continue;

            Voice* v = findFreeVoice();
            if (v == nullptr) continue;
            v->data = buf.data();
            v->length = (int) buf.size();
            v->pos = 0;
            v->gain = velocity01 * lp.gainLin * masterAmp;
            v->active = true;
        }
    }

    // Mix active voices into the replacement bus (mono). RT-safe.
    void render (float* dest, int numSamples) noexcept
    {
        for (auto& v : voices)
        {
            if (! v.active) continue;
            const int n = std::min (numSamples, v.length - v.pos);
            for (int i = 0; i < n; ++i)
                dest[i] += v.data[v.pos + i] * v.gain;
            v.pos += n;
            if (v.pos >= v.length) v.active = false;
        }
    }

    void reset() noexcept { for (auto& v : voices) v.active = false; }

private:
    struct Voice {
        const float* data = nullptr;
        int length = 0, pos = 0;
        float gain = 0.0f;
        bool active = false;
    };

    Voice* findFreeVoice() noexcept
    {
        for (auto& v : voices) if (! v.active) return &v;
        // Steal the quietest-tail (most progressed) voice with a hard cut;
        // the 1 ms voice attack ramp masks the click acceptably for V0.
        Voice* best = &voices[0];
        for (auto& v : voices) if (v.pos > best->pos) best = &v;
        return best;
    }

    std::array<std::array<std::vector<float>, kVariants>, kLayers> buffers;
    std::array<std::vector<float>, kLayers> userBuffers;
    std::array<bool, kLayers> hasUserSample { false, false, false, false };
    std::array<LayerParams, kLayers> layers;
    std::array<int, kLayers> rrIndex { 0, 0, 0, 0 };
    std::array<Voice, kMaxVoices> voices;
};

} // namespace drumshift
