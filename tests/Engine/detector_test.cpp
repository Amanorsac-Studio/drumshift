// Realtime detector + voice engine tests (no JUCE dependency).
// Mirrors the golden fixtures used by the JS reference suite.
#include "../../Source/Engine/RealtimeDetector.h"
#include "../../Source/Engine/SampleVoices.h"
#include "../../Source/Engine/FocusBandFilter.h"
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <cmath>

static int failures = 0;
#define CHECK(cond, msg) do { if (!(cond)) { std::printf("FAIL: %s\n", msg); ++failures; } \
                              else std::printf("ok: %s\n", msg); } while (0)

using namespace drumshift;

// Deterministic snare-like fixture (port of generateSnareTake essentials).
static void addBurst (std::vector<float>& x, double sr, int pos, float amp, uint32_t seed)
{
    Rng rng (seed);
    const int len = (int) (sr * 0.15);
    for (int i = 0; i < len && pos + i < (int) x.size(); ++i)
    {
        const double t = i / sr;
        const float tone = (float) (std::sin (2.0 * 3.14159265358979 * 200.0 * t) * 0.5);
        const float noise = (rng.next() * 2.0f - 1.0f) * 0.7f;
        const float atk = (float) std::min (1.0, i / (sr * 0.001));
        x[(size_t) (pos + i)] += (tone + noise) * amp * (float) std::exp (-t * 35.0) * atk;
    }
}

int main()
{
    const double sr = 48000.0;
    const int n = (int) (sr * 4.0);

    // --- Detection on a 10-hit fixture (2 quiet ghosts), streamed in
    // host-style blocks of 128 samples.
    std::vector<float> x ((size_t) n, 0.0f);
    Rng noise (77);
    std::vector<int> expected;
    for (int k = 0; k < 10; ++k)
    {
        const int pos = (int) (sr * (0.3 + k * 0.35));
        const float amp = (k % 4 == 3) ? 0.10f : 0.75f;
        addBurst (x, sr, pos, amp, 100u + (uint32_t) k);
        expected.push_back (pos);
    }
    for (auto& v : x) v += (noise.next() * 2.0f - 1.0f) * 0.003f;

    RealtimeDetector det;
    det.prepare (sr);
    DetectorSettings ds;
    det.setSettings (ds);

    struct Found { int pos; float vel; bool ghost; };
    std::vector<Found> found;
    const int block = 128;
    for (int start = 0; start < n; start += block)
    {
        const int len = std::min (block, n - start);
        det.process (x.data() + start, len, [&] (const Hit& h)
        {
            found.push_back ({ start + h.offsetInBlock, h.velocity01, h.isGhost });
        });
    }

    int matched = 0, ghosts = 0;
    double worstMs = 0.0;
    for (int pos : expected)
    {
        const Found* best = nullptr;
        for (const auto& f : found)
            if (std::abs (f.pos - pos) < sr * 0.01
                && (best == nullptr || std::abs (f.pos - pos) < std::abs (best->pos - pos)))
                best = &f;
        if (best)
        {
            ++matched;
            worstMs = std::max (worstMs, std::abs (best->pos - pos) / sr * 1000.0);
            if (best->ghost) ++ghosts;
        }
    }
    std::printf ("matched %d/10, ghosts flagged %d, worst latency %.2f ms, total events %d\n",
                 matched, ghosts, worstMs, (int) found.size());
    CHECK (matched == 10, "all 10 hits detected in realtime stream");
    CHECK (worstMs <= 4.0, "trigger latency within 4 ms of onset");
    CHECK (ghosts >= 1, "at least one quiet hit flagged as ghost");
    CHECK ((int) found.size() <= 14, "no runaway false positives");

    // --- Determinism: identical stream, identical triggers.
    RealtimeDetector det2;
    det2.prepare (sr);
    det2.setSettings (ds);
    std::vector<int> found2;
    for (int start = 0; start < n; start += block)
    {
        const int len = std::min (block, n - start);
        det2.process (x.data() + start, len, [&] (const Hit& h) { found2.push_back (start + h.offsetInBlock); });
    }
    bool same = found2.size() == found.size();
    for (size_t i = 0; same && i < found2.size(); ++i) same = found2[i] == found[i].pos;
    CHECK (same, "detection is deterministic across runs");

    // --- Voice engine: trigger + render, mute/solo behavior.
    VoiceEngine ve;
    ve.prepare (sr);
    std::vector<float> bus ((size_t) sr, 0.0f);
    ve.trigger (0.8f, 0);
    ve.render (bus.data(), (int) bus.size());
    float peak = 0.0f;
    for (float v : bus) peak = std::max (peak, std::abs (v));
    CHECK (peak > 0.01f, "triggered voices produce output");

    VoiceEngine::LayerParams mutedAll;
    mutedAll.mute = true;
    for (int l = 0; l < 4; ++l) ve.setLayer (l, mutedAll);
    std::fill (bus.begin(), bus.end(), 0.0f);
    ve.reset();
    ve.trigger (0.8f, 0);
    ve.render (bus.data(), (int) bus.size());
    peak = 0.0f;
    for (float v : bus) peak = std::max (peak, std::abs (v));
    CHECK (peak == 0.0f, "all-muted layers render silence");

    // --- Frequency Focus: retain a kick fundamental and reject snare/body tone.
    auto focusedRms = [sr] (float toneHz)
    {
        std::vector<float> tone ((size_t) sr * 2);
        for (size_t i = 0; i < tone.size(); ++i)
            tone[i] = (float) std::sin (6.283185307179586 * toneHz * (double) i / sr);
        FocusBandFilter filter;
        filter.prepare (sr);
        filter.process (tone.data(), (int) tone.size(), 62.0f, 24.0f);
        double energy = 0.0;
        for (size_t i = (size_t) sr; i < tone.size(); ++i) energy += tone[i] * tone[i];
        return (float) std::sqrt (energy / sr);
    };
    const float kickBand = focusedRms (62.0f);
    const float snareBand = focusedRms (180.0f);
    CHECK (kickBand > 0.55f, "frequency focus preserves the selected kick fundamental");
    CHECK (snareBand < kickBand * 0.15f, "frequency focus rejects out-of-band drum tone");

    VoiceEngine userVoices;
    userVoices.prepare (sr);
    VoiceEngine::LayerParams off;
    off.mute = true;
    for (int l = 1; l < 4; ++l) userVoices.setLayer (l, off);
    std::vector<float> userShot (128, 0.0f);
    userShot[0] = 1.0f;
    userVoices.setUserSample (0, std::move (userShot));
    std::vector<float> userBus (256, 0.0f);
    userVoices.trigger (0.8f, 0);
    userVoices.render (userBus.data(), (int) userBus.size());
    CHECK (std::abs (userBus[0] - 0.4f) < 1e-5f, "assigned user sample replaces the factory layer voice");

    // --- Dynamics mapping endpoints.
    CHECK (std::abs (mapDynamics01 (0.3f, 1.0f) - 0.3f) < 1e-6f, "dynamics 1.0 preserves velocity");
    CHECK (std::abs (mapDynamics01 (0.3f, 0.0f) - 100.0f / 127.0f) < 1e-6f, "dynamics 0.0 pins to pivot");

    std::printf (failures == 0 ? "ALL TESTS PASSED\n" : "%d FAILURES\n", failures);
    return failures == 0 ? 0 : 1;
}
