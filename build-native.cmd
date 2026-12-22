@echo off
rem Local developer build. Unlocked by default; run "set DS_LICENSING=ON" first to
rem build with the licence gate exactly as the GitHub release does.
if "%DS_LICENSING%"=="" set DS_LICENSING=OFF
call "C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
set PATH=C:\Program Files\Microsoft Visual Studio\18\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin;C:\Program Files\Microsoft Visual Studio\18\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja;%PATH%
cmake -S . -B %LOCALAPPDATA%\Temp\drumshift-native -G Ninja -DCMAKE_BUILD_TYPE=Release -DDRUMSHIFT_LICENSING=%DS_LICENSING% "-UWebView2_*"
if errorlevel 1 exit /b 1
cmake --build %LOCALAPPDATA%\Temp\drumshift-native --target detector_test processor_test DrumshiftPlugin_VST3 DrumshiftPlugin_Standalone
