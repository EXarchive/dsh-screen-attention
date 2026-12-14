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

# PowerShell 5.1 defaults to TLS 1.0; GitHub requires TLS 1.2+.
# Without this, Invoke-WebRequest fails with the notoriously vague
# "The underlying connection was closed: An unexpected error occurred on a send."
# It looks like a proxy/network problem
# and is not -- enabling TLS 1.2 fixes it.
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls11 -bor [Net.SecurityProtocolType]::Tls
} catch {
  Write-Host '      WARNING: could not raise TLS version; downloads may fail on PS 5.1'
}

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

  # Download with curl.exe, not Invoke-WebRequest.
  # On PowerShell 5.1, Invoke-WebRequest through a proxy fails on GitHub release
  # assets with "Received an unexpected EOF or 0 bytes from the transport stream"
  # (and before that, on TLS 1.0: "The underlying connection was closed") - both
  # look like proxy/network failures. curl.exe follows the 302 to
  # release-assets.githubusercontent.com and works fine with the same proxy.
  # curl.exe ships with Windows 10 1803+.
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    $ca = @('-L', '-sS', '--fail', '--retry', '3', '--retry-delay', '2', '-o', $dst, $url)
    if ($Proxy) { $ca += @('-x', $Proxy) }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & curl.exe @ca
    $cc = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($cc -eq 0 -and (Test-Path $dst)) {
      $got = [Math]::Round((Get-Item $dst).Length / 1MB, 1)
      Write-Host ("        ok: {0} MB (curl)" -f $got)
      continue
    }
    if (Test-Path $dst) { Remove-Item $dst -Force -ErrorAction SilentlyContinue }
    throw "download failed for $($it.local) (curl exit=$cc)"
  }

  # Fallback: Invoke-WebRequest (no curl.exe on this machine)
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
