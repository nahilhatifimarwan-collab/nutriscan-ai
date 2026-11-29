# Regenerates the NutriScan AI icon set. Requires Windows PowerShell + System.Drawing.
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

function New-Icon([int]$size, [bool]$rounded, [float]$artScale) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

  $rect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
  $top = [System.Drawing.Color]::FromArgb(255, 17, 31, 25)
  $bottom = [System.Drawing.Color]::FromArgb(255, 5, 8, 7)
  $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, $top, $bottom, 48)

  if ($rounded) {
    $radius = $size * 0.205
    $path = New-RoundedPath 0 0 $size $size $radius
    $g.FillPath($bg, $path)
    $border = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(46, 255, 255, 255), [Math]::Max(1, $size * 0.004))
    $g.DrawPath($border, $path)
    $path.Dispose()
    $border.Dispose()
  } else {
    $g.FillRectangle($bg, $rect)
  }

  # Soft lime glow in the upper-left corner.
  $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
  $glowPath.AddEllipse(-$size * 0.28, -$size * 0.32, $size * 1.05, $size * 1.05)
  $glow = New-Object System.Drawing.Drawing2D.PathGradientBrush($glowPath)
  $glow.CenterColor = [System.Drawing.Color]::FromArgb(58, 182, 255, 61)
  $glow.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 182, 255, 61))
  $g.FillPath($glow, $glowPath)
  $glow.Dispose()
  $glowPath.Dispose()

  $cx = $size / 2.0
  $cy = $size / 2.0
  $u = $size * $artScale

  # Outer scan brackets.
  $half = $u * 0.43
  $arm = $u * 0.115
  $bracketPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(225, 198, 255, 74), [Math]::Max(1.5, $u * 0.026))
  $bracketPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $bracketPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $corners = @(
    @(-1, -1), @(1, -1), @(-1, 1), @(1, 1)
  )
  foreach ($corner in $corners) {
    $sx = $corner[0]; $sy = $corner[1]
    $x = $cx + $sx * $half
    $y = $cy + $sy * $half
    $g.DrawLine($bracketPen, $x, $y, $x - $sx * $arm, $y)
    $g.DrawLine($bracketPen, $x, $y, $x, $y - $sy * $arm)
  }
  $bracketPen.Dispose()

  # Orbit ring.
  $ringR = $u * 0.335
  $ringPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(105, 93, 240, 192), [Math]::Max(1, $u * 0.018))
  $g.DrawEllipse($ringPen, $cx - $ringR, $cy - $ringR, $ringR * 2, $ringR * 2)
  $ringPen.Dispose()

  # Leaf mark, slightly tilted.
  $state = $g.Save()
  $g.TranslateTransform($cx, $cy)
  $g.RotateTransform(32)
  $g.TranslateTransform(-$cx, -$cy)

  $hw = $u * 0.155
  $hh = $u * 0.235
  $leaf = New-Object System.Drawing.Drawing2D.GraphicsPath
  $leaf.AddBezier($cx, $cy - $hh, $cx + $hw, $cy - $hh * 0.32, $cx + $hw, $cy + $hh * 0.38, $cx, $cy + $hh)
  $leaf.AddBezier($cx, $cy + $hh, $cx - $hw, $cy + $hh * 0.38, $cx - $hw, $cy - $hh * 0.32, $cx, $cy - $hh)
  $leaf.CloseFigure()
  $leafRect = New-Object System.Drawing.RectangleF(($cx - $hw), ($cy - $hh), ($hw * 2), ($hh * 2))
  $leafBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $leafRect,
    [System.Drawing.Color]::FromArgb(255, 224, 255, 130),
    [System.Drawing.Color]::FromArgb(255, 93, 240, 192),
    90
  )
  $g.FillPath($leafBrush, $leaf)
  $leafBrush.Dispose()
  $leaf.Dispose()

  $stemPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 198, 255, 74), [Math]::Max(1.5, $u * 0.022))
  $stemPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $stemPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawBezier(
    $stemPen,
    $cx, ($cy + $hh * 0.75),
    ($cx - $u * 0.01), ($cy + $hh * 1.1),
    ($cx - $u * 0.03), ($cy + $hh * 1.25),
    ($cx - $u * 0.07), ($cy + $hh * 1.42)
  )
  $stemPen.Dispose()
  $g.Restore($state)

  $bg.Dispose()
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

$rounded512 = New-Icon 512 $true 0.82
$rounded512.Save((Join-Path $outDir 'icon-512.png'), [System.Drawing.Imaging.ImageFormat]::Png)
Save-Resized $rounded512 192 (Join-Path $outDir 'icon-192.png')
$rounded512.Dispose()

$maskable = New-Icon 512 $false 0.66
$maskable.Save((Join-Path $outDir 'maskable-512.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$maskable.Dispose()

$appleSource = New-Icon 512 $false 0.8
Save-Resized $appleSource 180 (Join-Path $outDir 'icon-180.png')
$appleSource.Dispose()

Write-Host "Icons written to $outDir"
