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
    & dotnet build -c Release --nologo 2>&1 | ForEach-Object { "      $_" }
    if ($LASTEXITCODE -ne 0) { throw "dotnet build failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }
  $exe = Get-ChildItem (Join-Path $helperDir 'bin/Release') -Recurse -Filter 'SaHelper.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $exe) { throw 'SaHelper.exe not found after build' }
  Write-Host "      ok: $($exe.FullName)"
}

# ---------------- 3. ONNX models ----------------
if ($SkipModels) {
  Step 3 'ONNX models (skipped)'
} else {
  Step 3 'ONNX models (large ones not in git)'
  $a1 = @('-ExecutionPolicy', 'Bypass', '-File', (Join-Path $helperDir 'setup-models.ps1'))
  if ($Proxy) { $a1 += @('-Proxy', $Proxy) }
  & powershell @args1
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
  & powershell @args2
  if ($LASTEXITCODE -ne 0) { throw "setup-runtime.ps1 failed with exit code $LASTEXITCODE" }
}

# ---------------- done ----------------
Write-Host ''
Write-Host '########## done ##########'
Write-Host ''
Write-Host 'Next: install the plugin into DSH'
Write-Host '      dsh plugin add <path or npm name of permission-plugin>'
Write-Host ''
Write-Host 'Sanity check after DSH restart (in a session):'
Write-Host '      saperm_health   -> helper online, models list, scheme'
Write-Host '      saperm_look {mode:"read"}   -> local OCR works'
Write-Host '      saperm_look {mode:"understand"} -> VLM works (needs step 4)'
Write-Host ''
