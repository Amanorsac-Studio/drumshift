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
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.sensitivity", 1 }, "Sensitivity",
        NormalisableRange<float> (0.0f, 1.0f), 0.68f,
        AudioParameterFloatAttributes().withStringFromValueFunction ([pct] (float v, int) { return pct (v); })));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.bleedReject", 1 }, "Bleed Reject",
        NormalisableRange<float> (0.0f, 1.0f), 0.72f,
        AudioParameterFloatAttributes().withStringFromValueFunction ([pct] (float v, int) { return pct (v); })));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.ghostNotes", 1 }, "Ghost Notes",
        NormalisableRange<float> (0.0f, 1.0f), 0.45f,
        AudioParameterFloatAttributes().withStringFromValueFunction ([pct] (float v, int) { return pct (v); })));
    layout.add (std::make_unique<AudioParameterChoice> (ParameterID { "detect.mode", 1 }, "Mode",
        StringArray { "Studio", "Live" }, 1));
    layout.add (std::make_unique<AudioParameterBool> (ParameterID { "detect.focusEnabled", 1 },
        "Frequency Focus", false));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.focusHz", 1 },
        "Focus Frequency", NormalisableRange<float> (30.0f, 240.0f, 1.0f, 0.45f), 62.0f,
        AudioParameterFloatAttributes().withStringFromValueFunction (
            [] (float v, int) { return String (roundToInt (v)) + " Hz"; })));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "detect.focusWidth", 1 },
        "Focus Bandwidth", NormalisableRange<float> (12.0f, 48.0f, 1.0f), 24.0f,
        AudioParameterFloatAttributes().withStringFromValueFunction (
            [] (float v, int) { return String (roundToInt (v)) + " Hz"; })));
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
        NormalisableRange<float> (0.0f, 1.0f), 0.68f,
        AudioParameterFloatAttributes().withStringFromValueFunction ([pct] (float v, int) { return pct (v); })));
    layout.add (std::make_unique<AudioParameterFloat> (ParameterID { "output.gain", 1 }, "Output",
        NormalisableRange<float> (-24.0f, 12.0f), 0.0f,
        AudioParameterFloatAttributes().withStringFromValueFunction (
            [] (float v, int) { return String (v, 1) + " dB"; })));

    for (int l = 1; l <= 4; ++l)
    {
        const String base = "layer" + String (l);
        const String disp = "Layer " + String (l);
        layout.add (std::make_unique<AudioParameterBool> (ParameterID { base + ".enabled", 1 }, disp + " Enable", true));
        layout.add (std::make_unique<AudioParameterFloat> (ParameterID { base + ".gain", 1 }, disp + " Gain",
            NormalisableRange<float> (-60.0f, 12.0f), 0.0f,
            AudioParameterFloatAttributes().withStringFromValueFunction (
                [] (float v, int) { return v <= -59.5f ? String ("-inf") : String (v, 1) + " dB"; })));
        layout.add (std::make_unique<AudioParameterFloat> (ParameterID { base + ".pan", 1 }, disp + " Pan",
            NormalisableRange<float> (-1.0f, 1.0f), 0.0f));
        layout.add (std::make_unique<AudioParameterBool> (ParameterID { base + ".solo", 1 }, disp + " Solo", false));
        layout.add (std::make_unique<AudioParameterBool> (ParameterID { base + ".mute", 1 }, disp + " Mute", false));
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
    focusFilter.prepare (sampleRate);
    voices.prepare (sampleRate);           // message thread: allocation OK here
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

    // Settings snapshot (atomic parameter reads; no locks).
    drumshift::DetectorSettings ds;
    ds.sensitivity  = apvts.getRawParameterValue ("detect.sensitivity")->load();
    ds.bleedReject  = apvts.getRawParameterValue ("detect.bleedReject")->load();
    ds.ghostNotes   = apvts.getRawParameterValue ("detect.ghostNotes")->load();
    ds.profileIndex = (int) apvts.getRawParameterValue ("detect.profile")->load();
    detector.setSettings (ds);

    for (int l = 0; l < 4; ++l)
    {
        const String base = "layer" + String (l + 1);
        drumshift::VoiceEngine::LayerParams lp;
        lp.enabled = apvts.getRawParameterValue (base + ".enabled")->load() > 0.5f;
        lp.mute    = apvts.getRawParameterValue (base + ".mute")->load() > 0.5f;
        lp.solo    = apvts.getRawParameterValue (base + ".solo")->load() > 0.5f;
        const float gDb = apvts.getRawParameterValue (base + ".gain")->load();
        lp.gainLin = gDb <= -59.5f ? 0.0f : Decibels::decibelsToGain (gDb);
        voices.setLayer (l, lp);
    }

    const float dynamics = apvts.getRawParameterValue ("dynamics.amount")->load();
    const float replace  = apvts.getRawParameterValue ("mix.replace")->load();
    const float outGain  = Decibels::decibelsToGain (apvts.getRawParameterValue ("output.gain")->load());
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
        mono[i] = acc / (float) jmax (1, numCh);
    }

    // Live peak feed for the editor waveform (one min/max pair per bucket).
    const int64_t streamBase = samplesProcessed.load (std::memory_order_relaxed);
    for (int i = 0; i < numSamples; ++i)
    {
        const float v = mono[i];
        if (v < bucketMin) bucketMin = v;
        if (v > bucketMax) bucketMax = v;
        if (++bucketPhase >= kPeakBucket)
        {
            const int64_t w = peakWriteIdx.load (std::memory_order_relaxed);
            peakRing[(size_t) ((w % kPeakRing) * 2)]     = bucketMin;
            peakRing[(size_t) ((w % kPeakRing) * 2 + 1)] = bucketMax;
            peakWriteIdx.store (w + 1, std::memory_order_release);
            bucketMin = bucketMax = 0.0f;
            bucketPhase = 0;
        }
    }

    // Frequency Focus affects only the detector tap. The dry signal remains
    // untouched. Coefficients are bounded and recalculated once per block;
    // processing is allocation-free and constant-time on the audio thread.
    if (apvts.getRawParameterValue ("detect.focusEnabled")->load() > 0.5f)
    {
        focusFilter.process (mono, numSamples,
            apvts.getRawParameterValue ("detect.focusHz")->load(),
            apvts.getRawParameterValue ("detect.focusWidth")->load());
    }
    else
    {
        focusFilter.reset();
    }

    // Detect and trigger.
    detector.process (mono, numSamples, [this, &midi, dynamics, note, streamBase] (const drumshift::Hit& hit)
    {
        if (hit.isBleed) return;                       // rejected candidates stay silent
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

    // Blend: dry * (1-replace) + replacement * replace, output trim + soft clip.
    const float dryG = 1.0f - replace;
    for (int ch = 0; ch < numCh; ++ch)
    {
        auto* d = buffer.getWritePointer (ch);
        for (int i = 0; i < numSamples; ++i)
        {
            float v = (d[i] * dryG + rep[i] * replace * polarity) * outGain;
            if (v > 1.0f)  v = 1.0f - 1.0f / (1.0f + v);
            if (v < -1.0f) v = -1.0f + 1.0f / (1.0f - v);
            d[i] = v;
        }
    }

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
            apvts.replaceState (ValueTree::fromXml (*xml));
}

bool DrumshiftProcessor::installUserSample (int layer, std::vector<float> samples)
{
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers || samples.empty())
        return false;
    const auto maxSamples = (size_t) (currentSampleRate.load (std::memory_order_relaxed) * 30.0);
    if (samples.size() > maxSamples) return false;

    suspendProcessing (true);
    for (int waited = 0; waited < 100 && processingDepth.load (std::memory_order_acquire) > 0; ++waited)
        Thread::sleep (1);
    if (processingDepth.load (std::memory_order_acquire) > 0)
    {
        suspendProcessing (false);
        return false;
    }
    voices.setUserSample (layer, std::move (samples));
    suspendProcessing (false);
    return true;
}

bool DrumshiftProcessor::previewSample (std::vector<float> samples)
{
    if (samples.empty()) return false;
    const auto maxSamples = (size_t) (currentSampleRate.load (std::memory_order_relaxed) * 30.0);
    if (samples.size() > maxSamples) return false;

    previewPos.store (-1, std::memory_order_release);
    suspendProcessing (true);
    for (int waited = 0; waited < 100 && processingDepth.load (std::memory_order_acquire) > 0; ++waited)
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

void DrumshiftProcessor::removeUserSample (int layer)
{
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers) return;
    suspendProcessing (true);
    for (int waited = 0; waited < 100 && processingDepth.load (std::memory_order_acquire) > 0; ++waited)
        Thread::sleep (1);
    if (processingDepth.load (std::memory_order_acquire) == 0)
        voices.clearUserSample (layer);
    suspendProcessing (false);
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
