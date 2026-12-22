// DRUMSHIFT replacement voice engine. Eight sample slots and a preallocated
// voice pool. A slot plays only the samples the user put in it: an empty slot
// is silent, so what you hear is exactly what the boxes in the editor show.
// A slot holds one sample, or up to kMaxZones velocity layers ordered soft to
// loud; the hit's velocity picks which one plays (see zoneForVelocity()).
// Triggering and mixing are RT-safe. Each voice starts on the exact sample of
// its hit inside the block and carries its own pitch-shift playback rate,
// phase, and a three-stage attack/sustain/release amplitude envelope shaped
// over the sample's own playback timeline (see envelopeGain()).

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

// Dynamics mapping — spec 7.3 (port of mapDynamics, normalized domain).
inline float mapDynamics01 (float v01, float amount, float pivot01 = 100.0f / 127.0f) noexcept
{
    const float out = pivot01 + (v01 - pivot01) * std::clamp (amount, 0.0f, 1.0f);
    return std::clamp (out, 1.0f / 127.0f, 1.0f);
}

// Per-layer dynamics + velocity-curve shaping, applied on top of the global
// (detector-stage) dynamics mapping. dynAmt 0..1 compresses toward the 0.5
// pivot (0 = flatten every hit, 1 = full contour); velCurve -1..1 bows the
// response concave/convex (matches the mockup's y = x^k, k = 2^(velCurve*2)).
inline float layerVelocityShape (float v01, float dynAmt, float velCurve) noexcept
{
    const float pivot = 0.5f;
    float afterDyn = pivot + (v01 - pivot) * std::clamp (dynAmt, 0.0f, 1.0f);
    afterDyn = std::clamp (afterDyn, 0.0001f, 1.0f);
    const float k = std::pow (2.0f, std::clamp (velCurve, -1.0f, 1.0f) * 2.0f);
    return std::pow (afterDyn, k);
}

// Three-stage amplitude envelope over the voice's own age in samples.
// attackSamples == 0 is a hard vertical onset (matches the UI's "Attack at
// 0ms is a hard vertical edge"); release decays exponentially so the tail
// is inaudible well before it reaches machine-precision zero.
inline float envelopeGain (double ageSamples, double attackSamples, double sustainSamples,
                            double totalSamples) noexcept
{
    if (ageSamples < attackSamples)
        return attackSamples > 0.0 ? (float) (ageSamples / attackSamples) : 1.0f;
    if (ageSamples < attackSamples + sustainSamples)
        return 1.0f;
    const double releaseSamples = std::max (1.0, totalSamples - attackSamples - sustainSamples);
    const double relPos = (ageSamples - attackSamples - sustainSamples) / releaseSamples;
    return (float) std::exp (-relPos * 5.2);
}

class VoiceEngine {
public:
    static constexpr int kLayers = 8;
    static constexpr int kMaxVoices = 64;
    static constexpr int kMaxZones = 8;      // velocity layers per slot
    static constexpr float kFullSustainMs = 1500.0f;

    struct LayerParams {
        bool  enabled = true;
        bool  mute = false;
        bool  solo = false;
        float gainLin = 1.0f;
        float tuneSemitones = 0.0f;
        bool  phaseInvert = false;
        float attackMs = 0.0f;
        float sustainMs = kFullSustainMs;
        float releaseMs = 450.0f;
        float dynamicsAmount = 1.0f;
        float velocityCurve = 0.0f;
    };

    void prepare (double sampleRate)
    {
        sampleRateHz = sampleRate;
        for (auto& vc : voices) vc.active = false;
    }

    void setLayer (int idx, const LayerParams& p) noexcept { layers[(size_t) idx] = p; }

    // Message-thread only. The processor suspends and drains its audio callback
    // before calling these methods, so vectors are never mutated concurrently.
    void setUserSample (int idx, std::vector<float> sample)
    {
        if (sample.empty()) return;
        std::vector<std::vector<float>> one;
        one.push_back (std::move (sample));
        setUserZones (idx, std::move (one));
    }

    // Velocity layers for one slot, ordered soft to loud. Empty or too-short
    // buffers are dropped; more than kMaxZones keeps the first kMaxZones.
    void setUserZones (int idx, std::vector<std::vector<float>> zones)
    {
        if (idx < 0 || idx >= kLayers) return;
        std::vector<std::vector<float>> kept;
        for (auto& z : zones)
            if (z.size() >= 2 && (int) kept.size() < kMaxZones)
                kept.push_back (std::move (z));
        if (kept.empty()) return;
        userZones[(size_t) idx] = std::move (kept);
        hasUserSample[(size_t) idx] = true;
        reset();
    }

    void clearUserSample (int idx)
    {
        if (idx < 0 || idx >= kLayers) return;
        hasUserSample[(size_t) idx] = false;
        userZones[(size_t) idx].clear();
        reset();
    }

    int zoneCount (int idx) const noexcept
    {
        return hasSample (idx) ? (int) userZones[(size_t) idx].size() : 0;
    }

    // Which of n velocity layers a hit of this (shaped) velocity plays: the
    // 0..1 range is split into n equal bands, softest first.
    static int zoneForVelocity (float velocity01, int n) noexcept
    {
        if (n <= 1) return 0;
        const float v = std::clamp (velocity01, 0.0f, 1.0f);
        return std::min (n - 1, (int) (v * (float) n));
    }

    bool hasSample (int idx) const noexcept
    {
        return idx >= 0 && idx < kLayers && hasUserSample[(size_t) idx];
    }

    // Trigger every loaded, enabled layer for one hit. offsetInBlock is the
    // sample position of the hit inside the block about to be rendered, so
    // the replacement lands on the hit and not at the block boundary. RT-safe.
    // Returns the number of voices started.
    int trigger (float velocity01, int offsetInBlock, float masterAmp = 1.0f) noexcept
    {
        bool anySolo = false;
        for (int l = 0; l < kLayers; ++l)
            anySolo = anySolo || (layers[(size_t) l].solo && hasUserSample[(size_t) l]);

        int started = 0;
        for (int l = 0; l < kLayers; ++l)
        {
            const auto& lp = layers[(size_t) l];
            if (! hasUserSample[(size_t) l]) continue;
            if (! lp.enabled || lp.mute) continue;
            if (anySolo && ! lp.solo) continue;
            const auto& zones = userZones[(size_t) l];
            if (zones.empty()) continue;
            const float shaped = layerVelocityShape (velocity01, lp.dynamicsAmount, lp.velocityCurve);
            const auto& buf = zones[(size_t) zoneForVelocity (shaped, (int) zones.size())];
            if (buf.size() < 2) continue;

            Voice* v = findFreeVoice();
            v->data = buf.data();
            v->length = (int) buf.size();
            v->pos = 0.0;
            v->delay = std::max (0, offsetInBlock);
            v->rate = std::pow (2.0, (double) lp.tuneSemitones / 12.0);
            v->gain = shaped * lp.gainLin * masterAmp;
            v->phaseInvert = lp.phaseInvert;
            v->ageSamples = 0.0;
            v->attackSamples = ((double) lp.attackMs / 1000.0) * sampleRateHz;
            // Sustain at its maximum means "play the whole sample": no release
            // stage is imposed, the sample's own tail is the envelope.
            v->sustainSamples = lp.sustainMs >= kFullSustainMs - 0.5f
                ? 1.0e12 : ((double) lp.sustainMs / 1000.0) * sampleRateHz;
            const double releaseSamples = ((double) lp.releaseMs / 1000.0) * sampleRateHz;
            v->totalSamples = v->attackSamples + v->sustainSamples + releaseSamples;
            v->active = true;
            ++started;
        }
        return started;
    }

    // Mix active voices into the replacement bus (mono). RT-safe. Reads at a
    // fractional, per-voice playback rate (linear interpolation) so per-layer
    // tune works, and applies the attack/sustain/release envelope and phase
    // per sample.
    void render (float* dest, int numSamples) noexcept
    {
        for (auto& v : voices)
        {
            if (! v.active) continue;
            int i = 0;
            if (v.delay > 0)
            {
                const int skip = std::min (v.delay, numSamples);
                v.delay -= skip;
                i = skip;
            }
            for (; i < numSamples; ++i)
            {
                if (v.pos >= (double) (v.length - 1)) { v.active = false; break; }
                const int i0 = (int) v.pos;
                const int i1 = std::min (v.length - 1, i0 + 1);
                const double frac = v.pos - (double) i0;
                float s = (float) (v.data[i0] * (1.0 - frac) + v.data[i1] * frac);
                const float env = envelopeGain (v.ageSamples, v.attackSamples, v.sustainSamples, v.totalSamples);
                s *= v.gain * env * (v.phaseInvert ? -1.0f : 1.0f);
                dest[i] += s;
                v.pos += v.rate;
                v.ageSamples += 1.0;
                // The release tail is inaudible long before the sample ends.
                if (v.ageSamples > v.totalSamples * 2.5) { v.active = false; break; }
            }
        }
    }

    void reset() noexcept { for (auto& v : voices) v.active = false; }

private:
    struct Voice {
        const float* data = nullptr;
        int length = 0;
        double pos = 0.0;
        int delay = 0;
        double rate = 1.0;
        float gain = 0.0f;
        bool phaseInvert = false;
        bool active = false;
        double ageSamples = 0.0;
        double attackSamples = 0.0, sustainSamples = 0.0, totalSamples = 0.0;
    };

    Voice* findFreeVoice() noexcept
    {
        for (auto& v : voices) if (! v.active) return &v;
        // Steal the voice furthest into its release tail (quietest).
        Voice* best = &voices[0];
        for (auto& v : voices) if (v.ageSamples > best->ageSamples) best = &v;
        return best;
    }

    double sampleRateHz = 48000.0;
    std::array<std::vector<std::vector<float>>, kLayers> userZones;
    std::array<bool, kLayers> hasUserSample {};
    std::array<LayerParams, kLayers> layers;
    std::array<Voice, kMaxVoices> voices;
};

} // namespace drumshift
