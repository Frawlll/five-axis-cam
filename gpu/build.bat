@echo off
rem Builds the CUDA engine into bin\cam-gpu-engine.exe.
rem Needs the CUDA Toolkit and Visual Studio C++ build tools.
setlocal
set "HERE=%~dp0"
set "OUT=%HERE%..\bin"
if not exist "%OUT%" mkdir "%OUT%"

rem Newest CUDA toolkit (or the one CUDA_PATH points at).
set "CUDA="
if defined CUDA_PATH if exist "%CUDA_PATH%\bin\nvcc.exe" set "CUDA=%CUDA_PATH%"
if not defined CUDA for /d %%D in ("%ProgramFiles%\NVIDIA GPU Computing Toolkit\CUDA\v*") do if exist "%%~fD\bin\nvcc.exe" set "CUDA=%%~fD"
if not defined CUDA (
  echo The CUDA Toolkit was not found. Install it from https://developer.nvidia.com/cuda-downloads
  exit /b 1
)

rem Visual Studio 2022 C++ tools first; CUDA 13 accepts their compiler.
set "VS="
for %%E in (BuildTools Enterprise Professional Community) do if not defined VS if exist "%ProgramFiles(x86)%\Microsoft Visual Studio\2022\%%E\VC\Auxiliary\Build\vcvars64.bat" set "VS=%ProgramFiles(x86)%\Microsoft Visual Studio\2022\%%E"
for %%E in (Enterprise Professional Community) do if not defined VS if exist "%ProgramFiles%\Microsoft Visual Studio\2022\%%E\VC\Auxiliary\Build\vcvars64.bat" set "VS=%ProgramFiles%\Microsoft Visual Studio\2022\%%E"
for %%E in (BuildTools Enterprise Professional Community) do if not defined VS if exist "%ProgramFiles(x86)%\Microsoft Visual Studio\18\%%E\VC\Auxiliary\Build\vcvars64.bat" set "VS=%ProgramFiles(x86)%\Microsoft Visual Studio\18\%%E"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not defined VS if exist "%VSWHERE%" for /f "usebackq delims=" %%I in (`"%VSWHERE%" -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do if not defined VS set "VS=%%I"
if not defined VS (
  echo Visual Studio C++ build tools were not found. Install "Desktop development with C++".
  exit /b 1
)
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul

echo CUDA:   %CUDA%
echo VS:     %VS%
"%CUDA%\bin\nvcc.exe" -O3 -std=c++17 --use_fast_math -cudart static -Xcompiler "/EHsc /O2 /utf-8" ^
  "-gencode=arch=compute_75,code=[compute_75,sm_75]" -gencode=arch=compute_89,code=sm_89 ^
  -o "%OUT%\cam-gpu-engine.exe" "%HERE%src\engine.cu"
if errorlevel 1 (
  echo The GPU engine did not build. The CAM server will fall back to the CPU.
  exit /b 1
)
echo Built %OUT%\cam-gpu-engine.exe
exit /b 0
