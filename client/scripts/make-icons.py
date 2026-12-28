#!/usr/bin/env python3
"""Export the checked-in felt masters to native and web icon sizes (requires Pillow and Bun)."""
import argparse
import shutil
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw

CLIENT = Path(__file__).resolve().parents[1]
TAURI = CLIENT / 'src-tauri'
FELT = CLIENT.parent / 'logo' / 'felt'
CREAM = '#FBF3E2'
RESAMPLE = Image.Resampling.LANCZOS
# At 100/125/150/200% Windows uses 16/20/24/32 and 32/40/48/64 slots.
WIN_SIZES = (16, 20, 22, 24, 32, 40, 48, 64, 128, 256)
DENSITIES = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}
# Apple's macOS icon template: an 824px continuous-corner tile (radius 185.4) on a 1024px canvas.
MAC_CANVAS, MAC_TILE, MAC_RADIUS = 1024, 824, 185.4
# One continuous corner in radii, (along the edge being left, along the next edge), as drawn by iOS/macOS.
CORNER_EDGE = 1.52866483
CORNER = [((1.08849323, 0), (0.86840689, 0), (0.66993427, 0.065496)),
          ((0.63149399, 0.074911),),
          ((0.37282392, 0.16905899), (0.16906013, 0.37282401), (0.07491176, 0.63149399)),
          ((0, 0.86840701), (0, 1.08849299), (0, CORNER_EDGE))]


def square(image, size):
    return image.resize((size, size), RESAMPLE)


def save(image, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, optimize=True)


def centered(image, size):
    frame = Image.new('RGBA', (size, size))
    frame.paste(image, ((size - image.width) // 2, (size - image.height) // 2))
    return frame


def mac_shape(size, radius, scale=4):
    """Anti-aliased coverage of Apple's continuous-corner tile, `size` px square."""
    s, r = size * scale, radius * scale
    # Corners clockwise from top-left: origin, direction along the incoming edge, direction along the outgoing edge.
    corners = [((0, 0), (0, 1), (1, 0)), ((s, 0), (-1, 0), (0, 1)), ((s, s), (0, -1), (-1, 0)), ((0, s), (1, 0), (0, -1))]
    points = []
    for (ox, oy), (ax, ay), (bx, by) in corners:
        def at(u, v):
            return ox + (ax * u + bx * v) * r, oy + (ay * u + by * v) * r
        current = (CORNER_EDGE, 0)
        points.append(at(*current))
        for segment in CORNER:
            if len(segment) == 1:
                current = segment[0]
                points.append(at(*current))
                continue
            p0, (p1, p2, p3) = current, segment
            for i in range(1, 33):
                t = i / 32
                u = (1-t)**3 * p0[0] + 3*(1-t)**2*t * p1[0] + 3*(1-t)*t**2 * p2[0] + t**3 * p3[0]
                v = (1-t)**3 * p0[1] + 3*(1-t)**2*t * p1[1] + 3*(1-t)*t**2 * p2[1] + t**3 * p3[1]
                points.append(at(u, v))
            current = p3
    mask = Image.new('L', (s, s))
    ImageDraw.Draw(mask).polygon(points, fill=255)
    return mask.resize((size, size), Image.Resampling.BOX)


def mac_tile(opaque):
    """Fully opaque art cut to Apple's tile. macOS 26 boxes an .icns in a grey plate when its pixels leave
    that shape or its body is even slightly translucent (the felt master is alpha ~251)."""
    tile = square(opaque, MAC_TILE).convert('RGBA')
    tile.putalpha(mac_shape(MAC_TILE, MAC_RADIUS))
    return centered(tile, MAC_CANVAS)


def ico(path, frames, bitmap=False):
    frames[-1].save(path, format='ICO', sizes=[i.size for i in frames], append_images=frames[:-1],
                    bitmap_format='bmp' if bitmap else 'png')


def tauri_icon(source, out):
    src = out.parent / 'source.png'
    source.save(src)
    subprocess.run(['bun', 'run', 'tauri', 'icon', str(src), '-o', str(out)], check=True,
                   cwd=CLIENT, stdout=subprocess.DEVNULL)


def desktop(tile, opaque, out):
    out.mkdir(parents=True, exist_ok=True)
    # Use the master alpha once. Each ICO frame is sampled directly, never from a smaller PNG or macOS inset.
    ico(out / 'icon.ico', [square(tile, s) for s in WIN_SIZES])
    # NSIS resource compiler expects legacy DIB images for the setup/uninstall executable.
    ico(out / 'installer.ico', [square(tile, s) for s in (16, 20, 24, 32, 40, 48, 64)], bitmap=True)
    for name, size in {'32x32.png': 32, '64x64.png': 64, '128x128.png': 128, '128x128@2x.png': 256,
                       'icon.png': 512, 'StoreLogo.png': 50}.items():
        save(square(tile, size), out / name)
    for size in (30, 44, 71, 89, 107, 142, 150, 284, 310):
        save(square(tile, size), out / f'Square{size}x{size}Logo.png')
    scratch = CLIENT.parent / 'tmp'
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='tauri-icons-', dir=scratch) as tmp:
        path = Path(tmp)
        tauri_icon(opaque, path / 'opaque')
        for file in (path / 'opaque' / 'ios').glob('*.png'):
            save(Image.open(file).convert('RGB'), out / 'ios' / file.name)
        tauri_icon(mac_tile(opaque), path / 'mac')
        shutil.copyfile(path / 'mac' / 'icon.icns', out / 'icon.icns')


def android(tile, mark, out):
    out = out / 'android'
    (out / 'values').mkdir(parents=True, exist_ok=True)
    (out / 'values' / 'ic_launcher_background.xml').write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
        f'  <color name="ic_launcher_background">{CREAM}</color>\n</resources>\n')
    for density, scale in DENSITIES.items():
        mip = out / f'mipmap-{density}'
        layer = round(108 * scale)
        # Opaque art is ~0.9 of the square master: place it within the adaptive icon safe circle (66dp).
        save(centered(square(mark, round(62 * scale)), layer), mip / 'ic_launcher_foreground.png')
        legacy = round(48 * scale)
        save(square(tile, legacy), mip / 'ic_launcher.png')
        # A round launcher slot, not a cutout of the tree. Leave a flat cream surround and fit all of the mark.
        circle = Image.new('L', (legacy * 4, legacy * 4))
        ImageDraw.Draw(circle).ellipse((0, 0, circle.width-1, circle.height-1), fill=255)
        round_icon = Image.new('RGBA', (legacy, legacy), CREAM)
        round_icon.putalpha(circle.resize((legacy, legacy), Image.Resampling.BOX))
        round_icon.alpha_composite(centered(square(mark, round(legacy * .89)), legacy))
        save(round_icon, mip / 'ic_launcher_round.png')
        # Android tints notification icons from alpha. Derive a white silhouette, not a washed-out colour image.
        size = round(24 * scale)
        icon = Image.new('RGBA', (size, size), 'white')
        # Lift the bottom-heavy silhouette by 0.5dp, rounding down to preserve top padding.
        glyph = square(mark, round(22 * scale)).getchannel('A')
        inset = (size - glyph.width) // 2
        mask = Image.new('L', icon.size)
        mask.paste(glyph, (inset, inset - int(.5 * scale)))
        icon.putalpha(mask)
        save(icon, out / f'drawable-{density}' / 'ic_stat_pipaya.png')


def tray(mark, out):
    """Tray silhouettes: only the alpha counts, the app paints them (src-tauri/src/tray.rs). One set for both channels."""
    shape = mark.crop(mark.getchannel('A').point(lambda v: 255 * (v > 127)).getbbox())
    # Windows fills its 16/20/24/32 slot. macOS: 18pt of a 22pt menu bar, at 2x.
    for name, canvas, glyph in (('16', 16, 16), ('20', 20, 20), ('24', 24, 24), ('32', 32, 32), ('mac', 44, 36)):
        scale = glyph / max(shape.size)
        fitted = shape.resize((round(shape.width * scale), round(shape.height * scale)), RESAMPLE)
        icon = Image.new('RGBA', (canvas, canvas), 'white')
        icon.putalpha(centered(fitted, canvas).getchannel('A'))
        save(icon, out / f'{name}.png')


def web(mark, opaque, tile, out):
    save(square(mark, 120), out / 'mark.png')
    save(square(tile, 96), out / 'notification.png')
    save(square(opaque, 180), out / 'apple-icon.png')
    for size in (16, 32, 64):
        save(square(mark, size), out / f'favicon-{size}.png')
    ico(out / 'favicon.ico', [square(mark, s) for s in (16, 32, 64)])
    if out.name == 'stable':
        # Keep conventional /favicon.ico and the existing standalone logo preview URLs working.
        for path in out.glob('favicon*'):
            shutil.copyfile(path, out.parent.parent / path.name)
        shutil.copyfile(out / 'apple-icon.png', out.parent.parent / 'apple-icon.png')


def make(channel):
    tile = Image.open(FELT / f'{channel}-tile.png').convert('RGBA')
    mark = Image.open(FELT / f'{channel}-mark.png').convert('RGBA')
    if any(image.width != image.height or image.getpixel((0, 0))[3] != 0 for image in (tile, mark)):
        raise ValueError(f'{channel}: expected square PNGs with transparent corners')
    opaque = Image.alpha_composite(Image.new('RGBA', tile.size, CREAM), tile).convert('RGB')
    out = TAURI / ('icons' if channel == 'stable' else 'icons-canary')
    desktop(tile, opaque, out)
    android(tile, mark, out)
    if channel == 'stable':
        tray(mark, out / 'tray')
    web(mark, opaque, tile, CLIENT / 'public' / 'brand' / channel)
    print(f'{channel} felt icons exported')


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('channel', nargs='?', choices=['stable', 'canary', 'all'], default='all')
    option = cli.parse_args().channel
    for key in ('stable', 'canary') if option == 'all' else (option,):
        make(key)
