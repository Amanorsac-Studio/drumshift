#pragma once
#include <juce_audio_processors/juce_audio_processors.h>
#include "../../Engine/RealtimeDetector.h"
#include "../../Engine/SampleVoices.h"
#include "../../Engine/FocusBandFilter.h"

// DRUMSHIFT VST3/Standalone processor. Realtime path: input tap -> detector
// -> voice triggers + MIDI out -> dry/replacement blend -> output trim.
// Audio thread performs no allocation, locking, or file I/O.
class DrumshiftProcessor : public juce::AudioProcessor
{
public:
    DrumshiftProcessor();

    void prepareToPlay (double sampleRate, int samplesPerBlock) override;
    void releaseResources() override;
    bool isBusesLayoutSupported (const BusesLayout& layouts) const override;
    void processBlock (juce::AudioBuffer<float>&, juce::MidiBuffer&) override;

    juce::AudioProcessorEditor* createEditor() override;
    bool hasEditor() const override { return true; }

    const juce::String getName() const override { return "DRUMSHIFT"; }
    bool acceptsMidi() const override { return false; }
    bool producesMidi() const override { return true; }
    double getTailLengthSeconds() const override { return 0.5; }

    int getNumPrograms() override { return 1; }
    int getCurrentProgram() override { return 0; }
    void setCurrentProgram (int) override {}
    const juce::String getProgramName (int) override { return "Init"; }
    void changeProgramName (int, const juce::String&) override {}

    void getStateInformation (juce::MemoryBlock& destData) override;
    void setStateInformation (const void* data, int sizeInBytes) override;
    bool installUserSample (int layer, std::vector<float> samples);
    void removeUserSample (int layer);
    bool previewSample (std::vector<float> samples);

    // Message-thread only; persisted with host state so the browser reopens
    // on the same folder next session.
    juce::String getSampleFolder() const;
    void setSampleFolder (const juce::String& path);

    juce::AudioProcessorValueTreeState apvts;

    // Meter values for the editor (relaxed atomics, written on audio thread).
    std::atomic<float> lastHitVelocity { 0.0f };
    std::atomic<int>   hitCount { 0 };

    // --- Live feed to the WebView editor (single-producer / single-consumer,
    // lock-free rings written on the audio thread, drained on a UI timer).
    struct LiveHit { int64_t pos; float vel; float conf; uint8_t ghost; };
    static constexpr int kHitRing = 512;
    static constexpr int kPeakRing = 8192;          // min/max pairs (~43 s @48k/256)
    static constexpr int kPeakBucket = 256;         // samples per pair
    std::array<LiveHit, kHitRing> hitRing;
    std::array<float, kPeakRing * 2> peakRing;
    std::atomic<int64_t> hitWriteIdx { 0 };
    std::atomic<int64_t> peakWriteIdx { 0 };
    std::atomic<int64_t> samplesProcessed { 0 };
    std::atomic<double>  currentSampleRate { 48000.0 };
    std::atomic<int> processingDepth { 0 };

private:
    static juce::AudioProcessorValueTreeState::ParameterLayout createLayout();

    drumshift::RealtimeDetector detector;
    drumshift::FocusBandFilter focusFilter;
    drumshift::VoiceEngine voices;
    juce::AudioBuffer<float> monoScratch, replacementBus;
    int midiNoteForProfile() const noexcept;
    int pendingNoteOffSamples = -1;
    int pendingNote = 38;
    float bucketMin = 0.0f, bucketMax = 0.0f;
    int   bucketPhase = 0;

    // Sample-browser preview: buffer swapped on the message thread under
    // suspend/drain; position advanced on the audio thread.
    std::vector<float> previewBuf;
    std::atomic<int64_t> previewPos { -1 };

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (DrumshiftProcessor)
};
