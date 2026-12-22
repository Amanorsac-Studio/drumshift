#pragma once
#include <limits>
#include <juce_audio_processors/juce_audio_processors.h>
#include "../../Engine/RealtimeDetector.h"
#include "../../Engine/SampleVoices.h"
#include "../../Engine/DetectionFilter.h"
#include <juce_audio_formats/juce_audio_formats.h>

// Amanorsac licensing (License Integration Standard v1.1). On in every
// release build; -DDRUMSHIFT_LICENSING=OFF gives an unlocked developer build.
#ifndef DRUMSHIFT_LICENSING
 #define DRUMSHIFT_LICENSING 1
#endif
#if DRUMSHIFT_LICENSING
 #include "../../License/LicenseClient.h"
#endif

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
    bool previewSample (std::vector<float> samples);

    // --- Sample slots. The processor owns them (not the editor), so a slot
    // survives closing the plugin window, and file-backed slots are saved
    // with the host session and with presets. Any non-audio thread.
    static bool decodeFileMono (const juce::File& file, double targetRate, std::vector<float>& out);
    bool loadSlotFromFile (int layer, const juce::File& file);
    // Velocity layers: several files on one channel, ordered soft to loud
    // (by measured level, or by file name when the files are normalised).
    // Returns how many files were loaded (0 = slot left unchanged).
    int loadSlotFromFiles (int layer, const juce::Array<juce::File>& files);
    bool addSlotFile (int layer, const juce::File& file);
    bool removeSlotZone (int layer, int zone);
    juce::StringArray getSlotZoneNames (int layer) const;
    juce::StringArray getSlotZonePaths (int layer) const;
    bool loadSlotFromMemory (int layer, const juce::String& name, std::vector<float> samplesAtEngineRate);
    void clearSlot (int layer);
    juce::String getSlotName (int layer) const;
    juce::String getSlotPath (int layer) const;

    // Message-thread only; persisted with host state so the browser reopens
    // on the same folder next session.
    juce::String getSampleFolder() const;
    void setSampleFolder (const juce::String& path);

    juce::AudioProcessorValueTreeState apvts;

    // --- Licensing. isLicensed() is one atomic read (audio-thread safe).
    // One client is shared by every DRUMSHIFT instance in the process, so
    // activating in one window unlocks them all.
    bool isLicensed() const noexcept;
   #if DRUMSHIFT_LICENSING
    amanorsacstudio::LicenseClient& getLicenseClient() noexcept { return *license; }
   #endif

    // Meter values for the editor (relaxed atomics, written on audio thread).
    std::atomic<float> lastHitVelocity { 0.0f };
    std::atomic<int>   hitCount { 0 };
    std::atomic<float> outputPeak { 0.0f };   // post-blend, decays on read

    // --- Live feed to the WebView editor (single-producer / single-consumer,
    // lock-free rings written on the audio thread, drained on a UI timer).
    struct LiveHit { int64_t pos; float vel; float conf; uint8_t ghost; };
    static constexpr int kHitRing = 512;
    static constexpr int kPeakRing = 8192;          // buckets (~43 s @48k/256)
    static constexpr int kPeakBucket = 256;         // samples per pair
    std::array<LiveHit, kHitRing> hitRing;
    std::array<float, kPeakRing * 3> peakRing;   // min, max, rms per bucket
    std::atomic<int64_t> hitWriteIdx { 0 };
    std::atomic<int64_t> peakWriteIdx { 0 };
    std::atomic<int64_t> samplesProcessed { 0 };
    std::atomic<double>  currentSampleRate { 48000.0 };
    std::atomic<int> processingDepth { 0 };

protected:
    // The gate processBlock uses. Tests override it to exercise the engine
    // without a licence server.
    virtual bool licenseAllowsProcessing() const noexcept { return isLicensed(); }

private:
    static juce::AudioProcessorValueTreeState::ParameterLayout createLayout();
   #if DRUMSHIFT_LICENSING
    juce::SharedResourcePointer<amanorsacstudio::LicenseClient> license;
   #endif

    drumshift::RealtimeDetector detector;
    drumshift::DetectionFilter detectFilter;
    drumshift::VoiceEngine voices;
    juce::AudioBuffer<float> monoScratch, replacementBus;
    int midiNoteForProfile() const noexcept;
    int pendingNoteOffSamples = -1;
    int pendingNote = 38;

    bool installUserZones (int layer, std::vector<std::vector<float>> zones);
    void restoreSlotsFromState();
    struct Slot { juce::String name, path; juce::StringArray zoneNames, zonePaths; };
    std::array<Slot, drumshift::VoiceEngine::kLayers> slots;
    mutable juce::CriticalSection slotLock;
    double slotsPreparedRate = 0.0;
    float bucketMin = 0.0f, bucketMax = 0.0f, bucketSumSq = 0.0f;
    int   bucketPhase = 0;

    // Sample-browser preview: buffer swapped on the message thread under
    // suspend/drain; position advanced on the audio thread.
    std::vector<float> previewBuf;
    std::atomic<int64_t> previewPos { -1 };

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (DrumshiftProcessor)
};
