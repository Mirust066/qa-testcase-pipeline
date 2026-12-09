param(
  [switch]$SkipBuild,
  [switch]$NoSandbox
)

# YellowStrip launcher.
#
# Why this script exists: launching electron.exe from inside this workspace
# (some agent/tool workdirs) makes Chromium crash during startup. Copying the
# runtime to %LOCALAPPDATA%\YellowStrip\runtime and launching from there works.
# Keep this file ASCII-only: Windows PowerShell 5.1 reads .ps1 as ANSI.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$base = Join-Path $env:LOCALAPPDATA 'YellowStrip'
$stage = Join-Path $base 'app'
$runtime = Join-Path $base 'runtime'
$exe = Join-Path $runtime 'electron.exe'

if (-not $SkipBuild) {
  Write-Host '[1/4] build renderer'
  Push-Location $root
  try {
    & node 'node_modules/vite/bin/vite.js' build
    if ($LASTEXITCODE -ne 0) { throw 'renderer build failed' }
    Write-Host '[2/4] build main process'
    & node 'scripts/build.mjs'
    if ($LASTEXITCODE -ne 0) { throw 'main build failed' }
  } finally {
    Pop-Location
  }
} else {
  Write-Host '[1/4] skip build'
}

if (-not (Test-Path $exe)) {
  $src = Join-Path $root 'node_modules\electron\dist'
  if (-not (Test-Path $src)) { throw 'electron runtime missing, run npm install first' }
  Write-Host '[3/4] copy electron runtime to' $runtime '(one time, ~300MB)'
  New-Item -ItemType Directory -Force -Path $runtime | Out-Null
  Copy-Item -Recurse -Force (Join-Path $src '*') $runtime
} else {
  Write-Host '[3/4] runtime ready'
}

Write-Host '[4/4] stage app files'
New-Item -ItemType Directory -Force -Path $stage | Out-Null
foreach ($d in @('dist', 'assets')) {
  $target = Join-Path $stage $d
  if (Test-Path $target) { Remove-Item -Recurse -Force $target }
  Copy-Item -Recurse (Join-Path $root $d) $target
}
$koffiTarget = Join-Path $stage 'node_modules\koffi'
if (-not (Test-Path $koffiTarget)) {
  New-Item -ItemType Directory -Force -Path (Split-Path $koffiTarget -Parent) | Out-Null
  Copy-Item -Recurse (Join-Path $root 'node_modules\koffi') $koffiTarget
}
Copy-Item -Force (Join-Path $root 'package.json') (Join-Path $stage 'package.json')

$arguments = @($stage)
if ($NoSandbox) { $arguments += '--no-sandbox' }

Write-Host 'launch:' $exe $stage
Start-Process -FilePath $exe -ArgumentList $arguments -WorkingDirectory $stage
