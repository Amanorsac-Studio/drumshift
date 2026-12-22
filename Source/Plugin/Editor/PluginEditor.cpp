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
    if (layer < 0 || layer >= drumshift::VoiceEngine::kLayers
        || sourceRate < 8000.0 || sourceRate > 192000.0 || values == nullptr)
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
    const String name = payload.getProperty ("name", "Sample").toString();
    if (! proc.loadSlotFromMemory (layer, name, std::move (output)))
        toast ("Could not load " + name);
    pushState();
}

bool DrumshiftEditor::loadFileMono (const File& file, std::vector<float>& out) const
{
    return DrumshiftProcessor::decodeFileMono (file, proc.currentSampleRate.load (std::memory_order_relaxed), out);
}

void DrumshiftEditor::toast (const String& text)
{
    if (web != nullptr) web->emitEventIfBrowserIsVisible ("ds_toast", var (text));
}

void DrumshiftEditor::pushState()
{
    if (pageReady && web != nullptr)
        web->emitEventIfBrowserIsVisible ("ds_state", buildStateFrame (false));
}

// --- Trigger-2-style folder browser -----------------------------------------
// Pick a root once (remembered with host state); browsing after that navigates
// the real directory tree one level at a time, like a native file browser,
// rather than flattening everything under the root into one long list.

// Studio data-path convention: user content lives under
// Documents/Amanorsac Studio/<Product>/. This is created on first run and
// used as the sample folder until the user points BROWSE somewhere else.
File DrumshiftEditor::defaultSampleFolder()
{
    auto dir = File::getSpecialLocation (File::userDocumentsDirectory)
                   .getChildFile ("Amanorsac Studio").getChildFile ("DRUMSHIFT").getChildFile ("Samples");
    if (! dir.isDirectory())
        dir.createDirectory();
    return dir;
}

// Always resolves to a real, existing directory — the remembered folder if
// it's still valid, otherwise the studio default (created if needed). Used
// as the FileChooser's starting point so it never opens on a stale or empty
// path.
File DrumshiftEditor::currentOrDefaultFolder()
{
    const File remembered (proc.getSampleFolder());
    if (remembered.isDirectory())
        return remembered;
    return defaultSampleFolder();
}

static bool isAudioFile (const File& f)
{
    return f.hasFileExtension ("wav;aif;aiff;flac;ogg");
}

static var fileEntry (const File& f, const File& root)
{
    auto* o = new DynamicObject();
    o->setProperty ("path", f.getFullPathName());
    o->setProperty ("name", f.getFileNameWithoutExtension());
    o->setProperty ("ext", f.getFileExtension().removeCharacters (".").toUpperCase());
    o->setProperty ("size", (double) f.getSize());
    const File parent = f.getParentDirectory();
    o->setProperty ("folder", parent == root ? String() : parent.getRelativePathFrom (root).replaceCharacter ('\\', '/'));
    return var (o);
}

void DrumshiftEditor::listDirectory (const File& dir)
{
    const File root (proc.getSampleFolder());
    if (! dir.isDirectory() || web == nullptr) return;
    // Never let navigation escape the chosen root.
    if (root.isDirectory() && ! dir.isAChildOf (root) && dir != root) return;

    constexpr int kMaxEntries = 1500;
    Array<File> subdirs, found;
    for (const auto& entry : RangedDirectoryIterator (dir, false, "*", File::findFilesAndDirectories))
    {
        const File f = entry.getFile();
        if (entry.isHidden()) continue;
        if (entry.isDirectory()) subdirs.add (f);
        else if (isAudioFile (f)) found.add (f);
    }
    struct Natural
    {
        static int compareElements (const File& a, const File& b)
        {
            return a.getFileName().compareNatural (b.getFileName());
        }
    } natural;
    subdirs.sort (natural);
    found.sort (natural);

    auto* list = new DynamicObject();
    list->setProperty ("root", root.getFullPathName());
    list->setProperty ("rootName", root.getFileName());
    list->setProperty ("path", dir.getFullPathName());
    list->setProperty ("name", dir.getFileName());
    list->setProperty ("rel", dir == root ? String() : dir.getRelativePathFrom (root).replaceCharacter ('\\', '/'));
    list->setProperty ("parent", (dir != root && dir.getParentDirectory().exists())
        ? var (dir.getParentDirectory().getFullPathName()) : var());

    Array<var> folders;
    for (int i = 0; i < jmin (subdirs.size(), kMaxEntries); ++i)
    {
        auto* f = new DynamicObject();
        f->setProperty ("path", subdirs[i].getFullPathName());
        f->setProperty ("name", subdirs[i].getFileName());
        folders.add (var (f));
    }
    list->setProperty ("folders", folders);

    Array<var> files;
    for (int i = 0; i < jmin (found.size(), kMaxEntries); ++i)
        files.add (fileEntry (found[i], root));
    list->setProperty ("files", files);
    list->setProperty ("truncated", subdirs.size() > kMaxEntries || found.size() > kMaxEntries);
    web->emitEventIfBrowserIsVisible ("ds_dirList", var (list));
}

// Search every subfolder of the chosen root for sample names containing all
// of the typed words. Bounded so a huge library can never stall the editor.
void DrumshiftEditor::handleSearch (const var& payload)
{
    const File root (proc.getSampleFolder());
    const String query = payload.getProperty ("query", "").toString().trim().toLowerCase();
    if (web == nullptr || ! root.isDirectory() || query.isEmpty()) return;
    StringArray words;
    words.addTokens (query, " ", "");
    words.removeEmptyStrings();

    constexpr int kMaxResults = 300, kMaxVisited = 60000;
    Array<var> files;
    int visited = 0;
    bool truncated = false;
    for (const auto& entry : RangedDirectoryIterator (root, true, "*", File::findFiles))
    {
        if (++visited > kMaxVisited) { truncated = true; break; }
        const File f = entry.getFile();
        if (! isAudioFile (f)) continue;
        const String hay = f.getRelativePathFrom (root).toLowerCase();
        bool all = true;
        for (const auto& w : words) if (! hay.contains (w)) { all = false; break; }
        if (! all) continue;
        if (files.size() >= kMaxResults) { truncated = true; break; }
        files.add (fileEntry (f, root));
    }
    auto* out = new DynamicObject();
    out->setProperty ("query", payload.getProperty ("query", "").toString());
    out->setProperty ("files", files);
    out->setProperty ("truncated", truncated);
    web->emitEventIfBrowserIsVisible ("ds_searchResults", var (out));
}

void DrumshiftEditor::handlePickFolder()
{
    sampleChooser = std::make_unique<FileChooser> ("Choose your sample folder",
        currentOrDefaultFolder());
    auto safeThis = Component::SafePointer<DrumshiftEditor> (this);
    sampleChooser->launchAsync (FileBrowserComponent::openMode
            | FileBrowserComponent::canSelectDirectories,
        [safeThis] (const FileChooser& chooser)
        {
            if (safeThis == nullptr) return;
            const auto dir = chooser.getResult();
            if (! dir.isDirectory()) return;
            safeThis->proc.setSampleFolder (dir.getFullPathName());
            safeThis->listDirectory (dir);
        });
}

void DrumshiftEditor::handleOpenDir (const var& payload)
{
    const File dir (payload.getProperty ("path", "").toString());
    listDirectory (dir);
}

// --- Presets — Documents/Amanorsac Studio/DRUMSHIFT/Presets/*.dspreset -----
// Plain APVTS-state XML, the same format used for host session state, so a
// preset is just a named, user-visible snapshot of that same state.

File DrumshiftEditor::presetsFolder()
{
    auto dir = File::getSpecialLocation (File::userDocumentsDirectory)
                   .getChildFile ("Amanorsac Studio").getChildFile ("DRUMSHIFT").getChildFile ("Presets");
    if (! dir.isDirectory())
        dir.createDirectory();
    return dir;
}

void DrumshiftEditor::sendPresetList()
{
    if (web == nullptr) return;
    Array<File> found = presetsFolder().findChildFiles (File::findFiles, false, "*.dspreset");
    found.sort();
    Array<var> presets;
    for (const auto& f : found)
    {
        auto* p = new DynamicObject();
        p->setProperty ("name", f.getFileNameWithoutExtension());
        p->setProperty ("path", f.getFullPathName());
        presets.add (var (p));
    }
    web->emitEventIfBrowserIsVisible ("ds_presetList", var (presets));
}

void DrumshiftEditor::handleSavePreset (const var& payload)
{
    const String requested = payload.getProperty ("name", "").toString().trim();
    if (requested.isEmpty()) return;
    // Keep filenames boring and safe — no path separators, no reserved chars.
    String safe;
    for (auto c : requested)
        safe += CharacterFunctions::isLetterOrDigit (c) || c == ' ' || c == '-' || c == '_' ? String::charToString (c) : "";
    if (safe.isEmpty()) safe = "Preset";

    const File file = presetsFolder().getChildFile (safe + ".dspreset");
    if (auto xml = proc.apvts.copyState().createXml())
        xml->writeTo (file);
    sendPresetList();
    if (web != nullptr)
        web->emitEventIfBrowserIsVisible ("ds_toast", var ("Saved preset \"" + safe + "\""));
}

void DrumshiftEditor::handleLoadPreset (const var& payload)
{
    const File file (payload.getProperty ("path", "").toString());
    if (! file.existsAsFile()) return;
    if (auto xml = XmlDocument::parse (file))
        if (xml->hasTagName (proc.apvts.state.getType()))
        {
            // Same path the host uses for session recall, so a preset brings
            // its samples back with it.
            MemoryBlock block;
            AudioProcessor::copyXmlToBinary (*xml, block);
            proc.setStateInformation (block.getData(), (int) block.getSize());
        }
    toast ("Loaded preset \"" + file.getFileNameWithoutExtension() + "\"");
    pushState();
}

void DrumshiftEditor::handleDeletePreset (const var& payload)
{
    const File file (payload.getProperty ("path", "").toString());
    if (file.existsAsFile() && file.hasFileExtension ("dspreset"))
        file.deleteFile();
    sendPresetList();
}

void DrumshiftEditor::handleUseFile (const var& payload)
{
    const File file (payload.getProperty ("path", "").toString());
    const int layer = jlimit (0, drumshift::VoiceEngine::kLayers - 1, (int) payload.getProperty ("layer", 0));
    if (! file.existsAsFile()) { toast ("File not found"); return; }

    if (proc.loadSlotFromFile (layer, file))
        toast (file.getFileNameWithoutExtension() + " on channel " + String (layer + 1));
    else
        toast ("Could not load " + file.getFileName() + " (unsupported, silent, or longer than 30 s)");
    pushState();
}

void DrumshiftEditor::handleAuditionPath (const var& payload)
{
    const File file (payload.getProperty ("path", "").toString());
    if (! file.existsAsFile()) return;
    std::vector<float> output;
    if (loadFileMono (file, output))
        proc.previewSample (std::move (output));
    else
        toast ("Could not preview " + file.getFileName());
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
    obj->setProperty ("outPeak", proc.outputPeak.exchange (0.0f, std::memory_order_relaxed));

    // Sample slots: the processor is the single source of truth, so the page
    // shows what is really loaded even after the window was closed/reopened.
    Array<var> slots;
    for (int l = 0; l < drumshift::VoiceEngine::kLayers; ++l)
    {
        auto* sv = new DynamicObject();
        sv->setProperty ("name", proc.getSlotName (l));
        sv->setProperty ("path", proc.getSlotPath (l));
        slots.add (var (sv));
    }
    obj->setProperty ("slots", slots);

    // New peak pairs since the last frame.
    const int64_t peakNow = proc.peakWriteIdx.load (std::memory_order_acquire);
    if (includeAll)
        lastPeakSent = std::max<int64_t> (0, peakNow - DrumshiftProcessor::kPeakRing / 2);
    Array<var> peaks;
    for (int64_t w = std::max (lastPeakSent, peakNow - DrumshiftProcessor::kPeakRing);
         w < peakNow; ++w)
    {
        const size_t base = (size_t) ((w % DrumshiftProcessor::kPeakRing) * 3);
        peaks.add (proc.peakRing[base]);
        peaks.add (proc.peakRing[base + 1]);
        peaks.add (proc.peakRing[base + 2]);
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
            // First run: no folder chosen yet — fall back to the studio default
            // (Documents/Amanorsac Studio/DRUMSHIFT/Samples) so the browser is
            // never empty, and remember it like any other chosen folder.
            if (! File (proc.getSampleFolder()).isDirectory())
                proc.setSampleFolder (defaultSampleFolder().getFullPathName());
            listDirectory (File (proc.getSampleFolder()));
            sendPresetList();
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
            proc.clearSlot ((int) payload.getProperty ("layer", -1));
            pushState();
        })
        .withEventListener ("ds_search", [this] (const var& payload)
        {
            handleSearch (payload);
        })
        .withEventListener ("ds_pickFolder", [this] (const var&)
        {
            handlePickFolder();
        })
        .withEventListener ("ds_openDir", [this] (const var& payload)
        {
            handleOpenDir (payload);
        })
        .withEventListener ("ds_savePreset", [this] (const var& payload)
        {
            handleSavePreset (payload);
        })
        .withEventListener ("ds_loadPreset", [this] (const var& payload)
        {
            handleLoadPreset (payload);
        })
        .withEventListener ("ds_deletePreset", [this] (const var& payload)
        {
            handleDeletePreset (payload);
        })
        .withEventListener ("ds_useFile", [this] (const var& payload)
        {
            handleUseFile (payload);
        })
        .withEventListener ("ds_auditionPath", [this] (const var& payload)
        {
            handleAuditionPath (payload);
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

    setResizable (false, false);
    setSize (1040, 700);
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
