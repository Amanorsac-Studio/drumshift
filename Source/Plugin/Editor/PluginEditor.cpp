#include "PluginEditor.h"
#include "BinaryData.h"
#include <juce_audio_devices/juce_audio_devices.h>
#include <juce_audio_utils/juce_audio_utils.h>
#include <juce_audio_plugin_client/Standalone/juce_StandaloneFilterWindow.h>

using namespace juce;

static const char* mimeForExtension (const String& ext)
{
    if (ext == "html") return "text/html";
    if (ext == "js")   return "text/javascript";
    if (ext == "css")  return "text/css";
    if (ext == "svg")  return "image/svg+xml";
    if (ext == "png")  return "image/png";
    if (ext == "woff2") return "font/woff2";
    return "application/octet-stream";
}

std::optional<WebBrowserComponent::Resource> DrumshiftEditor::getResource (const String& url)
{
    // Map "/" -> index.html, "/assets/xyz.js" -> embedded file by basename.
    String path = url == "/" ? "index.html" : url.fromFirstOccurrenceOf ("/", false, false);
    const String basename = path.fromLastOccurrenceOf ("/", false, false);

    for (int i = 0; i < BinaryData::namedResourceListSize; ++i)
    {
        const char* name = BinaryData::namedResourceList[i];
        const String original = BinaryData::getNamedResourceOriginalFilename (name);
        if (original == basename)
        {
            int size = 0;
            const char* data = BinaryData::getNamedResource (name, size);
            std::vector<std::byte> bytes ((size_t) size);
            std::memcpy (bytes.data(), data, (size_t) size);
            return WebBrowserComponent::Resource { std::move (bytes),
                                                   mimeForExtension (original.fromLastOccurrenceOf (".", false, false)) };
        }
    }
    return std::nullopt;
}

void DrumshiftEditor::handleSetParam (const var& payload)
{
    const String id = payload.getProperty ("id", "").toString();
    const float value = (float) (double) payload.getProperty ("value", 0.0);
    if (auto* p = proc.apvts.getParameter (id))
    {
        p->beginChangeGesture();
        p->setValueNotifyingHost (p->convertTo0to1 (value));
        p->endChangeGesture();
    }
}

void DrumshiftEditor::handleLoadSample (const var& payload)
{
    const int layer = (int) payload.getProperty ("layer", -1);
    const double sourceRate = (double) payload.getProperty ("sampleRate", 0.0);
    const auto sampleVar = payload.getProperty ("samples", var());
    const auto* values = sampleVar.getArray();
    if (layer < 0 || layer >= 4 || sourceRate < 8000.0 || sourceRate > 192000.0 || values == nullptr)
        return;
    const int maxInput = (int) (sourceRate * 30.0);
    if (values->isEmpty() || values->size() > maxInput) return;

    std::vector<float> source ((size_t) values->size() + 8, 0.0f);
    for (int i = 0; i < values->size(); ++i)
        source[(size_t) i] = jlimit (-1.0f, 1.0f, (float) (double) values->getReference (i));

    const double targetRate = proc.currentSampleRate.load (std::memory_order_relaxed);
    const int outputCount = jmax (1, roundToInt ((double) values->size() * targetRate / sourceRate));
    std::vector<float> output ((size_t) outputCount, 0.0f);
    LagrangeInterpolator interpolator;
    interpolator.process (sourceRate / targetRate, source.data(), output.data(), outputCount);
    proc.installUserSample (layer, std::move (output));
}

// Decode any supported audio file to a mono vector at the engine rate.
bool DrumshiftEditor::loadFileMono (const File& file, std::vector<float>& out) const
{
    AudioFormatManager formats;
    formats.registerBasicFormats();
    std::unique_ptr<AudioFormatReader> reader (formats.createReaderFor (file));
    if (reader == nullptr || reader->lengthInSamples <= 0
        || reader->lengthInSamples > (int64) (reader->sampleRate * 30.0)
        || reader->numChannels < 1 || reader->numChannels > 8)
        return false;

    AudioBuffer<float> source ((int) reader->numChannels, (int) reader->lengthInSamples);
    if (! reader->read (&source, 0, source.getNumSamples(), 0, true, true)) return false;
    std::vector<float> mono ((size_t) source.getNumSamples() + 8, 0.0f);
    for (int i = 0; i < source.getNumSamples(); ++i)
    {
        float v = 0.0f;
        for (int ch = 0; ch < source.getNumChannels(); ++ch) v += source.getSample (ch, i);
        mono[(size_t) i] = v / (float) source.getNumChannels();
    }

    const double targetRate = proc.currentSampleRate.load (std::memory_order_relaxed);
    const int outputCount = jmax (1, roundToInt (reader->lengthInSamples * targetRate / reader->sampleRate));
    out.assign ((size_t) outputCount, 0.0f);
    LagrangeInterpolator interpolator;
    interpolator.process (reader->sampleRate / targetRate, mono.data(), out.data(), outputCount);
    return true;
}

void DrumshiftEditor::handlePickSamples (const var& payload)
{
    const int layer = jlimit (0, 3, (int) payload.getProperty ("layer", 0));
    sampleChooser = std::make_unique<FileChooser> (
        "Choose drum one-shots", File(), "*.wav;*.aif;*.aiff;*.flac");
    auto safeThis = Component::SafePointer<DrumshiftEditor> (this);
    sampleChooser->launchAsync (FileBrowserComponent::openMode
            | FileBrowserComponent::canSelectFiles
            | FileBrowserComponent::canSelectMultipleItems,
        [safeThis, layer] (const FileChooser& chooser)
        {
            if (safeThis == nullptr) return;
            bool first = true;
            for (const auto& file : chooser.getResults())
            {
                std::vector<float> output;
                if (! safeThis->loadFileMono (file, output)) continue;

                LoadedSample loaded;
                loaded.id = "native-" + String (safeThis->nextSampleId++);
                loaded.name = file.getFileNameWithoutExtension();
                loaded.sampleRate = safeThis->proc.currentSampleRate.load (std::memory_order_relaxed);
                loaded.samples = std::move (output);
                safeThis->sampleLibrary.push_back (std::move (loaded));
                const auto& stored = safeThis->sampleLibrary.back();

                // Only the first pick replaces the target layer; the rest join
                // the library for assignment from the browser.
                int assignedLayer = -1;
                if (first && safeThis->proc.installUserSample (layer, stored.samples))
                    assignedLayer = layer;
                first = false;

                auto* result = new DynamicObject();
                result->setProperty ("id", stored.id);
                result->setProperty ("name", stored.name);
                result->setProperty ("layer", assignedLayer);
                result->setProperty ("sampleRate", stored.sampleRate);
                result->setProperty ("durationSec", stored.samples.size() / stored.sampleRate);
                if (safeThis->web != nullptr)
                    safeThis->web->emitEventIfBrowserIsVisible ("ds_sampleLoaded", var (result));
            }
        });
}

// --- Slate-style folder browser --------------------------------------------

void DrumshiftEditor::scanAndSendFolder (const File& root)
{
    if (! root.isDirectory() || web == nullptr) return;
    constexpr int kMaxFiles = 400;
    Array<File> found;
    for (const auto& ext : { "*.wav", "*.aif", "*.aiff", "*.flac" })
    {
        found.addArray (root.findChildFiles (File::findFiles, true, ext));
        if (found.size() > kMaxFiles) break;
    }
    found.sort();

    auto* list = new DynamicObject();
    list->setProperty ("root", root.getFullPathName());
    list->setProperty ("rootName", root.getFileName());
    list->setProperty ("truncated", found.size() > kMaxFiles);
    Array<var> files;
    for (int i = 0; i < jmin (found.size(), kMaxFiles); ++i)
    {
        auto* f = new DynamicObject();
        f->setProperty ("path", found[i].getFullPathName());
        f->setProperty ("name", found[i].getFileNameWithoutExtension());
        f->setProperty ("folder", found[i].getParentDirectory().getFileName());
        files.add (var (f));
    }
    list->setProperty ("files", files);
    web->emitEventIfBrowserIsVisible ("ds_folderList", var (list));
}

void DrumshiftEditor::handlePickFolder()
{
    sampleChooser = std::make_unique<FileChooser> ("Choose your sample folder",
        File (proc.getSampleFolder()));
    auto safeThis = Component::SafePointer<DrumshiftEditor> (this);
    sampleChooser->launchAsync (FileBrowserComponent::openMode
            | FileBrowserComponent::canSelectDirectories,
        [safeThis] (const FileChooser& chooser)
        {
            if (safeThis == nullptr) return;
            const auto dir = chooser.getResult();
            if (! dir.isDirectory()) return;
            safeThis->proc.setSampleFolder (dir.getFullPathName());
            safeThis->scanAndSendFolder (dir);
        });
}

void DrumshiftEditor::handleUseFile (const var& payload)
{
    const File file (payload.getProperty ("path", "").toString());
    const int layer = jlimit (0, 3, (int) payload.getProperty ("layer", 0));
    if (! file.existsAsFile()) return;

    std::vector<float> output;
    if (! loadFileMono (file, output)) return;

    LoadedSample loaded;
    loaded.id = "native-" + String (nextSampleId++);
    loaded.name = file.getFileNameWithoutExtension();
    loaded.sampleRate = proc.currentSampleRate.load (std::memory_order_relaxed);
    loaded.samples = std::move (output);
    sampleLibrary.push_back (std::move (loaded));
    const auto& stored = sampleLibrary.back();

    const bool installed = proc.installUserSample (layer, stored.samples);
    auto* result = new DynamicObject();
    result->setProperty ("id", stored.id);
    result->setProperty ("name", stored.name);
    result->setProperty ("layer", installed ? layer : -1);
    result->setProperty ("sampleRate", stored.sampleRate);
    result->setProperty ("durationSec", stored.samples.size() / stored.sampleRate);
    if (web != nullptr)
        web->emitEventIfBrowserIsVisible ("ds_sampleLoaded", var (result));
}

void DrumshiftEditor::handleAuditionPath (const var& payload)
{
    const File file (payload.getProperty ("path", "").toString());
    if (! file.existsAsFile()) return;
    std::vector<float> output;
    if (loadFileMono (file, output))
        proc.previewSample (std::move (output));
}

void DrumshiftEditor::handleAuditionId (const var& payload)
{
    const String id = payload.getProperty ("id", "").toString();
    const auto it = std::find_if (sampleLibrary.begin(), sampleLibrary.end(),
        [&id] (const LoadedSample& s) { return s.id == id; });
    if (it != sampleLibrary.end())
        proc.previewSample (it->samples);
}

void DrumshiftEditor::handleAssignSample (const var& payload)
{
    const String id = payload.getProperty ("id", "").toString();
    const int layer = (int) payload.getProperty ("layer", -1);
    const auto it = std::find_if (sampleLibrary.begin(), sampleLibrary.end(),
        [&id] (const LoadedSample& s) { return s.id == id; });
    if (it != sampleLibrary.end()) proc.installUserSample (layer, it->samples);
}

var DrumshiftEditor::buildStateFrame (bool includeAll)
{
    auto* obj = new DynamicObject();

    // Parameters as plain values keyed by stable ID.
    auto* params = new DynamicObject();
    for (auto* p : proc.getParameters())
        if (auto* withId = dynamic_cast<RangedAudioParameter*> (p))
            params->setProperty (withId->paramID,
                                 withId->convertFrom0to1 (withId->getValue()));
    obj->setProperty ("params", var (params));

    obj->setProperty ("sampleRate", proc.currentSampleRate.load (std::memory_order_relaxed));
    obj->setProperty ("streamSamples", (double) proc.samplesProcessed.load (std::memory_order_acquire));
    obj->setProperty ("hitCount", proc.hitCount.load (std::memory_order_relaxed));

    // New peak pairs since the last frame.
    const int64_t peakNow = proc.peakWriteIdx.load (std::memory_order_acquire);
    if (includeAll)
        lastPeakSent = std::max<int64_t> (0, peakNow - DrumshiftProcessor::kPeakRing / 2);
    Array<var> peaks;
    for (int64_t w = std::max (lastPeakSent, peakNow - DrumshiftProcessor::kPeakRing);
         w < peakNow; ++w)
    {
        peaks.add (proc.peakRing[(size_t) ((w % DrumshiftProcessor::kPeakRing) * 2)]);
        peaks.add (proc.peakRing[(size_t) ((w % DrumshiftProcessor::kPeakRing) * 2 + 1)]);
    }
    lastPeakSent = peakNow;
    obj->setProperty ("peaks", peaks);

    // New hits since the last frame.
    const int64_t hitNow = proc.hitWriteIdx.load (std::memory_order_acquire);
    if (includeAll)
        lastHitSent = std::max<int64_t> (0, hitNow - DrumshiftProcessor::kHitRing / 2);
    Array<var> hits;
    for (int64_t w = std::max (lastHitSent, hitNow - DrumshiftProcessor::kHitRing);
         w < hitNow; ++w)
    {
        const auto& h = proc.hitRing[(size_t) (w % DrumshiftProcessor::kHitRing)];
        auto* hv = new DynamicObject();
        hv->setProperty ("pos", (double) h.pos);
        hv->setProperty ("vel", h.vel);
        hv->setProperty ("conf", h.conf);
        hv->setProperty ("ghost", h.ghost != 0);
        hits.add (var (hv));
    }
    lastHitSent = hitNow;
    obj->setProperty ("hits", hits);

    return var (obj);
}

DrumshiftEditor::DrumshiftEditor (DrumshiftProcessor& p)
    : AudioProcessorEditor (p), proc (p)
{
    auto options = WebBrowserComponent::Options()
        .withBackend (WebBrowserComponent::Options::Backend::webview2)
        .withWinWebView2Options (WebBrowserComponent::Options::WinWebView2()
            .withUserDataFolder (File::getSpecialLocation (File::tempDirectory)
                                     .getChildFile ("drumshift-webview")))
        .withNativeIntegrationEnabled()
        .withResourceProvider ([this] (const auto& url) { return getResource (url); })
        .withEventListener ("ds_ready", [this] (const var&)
        {
            pageReady = true;
            if (web != nullptr)
                web->emitEventIfBrowserIsVisible ("ds_state", buildStateFrame (true));
            // Restore the sample browser onto the session's folder.
            const File remembered (proc.getSampleFolder());
            if (remembered.isDirectory())
                scanAndSendFolder (remembered);
        })
        .withEventListener ("ds_setParam", [this] (const var& payload)
        {
            handleSetParam (payload);
        })
        .withEventListener ("ds_loadSample", [this] (const var& payload)
        {
            handleLoadSample (payload);
        })
        .withEventListener ("ds_clearSample", [this] (const var& payload)
        {
            proc.removeUserSample ((int) payload.getProperty ("layer", -1));
        })
        .withEventListener ("ds_pickSamples", [this] (const var& payload)
        {
            handlePickSamples (payload);
        })
        .withEventListener ("ds_assignSample", [this] (const var& payload)
        {
            handleAssignSample (payload);
        })
        .withEventListener ("ds_pickFolder", [this] (const var&)
        {
            handlePickFolder();
        })
        .withEventListener ("ds_useFile", [this] (const var& payload)
        {
            handleUseFile (payload);
        })
        .withEventListener ("ds_auditionPath", [this] (const var& payload)
        {
            handleAuditionPath (payload);
        })
        .withEventListener ("ds_audition", [this] (const var& payload)
        {
            handleAuditionId (payload);
        })
        .withEventListener ("ds_openSettings", [this] (const var&)
        {
            // Standalone: the gear opens the JUCE audio device dialog
            // (device, sample rate, input mute). In a DAW the host owns
            // audio settings, so tell the page to toast instead.
            if (auto* h = StandalonePluginHolder::getInstance())
                h->showAudioSettingsDialog();
            else if (web != nullptr)
                web->emitEventIfBrowserIsVisible ("ds_toast",
                    var ("Audio device settings are managed by your DAW"));
        });

    web = std::make_unique<WebBrowserComponent> (options);
    addAndMakeVisible (*web);
    web->goToURL (WebBrowserComponent::getResourceProviderRoot());

    setResizable (true, true);
    setResizeLimits (1024, 640, 2048, 1280);
    setSize (1280, 800);
    startTimerHz (20);
}

DrumshiftEditor::~DrumshiftEditor() = default;

void DrumshiftEditor::timerCallback()
{
    if (pageReady && web != nullptr)
        web->emitEventIfBrowserIsVisible ("ds_state", buildStateFrame (false));
}

void DrumshiftEditor::paint (Graphics& g)
{
    g.fillAll (Colour (0xff090a0b));
}

void DrumshiftEditor::resized()
{
    if (web != nullptr)
        web->setBounds (getLocalBounds());
}
