# Regenerates the NutriScan AI icon set matching the web .brand-mark leaf logo.
# Requires Windows PowerShell + System.Drawing.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$outDir = Join-Path $PSScriptRoot '..\public\icons'
$outDir = [System.IO.Path]::GetFullPath($outDir)
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }

function New-RoundedPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function New-LeafIcon([int]$size, [bool]$rounded, [float]$glyphScale) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

  if (-not $rounded) {
    $g.Clear([System.Drawing.Color]::FromArgb(255, 56, 178, 122))
  } else {
    $g.Clear([System.Drawing.Color]::Transparent)
  }

  # Background matching web .brand-mark (--accent: #38B27A with subtle natural depth)
  $rect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
  $topColor = [System.Drawing.Color]::FromArgb(255, 62, 190, 131)
  $bottomColor = [System.Drawing.Color]::FromArgb(255, 46, 155, 105)
  $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, $topColor, $bottomColor, 90)

  if ($rounded) {
    $radius = $size * 0.24
    $bgPath = New-RoundedPath 0 0 $size $size $radius
    $g.FillPath($bgBrush, $bgPath)
    $bgPath.Dispose()
  } else {
    $g.FillRectangle($bgBrush, $rect)
  }
  $bgBrush.Dispose()

  # Map 24x24 web #i-leaf SVG viewBox centered with glyphScale
  $drawSize = $size * $glyphScale
  $offset = ($size - $drawSize) / 2.0
  $scale = $drawSize / 24.0

  $state = $g.Save()
  $g.TranslateTransform($offset, $offset)
  $g.ScaleTransform($scale, $scale)

  # Exact stroke matches .brand-mark .ico (--on-accent: #0E1110, stroke-width: 2)
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 14, 17, 16), 2.15)
  $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

  # SVG path 1: M20 4C12 4 5 8 5 15c0 3 2 5 5 5 7 0 10-7 10-16Z
  $leafPath = New-Object System.Drawing.Drawing2D.GraphicsPath
  $leafPath.AddBezier(20, 4, 12, 4, 5, 8, 5, 15)
  $leafPath.AddBezier(5, 15, 5, 18, 7, 20, 10, 20)
  $leafPath.AddBezier(10, 20, 17, 20, 20, 13, 20, 4)
  $leafPath.CloseFigure()
  $g.DrawPath($pen, $leafPath)
  $leafPath.Dispose()

  # SVG path 2: M4 21c2-6 6-9 11-11
  $stemPath = New-Object System.Drawing.Drawing2D.GraphicsPath
  $stemPath.AddBezier(4, 21, 6, 15, 10, 12, 15, 10)
  $g.DrawPath($pen, $stemPath)
  $stemPath.Dispose()

  $pen.Dispose()
  $g.Restore($state)
  $g.Dispose()
  return $bmp
}

function Save-Resized($source, [int]$size, [string]$path) {
  $target = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($target)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.DrawImage($source, 0, 0, $size, $size)
  $g.Dispose()
  $target.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $target.Dispose()
}

$rounded512 = New-LeafIcon 512 $true 0.58
$rounded512.Save((Join-Path $outDir 'icon-512.png'), [System.Drawing.Imaging.ImageFormat]::Png)
Save-Resized $rounded512 192 (Join-Path $outDir 'icon-192.png')
$rounded512.Dispose()

$maskable = New-LeafIcon 512 $false 0.50
$maskable.Save((Join-Path $outDir 'maskable-512.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$maskable.Dispose()

$appleSource = New-LeafIcon 512 $false 0.58
Save-Resized $appleSource 180 (Join-Path $outDir 'icon-180.png')
$appleSource.Dispose()

Write-Host "Icons written to $outDir"
