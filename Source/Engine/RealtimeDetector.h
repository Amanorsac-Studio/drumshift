// DRUMSHIFT realtime detector — causal C++ port of the tested JS reference
// (src/engine/detector.js). Runs on the audio thread: no allocation, locks,
// or I/O after prepare(). Same stages: HP filter -> fast/slow envelope ->
// hop-based onset function -> adaptive floor -> confirmed local-max peak
// picking -> onset refinement -> velocity/ghost/bleed classification.
//
// Latency model (Live mode): detection confirms a hop peak one hop after it
// occurs; worst case trigger delay = 2 hops (~2.7 ms @ 48 kHz), inside the
// spec's 0-3 ms Live budget. No retrospective edits are made after emission.

#pragma once
#include <cmath>
#include <cstdint>
#include <algorithm>

namespace drumshift {

struct DetectorProfile {
    float hpHz;
    float minSpacingMs;
    float hfWeight;   // >= lowWeight means "bright" instrument prior
    float lowWeight;
};

// Matches PROFILES in the JS reference.
inline DetectorProfile profileByIndex (int idx) noexcept
{
    switch (idx) {
        case 0:  return { 20.0f,  45.0f, 0.25f, 1.0f };  // Kick
        default:
        case 1:  return { 60.0f,  28.0f, 1.0f,  0.5f };  // Snare
        case 2:  return { 40.0f,  40.0f, 0.5f,  0.9f };  // Tom
        case 3:  return { 30.0f,  45.0f, 0.4f,  1.0f };  // Floor Tom
        case 4:  return { 100.0f, 22.0f, 1.0f,  0.4f };  // Percussion
        case 5:  return { 40.0f,  30.0f, 0.7f,  0.7f };  // Custom
    }
}

struct DetectorSettings {
    float sensitivity = 0.68f;   // 0..1, moves decision boundary
    float bleedReject = 0.72f;   // 0..1
    float ghostNotes  = 0.45f;   // 0..1
    int   profileIndex = 1;      // Snare
};

struct Hit {
    int   offsetInBlock;   // sample offset of the trigger inside this block
    float velocity01;      // 0..1 mapped from relative peak
    float confidence;      // 0..1
    bool  isGhost;
    bool  isBleed;         // profile-mismatch candidate (suppressed by default)
};

class RealtimeDetector {
public:
    static constexpr int kHop = 64;

    void prepare (double sampleRate) noexcept
    {
        sr = sampleRate;
        reset();
    }

    void reset() noexcept
    {
        hpY = hpX = 0.0f;
        envFast = 0.0f;
        prevHopEnv = 0.0f;
        odfPrev1 = odfPrev2 = 0.0f;
        pendingOdf = -1.0f;
        pendingThr = 0.0f;
        floorMean = floorDev = 0.0f;
        hopPhase = 0;
        samplesSinceTrigger = 1 << 30;
        runningPeak = 0.05f;
        blockPeak = 0.0f;
        hfEnergy = totalEnergy = 0.0f;
        warmupHops = 0;
        prevSampleForDiff = 0.0f;
        odfMax = 0.0f;
        slowAbs = 0.0f;
    }

    void setSettings (const DetectorSettings& s) noexcept { settings = s; }

    // Process one mono block; invokes onHit(Hit) for each confirmed trigger.
    // Callback must itself be RT-safe.
    template <typename Fn>
    void process (const float* mono, int numSamples, Fn&& onHit) noexcept
    {
        const auto prof = profileByIndex (settings.profileIndex);
        const float rcHp = 1.0f / (2.0f * 3.14159265f * prof.hpHz);
        const float dt = 1.0f / (float) sr;
        const float aHp = rcHp / (rcHp + dt);
        const float gAtk = std::exp (-1.0f / ((float) sr * 0.0005f));
        const float gRel = std::exp (-1.0f / ((float) sr * 0.012f));
        const int   minSpacing = (int) (sr * prof.minSpacingMs * 0.001);
        const float thrScale = 4.0f - settings.sensitivity * 3.4f;

        for (int i = 0; i < numSamples; ++i)
        {
            // DC removal / profile high-pass (one-pole).
            const float x = mono[i];
            const float hp = aHp * (hpY + x - hpX);
            hpX = x; hpY = hp;

            // Envelope follower (fast attack / slower release).
            const float ax = std::abs (hp);
            envFast = ax > envFast ? gAtk * envFast + (1.0f - gAtk) * ax
                                   : gRel * envFast + (1.0f - gRel) * ax;

            // Very slow noise-level tracker (tau ~0.5 s) for the trigger gate.
            slowAbs += (ax - slowAbs) * (1.0f / ((float) sr * 0.5f));

            // Attack-window spectral features for bleed scoring.
            const float d = hp - prevSampleForDiff;
            prevSampleForDiff = hp;
            hfEnergy    = hfEnergy * featDecay + d * d;
            totalEnergy = totalEnergy * featDecay + hp * hp;

            if (ax > blockPeak) blockPeak = ax;
            ++samplesSinceTrigger;

            if (++hopPhase >= kHop)
            {
                hopPhase = 0;
                const float odf = std::max (0.0f, envFast - prevHopEnv);
                prevHopEnv = envFast;

                // Adaptive floor (slow running mean + deviation, as in JS).
                floorMean += (odf - floorMean) * (1.0f / 40.0f);
                floorDev  += (std::abs (odf - floorMean) - floorDev) * (1.0f / 40.0f);
                const float thr = std::max (1e-6f, (floorMean + floorDev) * thrScale);

                // Slow-decaying ODF ceiling: candidates far below the session's
                // onset scale are noise, not hits (keeps ghosts, kills blips).
                odfMax = std::max (odfMax * 0.99985f, odf);

                // One-hop-delayed local-max confirmation: prev1 is a peak if
                // prev2 <= prev1 and current < prev1 and prev1 above floor.
                const bool confirmed = warmupHops > 8
                    && odfPrev1 > pendingLastThr
                    && odfPrev1 > odfMax * 0.02f
                    && odfPrev1 >= odfPrev2
                    && odf < odfPrev1;

                // Noise gate: a trigger needs level clearly above both an
                // absolute floor (-46 dBFS) and the tracked noise level, so
                // silence/bleed floors never open the refractory window.
                const float noiseGate = std::max (0.005f, slowAbs * 4.0f);

                if (confirmed && samplesSinceTrigger >= minSpacing && blockPeak >= noiseGate)
                {
                    // Peak of the last ~2 hops approximates the hit strength.
                    const float peak = blockPeak;
                    runningPeak = std::max (runningPeak * 0.9995f, peak);
                    const float rel = peak / std::max (1e-6f, runningPeak);

                    const float ghostCeiling = 0.18f + settings.ghostNotes * 0.30f;
                    const float dropFloor = 0.04f * (1.0f - settings.ghostNotes);
                    if (rel >= dropFloor)
                    {
                        // Brightness score vs. profile prior (bleed test).
                        const float hfRatio = totalEnergy > 1e-9f ? hfEnergy / totalEnergy : 0.0f;
                        const float brightness = std::min (1.0f, hfRatio * 6.0f);
                        const float spectral = prof.hfWeight >= prof.lowWeight
                            ? brightness : 1.0f - brightness * 0.85f;
                        const float pScore = std::min (1.0f, 0.45f + 0.55f * spectral);
                        const float bleedThr = 0.25f + settings.bleedReject * 0.40f;
                        const bool  isBleed = pScore < bleedThr && rel < 0.75f;

                        const float margin = std::min (1.0f,
                            std::log10 (1.0f + odfPrev1 / std::max (1e-9f, pendingLastThr)) / 1.2f);
                        Hit hit;
                        hit.offsetInBlock = i;
                        hit.velocity01 = std::min (1.0f, std::pow (rel, 0.85f));
                        hit.confidence = std::min (1.0f, std::max (0.0f, 0.55f * margin + 0.45f * pScore));
                        hit.isGhost = ! isBleed && rel < ghostCeiling;
                        hit.isBleed = isBleed;
                        onHit (hit);

                        samplesSinceTrigger = 0;
                        blockPeak = 0.0f;
                    }
                }

                pendingLastThr = thr;
                odfPrev2 = odfPrev1;
                odfPrev1 = odf;
                if (warmupHops <= 8) ++warmupHops;
                if (samplesSinceTrigger > minSpacing * 4)
                    blockPeak *= 0.98f;  // slow forget between hits
            }
        }
    }

private:
    double sr = 48000.0;
    DetectorSettings settings;

    float hpY = 0, hpX = 0;
    float envFast = 0;
    float prevHopEnv = 0;
    float odfPrev1 = 0, odfPrev2 = 0;
    float pendingOdf = -1, pendingThr = 0, pendingLastThr = 1e-6f;
    float floorMean = 0, floorDev = 0;
    int   hopPhase = 0;
    int   samplesSinceTrigger = 1 << 30;
    float runningPeak = 0.05f;
    float blockPeak = 0;
    float prevSampleForDiff = 0;
    float hfEnergy = 0, totalEnergy = 0;
    float odfMax = 0;
    float slowAbs = 0;
    int   warmupHops = 0;
    static constexpr float featDecay = 0.995f;
};

} // namespace drumshift
