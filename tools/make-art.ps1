# Generates the product icon and the installers' artwork, so the branding is
# one source instead of separate assets that drift.
#   Packaging Standard P17 - logo, product name and version on the first page
#   Packaging Standard P18 - near-black ground, the product's accent
#   Packaging Standard P19 - the product's own icon on the installer file
# Run from the repo root:  powershell -File tools/make-art.ps1
Add-Type -AssemblyName System.Drawing

$root = Split-Path $PSScriptRoot -Parent
$res  = Join-Path $root "Resources"
$art  = Join-Path $root "installer\art"
$mac  = Join-Path $root "installer\macos"
New-Item -ItemType Directory -Force -Path $res, $art, $mac | Out-Null

# Colours from src/style.css (--chassis ground, --accent).
$bg0    = [System.Drawing.Color]::FromArgb(0x07, 0x0B, 0x12)
$bg1    = [System.Drawing.Color]::FromArgb(0x12, 0x1A, 0x28)
$accent = [System.Drawing.Color]::FromArgb(0x3D, 0x9B, 0xFF)
$hot    = [System.Drawing.Color]::FromArgb(0x9C, 0xCD, 0xFF)
$ink    = [System.Drawing.Color]::FromArgb(0xF2, 0xF5, 0xFB)
$muted  = [System.Drawing.Color]::FromArgb(0x8D, 0x9A, 0xB6)

function New-RoundRect($x, $y, $w, $h, $r) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $p.AddArc($x, $y, $d, $d, 180, 90); $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90); $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $p.CloseFigure(); return $p
}

# The mark: a drum hit as a waveform - one tall transient, then the decay.
function Draw-Mark($g, $x, $y, $size) {
    $heights = 0.20, 0.92, 0.62, 0.44, 0.30, 0.20, 0.13
    $n = $heights.Count
    $bw = $size / ($n * 1.7)
    $gap = ($size - $bw * $n) / ($n - 1)
    for ($i = 0; $i -lt $n; $i++) {
        $h = $size * $heights[$i]
        $bx = $x + $i * ($bw + $gap)
        $by = $y + ($size - $h) / 2
        $c = if ($i -eq 1) { $hot } else { $accent }
        $alpha = if ($i -le 1) { 255 } else { [int](255 * (1 - ($i - 1) * 0.11)) }
        $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb($alpha, $c))
        $path = New-RoundRect $bx $by $bw $h ($bw / 2)
        $g.FillPath($brush, $path); $brush.Dispose(); $path.Dispose()
    }
}

function New-Icon($size) {
    $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'; $g.Clear([System.Drawing.Color]::Transparent)
    $pad = $size * 0.06
    $rect = New-Object System.Drawing.RectangleF $pad, $pad, ($size - 2 * $pad), ($size - 2 * $pad)
    $path = New-RoundRect $pad $pad ($size - 2 * $pad) ($size - 2 * $pad) ($size * 0.2)
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, $bg1, $bg0, 90
    $g.FillPath($brush, $path)
    $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(70, 255, 255, 255)), ([Math]::Max(1, $size / 256))
    $g.DrawPath($pen, $path)
    $m = $size * 0.56
    Draw-Mark $g (($size - $m) / 2) (($size - $m) / 2) $m
    $g.Dispose(); $brush.Dispose(); $pen.Dispose(); $path.Dispose()
    return $bmp
}

function Save-Png($bmp, $path) { $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png) }

# icon.png (1024) for JUCE, and a PNG-compressed multi-size icon.ico.
$big = New-Icon 1024
Save-Png $big (Join-Path $res "icon.png")
$sizes = 256, 64, 48, 32, 16
$blobs = foreach ($s in $sizes) {
    $b = New-Object System.Drawing.Bitmap $s, $s
    $g = [System.Drawing.Graphics]::FromImage($b); $g.InterpolationMode = 'HighQualityBicubic'
    $g.DrawImage($big, 0, 0, $s, $s); $g.Dispose()
    $ms = New-Object System.IO.MemoryStream; $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $b.Dispose()
    ,$ms.ToArray()
}
$fs = [System.IO.File]::Create((Join-Path $res "icon.ico")); $bw = New-Object System.IO.BinaryWriter $fs
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $s = $sizes[$i]; $dim = if ($s -ge 256) { 0 } else { $s }
    $bw.Write([byte]$dim); $bw.Write([byte]$dim); $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([uint16]1); $bw.Write([uint16]32); $bw.Write([uint32]$blobs[$i].Length); $bw.Write([uint32]$offset)
    $offset += $blobs[$i].Length
}
foreach ($blob in $blobs) { $bw.Write($blob) }
$bw.Dispose(); $fs.Dispose()

function New-Panel($w, $h, $path, $withText, $format) {
    $bmp = New-Object System.Drawing.Bitmap $w, $h, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'; $g.InterpolationMode = 'HighQualityBicubic'; $g.TextRenderingHint = 'AntiAliasGridFit'
    $rect = New-Object System.Drawing.Rectangle 0, 0, $w, $h
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, $bg1, $bg0, 90
    $g.FillRectangle($brush, $rect)
    if ($withText) {
        $size = [int]($w * 0.44); $x = [int](($w - $size) / 2); $y = [int]($h * 0.22)
        $g.DrawImage($big, $x, $y, $size, $size)
        $family = if ((New-Object System.Drawing.Text.InstalledFontCollection).Families.Name -contains "Inter") { "Inter" } else { "Segoe UI" }
        $name = New-Object System.Drawing.Font($family, [float]($w * 0.082), [System.Drawing.FontStyle]::Bold)
        $sub  = New-Object System.Drawing.Font($family, [float]($w * 0.036))
        $fmt  = New-Object System.Drawing.StringFormat; $fmt.Alignment = 'Center'
        $g.DrawString("DRUMSHIFT", $name, (New-Object System.Drawing.SolidBrush $ink),
            (New-Object System.Drawing.RectangleF 0, ($y + $size + $h * 0.04), $w, ($h * 0.12)), $fmt)
        $g.DrawString("DRUM REPLACEMENT", $sub, (New-Object System.Drawing.SolidBrush $muted),
            (New-Object System.Drawing.RectangleF 0, ($y + $size + $h * 0.125), $w, ($h * 0.08)), $fmt)
        $g.DrawString("AMANORSAC STUDIO", $sub, (New-Object System.Drawing.SolidBrush $muted),
            (New-Object System.Drawing.RectangleF 0, ($h * 0.90), $w, ($h * 0.08)), $fmt)
        $pen = New-Object System.Drawing.Pen $accent, 2
        $g.DrawLine($pen, [int]($w * 0.36), [int]($h * 0.80), [int]($w * 0.64), [int]($h * 0.80))
        $pen.Dispose(); $name.Dispose(); $sub.Dispose()
    } else {
        $size = [int]($w * 0.72)
        $g.DrawImage($big, [int](($w - $size) / 2), [int](($h - $size) / 2), $size, $size)
    }
    $g.Dispose(); $bmp.Save($path, $format); $bmp.Dispose()
    Write-Output ("  {0}  ({1}x{2})" -f (Split-Path $path -Leaf), $w, $h)
}

Write-Output "Writing artwork:"
New-Panel 497 622 (Join-Path $art "wizard-large.bmp") $true  ([System.Drawing.Imaging.ImageFormat]::Bmp)
New-Panel 138 140 (Join-Path $art "wizard-small.bmp") $false ([System.Drawing.Imaging.ImageFormat]::Bmp)
# macOS Installer: a left-hand panel behind the page list.
New-Panel 360 760 (Join-Path $mac "background.png") $true ([System.Drawing.Imaging.ImageFormat]::Png)
$big.Dispose()
Write-Output "  icon.png, icon.ico"
