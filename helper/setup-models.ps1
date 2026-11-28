# Download the large ONNX models that are not tracked by git (>50MB each).
#
#   powershell -ExecutionPolicy Bypass -File helper/setup-models.ps1
#   powershell -ExecutionPolicy Bypass -File helper/setup-models.ps1 -IncludeLarge   # +1.16GB
#
# Files come from this repo's GitHub release (tag: models-v1).
# Idempotent: existing files are skipped unless -Force.
# Pure ASCII on purpose (non-ASCII in .ps1 breaks under some code pages).

param(
  [string]$Proxy = '',          # optional, e.g. http://127.0.0.1:7891
  [string]$Tag = 'models-v1',
  [switch]$Force,
  [switch]$IncludeLarge         # also fetch the optional 1.16GB large CLIP
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # progress bar makes downloads ~10x slower

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$modelsDir = Join-Path $root 'models'
New-Item -ItemType Directory -Force -Path $modelsDir | Out-Null

$repo = 'EXarchive/dsh-screen-attention'
$base = "https://github.com/$repo/releases/download/$Tag"

# asset name in the release  ->  local path under helper/models
# optional = not required; the code degrades gracefully without it.
$items = @(
  @{ asset = 'yolov8m.onnx';                     local = 'yolov8m.onnx';                          mb = 99;   why = 'accurate object detection (infer accurate:true)'; optional = $false },
  @{ asset = 'chinese-clip-image_encoder.onnx';  local = 'chinese-clip/image_encoder.onnx';       mb = 329;  why = 'scene classification / character embedding (base)'; optional = $false },
  @{ asset = 'chinese-clip-large-image_encoder.onnx'; local = 'chinese-clip-large/image_encoder.onnx'; mb = 1160; why = 'scene / character embedding (large)'; optional = $true }
)

Write-Host ''
Write-Host '=== dsh-screen-attention / ONNX models ==='
Write-Host "target : $modelsDir"
Write-Host "source : $base"
Write-Host ''

$need = 0
$skippedOpt = 0
foreach ($it in $items) {
  $dst = Join-Path $modelsDir ($it.local -replace '/', '\')
  $parent = Split-Path -Parent $dst
  if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }

  if ((Test-Path $dst) -and (-not $Force)) {
    $have = [Math]::Round((Get-Item $dst).Length / 1MB, 1)
    Write-Host ("[skip] {0}  ({1} MB already present)" -f $it.local, $have)
    continue
  }

  if ($it.optional -and (-not $IncludeLarge)) {
    Write-Host ("[opt ] {0}  (~{1} MB)  skipped; pass -IncludeLarge to fetch it" -f $it.local, $it.mb)
    $skippedOpt++
    continue
  }

  $need++
  $url = "$base/$($it.asset)"
  Write-Host ("[get ] {0}  (~{1} MB)  {2}" -f $it.local, $it.mb, $it.why)
  $params = @{ Uri = $url; OutFile = $dst; UseBasicParsing = $true; TimeoutSec = 3600 }
  if ($Proxy) { $params['Proxy'] = $Proxy }
  try {
    Invoke-WebRequest @params
    $got = [Math]::Round((Get-Item $dst).Length / 1MB, 1)
    Write-Host ("        ok: {0} MB" -f $got)
  } catch {
    if (Test-Path $dst) { Remove-Item $dst -Force -ErrorAction SilentlyContinue }
    throw "download failed for $($it.local): $($_.Exception.Message)"
  }
}

Write-Host ''
if ($need -eq 0 -and $skippedOpt -eq 0) {
  Write-Host 'All models already present, nothing to do.'
} else {
  Write-Host "Done. downloaded=$need  skipped-optional=$skippedOpt"
}
Write-Host ''
Write-Host 'Missing = the feature degrades, it does not crash:'
Write-Host '  - no chinese-clip* : scene classification / character match unavailable'
Write-Host '  - no yolov8m       : infer accurate:true falls back to yolov8n'
