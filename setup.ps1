# One-shot setup for dsh-screen-attention.
#
#   powershell -ExecutionPolicy Bypass -File setup.ps1
#
# Steps:
#   1. check prerequisites (.NET SDK 10)
#   2. build the helper (helper/bin/Release/.../SaHelper.exe)
#   3. download the large ONNX models that git does not track
#   4. install the optional embedded VLM runtime (ollama + models, ~11GB)
#
# Every step is idempotent. Use -SkipVlm if you don't need local vision.
# Pure ASCII on purpose (non-ASCII in .ps1 breaks under some code pages).

param(
  [string]$Proxy = '',          # optional, e.g. http://127.0.0.1:7891
  [switch]$SkipVlm,             # skip the 11GB ollama + model install
  [switch]$SkipModels,          # skip the ONNX model download
  [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$helperDir = Join-Path $root 'helper'

function Step($n, $text) {
  Write-Host ''
  Write-Host ("=== [{0}] {1}" -f $n, $text)
}

Write-Host ''
Write-Host '########## dsh-screen-attention setup ##########'
Write-Host "repo: $root"

# ---------------- 1. prerequisites ----------------
Step 1 'prerequisites'
$dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
if (-not $dotnet) {
  throw 'dotnet not found. Install .NET SDK 10: https://dotnet.microsoft.com/download'
}
$ver = (& dotnet --version).Trim()
Write-Host "      dotnet $ver"
$sdkOk = $false
try {
  $list = & dotnet --list-sdks
  $sdkOk = ($list | Where-Object { $_ -match '^10\.' }).Count -gt 0
} catch { }
if (-not $sdkOk) {
  Write-Host '      WARNING: no .NET 10 SDK found. The helper targets net10.0-windows.'
  Write-Host '               build will likely fail; install .NET SDK 10 first.'
}

# ---------------- 2. build helper ----------------
if ($SkipBuild) {
  Step 2 'build helper (skipped)'
} else {
  Step 2 'build helper'
  Push-Location $helperDir
  try {
    # NOTE: do NOT let stderr become a terminating error here. `dotnet build` writes
    # progress/warnings to stderr; under $ErrorActionPreference='Stop' the first such
    # line aborts the whole setup with "NativeCommandError" even though the build is
    # fine. Keep Continue and check $LASTEXITCODE explicitly (same fix as
    # rebuild-install.ps1).
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & dotnet build -c Release --nologo 2>&1 | ForEach-Object { "      $_" }
    $buildCode = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($buildCode -ne 0) { throw "dotnet build failed with exit code $buildCode" }
  } finally {
    Pop-Location
  }
  $exe = Get-ChildItem (Join-Path $helperDir 'bin/Release') -Recurse -Filter 'SaHelper.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $exe) { throw 'SaHelper.exe not found after build' }
  Write-Host "      ok: $($exe.FullName)"

  # Also copy into LOCALAPPDATA: an npm/tarball-installed plugin is NOT in the repo layout,
  # so it only finds the helper under %LOCALAPPDATA%\sa-screen-attention\helper\bin\...
  #
  # WARNING: do NOT copy it under ~/.dsh. DSH puts an
  # `Everyone: Deny DeleteSubdirectoriesAndFiles` rule on ~/.dsh (to prevent accidental
  # deletion) and subdirectories INHERIT it. The helper's screenshot path saves a temp
  # JPEG with GDI+, reads it back, then deletes it -- the delete is denied, so it fails
  # with "jpeg encode failed st=0 hr=0 saveHr=7 dirWritable=False" even though the
  # directory itself is perfectly writable. Same binary, different location:
  # %TEMP% / user home / repo -> works; ~/.dsh/... -> always fails.
  $userHelper = Join-Path $env:LOCALAPPDATA 'sa-screen-attention\helper\bin\Release'
  Write-Host "      copying helper to LOCALAPPDATA: $userHelper"
  New-Item -ItemType Directory -Force -Path $userHelper | Out-Null
  $builtVer = Split-Path $exe.DirectoryName -Leaf   # e.g. net10.0-windows10.0.26100.0
  $userVerDir = Join-Path $userHelper $builtVer
  New-Item -ItemType Directory -Force -Path $userVerDir | Out-Null
  Copy-Item (Join-Path $exe.DirectoryName '*') $userVerDir -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path (Join-Path $userVerDir 'SaHelper.exe')) {
    Write-Host "      ok: $userVerDir"
  } else {
    Write-Host '      WARNING: copy to LOCALAPPDATA failed; npm-installed plugin may not find helper'
  }
}

# ---------------- 3. ONNX models ----------------
if ($SkipModels) {
  Step 3 'ONNX models (skipped)'
} else {
  Step 3 'ONNX models (large ones not in git)'
  $a1 = @('-ExecutionPolicy', 'Bypass', '-File', (Join-Path $helperDir 'setup-models.ps1'))
  if ($Proxy) { $a1 += @('-Proxy', $Proxy) }
  & powershell @a1
  if ($LASTEXITCODE -ne 0) { throw "setup-models.ps1 failed with exit code $LASTEXITCODE" }
}

# ---------------- 4. VLM runtime ----------------
if ($SkipVlm) {
  Step 4 'embedded VLM runtime (skipped)'
  Write-Host '      VLM tools (look understand / narrate) will be unavailable.'
} else {
  Step 4 'embedded VLM runtime (ollama + 2 models, ~11GB)'
  $a2 = @('-ExecutionPolicy', 'Bypass', '-File', (Join-Path $root 'permission-plugin/vendor/setup-runtime.ps1'))
  if ($Proxy) { $a2 += @('-Proxy', $Proxy) }
  & powershell @a2
  if ($LASTEXITCODE -ne 0) { throw "setup-runtime.ps1 failed with exit code $LASTEXITCODE" }
}

# ---------------- 5. register into DSH ----------------
Step 5 'register plugin into DSH'
$pluginDir = Join-Path $root 'permission-plugin'
if (-not (Test-Path (Join-Path $pluginDir 'package.json'))) {
  throw "permission-plugin/package.json not found at $pluginDir"
}
$dshCmd = Get-Command dsh -ErrorAction SilentlyContinue
if (-not $dshCmd) {
  Write-Host '      WARNING: dsh command not found in PATH.'
  Write-Host '               Register manually after installing DSH:'
  Write-Host ('               dsh plugin add "' + $pluginDir + '"')
} else {
  Write-Host "      registering: $pluginDir"
  # dsh plugin add forwards to pnpm add; a local path becomes a link:
  $reg = & dsh plugin add $pluginDir 2>&1
  $reg | ForEach-Object { "      $_" }
  if ($LASTEXITCODE -ne 0) {
    Write-Host ''
    Write-Host '      registration failed. Common causes:'
    Write-Host '        - dsh profile not initialized yet (run dsh once, then retry)'
    Write-Host '        - pnpm unavailable (dsh bundles it; check dsh --version)'
    Write-Host ('      manual command: dsh plugin add "' + $pluginDir + '"')
  } else {
    Write-Host '      ok: plugin registered (linked to this folder)'
  }
}

Write-Host ''
Write-Host '########## done ##########'
Write-Host ''
Write-Host 'Restart DSH to load the plugin (tool registry is snapshotted at startup):'
Write-Host '  1) taskkill /IM node.exe /F'
Write-Host '  2) start DSH again (DshLauncher or run-dsh.bat)'
Write-Host ''
Write-Host 'Sanity check after restart (in a DSH session):'
Write-Host '      saperm_health                 -> helper online + display scale + guidance'
Write-Host '      saperm_look {mode:"read"}     -> local OCR works'
Write-Host '      saperm_look {mode:"understand"} -> VLM works (needs step 4)'
Write-Host ''
