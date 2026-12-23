# DRUMSHIFT native plugin build (Claude-owned root build per spec §0.2).
cmake_minimum_required(VERSION 3.22)

# macOS: universal (Apple Silicon + Intel) builds, macOS 11 or later. Must be
# set before project().
if(APPLE)
    set(CMAKE_OSX_DEPLOYMENT_TARGET "11.0" CACHE STRING "")
    set(CMAKE_OSX_ARCHITECTURES "arm64;x86_64" CACHE STRING "")
endif()

if(POLICY CMP0205)
    cmake_policy(SET CMP0205 NEW)
endif()
project(DRUMSHIFT VERSION 0.3.1 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# WebView2 SDK. JUCE's finder expects a parent directory containing a folder
# whose name includes Microsoft.Web.WebView2, while NuGet's normal cache uses
# package-name/version nesting. Build a stable view of the installed package so
# clean configurations remain reproducible without a machine-specific copy.
if(WIN32 AND NOT DEFINED JUCE_WEBVIEW2_PACKAGE_LOCATION)
    file(GLOB WEBVIEW2_VERSIONS
        "$ENV{USERPROFILE}/.nuget/packages/microsoft.web.webview2/*")
    if(NOT WEBVIEW2_VERSIONS)
        message(FATAL_ERROR
            "Microsoft.Web.WebView2 NuGet package not found. Install it before building DRUMSHIFT.")
    endif()
    list(SORT WEBVIEW2_VERSIONS COMPARE NATURAL ORDER DESCENDING)
    list(GET WEBVIEW2_VERSIONS 0 WEBVIEW2_VERSION_DIR)
    set(WEBVIEW2_VIEW "${CMAKE_BINARY_DIR}/webview2-packages")
    file(MAKE_DIRECTORY "${WEBVIEW2_VIEW}")
    file(CREATE_LINK "${WEBVIEW2_VERSION_DIR}"
        "${WEBVIEW2_VIEW}/Microsoft.Web.WebView2" SYMBOLIC COPY_ON_ERROR)
    set(JUCE_WEBVIEW2_PACKAGE_LOCATION "${WEBVIEW2_VIEW}")
endif()

# JUCE checkout location (JUCE 9 at C:/JUCE; override with -DJUCE_DIR=...).
if(NOT DEFINED JUCE_DIR)
    if(DEFINED ENV{JUCE_DIR})
        set(JUCE_DIR "$ENV{JUCE_DIR}")
    else()
        set(JUCE_DIR "C:/JUCE")
    endif()
endif()

# Windows: VST3 + Standalone. macOS adds an Audio Unit for Logic/GarageBand.
set(DRUMSHIFT_FORMATS VST3 Standalone)
if(APPLE)
    list(APPEND DRUMSHIFT_FORMATS AU)
endif()
add_subdirectory(${JUCE_DIR} ${CMAKE_BINARY_DIR}/juce EXCLUDE_FROM_ALL)

juce_add_plugin(DrumshiftPlugin
    PRODUCT_NAME "DRUMSHIFT"
    ICON_BIG "${CMAKE_CURRENT_SOURCE_DIR}/Resources/icon.png"
    COMPANY_NAME "Amanorsac Studio"
    BUNDLE_ID com.amanorsac.drumshift
    PLUGIN_MANUFACTURER_CODE Amnr
    PLUGIN_CODE Dsft
    FORMATS ${DRUMSHIFT_FORMATS}
    HARDENED_RUNTIME_ENABLED TRUE
    HARDENED_RUNTIME_OPTIONS "com.apple.security.device.audio-input"
    MICROPHONE_PERMISSION_ENABLED TRUE
    MICROPHONE_PERMISSION_TEXT "DRUMSHIFT listens to your audio input to detect drum hits."
    IS_SYNTH FALSE
    NEEDS_MIDI_INPUT FALSE
    NEEDS_MIDI_OUTPUT TRUE
    NEEDS_WEBVIEW2 TRUE
    COPY_PLUGIN_AFTER_BUILD FALSE
    VST3_CATEGORIES Fx Drum
)

# Approved web UI (built with `npm run build`) embedded into the editor.
file(GLOB DIST_ASSETS ${CMAKE_CURRENT_SOURCE_DIR}/dist/assets/*)
if(NOT EXISTS ${CMAKE_CURRENT_SOURCE_DIR}/dist/index.html OR DIST_ASSETS STREQUAL "")
    message(FATAL_ERROR "dist/ missing — run `npm run build` before configuring the native build.")
endif()
juce_add_binary_data(DrumshiftWebUI SOURCES
    ${CMAKE_CURRENT_SOURCE_DIR}/dist/index.html
    ${DIST_ASSETS}
)

target_sources(DrumshiftPlugin PRIVATE
    Source/Plugin/Processor/PluginProcessor.cpp
    Source/Plugin/Editor/PluginEditor.cpp
    Source/Plugin/Standalone/StandaloneApp.cpp
)

target_compile_definitions(DrumshiftPlugin PRIVATE
    JUCE_WEB_BROWSER=1
    JUCE_USE_WIN_WEBVIEW2=1
    JUCE_USE_CURL=0
    JUCE_VST3_CAN_REPLACE_VST2=0
    JUCE_USE_CUSTOM_PLUGIN_STANDALONE_APP=1
)

# Licensing: on for every release build. -DDRUMSHIFT_LICENSING=OFF makes an
# unlocked developer build that never contacts the licence server.
option(DRUMSHIFT_LICENSING "Require an Amanorsac licence key" ON)
if(WIN32)
    # The licence code includes <windows.h> (DPAPI); keep its min/max macros
    # away from JUCE and std::numeric_limits.
    target_compile_definitions(DrumshiftPlugin PRIVATE NOMINMAX)
endif()
if(DRUMSHIFT_LICENSING)
    target_compile_definitions(DrumshiftPlugin PRIVATE DRUMSHIFT_LICENSING=1)
else()
    target_compile_definitions(DrumshiftPlugin PRIVATE DRUMSHIFT_LICENSING=0)
endif()
if(APPLE)
    # LicenseCrypto.h: SecKey signature verification, hardware UUID.
    target_link_libraries(DrumshiftPlugin PRIVATE "-framework Security" "-framework IOKit")
endif()

target_link_libraries(DrumshiftPlugin PRIVATE
    DrumshiftWebUI
    juce::juce_audio_utils
    juce::juce_gui_extra
    juce::juce_cryptography   # SHA-256 for verifying signed licence proofs
    PUBLIC
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags
)

# Engine unit test — plain C++, no JUCE dependency (Tests/Engine, Claude-owned).
enable_testing()
add_executable(detector_test tests/Engine/detector_test.cpp)
target_include_directories(detector_test PRIVATE Source)
add_test(NAME detector_test COMMAND detector_test)

# Processor test: the real AudioProcessor driven like a host (file -> slot ->
# processBlock -> audible sample). Links the plugin's shared code.
add_executable(processor_test tests/Plugin/processor_test.cpp)
target_include_directories(processor_test PRIVATE Source $<TARGET_PROPERTY:DrumshiftPlugin,INCLUDE_DIRECTORIES>)
target_compile_definitions(processor_test PRIVATE $<TARGET_PROPERTY:DrumshiftPlugin,COMPILE_DEFINITIONS>)
target_link_libraries(processor_test PRIVATE DrumshiftPlugin)
add_test(NAME processor_test COMMAND processor_test)
