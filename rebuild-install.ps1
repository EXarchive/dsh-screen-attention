# Rebuild the plugin tarball and reinstall it into the DSH profile.
# This is the "two-track" loop: develop in source -> install as a REAL package ->
# reproduce the bug a real user would hit -> fix source -> repeat.
#
#   powershell -ExecutionPolicy Bypass -File rebuild-install.ps1
#   powershell -ExecutionPolicy Bypass -File rebuild-install.ps1 -Profile web -Bump patch
#
# Why this exists: the dev setup is `link:` (symlink to source). In link mode the
# whole directory is visible, so bugs like "static import points at a folder that
# is not shipped" or "helper path resolves outside the package" NEVER show up.
# Installing a real tarball reproduces them immediately.
#
# Pure ASCII on purpose (non-ASCII in .ps1 breaks under some code pages).

param(
  [string]$Profile = 'web',
  [ValidateSet('none', 'patch', 'minor', 'major')]
  [string]$Bump = 'none',
  [switch]$SkipPack,
  [switch]$KeepTarball
)

# Do NOT use 'Stop' here: npm/pnpm/dsh all write progress and warnings to stderr,
# and under 'Stop' any stderr line becomes a terminating NativeCommandError.
# Instead we keep 'Continue' and check $LASTEXITCODE explicitly after each native call.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$pluginDir = Join-Path $root 'permission-plugin'
$pkgPath = Join-Path $pluginDir 'package.json'

function Step($n, $text) {
  Write-Host ''
  Write-Host ("=== [{0}] {1}" -f $n, $text)
}

Write-Host ''
Write-Host '########## rebuild + install ##########'
Write-Host "plugin : $pluginDir"
Write-Host "profile: $Profile"

# ---------------- 1. bump version ----------------
# NOTE: do NOT use ConvertFrom-Json on this package.json. PowerShell 5.1 chokes on it
# (the "." key inside "exports" plus the nested dsh.bundle block). Use node to read/write.
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'   # node writes warnings to stderr; don't turn them into terminating errors
Step 1 "version (bump=$Bump)"
# Use the absolute path: the script may be launched from any cwd, and `require('./package.json')`
# resolves against the process cwd, not the script location.
$pkgJson = Join-Path $pluginDir 'package.json'
$pkgJsonJs = $pkgJson.Replace('\', '/')
$nodeName = & node -p "require('$pkgJsonJs').name" 2>$null
$nodeVer = & node -p "require('$pkgJsonJs').version" 2>$null
$nodeName = if ($nodeName) { ($nodeName | Select-Object -Last 1).Trim() } else { '' }
$nodeVer = if ($nodeVer) { ($nodeVer | Select-Object -Last 1).Trim() } else { '' }
$ErrorActionPreference = $prevEap
if (-not $nodeName -or -not $nodeVer) { throw "failed to read package.json via node: $pkgJson" }
$pkgName = $nodeName
$oldVer = $nodeVer
if ($Bump -ne 'none') {
  # Use `npm version` rather than hand-rolled string replacement:
  # the previous node -e approach reported success while silently not matching
  # (PowerShell mangles the escaped quotes), so the version stayed the same and
  # the following pack step looked for a tarball with the wrong name.
  Push-Location $pluginDir
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $bumpOut = & npm version $Bump --no-git-tag-version --allow-same-version 2>&1
  $bumpCode = $LASTEXITCODE
  $ErrorActionPreference = $prevEap
  Pop-Location
  if ($bumpCode -ne 0) { throw "npm version failed: $($bumpOut -join ' ')" }
  # read it back instead of trusting our own arithmetic
  $verNow = & node -p "require('$pkgJsonJs').version"
  $ver = if ($verNow) { ($verNow | Select-Object -Last 1).Trim() } else { '' }
  if (-not $ver -or $ver -eq $oldVer) { throw "version did not change (still $oldVer)" }
  Write-Host "      $oldVer -> $ver"
} else {
  Write-Host "      keep $oldVer"
  $ver = $oldVer
}

# ---------------- 2. pack ----------------
$tgz = Join-Path $pluginDir ("{0}-{1}.tgz" -f $pkgName, $ver)
if ($SkipPack) {
  Step 2 'pack (skipped)'
  if (-not (Test-Path $tgz)) { throw "tarball not found: $tgz" }
} else {
  Step 2 'pack'
  Remove-Item (Join-Path $pluginDir '*.tgz') -Force -ErrorAction SilentlyContinue
  Push-Location $pluginDir
  try {
    & npm pack 2>&1 | ForEach-Object { "      $_" }
    if ($LASTEXITCODE -ne 0) { throw "npm pack failed with exit code $LASTEXITCODE" }
  } finally { Pop-Location }
  if (-not (Test-Path $tgz)) { throw "expected tarball missing: $tgz" }
  $kb = [Math]::Round((Get-Item $tgz).Length / 1KB, 1)
  Write-Host "      ok: $(Split-Path $tgz -Leaf)  ($kb KB)"
}

# ---------------- 3. sanity: no exam in tarball ----------------
Step 3 'sanity: tarball must not contain local-exam'
$tmp = Join-Path $env:TEMP ('pkgcheck-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  & tar -xzf $tgz -C $tmp 2>&1 | Out-Null
  $leak = Get-ChildItem (Join-Path $tmp 'package') -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match 'local-exam|lib[\\/]exam' }
  if ($leak) {
    Write-Host '      ERROR: tarball contains exercise-related module:' -ForegroundColor Red
    $leak | ForEach-Object { Write-Host ('        ' + $_.FullName) }
    throw 'refusing to install a tarball that ships local-exam'
  }
  $n = (Get-ChildItem (Join-Path $tmp 'package') -Recurse -File).Count
  Write-Host "      ok: $n files, no local-exam"
} finally {
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

# ---------------- 4. remove old install ----------------
Step 4 'remove previous install'
$rem = & dsh plugin --profile $Profile remove $pkgName 2>&1
$rem | ForEach-Object { "      $_" }
Write-Host '      (a "not found" here is fine on first run)'

# ---------------- 5. install tarball ----------------
Step 5 'install tarball'
$add = & dsh plugin --profile $Profile add $tgz 2>&1
$add | ForEach-Object { "      $_" }
if ($LASTEXITCODE -ne 0) {
  throw "dsh plugin add failed with exit code $LASTEXITCODE"
}

# ---------------- 6. verify installed layout ----------------
Step 6 'verify installed layout'
$nm = Join-Path $env:USERPROFILE ('.dsh\profiles\' + $Profile + '\node_modules\' + $pkgName)
if (-not (Test-Path $nm)) { throw "installed dir not found: $nm" }
$item = Get-Item $nm
$linkType = if ($item.LinkType) { $item.LinkType } else { 'real-dir' }
$files = Get-ChildItem $nm -Recurse -File -ErrorAction SilentlyContinue
Write-Host "      path     : $nm"
Write-Host "      linkType : $linkType"
Write-Host "      files    : $($files.Count)"
if ($linkType -ne 'real-dir') {
  Write-Host '      WARNING: still a symlink, not a real install' -ForegroundColor Yellow
}
$hasExam = $files | Where-Object { $_.FullName -match 'local-exam' } | Select-Object -First 1
if ($hasExam) { Write-Host '      WARNING: local-exam present in installed dir' -ForegroundColor Yellow }

# ---------------- 7. helper presence ----------------
Step 7 'helper availability'
# LOCALAPPDATA first: that is where the npm-installed plugin looks, and it is the only
# location that works -- ~/.dsh carries an inherited `Everyone Deny DeleteSubdirectoriesAndFiles`
# rule which breaks the helper's temp-JPEG round trip.
$helperCandidates = @(
  (Join-Path $env:LOCALAPPDATA 'sa-screen-attention\helper\bin\Release\net10.0-windows10.0.26100.0\SaHelper.exe'),
  (Join-Path $root 'helper\bin\Release\net10.0-windows10.0.26100.0\SaHelper.exe')
)
$found = $helperCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($found) {
  Write-Host "      ok: $found"
} else {
  Write-Host '      WARNING: SaHelper.exe not found in either location.' -ForegroundColor Yellow
  Write-Host '               run setup.ps1 first (it builds helper and copies to LOCALAPPDATA)'
}

if (-not $KeepTarball) {
  Remove-Item $tgz -Force -ErrorAction SilentlyContinue
  Write-Host ''
  Write-Host '      (tarball removed; pass -KeepTarball to keep it)'
}

Write-Host ''
Write-Host '########## done ##########'
Write-Host ''
Write-Host 'Next: restart DSH so the new tool registry loads'
Write-Host '  1) taskkill /IM node.exe /F'
Write-Host '  2) start DSH again'
Write-Host ''
Write-Host 'To go back to live-editing (link mode):'
Write-Host ("  dsh plugin --profile {0} add `"{1}`"" -f $Profile, $pluginDir)
Write-Host ''
