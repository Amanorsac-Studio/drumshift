// Detection-path range filter: a low cut and a high cut (12 dB/oct each) that
// shape only what the trigger detector listens to. The audio you hear is never
// filtered. Fully open (20 Hz .. 20 kHz) is a true bypass, so the default
// state cannot hide a drum from the detector.
#pragma once
#include <algorithm>
#include <cmath>

namespace drumshift {

class DetectionFilter {
public:
    static constexpr float kMinHz = 20.0f;
    static constexpr float kMaxHz = 20000.0f;

    void prepare (double newSampleRate) noexcept { sampleRate = std::max (8000.0, newSampleRate); reset(); }
    void reset() noexcept { hz1 = hz2 = lz1 = lz2 = 0.0f; }

    static bool isOpen (float lowCutHz, float highCutHz) noexcept
    {
        return lowCutHz <= kMinHz + 1.0f && highCutHz >= kMaxHz - 1.0f;
    }

    void process (float* samples, int count, float lowCutHz, float highCutHz) noexcept
    {
        const float sr = (float) sampleRate;
        const float nyq = sr * 0.45f;
        const bool useHp = lowCutHz > kMinHz + 1.0f;
        const bool useLp = highCutHz < std::min (kMaxHz - 1.0f, nyq);
        if (! useHp) hz1 = hz2 = 0.0f;
        if (! useLp) lz1 = lz2 = 0.0f;
        if (! useHp && ! useLp) return;

        // Keep at least a third of an octave open so the two cuts can never
        // cross and silence the detector.
        const float lo = std::clamp (lowCutHz, kMinHz, nyq / 1.26f);
        const float hi = std::clamp (highCutHz, lo * 1.26f, nyq);

        Coeffs hp {}, lp {};
        if (useHp) hp = design (lo, sr, true);
        if (useLp) lp = design (hi, sr, false);

        for (int i = 0; i < count; ++i)
        {
            float x = samples[i];
            if (useHp)
            {
                const float y = hp.b0 * x + hz1;
                hz1 = hp.b1 * x - hp.a1 * y + hz2;
                hz2 = hp.b2 * x - hp.a2 * y;
                x = y;
            }
            if (useLp)
            {
                const float y = lp.b0 * x + lz1;
                lz1 = lp.b1 * x - lp.a1 * y + lz2;
                lz2 = lp.b2 * x - lp.a2 * y;
                x = y;
            }
            samples[i] = x;
        }
    }

private:
    struct Coeffs { float b0, b1, b2, a1, a2; };

    // RBJ cookbook Butterworth (Q = 1/sqrt2) high-pass / low-pass.
    static Coeffs design (float hz, float sr, bool highPass) noexcept
    {
        const float w = 6.2831853071795864769f * hz / sr;
        const float c = std::cos (w), s = std::sin (w);
        const float alpha = s / (2.0f * 0.70710678f);
        const float inv = 1.0f / (1.0f + alpha);
        Coeffs k;
        if (highPass) { k.b0 = (1.0f + c) * 0.5f * inv; k.b1 = -(1.0f + c) * inv; k.b2 = k.b0; }
        else          { k.b0 = (1.0f - c) * 0.5f * inv; k.b1 =  (1.0f - c) * inv; k.b2 = k.b0; }
        k.a1 = -2.0f * c * inv;
        k.a2 = (1.0f - alpha) * inv;
        return k;
    }

    double sampleRate = 48000.0;
    float hz1 = 0, hz2 = 0, lz1 = 0, lz2 = 0;
};
}
