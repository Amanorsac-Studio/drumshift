#include "PluginProcessor.h"
#include "../../Plugin/Editor/PluginEditor.h"

using namespace juce;

// Stable parameter IDs — Appendix B of the build specification. Immutable
// after first public release.
AudioProcessorValueTreeState::ParameterLayout DrumshiftProcessor::createLayout()
{
    AudioProcessorValueTreeState::ParameterLayout layout;
    auto pct = [] (float v) { return String (roundToInt (v * 100.0f)) + "%"; };

    layout.add (std::make_unique<AudioParameterBool> (ParameterID { "global.bypass", 1 }, "Bypass", false));
    layout.add (std::make_unique<AudioParameterChoice> (ParameterID { "detect.profile", 1 }, "Source Profile",
        StringArray { "Kick", "Snare", "Tom", "Floor Tom", "Percussion", "Custom" }, 1));
    // Threshold: an absolute level gate in dBFS, drawn as the line on the
    // editor's scope. Sensitivity: how readily a new hit is accepted on top
    // of what is still ringing (flams, rolls, ghost notes). Retrigger: hard
    // minimum time between triggers. See RealtimeDetector.h.
    auto hzText = [] (float v, int)
    {
        return v >= 1000.0f ? String (v / 1000.0f, v >= 10000.0f ? 1 : 2) + " kHz"
                            : String (roundToInt (v)) + " Hz";
    };
    NormalisableRange<float> hzRange (drumshift::DetectionFilter::kMinHz, drumshift::DetectionFilter::kMaxHz);
    hzRange.setSkewForCentre (632.0f);
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.thresholdDb", 1 }, "Threshold",
        NormalisableRange<float> (-60.0f, 0.0f), -36.0f,
        AudioParameterFloatAttributes().withStringFromValueFunction (
            [] (float v, int) { return String (v, 1) + " dB"; })));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.sensitivity", 1 }, "Sensitivity",
        NormalisableRange<float> (0.0f, 1.0f), 0.5f,
        AudioParameterFloatAttributes().withStringFromValueFunction ([pct] (float v, int) { return pct (v); })));
    layout.add (std::make_unique<AudioParameterChoice> (ParameterID { "detect.mode", 1 }, "Mode",
        StringArray { "Studio", "Live" }, 1));
    // Detection range: what the detector listens to. Fully open = bypass.
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.lowCut", 1 },
        "Detect Low Cut", hzRange, drumshift::DetectionFilter::kMinHz,
        AudioParameterFloatAttributes().withStringFromValueFunction (hzText)));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.highCut", 1 },
        "Detect High Cut", hzRange, drumshift::DetectionFilter::kMaxHz,
        AudioParameterFloatAttributes().withStringFromValueFunction (hzText)));
    layout.add (std::make_unique<AudioParameterChoice> (ParameterID { "align.mode", 1 }, "Alignment",
        StringArray { "Transient", "Phase", "Manual" }, 2));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "align.offset", 1 }, "Offset",
        NormalisableRange<float> (-10.0f, 10.0f), 0.0f,
        AudioParameterFloatAttributes().withStringFromValueFunction (
            [] (float v, int) { return String (v, 2) + " ms"; })));
    layout.add (std::make_unique<AudioParameterBool> (ParameterID { "align.polarity", 1 }, "Polarity", false));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "dynamics.amount", 1 }, "Dynamics",
        NormalisableRange<float> (0.0f, 1.0f), 0.82f,
        AudioParameterFloatAttributes().withStringFromValueFunction ([pct] (float v, int) { return pct (v); })));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "mix.replace", 1 }, "Replace",
        NormalisableRange<float> (0.0f, 1.0f), 1.0f,
        AudioParameterFloatAttributes().withStringFromValueFunction ([pct] (float v, int) { return pct (v); })));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "output.gain", 1 }, "Output",
        NormalisableRange<float> (-24.0f, 12.0f), 0.0f,
        AudioParameterFloatAttributes().withStringFromValueFunction (
            [] (float v, int) { return String (v, 1) + " dB"; })));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "input.gain", 1 }, "Input",
        NormalisableRange<float> (-12.0f, 12.0f), 0.0f,
        AudioParameterFloatAttributes().withStringFromValueFunction (
            [] (float v, int) { return (v >= 0.0f ? String ("+") : String()) + String (v, 1) + " dB"; })));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.retrigger", 1 }, "Retrigger",
        NormalisableRange<float> (0.0f, 250.0f), 35.0f,
        AudioParameterFloatAttributes().withStringFromValueFunction (
            [] (float v, int) { return String (roundToInt (v)) + " ms"; })));

    for (int l = 1; l <= drumshift::VoiceEngine::kLayers; ++l)
    {
        const String base = "layer" + String (l);
        const String disp = "Layer " + String (l);
        layout.add (std::make_unique<AudioParameterBool> (ParameterID { base + ".enabled", 1 }, disp + " Enable", true));
        layout.add (std::make_unique<AudioParameterFloat> (ParameterID { base + ".gain", 1 }, disp + " Gain",
            NormalisableRange<float> (-60.0f, 12.0f), 0.0f,
            AudioParameterFloatAttributes().withStringFromValueFunction (
                [] (float v, int) { return v <= -59.5f ? String ("-inf") : String (v, 1) + " dB"; })));
        layout.add (std::make_unique<AudioParameterBool> (ParameterID { base + ".solo", 1 }, disp + " Solo", false));
        layout.add (std::make_unique<AudioParameterBool> (ParameterID { base + ".mute", 1 }, disp + " Mute", false));
        layout.add (std::make_unique<AudioParameterFloat> (ParameterID { base + ".tune", 1 }, disp + " Tune",
            NormalisableRange<float> (-12.0f, 12.0f), 0.0f,
            AudioParameterFloatAttributes().withStringFromValueFunction (
                [] (float v, int) { return (v > 0.0f ? String ("+") : String()) + String (roundToInt (v)) + " st"; })));
        layout.add (std::make_unique<AudioParameterBool> (ParameterID { base + ".phase", 1 }, disp + " Phase", false));
        layout.add (std::make_unique<AudioParameterFloat> (ParameterID { base + ".attack", 1 }, disp + " Attack",
            NormalisableRange<float> (0.0f, 150.0f), 0.0f,
            AudioParameterFloatAttributes().withStringFromValueFunction (
                [] (float v, int) { return String (roundToInt (v)) + " ms"; })));
        layout.add (std::make_unique<AudioParameterFloat> (ParameterID { base + ".sustain", 1 }, disp + " Sustain",
            NormalisableRange<float> (0.0f, 1500.0f), 1500.0f,
            AudioParameterFloatAttributes().withStringFromValueFunction (
                [] (float v, int) { return v >= 1499.5f ? String ("Full") : String (roundToInt (v)) + " ms"; })));
        layout.add (std::make_unique<AudioParameterFloat> (ParameterID { base + ".release", 1 }, disp + " Release",
            NormalisableRange<float> (10.0f, 2000.0f), 450.0f,
            AudioParameterFloatAttributes().withStringFromValueFunction (
                [] (float v, int) { return String (roundToInt (v)) + " ms"; })));
        layout.add (std::make_unique<AudioParameterFloat> (ParameterID { base + ".dynamics", 1 }, disp + " Dynamics",
            NormalisableRange<float> (0.0f, 1.0f), 1.0f,
            AudioParameterFloatAttributes().withStringFromValueFunction ([pct] (float v, int) { return pct (v); })));
        layout.add (std::make_unique<AudioParameterFloat> (ParameterID { base + ".velocity", 1 }, disp + " Velocity",
            NormalisableRange<float> (-1.0f, 1.0f), 0.0f));
    }
    return layout;
}

DrumshiftProcessor::DrumshiftProcessor()
    : AudioProcessor (BusesProperties()
          .withInput ("Input", AudioChannelSet::stereo(), true)
          .withOutput ("Output", AudioChannelSet::stereo(), true)),
      apvts (*this, nullptr, "DRUMSHIFT", createLayout())
{
}

void DrumshiftProcessor::prepareToPlay (double sampleRate, int samplesPerBlock)
{
    detector.prepare (sampleRate);
    detectFilter.prepare (sampleRate);
    voices.prepare (sampleRate);           // not processing here: allocation OK
    // Hosts may vary block size after prepareToPlay. Reserve the full supported
    // contract ceiling off the audio thread so processBlock never allocates or
    // silently stops processing a larger block.
    constexpr int maxSupportedBlock = 8192;
    const int reservedBlock = jmax (samplesPerBlock, maxSupportedBlock);
    monoScratch.setSize (1, reservedBlock);
    replacementBus.setSize (1, reservedBlock);
    pendingNoteOffSamples = -1;
    currentSampleRate.store (sampleRate, std::memory_order_relaxed);
    setLatencySamples (0);                 // Live-style causal triggering

    // Slot buffers are stored at the engine rate. If the rate changed (or the
    // session state arrived before the first prepare), rebuild them from
    // their files so they play at the right pitch.
    if (std::abs (slotsPreparedRate - sampleRate) > 0.5)
        restoreSlotsFromState();
}

void DrumshiftProcessor::releaseResources()
{
    voices.reset();
    detector.reset();
}

bool DrumshiftProcessor::isBusesLayoutSupported (const BusesLayout& layouts) const
{
    const auto& in = layouts.getMainInputChannelSet();
    const auto& out = layouts.getMainOutputChannelSet();
    if (in != out) return false;
    return in == AudioChannelSet::mono() || in == AudioChannelSet::stereo();
}

bool DrumshiftProcessor::isLicensed() const noexcept
{
   #if DRUMSHIFT_LICENSING
    return license->isLicensed();
   #else
    return true;
   #endif
}

int DrumshiftProcessor::midiNoteForProfile() const noexcept
{
    switch ((int) apvts.getRawParameterValue ("detect.profile")->load())
    {
        case 0: return 36; case 1: return 38; case 2: return 48;
        case 3: return 41; case 4: return 60; default: return 38;
    }
}

void DrumshiftProcessor::processBlock (AudioBuffer<float>& buffer, MidiBuffer& midi)
{
    ScopedNoDenormals noDenormals;
    processingDepth.fetch_add (1, std::memory_order_acq_rel);
    struct DepthGuard
    {
        std::atomic<int>& depth;
        ~DepthGuard() { depth.fetch_sub (1, std::memory_order_release); }
    } depthGuard { processingDepth };
    const int numSamples = buffer.getNumSamples();
    const int numCh = jmin (buffer.getNumChannels(), getTotalNumOutputChannels());
    midi.clear();

    if (apvts.getRawParameterValue ("global.bypass")->load() > 0.5f)
        return;

    // Unlicensed: the input passes through untouched and nothing triggers.
    if (! licenseAllowsProcessing())
    {
        samplesProcessed.fetch_add (numSamples, std::memory_order_release);
        return;
    }

    // Settings snapshot (atomic parameter reads; no locks).
    drumshift::DetectorSettings ds;
    ds.thresholdDb = apvts.getRawParameterValue ("detect.thresholdDb")->load();
    ds.sensitivity = apvts.getRawParameterValue ("detect.sensitivity")->load();
    ds.retriggerMs = apvts.getRawParameterValue ("detect.retrigger")->load();
    detector.setSettings (ds);

    for (int l = 0; l < drumshift::VoiceEngine::kLayers; ++l)
    {
        const String base = "layer" + String (l + 1);
        drumshift::VoiceEngine::LayerParams lp;
        lp.enabled = apvts.getRawParameterValue (base + ".enabled")->load() > 0.5f;
        lp.mute    = apvts.getRawParameterValue (base + ".mute")->load() > 0.5f;
        lp.solo    = apvts.getRawParameterValue (base + ".solo")->load() > 0.5f;
        const float gDb = apvts.getRawParameterValue (base + ".gain")->load();
        lp.gainLin = gDb <= -59.5f ? 0.0f : Decibels::decibelsToGain (gDb);
        lp.tuneSemitones  = apvts.getRawParameterValue (base + ".tune")->load();
        lp.phaseInvert    = apvts.getRawParameterValue (base + ".phase")->load() > 0.5f;
        lp.attackMs       = apvts.getRawParameterValue (base + ".attack")->load();
        lp.sustainMs      = apvts.getRawParameterValue (base + ".sustain")->load();
        lp.releaseMs      = apvts.getRawParameterValue (base + ".release")->load();
        lp.dynamicsAmount = apvts.getRawParameterValue (base + ".dynamics")->load();
        lp.velocityCurve  = apvts.getRawParameterValue (base + ".velocity")->load();
        voices.setLayer (l, lp);
    }

    const float dynamics = apvts.getRawParameterValue ("dynamics.amount")->load();
    const float replace  = apvts.getRawParameterValue ("mix.replace")->load();
    const float outGain  = Decibels::decibelsToGain (apvts.getRawParameterValue ("output.gain")->load());
    const float inGain   = Decibels::decibelsToGain (apvts.getRawParameterValue ("input.gain")->load());
    const float polarity = apvts.getRawParameterValue ("align.polarity")->load() > 0.5f ? -1.0f : 1.0f;
    const int   note     = midiNoteForProfile();

    // Mono detection tap.
    if (monoScratch.getNumSamples() < numSamples)
    {
        // The published contract supports blocks through 8192. For a larger
        // invalid block, preserve dry audio and avoid touching fixed buffers.
        samplesProcessed.fetch_add (numSamples, std::memory_order_release);
        return;
    }
    auto* mono = monoScratch.getWritePointer (0);
    for (int i = 0; i < numSamples; ++i)
    {
        float acc = 0.0f;
        for (int ch = 0; ch < numCh; ++ch) acc += buffer.getReadPointer (ch)[i];
        mono[i] = (acc / (float) jmax (1, numCh)) * inGain;
    }

    // Detection range affects only the detector tap; the audio you hear is
    // never filtered. Fully open is a true bypass.
    detectFilter.process (mono, numSamples,
        apvts.getRawParameterValue ("detect.lowCut")->load(),
        apvts.getRawParameterValue ("detect.highCut")->load());

    // Live peak feed for the editor scope (one min/max pair per bucket). Taken
    // after input gain and the detection range, so the scope shows exactly
    // the signal the threshold line is compared against.
    const int64_t streamBase = samplesProcessed.load (std::memory_order_relaxed);
    for (int i = 0; i < numSamples; ++i)
    {
        const float v = mono[i];
        if (v < bucketMin) bucketMin = v;
        if (v > bucketMax) bucketMax = v;
        bucketSumSq += v * v;
        if (++bucketPhase >= kPeakBucket)
        {
            const int64_t w = peakWriteIdx.load (std::memory_order_relaxed);
            const size_t base = (size_t) ((w % kPeakRing) * 3);
            peakRing[base]     = bucketMin;
            peakRing[base + 1] = bucketMax;
            peakRing[base + 2] = std::sqrt (bucketSumSq / (float) kPeakBucket);
            peakWriteIdx.store (w + 1, std::memory_order_release);
            bucketMin = bucketMax = bucketSumSq = 0.0f;
            bucketPhase = 0;
        }
    }

    // Detect and trigger. The detector applies threshold, sensitivity and
    // retrigger itself; every hit it emits is played.
    detector.process (mono, numSamples, [this, &midi, dynamics, note, streamBase] (const drumshift::Hit& hit)
    {
        const float mapped = drumshift::mapDynamics01 (hit.velocity01, dynamics);
        voices.trigger (mapped, hit.offsetInBlock);
        const int vel = jlimit (1, 127, roundToInt (mapped * 127.0f));
        midi.addEvent (MidiMessage::noteOn (10, note, (uint8) vel), hit.offsetInBlock);
        pendingNote = note;
        pendingNoteOffSamples = (int) (getSampleRate() * 0.08); // 80 ms default length
        lastHitVelocity.store (mapped, std::memory_order_relaxed);
        hitCount.fetch_add (1, std::memory_order_relaxed);

        const int64_t w = hitWriteIdx.load (std::memory_order_relaxed);
        hitRing[(size_t) (w % kHitRing)] = { streamBase + hit.offsetInBlock,
                                             mapped, hit.confidence,
                                             (uint8_t) (hit.isGhost ? 1 : 0) };
        hitWriteIdx.store (w + 1, std::memory_order_release);
    });
    samplesProcessed.store (streamBase + numSamples, std::memory_order_release);

    // Scheduled note-off.
    if (pendingNoteOffSamples >= 0)
    {
        if (pendingNoteOffSamples < numSamples)
        {
            midi.addEvent (MidiMessage::noteOff (10, pendingNote), jmax (0, pendingNoteOffSamples));
            pendingNoteOffSamples = -1;
        }
        else pendingNoteOffSamples -= numSamples;
    }

    // Replacement bus.
    replacementBus.clear();
    auto* rep = replacementBus.getWritePointer (0);
    voices.render (rep, numSamples);

    // Blend: dry * (1-replace) + replacement * replace, output trim, then a
    // continuous soft knee above -1 dBFS (transparent below it).
    const float dryG = 1.0f - replace;
    float blockPeak = 0.0f;
    for (int ch = 0; ch < numCh; ++ch)
    {
        auto* d = buffer.getWritePointer (ch);
        for (int i = 0; i < numSamples; ++i)
        {
            float v = (d[i] * dryG + rep[i] * replace * polarity) * outGain;
            const float av = std::abs (v);
            if (av > 0.89f)
                v = std::copysign (0.89f + 0.11f * std::tanh ((av - 0.89f) / 0.11f), v);
            if (av > blockPeak) blockPeak = jmin (1.0f, av);
            d[i] = v;
        }
    }
    if (blockPeak > outputPeak.load (std::memory_order_relaxed))
        outputPeak.store (blockPeak, std::memory_order_relaxed);

    // Sample-browser preview plays through at fixed gain, independent of the
    // replace mix, so auditioning works even at REPLACE 0%.
    int64_t pPos = previewPos.load (std::memory_order_acquire);
    if (pPos >= 0 && ! previewBuf.empty())
    {
        const int n = (int) jmin ((int64_t) numSamples, (int64_t) previewBuf.size() - pPos);
        for (int ch = 0; ch < numCh; ++ch)
        {
            auto* d = buffer.getWritePointer (ch);
            for (int i = 0; i < n; ++i)
                d[i] += previewBuf[(size_t) (pPos + i)] * 0.7f;
        }
        pPos += n;
        previewPos.store (pPos >= (int64_t) previewBuf.size() ? -1 : pPos,
                          std::memory_order_release);
    }
}

void DrumshiftProcessor::getStateInformation (MemoryBlock& destData)
{
    if (auto xml = apvts.copyState().createXml())
        copyXmlToBinary (*xml, destData);
}

void DrumshiftProcessor::setStateInformation (const void* data, int sizeInBytes)
{
    if (auto xml = getXmlFromBinary (data, sizeInBytes))
        if (xml->hasTagName (apvts.state.getType()))
        {
            apvts.replaceState (ValueTree::fromXml (*xml));
            restoreSlotsFromState();
        }
}

bool DrumshiftProcessor::installUserZones (int layer, std::vector<std::vector<float>> zones)
{
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers || zones.empty())
        return false;

    // Swap the buffers only while the audio callback is provably outside
    // processBlock. A stopped transport or an unprepared plugin drains
    // immediately; a running one drains within a block.
    suspendProcessing (true);
    for (int waited = 0; waited < 400 && processingDepth.load (std::memory_order_acquire) > 0; ++waited)
        Thread::sleep (1);
    const bool drained = processingDepth.load (std::memory_order_acquire) == 0;
    if (drained)
        voices.setUserZones (layer, std::move (zones));
    suspendProcessing (false);
    return drained;
}

// Decode any supported audio file to mono at targetRate. Sums channels,
// trims digital silence before the first transient (so the replacement
// lands on the hit), and band-limits when resampling.
bool DrumshiftProcessor::decodeFileMono (const File& file, double targetRate, std::vector<float>& out)
{
    AudioFormatManager formats;
    formats.registerBasicFormats();
    std::unique_ptr<AudioFormatReader> reader (formats.createReaderFor (file));
    if (reader == nullptr || reader->lengthInSamples <= 0 || reader->sampleRate < 4000.0
        || reader->lengthInSamples > (int64) (reader->sampleRate * 30.0)
        || reader->numChannels < 1 || reader->numChannels > 8 || targetRate < 4000.0)
        return false;

    AudioBuffer<float> source ((int) reader->numChannels, (int) reader->lengthInSamples);
    if (! reader->read (&source, 0, source.getNumSamples(), 0, true, true)) return false;

    const int n = source.getNumSamples();
    std::vector<float> mono ((size_t) n + 16, 0.0f);
    float peak = 0.0f;
    for (int i = 0; i < n; ++i)
    {
        float v = 0.0f;
        for (int ch = 0; ch < source.getNumChannels(); ++ch) v += source.getSample (ch, i);
        v /= (float) source.getNumChannels();
        mono[(size_t) i] = v;
        peak = jmax (peak, std::abs (v));
    }
    if (peak < 1.0e-6f) return false;      // silent file

    // Leading silence would delay every replacement hit; skip up to the
    // first sample above -60 dB relative to the file's peak.
    int start = 0;
    const float gate = peak * 0.001f;
    while (start < n - 1 && std::abs (mono[(size_t) start]) < gate) ++start;
    start = jmax (0, start - 1);

    const int usable = n - start;
    const int outputCount = jmax (2, roundToInt ((double) usable * targetRate / reader->sampleRate));
    out.assign ((size_t) outputCount, 0.0f);
    if (std::abs (reader->sampleRate - targetRate) < 0.5)
    {
        std::copy_n (mono.begin() + start, jmin (usable, outputCount), out.begin());
    }
    else
    {
        LagrangeInterpolator interpolator;
        interpolator.process (reader->sampleRate / targetRate, mono.data() + start, out.data(), outputCount);
    }
    return true;
}

bool DrumshiftProcessor::loadSlotFromFile (int layer, const File& file)
{
    return loadSlotFromFiles (layer, Array<File> { file }) == 1;
}

int DrumshiftProcessor::loadSlotFromFiles (int layer, const Array<File>& files)
{
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers) return 0;

    struct Decoded { File file; std::vector<float> samples; float peakDb = -120.0f; };
    std::vector<Decoded> decoded;
    const double rate = currentSampleRate.load (std::memory_order_relaxed);
    for (const auto& f : files)
    {
        if ((int) decoded.size() >= drumshift::VoiceEngine::kMaxZones) break;
        if (! f.existsAsFile()) continue;
        bool duplicate = false;
        for (const auto& d : decoded) duplicate = duplicate || d.file == f;
        if (duplicate) continue;
        Decoded d { f, {}, -120.0f };
        if (! decodeFileMono (f, rate, d.samples)) continue;
        float peak = 0.0f;
        for (float v : d.samples) peak = jmax (peak, std::abs (v));
        d.peakDb = Decibels::gainToDecibels (peak, -120.0f);
        decoded.push_back (std::move (d));
    }
    if (decoded.empty()) return 0;

    // Soft to loud. Real multi-velocity sets get quieter as the hit gets
    // softer, so measured level orders them. A set that was normalised (all
    // peaks within 1 dB) carries no level information, so its file names
    // decide (v1, v2, v3 ...).
    float lo = decoded.front().peakDb, hi = lo;
    for (const auto& d : decoded) { lo = jmin (lo, d.peakDb); hi = jmax (hi, d.peakDb); }
    const bool byLevel = hi - lo > 1.0f;
    std::stable_sort (decoded.begin(), decoded.end(), [byLevel] (const Decoded& a, const Decoded& b)
    {
        if (byLevel) return a.peakDb < b.peakDb;
        return a.file.getFileName().compareNatural (b.file.getFileName()) < 0;
    });

    std::vector<std::vector<float>> zones;
    StringArray names, paths;
    for (auto& d : decoded)
    {
        zones.push_back (std::move (d.samples));
        names.add (d.file.getFileNameWithoutExtension());
        paths.add (d.file.getFullPathName());
    }
    if (! installUserZones (layer, std::move (zones))) return 0;

    const String key = "slot" + String (layer + 1);
    const String display = names.size() == 1 ? names[0] : names[names.size() - 1];
    const ScopedLock sl (slotLock);
    slots[(size_t) layer] = { display, paths[paths.size() - 1], names, paths };
    apvts.state.setProperty (key + "Path", paths[paths.size() - 1], nullptr);
    apvts.state.setProperty (key + "Name", display, nullptr);
    if (paths.size() > 1) apvts.state.setProperty (key + "Zones", paths.joinIntoString ("\n"), nullptr);
    else                  apvts.state.removeProperty (key + "Zones", nullptr);
    return paths.size();
}

bool DrumshiftProcessor::addSlotFile (int layer, const File& file)
{
    auto paths = getSlotZonePaths (layer);
    if (paths.isEmpty()) return loadSlotFromFile (layer, file);
    if (paths.contains (file.getFullPathName())) return true;
    if (paths.size() >= drumshift::VoiceEngine::kMaxZones) return false;
    Array<File> files;
    for (const auto& p : paths) files.add (File (p));
    files.add (file);
    return loadSlotFromFiles (layer, files) == files.size();
}

bool DrumshiftProcessor::removeSlotZone (int layer, int zone)
{
    auto paths = getSlotZonePaths (layer);
    if (zone < 0 || zone >= paths.size()) return false;
    paths.remove (zone);
    if (paths.isEmpty()) { clearSlot (layer); return true; }
    Array<File> files;
    for (const auto& p : paths) files.add (File (p));
    return loadSlotFromFiles (layer, files) == files.size();
}

StringArray DrumshiftProcessor::getSlotZoneNames (int layer) const
{
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers) return {};
    const ScopedLock sl (slotLock);
    return slots[(size_t) layer].zoneNames;
}

StringArray DrumshiftProcessor::getSlotZonePaths (int layer) const
{
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers) return {};
    const ScopedLock sl (slotLock);
    return slots[(size_t) layer].zonePaths;
}

bool DrumshiftProcessor::loadSlotFromMemory (int layer, const String& name, std::vector<float> samples)
{
    if (samples.empty()) return false;
    std::vector<std::vector<float>> one;
    one.push_back (std::move (samples));
    if (! installUserZones (layer, std::move (one))) return false;
    const String key = "slot" + String (layer + 1);
    const String display = name.isNotEmpty() ? name : String ("Sample");
    const ScopedLock sl (slotLock);
    slots[(size_t) layer] = { display, {}, StringArray { display }, {} };
    apvts.state.removeProperty (key + "Path", nullptr);
    apvts.state.removeProperty (key + "Name", nullptr);
    apvts.state.removeProperty (key + "Zones", nullptr);
    return true;
}

void DrumshiftProcessor::clearSlot (int layer)
{
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers) return;
    suspendProcessing (true);
    for (int waited = 0; waited < 400 && processingDepth.load (std::memory_order_acquire) > 0; ++waited)
        Thread::sleep (1);
    const bool drained = processingDepth.load (std::memory_order_acquire) == 0;
    if (drained) voices.clearUserSample (layer);
    suspendProcessing (false);
    if (! drained) return;

    const ScopedLock sl (slotLock);
    slots[(size_t) layer] = {};
    apvts.state.removeProperty ("slot" + String (layer + 1) + "Path", nullptr);
    apvts.state.removeProperty ("slot" + String (layer + 1) + "Name", nullptr);
    apvts.state.removeProperty ("slot" + String (layer + 1) + "Zones", nullptr);
}

String DrumshiftProcessor::getSlotName (int layer) const
{
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers) return {};
    const ScopedLock sl (slotLock);
    return slots[(size_t) layer].name;
}

String DrumshiftProcessor::getSlotPath (int layer) const
{
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers) return {};
    const ScopedLock sl (slotLock);
    return slots[(size_t) layer].path;
}

// Bring the slots in line with the session/preset state: file-backed slots
// are (re)loaded at the current engine rate, slots the state does not name
// are emptied. Slots filled from memory (no file path) are left alone unless
// the state names a file for them.
void DrumshiftProcessor::restoreSlotsFromState()
{
    const double rate = currentSampleRate.load (std::memory_order_relaxed);
    for (int l = 0; l < drumshift::VoiceEngine::kLayers; ++l)
    {
        const String key = "slot" + String (l + 1);
        const String path = apvts.state.getProperty (key + "Path", "").toString();
        const String name = apvts.state.getProperty (key + "Name", "").toString();
        // Copy before loading: loading rewrites these properties.
        StringArray wanted;
        wanted.addLines (apvts.state.getProperty (key + "Zones", "").toString());
        wanted.removeEmptyStrings();
        if (wanted.isEmpty() && path.isNotEmpty()) wanted.add (path);

        if (wanted.isEmpty())
        {
            if (getSlotPath (l).isNotEmpty()) clearSlot (l);
            continue;
        }
        Array<File> files;
        for (const auto& p : wanted)
            if ((int) files.size() < drumshift::VoiceEngine::kMaxZones) files.add (File (p));

        if (loadSlotFromFiles (l, files) == 0)
        {
            // Missing or unreadable files: keep the name so the editor can say
            // which sample is offline instead of silently showing an empty box,
            // and keep the session's paths so a later reopen can find them.
            if (voices.hasSample (l)) clearSlot (l);
            const String shown = name.isNotEmpty() ? name : File (path).getFileNameWithoutExtension();
            {
                const ScopedLock sl (slotLock);
                slots[(size_t) l] = { shown + " (missing)", {}, {}, {} };
            }
            apvts.state.setProperty (key + "Path", path, nullptr);
            apvts.state.setProperty (key + "Name", shown, nullptr);
            if (wanted.size() > 1) apvts.state.setProperty (key + "Zones", wanted.joinIntoString ("\n"), nullptr);
        }
    }
    slotsPreparedRate = rate;
}

bool DrumshiftProcessor::previewSample (std::vector<float> samples)
{
    if (samples.empty()) return false;
    const auto maxSamples = (size_t) (currentSampleRate.load (std::memory_order_relaxed) * 30.0);
    if (samples.size() > maxSamples) return false;

    previewPos.store (-1, std::memory_order_release);
    suspendProcessing (true);
    for (int waited = 0; waited < 400 && processingDepth.load (std::memory_order_acquire) > 0; ++waited)
        Thread::sleep (1);
    if (processingDepth.load (std::memory_order_acquire) > 0)
    {
        suspendProcessing (false);
        return false;
    }
    previewBuf = std::move (samples);
    suspendProcessing (false);
    previewPos.store (0, std::memory_order_release);
    return true;
}

juce::String DrumshiftProcessor::getSampleFolder() const
{
    return apvts.state.getProperty ("sampleFolder", "").toString();
}

void DrumshiftProcessor::setSampleFolder (const juce::String& path)
{
    apvts.state.setProperty ("sampleFolder", path, nullptr);
}

AudioProcessorEditor* DrumshiftProcessor::createEditor()
{
    return new DrumshiftEditor (*this);
}

// JUCE plugin entry point.
AudioProcessor* JUCE_CALLTYPE createPluginFilter()
{
    return new DrumshiftProcessor();
}
