// Drives the real DrumshiftProcessor the way a host does: audio in,
// audio out. This is the check for "signal comes through but the sample does
// not trigger": a sample file is loaded onto a channel, a drum track is
// played through processBlock, and the output must contain the sample on
// every hit. Also covers session save/restore and the empty-slot case.
#include "Plugin/Processor/PluginProcessor.h"
#include <cmath>
#include <cstdio>

static int failures = 0;
#define CHECK(cond, msg) do { if (cond) std::printf ("ok: %s\n", msg); else { std::printf ("FAIL: %s\n", msg); ++failures; } } while (0)

static const double kRate = 48000.0;

// The engine under test, with the licence gate held open: these tests are
// about detection and playback, and must not need a licence server.
struct TestProcessor : DrumshiftProcessor
{
    bool licenseAllowsProcessing() const noexcept override { return true; }
};

// A close-mic drum hit: pitch-dropping body plus a short noise click.
static void addHit (std::vector<float>& x, int at, float amp, float f0, float f1, float decay, float noise)
{
    uint32_t seed = 12345u + (uint32_t) at;
    double phase = 0.0;
    for (int i = 0; i < (int) (kRate * 0.3) && at + i < (int) x.size(); ++i)
    {
        const float t = (float) i / (float) kRate;
        const float f = f1 + (f0 - f1) * std::exp (-t * 40.0f);
        phase += 2.0 * 3.14159265358979 * f / kRate;
        seed = seed * 1664525u + 1013904223u;
        const float n = ((float) (seed >> 8) / 8388608.0f - 1.0f) * noise * std::exp (-t * 60.0f);
        x[(size_t) (at + i)] += amp * ((float) std::sin (phase) * std::exp (-t * decay) + n) * std::min (1.0f, t * 2000.0f);
    }
}

static juce::File writeOneShot (const juce::String& name, float freq, float amp = 0.8f)
{
    auto file = juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile (name);
    file.deleteFile();
    const int n = (int) (kRate * 0.25);
    juce::AudioBuffer<float> buf (1, n);
    for (int i = 0; i < n; ++i)
        buf.setSample (0, i, amp * (float) std::sin (2.0 * 3.14159265358979 * freq * i / kRate) * std::exp (-(float) i / (float) kRate * 12.0f));
    juce::WavAudioFormat wav;
    auto stream = std::unique_ptr<juce::OutputStream> (file.createOutputStream());
    auto writer = wav.createWriterFor (stream, juce::AudioFormatWriterOptions().withSampleRate (kRate).withNumChannels (1).withBitsPerSample (24));
    if (writer != nullptr) writer->writeFromAudioSampleBuffer (buf, 0, n);
    writer.reset();
    return file;
}

// Plays `in` through the processor (stereo, given block size); returns the left output.
static std::vector<float> run (DrumshiftProcessor& p, const std::vector<float>& in, int block)
{
    std::vector<float> out (in.size(), 0.0f);
    juce::AudioBuffer<float> buf (2, block);
    juce::MidiBuffer midi;
    for (size_t pos = 0; pos + (size_t) block <= in.size(); pos += (size_t) block)
    {
        for (int ch = 0; ch < 2; ++ch) buf.copyFrom (ch, 0, in.data() + pos, block);
        midi.clear();
        p.processBlock (buf, midi);
        std::copy (buf.getReadPointer (0), buf.getReadPointer (0) + block, out.begin() + (long long) pos);
    }
    return out;
}

static float rms (const std::vector<float>& x, int from, int len)
{
    double s = 0.0;
    for (int i = from; i < from + len && i < (int) x.size(); ++i) s += (double) x[(size_t) i] * x[(size_t) i];
    return (float) std::sqrt (s / std::max (1, len));
}

// Energy of `x` at `freq` over a window (Goertzel-style correlation).
static float tone (const std::vector<float>& x, int from, int len, float freq)
{
    double re = 0.0, im = 0.0;
    for (int i = 0; i < len && from + i < (int) x.size(); ++i)
    {
        const double a = 2.0 * 3.14159265358979 * freq * i / kRate;
        re += x[(size_t) (from + i)] * std::cos (a); im += x[(size_t) (from + i)] * std::sin (a);
    }
    return (float) (2.0 * std::sqrt (re * re + im * im) / len);
}

int main()
{
    juce::ScopedJuceInitialiser_GUI gui;
    const auto sample = writeOneShot ("drumshift_test_oneshot.wav", 1000.0f);   // 1 kHz: easy to tell from the drums
    CHECK (sample.existsAsFile(), "test one-shot written");

    struct Drum { const char* name; float f0, f1, decay, noise, amp; };
    const Drum drums[] = { { "kick", 150.0f, 55.0f, 18.0f, 0.15f, 0.6f }, { "snare", 330.0f, 190.0f, 28.0f, 0.9f, 0.5f },
                           { "tom", 220.0f, 110.0f, 14.0f, 0.2f, 0.5f }, { "quiet kick (-30 dBFS)", 150.0f, 55.0f, 18.0f, 0.15f, 0.032f } };
    const int hits = 8, gap = (int) (kRate * 0.5), lead = (int) (kRate * 0.5);

    for (int block : { 64, 512, 2048 })
        for (const auto& d : drums)
        {
            TestProcessor p;
            p.setPlayConfigDetails (2, 2, kRate, block);
            p.prepareToPlay (kRate, block);
            std::vector<float> in ((size_t) (lead + hits * gap + block * 4), 0.0f);
            for (int h = 0; h < hits; ++h) addHit (in, lead + h * gap, d.amp, d.f0, d.f1, d.decay, d.noise);

            // Nothing loaded: default MIX is 100% replacement, so the output is silent
            // (and must not contain any hidden factory sound).
            auto silent = run (p, in, block);
            const bool emptyQuiet = rms (silent, 0, (int) silent.size()) < 1.0e-4f;
            const int detected = p.hitCount.load();

            const bool loaded = p.loadSlotFromFile (0, sample);
            p.hitCount.store (0);
            auto out = run (p, in, block);
            int heard = 0;
            for (int h = 0; h < hits; ++h)
                if (tone (out, lead + h * gap, (int) (kRate * 0.03), 1000.0f) > 0.05f) ++heard;

            char msg[200];
            std::snprintf (msg, sizeof msg, "%s @ block %d: slot loads from file", d.name, block);            CHECK (loaded, msg);
            std::snprintf (msg, sizeof msg, "%s @ block %d: %d/%d hits detected with no sample loaded", d.name, block, detected, hits); CHECK (detected == hits, msg);
            std::snprintf (msg, sizeof msg, "%s @ block %d: empty channels are silent", d.name, block);       CHECK (emptyQuiet, msg);
            std::snprintf (msg, sizeof msg, "%s @ block %d: sample heard on %d/%d hits", d.name, block, heard, hits); CHECK (heard == hits, msg);
        }

    // Session round trip: a fresh instance restored from saved state triggers the same sample.
    {
        TestProcessor a;
        a.setPlayConfigDetails (2, 2, kRate, 512); a.prepareToPlay (kRate, 512);
        a.loadSlotFromFile (2, sample);
        juce::MemoryBlock state; a.getStateInformation (state);

        TestProcessor b;
        b.setPlayConfigDetails (2, 2, kRate, 512);
        b.setStateInformation (state.getData(), (int) state.getSize());   // hosts often restore before prepare
        b.prepareToPlay (kRate, 512);
        CHECK (b.getSlotName (2).isNotEmpty() && b.getSlotPath (2) == sample.getFullPathName(), "restored session remembers the sample on channel 3");
        std::vector<float> in ((size_t) (kRate * 2), 0.0f);
        addHit (in, (int) (kRate * 0.5), 0.6f, 150.0f, 55.0f, 18.0f, 0.15f);
        auto out = run (b, in, 512);
        CHECK (tone (out, (int) (kRate * 0.5), (int) (kRate * 0.03), 1000.0f) > 0.05f, "restored session triggers the sample without reopening the editor");

        // MIX 0% = original only; threshold above the hit = no trigger.
        b.apvts.getParameter ("mix.replace")->setValueNotifyingHost (0.0f);
        auto dry = run (b, in, 512);
        CHECK (tone (dry, (int) (kRate * 0.5), (int) (kRate * 0.03), 1000.0f) < 0.01f && rms (dry, (int) (kRate * 0.5), 4800) > 0.05f, "MIX 0% passes the original drum only");
        b.apvts.getParameter ("mix.replace")->setValueNotifyingHost (1.0f);
        b.apvts.getParameter ("detect.thresholdDb")->setValueNotifyingHost (1.0f);   // 0 dBFS
        auto gated = run (b, in, 512);
        CHECK (tone (gated, (int) (kRate * 0.5), (int) (kRate * 0.03), 1000.0f) < 0.01f, "a hit below THRESHOLD does not trigger");
    }

    // A missing file must not crash or load.
    {
        TestProcessor p; p.setPlayConfigDetails (2, 2, kRate, 512); p.prepareToPlay (kRate, 512);
        CHECK (! p.loadSlotFromFile (0, juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("drumshift_missing.wav")), "a missing file is refused");
        auto junk = juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("drumshift_junk.wav");
        junk.replaceWithText ("RIFF this is not audio");
        CHECK (! p.loadSlotFromFile (0, junk), "a corrupt file is refused");
        junk.deleteFile();
    }

    // Velocity layers: three samples on one channel, loaded out of order.
    {
        auto soft = writeOneShot ("drumshift_vel_c.wav", 500.0f, 0.2f);
        auto mid  = writeOneShot ("drumshift_vel_a.wav", 1000.0f, 0.5f);
        auto loud = writeOneShot ("drumshift_vel_b.wav", 2000.0f, 0.9f);
        TestProcessor p; p.setPlayConfigDetails (2, 2, kRate, 512); p.prepareToPlay (kRate, 512);
        CHECK (p.loadSlotFromFiles (0, { loud, soft, mid }) == 3, "three velocity layers load onto one channel");
        const auto names = p.getSlotZoneNames (0);
        CHECK (names.size() == 3 && names[0] == "drumshift_vel_c" && names[2] == "drumshift_vel_b", "velocity layers are ordered soft to loud by level");

        const int at = (int) (kRate * 0.5), win = (int) (kRate * 0.03);
        // Velocity is relative to the loudest recent hit, so the soft hit has
        // to follow a loud one: on its own it would be the loudest so far.
        const int softAt = (int) (kRate * 1.5);
        std::vector<float> quiet ((size_t) (kRate * 2.2), 0.0f), hard ((size_t) (kRate * 1.2), 0.0f);
        addHit (quiet, at,     0.9f, 150.0f, 55.0f, 18.0f, 0.15f);
        addHit (quiet, softAt, 0.1f, 150.0f, 55.0f, 18.0f, 0.15f);
        addHit (hard,  at, 0.95f, 150.0f, 55.0f, 18.0f, 0.15f);
        p.apvts.getParameter ("mix.replace")->setValueNotifyingHost (1.0f);
        auto q = run (p, quiet, 512);
        const float q500 = tone (q, softAt, win, 500.0f), q2k = tone (q, softAt, win, 2000.0f);
        std::printf ("   soft hit: 500 Hz %.4f, 2 kHz %.4f\n", q500, q2k);
        CHECK (q500 > 0.002f && q500 > q2k * 4.0f, "a soft hit plays the soft layer");
        TestProcessor p2; p2.setPlayConfigDetails (2, 2, kRate, 512); p2.prepareToPlay (kRate, 512);
        p2.loadSlotFromFiles (0, { loud, soft, mid });
        auto h = run (p2, hard, 512);
        const float h500 = tone (h, at, win, 500.0f), h2k = tone (h, at, win, 2000.0f);
        CHECK (h2k > 0.02f && h2k > h500 * 4.0f, "a hard hit plays the loud layer");

        // Saved with the session, restored in order.
        juce::MemoryBlock state; p.getStateInformation (state);
        TestProcessor r; r.setPlayConfigDetails (2, 2, kRate, 512); r.prepareToPlay (kRate, 512);
        r.setStateInformation (state.getData(), (int) state.getSize());
        CHECK (r.getSlotZoneNames (0) == names, "velocity layers are restored with the session");

        CHECK (p.removeSlotZone (0, 0) && p.getSlotZoneNames (0).size() == 2, "a velocity layer can be removed");
        CHECK (p.addSlotFile (0, soft) && p.getSlotZoneNames (0).size() == 3 && p.getSlotZoneNames (0)[0] == "drumshift_vel_c", "a velocity layer can be added back");
        soft.deleteFile(); mid.deleteFile(); loud.deleteFile();
    }

   #if DRUMSHIFT_LICENSING
    // A genuine licence for another Amanorsac app must not open this one.
    {
        using namespace amanorsacstudio::licensecrypto;
        auto proof = [] (const char* app)
        {
            auto* o = new juce::DynamicObject();
            o->setProperty ("deviceKey", "this-device"); o->setProperty ("licenseKey", "KEY-1");
            if (app != nullptr) o->setProperty ("app", app);
            return juce::var (o);
        };
        CHECK (matchProof (proof ("drumshift"), "this-device", "KEY-1") == ProofMatch::ok, "licence: a DRUMSHIFT key is accepted");
        CHECK (matchProof (proof ("nebulatide"), "this-device", "KEY-1") == ProofMatch::notForThisApp, "licence: another app's key is refused");
        CHECK (matchProof (proof (nullptr), "this-device", "KEY-1") == ProofMatch::notForThisApp, "licence: a proof that names no app is refused");
        CHECK (matchProof (proof ("drumshift"), "other-device", "KEY-1") == ProofMatch::notForThisDeviceOrKey, "licence: another computer's proof is refused");
        CHECK (matchProof (proof ("drumshift"), "this-device", "KEY-2") == ProofMatch::notForThisDeviceOrKey, "licence: a proof for another key is refused");
        CHECK (matchProof (juce::var(), "this-device", "KEY-1") == ProofMatch::notForThisDeviceOrKey, "licence: an unverified proof is refused");
    }

    // The licence gate: an unlicensed plug-in passes its input through and
    // triggers nothing. (Skipped on a machine that holds a real licence.)
    {
        DrumshiftProcessor p; p.setPlayConfigDetails (2, 2, kRate, 512); p.prepareToPlay (kRate, 512);
        if (! p.isLicensed())
        {
            p.loadSlotFromFile (0, sample);
            std::vector<float> in ((size_t) (kRate * 1.2), 0.0f);
            addHit (in, (int) (kRate * 0.5), 0.6f, 150.0f, 55.0f, 18.0f, 0.15f);
            auto out = run (p, in, 512);
            bool identical = true;
            for (size_t i = 0; i + 512 < in.size(); ++i) identical = identical && out[i] == in[i];
            CHECK (identical, "unlicensed: input passes through untouched");
            CHECK (p.hitCount.load() == 0, "unlicensed: nothing triggers");
        }
    }
   #endif

    sample.deleteFile();
    std::printf (failures == 0 ? "ALL PROCESSOR TESTS PASSED\n" : "%d PROCESSOR TEST(S) FAILED\n", failures);
    return failures == 0 ? 0 : 1;
}
