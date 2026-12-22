// Realtime detector + voice engine tests (no JUCE dependency).
// Exercises the same chain the plugin's processBlock runs:
// detection range filter -> detector (threshold / sensitivity / retrigger)
// -> voice engine -> replacement bus.
#include "../../Source/Engine/RealtimeDetector.h"
#include "../../Source/Engine/SampleVoices.h"
#include "../../Source/Engine/DetectionFilter.h"
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <cmath>

static int failures = 0;
#define CHECK(cond, msg) do { if (!(cond)) { std::printf("FAIL: %s\n", msg); ++failures; } \
                              else std::printf("ok: %s\n", msg); } while (0)

using namespace drumshift;

static const double kPi2 = 6.283185307179586;

// Deterministic snare-like burst (tone + noise).
static void addBurst (std::vector<float>& x, double sr, int pos, float amp, uint32_t seed)
{
    Rng rng (seed);
    const int len = (int) (sr * 0.15);
    for (int i = 0; i < len && pos + i < (int) x.size(); ++i)
    {
        const double t = i / sr;
        const float tone = (float) (std::sin (kPi2 * 200.0 * t) * 0.5);
        const float noise = (rng.next() * 2.0f - 1.0f) * 0.7f;
        const float atk = (float) std::min (1.0, i / (sr * 0.001));
        x[(size_t) (pos + i)] += (tone + noise) * amp * (float) std::exp (-t * 35.0) * atk;
    }
}

enum Kind { Kick, Snare, Tom, Sub808 };

// Realistic close-mic drum shapes: a dark kick with a pitch drop, a snare,
// a resonant tom, and a long sustained sub (the worst case for false
// retriggers, since its envelope ripples at the fundamental).
static void addDrum (std::vector<float>& x, double sr, int pos, float amp, Kind kind, uint32_t seed)
{
    Rng rng (seed);
    const int len = (int) (sr * (kind == Sub808 ? 0.9 : 0.3));
    for (int i = 0; i < len && pos + i < (int) x.size(); ++i)
    {
        const double t = i / sr;
        double v = 0.0;
        switch (kind)
        {
            case Kick:   v = std::sin (kPi2 * 55.0 * (1.0 + 1.5 * std::exp (-t * 40.0)) * t) * std::exp (-t * 14.0)
                           + (rng.next() * 2.0 - 1.0) * std::exp (-t * 300.0) * 0.3; break;
            case Snare:  v = std::sin (kPi2 * 200.0 * t) * 0.5 * std::exp (-t * 30.0)
                           + (rng.next() * 2.0 - 1.0) * 0.7 * std::exp (-t * 30.0); break;
            case Tom:    v = std::sin (kPi2 * 110.0 * (1.0 + 0.4 * std::exp (-t * 30.0)) * t) * std::exp (-t * 10.0)
                           + (rng.next() * 2.0 - 1.0) * std::exp (-t * 120.0) * 0.2; break;
            case Sub808: v = std::sin (kPi2 * 45.0 * t) * std::exp (-t * 3.0); break;
        }
        const double atk = std::min (1.0, i / (sr * 0.001));
        x[(size_t) (pos + i)] += (float) (v * amp * atk);
    }
}

struct Found { int pos; float vel; bool ghost; };

// Streams x through filter + detector in host-style blocks.
static std::vector<Found> runChain (const std::vector<float>& x, double sr, DetectorSettings ds,
                                    float lowCut = 20.0f, float highCut = 20000.0f, int block = 128)
{
    RealtimeDetector det;
    det.prepare (sr);
    det.setSettings (ds);
    DetectionFilter filter;
    filter.prepare (sr);
    std::vector<Found> found;
    std::vector<float> buf ((size_t) block);
    const int n = (int) x.size();
    for (int start = 0; start < n; start += block)
    {
        const int len = std::min (block, n - start);
        std::copy (x.begin() + start, x.begin() + start + len, buf.begin());
        filter.process (buf.data(), len, lowCut, highCut);
        det.process (buf.data(), len, [&] (const Hit& h)
        {
            found.push_back ({ start + h.offsetInBlock, h.velocity01, h.isGhost });
        });
    }
    return found;
}

static int countNear (const std::vector<Found>& found, int pos, double sr, double windowMs)
{
    int c = 0;
    for (const auto& f : found)
        if (f.pos >= pos - (int) (sr * 0.002) && f.pos <= pos + (int) (sr * windowMs * 0.001)) ++c;
    return c;
}

int main()
{
    const double sr = 48000.0;
    const int n = (int) (sr * 4.0);

    // --- Detection on a 10-hit fixture (2 quiet ghosts), default settings.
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

    DetectorSettings ds;
    const auto found = runChain (x, sr, ds);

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
    CHECK ((int) found.size() == 10, "exactly one trigger per hit, no false positives");

    // --- Determinism: identical stream, identical triggers.
    const auto found2 = runChain (x, sr, ds);
    bool same = found2.size() == found.size();
    for (size_t i = 0; same && i < found2.size(); ++i) same = found2[i].pos == found[i].pos;
    CHECK (same, "detection is deterministic across runs");

    // --- The regression that shipped: real drum shapes at varied levels must
    // each trigger exactly once at default settings, at any block size.
    const char* names[] = { "kick", "snare", "tom" };
    for (int kind = 0; kind < 3; ++kind)
        for (int block : { 64, 512, 2048 })
        {
            const int len = (int) (sr * 8.0);
            std::vector<float> d ((size_t) len, 0.0f);
            Rng nz (5);
            std::vector<int> pos;
            for (int k = 0; k < 16; ++k)
            {
                const float amp = 0.12f + 0.6f * (float) ((k * 7) % 5) / 4.0f;
                pos.push_back ((int) (sr * (0.3 + k * 0.45)));
                addDrum (d, sr, pos.back(), amp, (Kind) kind, 10u + (uint32_t) k);
            }
            for (auto& v : d) v += (nz.next() * 2.0f - 1.0f) * 0.002f;
            const auto f = runChain (d, sr, DetectorSettings {}, 20.0f, 20000.0f, block);
            int once = 0;
            for (int p : pos) if (countNear (f, p, sr, 12.0) == 1) ++once;
            char msg[160];
            std::snprintf (msg, sizeof msg, "%s: 16/16 hits trigger once, none extra (block %d) [%d matched, %d total]",
                           names[kind], block, once, (int) f.size());
            CHECK (once == 16 && (int) f.size() == 16, msg);
        }

    // --- A long ringing sub must not retrigger on its own sustain.
    {
        std::vector<float> d ((size_t) (sr * 4.0), 0.0f);
        addDrum (d, sr, (int) (sr * 0.5), 0.8f, Sub808, 1);
        addDrum (d, sr, (int) (sr * 2.5), 0.8f, Sub808, 2);
        const auto f = runChain (d, sr, DetectorSettings {});
        CHECK ((int) f.size() == 2, "sustained 45 Hz sub triggers once per note, never on its tail");
    }

    // --- THRESHOLD is an absolute gate: hits under it never trigger, hits
    // over it do, and moving it changes exactly that.
    {
        std::vector<float> d ((size_t) (sr * 4.0), 0.0f);
        // Peaks near -14 dBFS and near -34 dBFS, alternating.
        for (int k = 0; k < 8; ++k)
            addDrum (d, sr, (int) (sr * (0.3 + k * 0.4)), (k % 2) ? 0.02f : 0.2f, Snare, 40u + (uint32_t) k);
        DetectorSettings lo; lo.thresholdDb = -48.0f;
        DetectorSettings hi; hi.thresholdDb = -24.0f;
        DetectorSettings top; top.thresholdDb = -3.0f;
        CHECK ((int) runChain (d, sr, lo).size() == 8, "threshold -48 dB: loud and quiet hits both trigger");
        CHECK ((int) runChain (d, sr, hi).size() == 4, "threshold -24 dB: only the loud hits trigger");
        CHECK ((int) runChain (d, sr, top).size() == 0, "threshold above the signal: nothing triggers");
    }

    // --- RETRIGGER is a hard minimum spacing; SENSITIVITY decides whether a
    // second stroke on top of a ringing first one counts.
    {
        std::vector<float> d ((size_t) (sr * 2.0), 0.0f);
        addDrum (d, sr, (int) (sr * 0.50), 0.6f, Snare, 1);
        addDrum (d, sr, (int) (sr * 0.56), 0.5f, Snare, 2);   // flam, 60 ms later
        DetectorSettings fast; fast.retriggerMs = 20.0f;
        DetectorSettings slow; slow.retriggerMs = 120.0f;
        CHECK ((int) runChain (d, sr, fast).size() == 2, "retrigger 20 ms: both strokes of a 60 ms flam trigger");
        CHECK ((int) runChain (d, sr, slow).size() == 1, "retrigger 120 ms: the second stroke is masked");

        std::vector<float> g ((size_t) (sr * 2.0), 0.0f);
        addDrum (g, sr, (int) (sr * 0.50), 0.7f, Snare, 3);
        addDrum (g, sr, (int) (sr * 0.58), 0.10f, Snare, 4);  // ghost 80 ms after a backbeat
        DetectorSettings tight; tight.sensitivity = 0.0f;
        DetectorSettings open;  open.sensitivity = 1.0f;
        CHECK ((int) runChain (g, sr, tight).size() == 1, "sensitivity 0%: ghost right after a loud hit is ignored");
        CHECK ((int) runChain (g, sr, open).size() == 2, "sensitivity 100%: the same ghost triggers");
    }

    // --- Detection range: fully open is a true bypass; a narrowed range
    // changes what the detector hears without ever silencing the default.
    {
        std::vector<float> a (4096), b;
        Rng r (9);
        for (auto& v : a) v = r.next() * 2.0f - 1.0f;
        b = a;
        DetectionFilter f; f.prepare (sr);
        f.process (b.data(), (int) b.size(), 20.0f, 20000.0f);
        CHECK (a == b, "open detection range is a bit-exact bypass");

        auto rmsThrough = [sr] (float toneHz, float lowCut, float highCut)
        {
            std::vector<float> tone ((size_t) sr * 2);
            for (size_t i = 0; i < tone.size(); ++i)
                tone[i] = (float) std::sin (kPi2 * toneHz * (double) i / sr);
            DetectionFilter filter; filter.prepare (sr);
            filter.process (tone.data(), (int) tone.size(), lowCut, highCut);
            double e = 0.0;
            for (size_t i = (size_t) sr; i < tone.size(); ++i) e += tone[i] * tone[i];
            return (float) std::sqrt (e / sr);
        };
        CHECK (rmsThrough (60.0f, 20.0f, 150.0f) > 0.6f, "20-150 Hz range keeps a kick fundamental");
        CHECK (rmsThrough (3000.0f, 20.0f, 150.0f) < 0.01f, "20-150 Hz range rejects snare/hat energy");
        CHECK (rmsThrough (60.0f, 1000.0f, 20000.0f) < 0.01f, "1 kHz low cut rejects kick energy");

        // Kick + hi-hat bleed on a kick mic: with the range narrowed to the
        // lows, hats no longer trigger and every kick still does.
        std::vector<float> d ((size_t) (sr * 4.0), 0.0f);
        for (int k = 0; k < 4; ++k) addDrum (d, sr, (int) (sr * (0.3 + k * 0.9)), 0.6f, Kick, 60u + (uint32_t) k);
        Rng hr (3);
        for (int k = 0; k < 8; ++k)
        {
            const int p = (int) (sr * (0.75 + k * 0.45));
            for (int i = 0; i < (int) (sr * 0.03) && p + i < (int) d.size(); ++i)
                d[(size_t) (p + i)] += (hr.next() * 2.0f - 1.0f) * 0.25f * (float) std::exp (-i / (sr * 0.006));
        }
        const int wide = (int) runChain (d, sr, DetectorSettings {}).size();
        const int lows = (int) runChain (d, sr, DetectorSettings {}, 20.0f, 150.0f).size();
        CHECK (wide > 4, "full range: hi-hat bleed triggers alongside the kick");
        CHECK (lows == 4, "20-150 Hz range: only the four kicks trigger");
    }

    // --- Sample rate independence: same material at 96 kHz.
    {
        const double sr2 = 96000.0;
        std::vector<float> d ((size_t) (sr2 * 4.0), 0.0f);
        for (int k = 0; k < 8; ++k) addDrum (d, sr2, (int) (sr2 * (0.3 + k * 0.4)), 0.5f, Kick, 70u + (uint32_t) k);
        CHECK ((int) runChain (d, sr2, DetectorSettings {}, 20.0f, 20000.0f, 256).size() == 8,
               "96 kHz: 8/8 kicks trigger once");
    }

    // --- Voice engine: an empty slot is silent; a loaded slot plays its
    // sample starting on the exact sample of the hit.
    VoiceEngine ve;
    ve.prepare (sr);
    std::vector<float> bus (4096, 0.0f);
    CHECK (ve.trigger (0.8f, 0) == 0, "no samples loaded: a hit starts no voices");
    ve.render (bus.data(), (int) bus.size());
    float peak = 0.0f;
    for (float v : bus) peak = std::max (peak, std::abs (v));
    CHECK (peak == 0.0f, "empty slots render silence (no hidden factory sounds)");

    std::vector<float> shot (128, 0.0f);
    shot[0] = 1.0f;
    ve.setUserSample (2, shot);
    std::fill (bus.begin(), bus.end(), 0.0f);
    CHECK (ve.trigger (1.0f, 37) == 1, "one loaded slot: a hit starts exactly one voice");
    ve.render (bus.data(), 64);                 // render across two host blocks
    ve.render (bus.data() + 64, 64);
    int firstNonZero = -1;
    for (int i = 0; i < 128 && firstNonZero < 0; ++i) if (bus[(size_t) i] != 0.0f) firstNonZero = i;
    CHECK (firstNonZero == 37, "replacement starts on the exact sample of the hit inside the block");
    CHECK (std::abs (bus[37] - 1.0f) < 1e-5f, "full-velocity hit plays the sample at unity gain");

    // Delay longer than one block carries into the next.
    ve.reset();
    std::fill (bus.begin(), bus.end(), 0.0f);
    ve.trigger (1.0f, 100);
    ve.render (bus.data(), 64);
    ve.render (bus.data() + 64, 64);
    CHECK (bus[100] == 1.0f && bus[99] == 0.0f, "trigger offset survives a block boundary");

    // Mute / solo / phase / default envelope plays the whole sample.
    VoiceEngine::LayerParams lp;
    lp.mute = true;
    ve.setLayer (2, lp);
    ve.reset();
    CHECK (ve.trigger (1.0f, 0) == 0, "muted slot does not play");
    lp.mute = false; lp.phaseInvert = true;
    ve.setLayer (2, lp);
    std::fill (bus.begin(), bus.end(), 0.0f);
    ve.trigger (1.0f, 0);
    ve.render (bus.data(), 16);
    CHECK (bus[0] == -1.0f, "phase invert flips the replacement");

    std::vector<float> longShot ((size_t) (sr * 2.0), 0.5f);
    VoiceEngine ve2;
    ve2.prepare (sr);
    ve2.setUserSample (0, longShot);
    std::vector<float> longBus ((size_t) (sr * 2.0), 0.0f);
    ve2.trigger (1.0f, 0);
    ve2.render (longBus.data(), (int) longBus.size());
    CHECK (std::abs (longBus[(size_t) (sr * 1.9)] - 0.5f) < 1e-4f,
           "default envelope plays a 2 s sample to its end, untouched");

    // --- End to end: detector hits drive the voice engine and the
    // replacement bus carries audio at every hit.
    {
        std::vector<float> d ((size_t) (sr * 4.0), 0.0f);
        std::vector<int> pos;
        for (int k = 0; k < 8; ++k)
        {
            pos.push_back ((int) (sr * (0.3 + k * 0.4)));
            addDrum (d, sr, pos.back(), 0.5f, Kick, 80u + (uint32_t) k);
        }
        RealtimeDetector det; det.prepare (sr); det.setSettings (DetectorSettings {});
        VoiceEngine v; v.prepare (sr);
        std::vector<float> click (2400, 0.0f);
        for (size_t i = 0; i < click.size(); ++i) click[i] = (float) std::exp (-(double) i / 300.0);
        v.setUserSample (0, click);
        std::vector<float> rep (d.size(), 0.0f);
        const int block = 512;
        for (int start = 0; start < (int) d.size(); start += block)
        {
            const int len = std::min (block, (int) d.size() - start);
            det.process (d.data() + start, len, [&] (const Hit& h) { v.trigger (mapDynamics01 (h.velocity01, 0.82f), h.offsetInBlock); });
            v.render (rep.data() + start, len);
        }
        int audible = 0;
        for (int p : pos)
        {
            float m = 0.0f;
            for (int i = p; i < p + (int) (sr * 0.01); ++i) m = std::max (m, std::abs (rep[(size_t) i]));
            if (m > 0.2f) ++audible;
        }
        CHECK (audible == 8, "end to end: every kick produces audible replacement within 10 ms");
    }

    // --- Dynamics mapping endpoints.
    CHECK (std::abs (mapDynamics01 (0.3f, 1.0f) - 0.3f) < 1e-6f, "dynamics 1.0 preserves velocity");
    CHECK (std::abs (mapDynamics01 (0.3f, 0.0f) - 100.0f / 127.0f) < 1e-6f, "dynamics 0.0 pins to pivot");

    std::printf (failures == 0 ? "ALL TESTS PASSED\n" : "%d FAILURES\n", failures);
    return failures == 0 ? 0 : 1;
}
