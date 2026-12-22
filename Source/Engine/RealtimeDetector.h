// DRUMSHIFT realtime trigger detector. Runs on the audio thread: no
// allocation, locks or I/O after prepare().
//
// The three user controls map onto three independent stages, the way hardware
// trigger modules and Trigger-class plugins separate them:
//
//   THRESHOLD   an absolute level gate in dBFS. A hit whose peak never reaches
//               it cannot trigger; one that does, can. This is the line drawn
//               on the editor's scope, on the same dB scale as the waveform.
//   SENSITIVITY how readily a new hit is accepted on top of what is already
//               ringing: it sets how fast the peak-hold mask releases, how far
//               above the mask a new peak must rise, and how pronounced the
//               onset must be. Low = only clean isolated hits; high = flams,
//               rolls and ghost notes right after a loud stroke.
//   RETRIGGER   a hard minimum time between two triggers.
//
// Stages: DC block -> fast envelope -> hop-based onset function with adaptive
// floor (timing) -> onset arms a short window -> the hit fires at the first
// hop where the recent peak clears both the threshold and the pre-onset
// peak-hold mask. Nothing is classified away after that point: every hit that
// passes the three controls is emitted.
//
// Latency: an onset is confirmed one hop after it occurs, so a normal hit
// fires within 2 hops (~2.7 ms at 48 kHz). A slow-rising hit that is still
// below threshold at that moment fires when it crosses, up to kArmHops later.

#pragma once
#include <cmath>
#include <cstdint>
#include <algorithm>

namespace drumshift {

struct DetectorSettings {
    float thresholdDb = -36.0f;  // absolute peak gate, dBFS
    float sensitivity = 0.5f;    // 0..1, see header comment
    float retriggerMs = 35.0f;   // minimum spacing between triggers
};

struct Hit {
    int   offsetInBlock;   // sample offset of the trigger inside this block
    float velocity01;      // 0..1, relative to the loudest recent hits
    float confidence;      // 0..1, onset strength over the adaptive floor
    float peak;            // linear peak of the detection signal at trigger
    bool  isGhost;         // quiet relative to recent hits (display only)
};

class RealtimeDetector {
public:
    static constexpr int kArmHops = 6;

    void prepare (double sampleRate) noexcept
    {
        sr = sampleRate > 1000.0 ? sampleRate : 48000.0;
        // Keep the hop near 1.33 ms at any rate so every time constant that is
        // counted in hops means the same thing at 44.1k and at 192k.
        hop = std::clamp ((int) std::lround (sr / 48000.0), 1, 4) * 64;
        reset();
    }

    void reset() noexcept
    {
        hpY = hpX = 0.0f;
        envFast = prevHopEnv = 0.0f;
        odfPrev1 = odfPrev2 = 0.0f;
        lastThr = 1e-6f;
        floorMean = floorDev = 0.0f;
        hopPhase = 0;
        samplesSinceTrigger = 1 << 30;
        runningPeak = 0.0f;
        holdEnv = 0.0f;
        holdCounter = 0;
        for (auto& h : holdHist) h = 0.0f;
        for (auto& p : hopPeaks) p = 0.0f;
        histIdx = 0;
        hopMax = 0.0f;
        armed = 0;
        armRef = 0.0f;
        armOdf = armThr = 0.0f;
        warmupHops = 0;
    }

    void setSettings (const DetectorSettings& s) noexcept { settings = s; }
    int  hopSize() const noexcept { return hop; }

    // Process one mono block; invokes onHit(Hit) for each trigger.
    // The callback must itself be RT-safe.
    template <typename Fn>
    void process (const float* mono, int numSamples, Fn&& onHit) noexcept
    {
        const float fsr = (float) sr;
        const float sens = std::clamp (settings.sensitivity, 0.0f, 1.0f);
        const float rcHp = 1.0f / (2.0f * 3.14159265f * 20.0f);
        const float aHp = rcHp / (rcHp + 1.0f / fsr);
        const float gAtk = std::exp (-1.0f / (fsr * 0.0005f));
        const float gRel = std::exp (-1.0f / (fsr * 0.012f));

        const float thrLin = std::pow (10.0f, std::clamp (settings.thresholdDb, -90.0f, 0.0f) / 20.0f);
        const int   minSpacing = std::max (hop, (int) (sr * std::max (0.0f, settings.retriggerMs) * 0.001));

        // Peak-hold mask: held flat for 15 ms (longer than a half cycle of any
        // drum fundamental, so a ringing shell never looks like a new hit),
        // then released with a sensitivity-dependent time constant.
        const float holdTau = 0.110f * std::pow (0.109f, sens);      // 110 ms .. 12 ms
        const float gHold = std::exp (-1.0f / (fsr * holdTau));
        const int   holdSamples = (int) (sr * 0.015);
        const float riseRatio = 1.6f - 0.5f * sens;                  // new peak vs. mask
        const float thrScale = 3.0f - 2.4f * sens;                   // onset vs. floor

        for (int i = 0; i < numSamples; ++i)
        {
            const float x = mono[i];
            const float hp = aHp * (hpY + x - hpX);
            hpX = x; hpY = hp;
            const float ax = std::abs (hp);

            envFast = ax > envFast ? gAtk * envFast + (1.0f - gAtk) * ax
                                   : gRel * envFast + (1.0f - gRel) * ax;

            if (ax >= holdEnv)          { holdEnv = ax; holdCounter = holdSamples; }
            else if (holdCounter > 0)   --holdCounter;
            else                        holdEnv *= gHold;

            if (ax > hopMax) hopMax = ax;
            if (samplesSinceTrigger < (1 << 30)) ++samplesSinceTrigger;

            if (++hopPhase < hop) continue;
            hopPhase = 0;

            // --- hop boundary -------------------------------------------------
            histIdx = (histIdx + 1) & 7;
            hopPeaks[histIdx] = hopMax;
            hopMax = 0.0f;

            const float odf = std::max (0.0f, envFast - prevHopEnv);
            prevHopEnv = envFast;
            floorMean += (odf - floorMean) * (1.0f / 40.0f);
            floorDev  += (std::abs (odf - floorMean) - floorDev) * (1.0f / 40.0f);
            const float thr = std::max (1e-6f, (floorMean + floorDev) * thrScale);

            // One-hop-delayed local maximum of the onset function.
            const bool onset = warmupHops > 8
                && odfPrev1 > lastThr
                && odfPrev1 >= odfPrev2
                && odf < odfPrev1;

            if (onset && samplesSinceTrigger >= minSpacing)
            {
                armed = kArmHops;
                // Mask level from before the rise began (3 hops back).
                armRef = holdHist[(histIdx + 8 - 3) & 7];
                armOdf = odfPrev1;
                armThr = lastThr;
            }

            if (armed > 0)
            {
                const float peak = std::max ({ hopPeaks[histIdx],
                                               hopPeaks[(histIdx + 7) & 7],
                                               hopPeaks[(histIdx + 6) & 7] });
                if (peak >= thrLin && peak >= armRef * riseRatio)
                {
                    runningPeak = runningPeak <= 0.0f ? peak
                                                      : std::max (runningPeak * 0.997f, peak);
                    const float rel = peak / std::max (1e-6f, runningPeak);
                    Hit hit;
                    hit.offsetInBlock = i;
                    hit.velocity01 = std::min (1.0f, std::pow (rel, 0.85f));
                    hit.confidence = std::min (1.0f,
                        std::log10 (1.0f + armOdf / std::max (1e-9f, armThr)) / 1.2f);
                    hit.peak = peak;
                    hit.isGhost = rel < 0.3f;
                    onHit (hit);
                    samplesSinceTrigger = 0;
                    armed = 0;
                }
                else --armed;
            }

            holdHist[histIdx] = holdEnv;
            lastThr = thr;
            odfPrev2 = odfPrev1;
            odfPrev1 = odf;
            if (warmupHops <= 8) ++warmupHops;
        }
    }

private:
    double sr = 48000.0;
    int    hop = 64;
    DetectorSettings settings;

    float hpY = 0, hpX = 0;
    float envFast = 0, prevHopEnv = 0;
    float odfPrev1 = 0, odfPrev2 = 0, lastThr = 1e-6f;
    float floorMean = 0, floorDev = 0;
    int   hopPhase = 0;
    int   samplesSinceTrigger = 1 << 30;
    float runningPeak = 0;
    float holdEnv = 0;
    int   holdCounter = 0;
    float holdHist[8] {};
    float hopPeaks[8] {};
    int   histIdx = 0;
    float hopMax = 0;
    int   armed = 0;
    float armRef = 0, armOdf = 0, armThr = 0;
    int   warmupHops = 0;
};

} // namespace drumshift
