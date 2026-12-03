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


def square(image, size):
    return image.resize((size, size), RESAMPLE)


def save(image, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, optimize=True)


def centered(image, size):
    frame = Image.new('RGBA', (size, size))
    frame.paste(image, ((size - image.width) // 2, (size - image.height) // 2))
    return frame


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
        # Finder/Dock specify an optical tile inside the 1024px canvas; the native tile already has its corners.
        tauri_icon(centered(square(tile, 824), 1024), path / 'mac')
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
        icon.putalpha(centered(square(mark, round(22 * scale)), size).getchannel('A'))
        save(icon, out / f'drawable-{density}' / 'ic_stat_pipaya.png')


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
    web(mark, opaque, tile, CLIENT / 'public' / 'brand' / channel)
    print(f'{channel} felt icons exported')


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('channel', nargs='?', choices=['stable', 'canary', 'all'], default='all')
    option = cli.parse_args().channel
    for key in ('stable', 'canary') if option == 'all' else (option,):
        make(key)
