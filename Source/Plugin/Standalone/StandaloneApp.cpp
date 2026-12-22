// DRUMSHIFT custom standalone shell. Replaces JUCE's default standalone
// window (title-bar "Options" button + yellow input-muted notification bar)
// with a bare chassis: native title bar and the plugin editor only. Audio
// device settings open from the editor's own gear button (ds_openSettings),
// keeping one settings entry consistent with the app design.

#include <juce_core/system/juce_TargetPlatform.h>
#include <juce_audio_plugin_client/detail/juce_IncludeModuleHeaders.h>
#include <juce_audio_devices/juce_audio_devices.h>
#include <juce_gui_extra/juce_gui_extra.h>
#include <juce_audio_utils/juce_audio_utils.h>
#include <juce_audio_plugin_client/Standalone/juce_StandaloneFilterWindow.h>

using namespace juce;

class DrumshiftStandaloneWindow final : public DocumentWindow
{
public:
    explicit DrumshiftStandaloneWindow (StandalonePluginHolder& h)
        : DocumentWindow ("DRUMSHIFT", Colour (0xff090a0b),
                          DocumentWindow::minimiseButton | DocumentWindow::maximiseButton
                              | DocumentWindow::closeButton),
          holder (h)
    {
        setUsingNativeTitleBar (true);
        editor.reset (holder.processor->createEditorIfNeeded());
        jassert (editor != nullptr);
        setContentNonOwned (editor.get(), true);
        setResizable (editor->isResizable(), false);
        centreWithSize (getWidth(), getHeight());
        setVisible (true);
    }

    ~DrumshiftStandaloneWindow() override
    {
        if (editor != nullptr)
        {
            holder.processor->editorBeingDeleted (editor.get());
            editor = nullptr;
        }
    }

    void closeButtonPressed() override
    {
        holder.savePluginState();
        JUCEApplication::getInstance()->systemRequestedQuit();
    }

private:
    StandalonePluginHolder& holder;
    std::unique_ptr<AudioProcessorEditor> editor;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (DrumshiftStandaloneWindow)
};

class DrumshiftStandaloneApp final : public JUCEApplication
{
public:
    const String getApplicationName() override    { return "DRUMSHIFT"; }
    const String getApplicationVersion() override { return JucePlugin_VersionString; }
    bool moreThanOneInstanceAllowed() override    { return true; }

    void initialise (const String&) override
    {
        PropertiesFile::Options options;
        options.applicationName = getApplicationName();
        options.filenameSuffix = ".settings";
        options.osxLibrarySubFolder = "Application Support";
        options.folderName = "DRUMSHIFT";
        appProperties.setStorageParameters (options);

        // A detect-and-replace tool needs its input audible by default; the
        // user's saved choice wins on later runs (gear -> Mute audio input).
        auto* settings = appProperties.getUserSettings();
        if (! settings->containsKey ("shouldMuteInput"))
            settings->setValue ("shouldMuteInput", false);

        holder = std::make_unique<StandalonePluginHolder> (settings, false);
        window = std::make_unique<DrumshiftStandaloneWindow> (*holder);
    }

    void shutdown() override
    {
        if (holder != nullptr)
            holder->savePluginState();
        window = nullptr;
        holder = nullptr;
        appProperties.saveIfNeeded();
    }

    void systemRequestedQuit() override { quit(); }

private:
    ApplicationProperties appProperties;
    std::unique_ptr<StandalonePluginHolder> holder;
    std::unique_ptr<DrumshiftStandaloneWindow> window;
};

juce::JUCEApplicationBase* juce_CreateApplication()
{
    return new DrumshiftStandaloneApp();
}
