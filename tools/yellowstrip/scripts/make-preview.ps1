# Compose docs/preview.png from the widget captures produced by YSTRIP_CAPTURE=1.
# ASCII only: Windows PowerShell 5.1 reads .ps1 files as ANSI.

param(
  [string]$Shots = (Join-Path $PSScriptRoot '..\shots'),
  [string]$Out = (Join-Path $PSScriptRoot '..\docs\preview.png')
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$index = Join-Path $Shots 'files.json'
if (-not (Test-Path $index)) { throw "missing $index (run the app with YSTRIP_CAPTURE set)" }
$files = Get-Content $index -Raw | ConvertFrom-Json

# files.json follows widget creation order: todo, calendar, notes, clock, then control
$todo = $files[0]; $calendar = $files[1]; $notes = $files[2]; $clock = $files[3]

$W = 1148; $H = 690
$bmp = New-Object System.Drawing.Bitmap $W, $H
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$g.InterpolationMode = 'HighQualityBicubic'
$g.PixelOffsetMode = 'HighQuality'

$rect = New-Object System.Drawing.Rectangle 0, 0, $W, $H
$bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(255,38,41,50)), ([System.Drawing.Color]::FromArgb(255,13,14,18)), 60
$g.FillRectangle($bg, $rect)

$glow = New-Object System.Drawing.Drawing2D.GraphicsPath
$glow.AddEllipse(120, -240, 900, 700)
$gb = New-Object System.Drawing.Drawing2D.PathGradientBrush $glow
$gb.CenterColor = [System.Drawing.Color]::FromArgb(46, 120, 150, 255)
$gb.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 0, 0, 0))
$g.FillPath($gb, $glow)

function Place($path, $x, $y, $w) {
  if (-not $path) { return }
  $img = [System.Drawing.Image]::FromFile((Resolve-Path $path))
  $h = [int]($img.Height * ($w / $img.Width))
  $g.DrawImage($img, $x, $y, $w, $h)
  $img.Dispose()
}

Place $notes 40 46 300
Place $clock 40 386 300
Place $calendar 372 46 380
Place $todo 786 46 312

$g.Dispose()
New-Item -ItemType Directory -Force -Path (Split-Path $Out -Parent) | Out-Null
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "wrote $Out"
