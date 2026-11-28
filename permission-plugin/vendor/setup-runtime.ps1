# Setup embedded VLM runtime for dsh-screen-attention.
#
# One command after git clone:
#     powershell -ExecutionPolicy Bypass -File permission-plugin/vendor/setup-runtime.ps1
#
# It downloads the portable ollama build -> unzips into vendor/ollama
# -> pulls two vision models into vendor/models.
# Idempotent: existing steps are skipped, safe to re-run.
# Pure ASCII on purpose: non-ASCII in a .ps1 breaks under some code pages.

param(
  [string]$Proxy = '',          # optional, e.g. http://127.0.0.1:7891 for slow cross-border links
  [switch]$Force                # re-download / re-pull
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar makes Invoke-WebRequest ~10x slower

# script lives in vendor/ itself, so its own dir IS the vendor dir
$vendor = Split-Path -Parent $MyInvocation.MyCommand.Path
$ollamaDir = Join-Path $vendor 'ollama'
$modelsDir = Join-Path $vendor 'models'
New-Item -ItemType Directory -Force -Path $ollamaDir, $modelsDir | Out-Null

Write-Host ''
Write-Host '=== dsh-screen-attention / embedded VLM runtime ==='
Write-Host "vendor : $vendor"
Write-Host ''

# ---- 1. portable ollama ----
$exe = Join-Path $ollamaDir 'ollama.exe'
if ((Test-Path $exe) -and (-not $Force)) {
  Write-Host '[1/3] ollama.exe already present, skip download'
} else {
  $zip = Join-Path $env:TEMP 'ollama-windows-amd64.zip'
  if ((Test-Path $zip) -and (-not $Force)) {
    Write-Host "[1/3] reuse existing $zip"
  } else {
    $url = 'https://ollama.com/download/ollama-windows-amd64.zip'
    Write-Host "[1/3] downloading $url"
    $params = @{ Uri = $url; OutFile = $zip; UseBasicParsing = $true }
    if ($Proxy) { $params['Proxy'] = $Proxy }
    Invoke-WebRequest @params
    $mb = [Math]::Round((Get-Item $zip).Length / 1MB, 1)
    Write-Host "      downloaded: $mb MB"
  }
  Write-Host '[1/3] unzipping ...'
  Expand-Archive -Path $zip -DestinationPath $ollamaDir -Force
}
if (-not (Test-Path $exe)) { throw "ollama.exe not found after unzip: $exe" }
Write-Host "      ollama: $exe"

# ---- 2. start serve (temporary, only for pulling) ----
$env:OLLAMA_MODELS = $modelsDir
$env:OLLAMA_HOST = '127.0.0.1:11434'
$alive = $false
try { Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/tags' -TimeoutSec 2 | Out-Null; $alive = $true } catch {}
if (-not $alive) {
  Write-Host '[2/3] starting ollama serve ...'
  $q = 'set OLLAMA_MODELS=' + $modelsDir + ' && start "" /B "' + $exe + '" serve'
  Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd /c ' + $q } | Out-Null
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 700
    try { Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/tags' -TimeoutSec 2 | Out-Null; $alive = $true; break } catch {}
  }
} else {
  Write-Host '[2/3] ollama serve already running'
}
if (-not $alive) { throw 'ollama not ready within 30s (is port 11434 taken?)' }

# ---- 3. pull models ----
# Two roles: qwen3-vl:4b for image understanding; qwen2.5vl:3b (no thinking) for live narration.
$models = @(
  @{ tag = 'qwen3-vl:4b';  why = 'image understanding' },
  @{ tag = 'qwen2.5vl:3b'; why = 'live narration (no thinking, 6-10x faster)' }
)
foreach ($m in $models) {
  Write-Host "[3/3] pulling $($m.tag)  ($($m.why))"
  & $exe pull $m.tag
  if ($LASTEXITCODE -ne 0) { throw "pull failed: $($m.tag)" }
}

Write-Host ''
Write-Host '=== done ==='
Write-Host "models: $modelsDir"
$total = [Math]::Round(((Get-ChildItem $modelsDir -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum / 1GB), 2)
Write-Host "models size: $total GB"
Write-Host ''
Write-Host 'The plugin starts ollama silently when a VLM tool is used, and recycles it on DSH exit.'
Write-Host 'No manual startup needed.'
