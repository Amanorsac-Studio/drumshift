#pragma once
#include <algorithm>
#include <cmath>

namespace drumshift {

class FocusBandFilter {
public:
    void prepare (double newSampleRate) noexcept { sampleRate = std::max (8000.0, newSampleRate); reset(); }
    void reset() noexcept { z1 = z2 = 0.0f; }

    void process (float* samples, int count, float centreHz, float widthHz) noexcept
    {
        const float sr = static_cast<float> (sampleRate);
        const float hz = std::clamp (centreHz, 30.0f, std::min (240.0f, sr * 0.45f));
        const float width = std::clamp (widthHz, 12.0f, 48.0f);
        const float q = std::clamp (hz / width, 0.5f, 20.0f);
        const float omega = 6.2831853071795864769f * hz / sr;
        const float alpha = std::sin (omega) / (2.0f * q);
        const float invA0 = 1.0f / (1.0f + alpha);
        const float b0 = alpha * invA0, b2 = -b0;
        const float a1 = -2.0f * std::cos (omega) * invA0;
        const float a2 = (1.0f - alpha) * invA0;
        for (int i = 0; i < count; ++i)
        {
            const float x = samples[i];
            const float y = b0 * x + z1;
            z1 = -a1 * y + z2;
            z2 = b2 * x - a2 * y;
            samples[i] = y;
        }
    }

private:
    double sampleRate = 48000.0;
    float z1 = 0.0f, z2 = 0.0f;
};
}
