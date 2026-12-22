#pragma once
#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_gui_extra/juce_gui_extra.h>
#include <juce_audio_formats/juce_audio_formats.h>
#include "../Processor/PluginProcessor.h"

// DRUMSHIFT plugin editor: hosts the approved web UI (built by Vite,
// embedded as binary data) in a WebView2 view with native integration.
// The page runs in "live mode": parameters sync with the host both ways and
// the audio thread's hit/peak feed streams in on a UI timer.
class DrumshiftEditor : public juce::AudioProcessorEditor, private juce::Timer
{
public:
    explicit DrumshiftEditor (DrumshiftProcessor&);
    ~DrumshiftEditor() override;

    void paint (juce::Graphics&) override;
    void resized() override;

private:
    void timerCallback() override;
    std::optional<juce::WebBrowserComponent::Resource> getResource (const juce::String& url);
    void handleSetParam (const juce::var& payload);
    void handleLoadSample (const juce::var& payload);
    void handleSearch (const juce::var& payload);
    void toast (const juce::String& text);
    void pushState();
    void handlePickFolder();
    void handleOpenDir (const juce::var& payload);
    static juce::File defaultSampleFolder();
    juce::File currentOrDefaultFolder();
    void handleUseFile (const juce::var& payload);
    void handleUseFolder (const juce::var& payload);
    void handleAuditionPath (const juce::var& payload);
    bool loadFileMono (const juce::File&, std::vector<float>& out) const;
    void listDirectory (const juce::File& dir);
    juce::var buildStateFrame (bool includeAll);
    static juce::File presetsFolder();
    void handleSavePreset (const juce::var& payload);
    void handleLoadPreset (const juce::var& payload);
    void handleDeletePreset (const juce::var& payload);
    void sendPresetList();
    void handleActivate (const juce::var& payload);
    void handleDeactivate();
    juce::var licenseFrame() const;

    DrumshiftProcessor& proc;
    std::unique_ptr<juce::WebBrowserComponent> web;
    std::unique_ptr<juce::FileChooser> sampleChooser;
    int64_t lastHitSent = 0;
    int64_t lastPeakSent = 0;
    bool pageReady = false;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (DrumshiftEditor)
};
