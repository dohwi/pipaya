#!/usr/bin/env python3
"""Check the checked-in release art and its platform-specific exports (Pillow)."""
import importlib.util
import math
from pathlib import Path

from PIL import Image

_spec = importlib.util.spec_from_file_location('make_icons', Path(__file__).with_name('make-icons.py'))
_make = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_make)
mac_shape = _make.mac_shape

CLIENT = Path(__file__).resolve().parents[1]
TAURI = CLIENT / 'src-tauri'
MASTERS = CLIENT.parent / 'logo' / 'felt'
WINDOWS = {16, 20, 22, 24, 32, 40, 48, 64, 128, 256}
INSTALLER = {16, 20, 24, 32, 40, 48, 64}
DENSITIES = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}


def alpha(image):
    return image.convert('RGBA').getchannel('A').point(lambda a: 255 if a >= 128 else 0)


def validate(channel):
    icons = TAURI / ('icons' if channel == 'stable' else 'icons-canary')
    web = CLIENT / 'public' / 'brand' / channel
    master = Image.open(MASTERS / f'{channel}-tile.png')
    mark = Image.open(MASTERS / f'{channel}-mark.png')
    for name, sizes in [('icon.ico', WINDOWS), ('installer.ico', INSTALLER)]:
        windows = Image.open(icons / name)
        assert windows.ico.sizes() == {(s, s) for s in sizes}, (channel, name, windows.ico.sizes())
        for size in sizes:
            im = windows.ico.getimage((size, size)).convert('RGBA')
            coverage = alpha(im)
            assert coverage.getbbox() == (0, 0, size, size) and coverage.getpixel((0, 0)) == 0, (channel, name, size)
            if name == 'icon.ico':
                assert im.tobytes() == master.resize((size, size), Image.Resampling.LANCZOS).tobytes(), (channel, size)
    desktop = Image.open(icons / 'icon.png')
    assert desktop.tobytes() == master.resize((512, 512), Image.Resampling.LANCZOS).tobytes()
    mac = Image.open(icons / 'icon.icns').convert('RGBA')
    assert mac.size == (1024, 1024)
    assert alpha(mac).getbbox() == (100, 100, 924, 924)
    # macOS 26 puts an .icns in a grey plate unless it fills Apple's tile opaquely and stays inside it.
    shape = Image.new('L', mac.size)
    shape.paste(mac_shape(824, 185.4), (100, 100))
    body = shape.point(lambda a: 255 if a == 255 else 0)
    assert mac.getchannel('A').histogram(body)[:255] == [0] * 255, channel
    assert mac.getchannel('A').histogram(shape.point(lambda a: 255 if a == 0 else 0))[1:] == [0] * 255, channel
    ios = Image.open(icons / 'ios' / 'AppIcon-512@2x.png')
    assert ios.mode == 'RGB' and ios.size == (1024, 1024)
    assert Image.open(web / 'apple-icon.png').mode == 'RGB'
    for path, size in [(web / 'mark.png', 120), *((web / f'favicon-{s}.png', s) for s in (16, 32, 64))]:
        assert Image.open(path).tobytes() == mark.resize((size, size), Image.Resampling.LANCZOS).tobytes(), path
    for density, scale in DENSITIES.items():
        layer = Image.open(icons / 'android' / f'mipmap-{density}' / 'ic_launcher_foreground.png')
        size = round(108 * scale)
        assert layer.size == (size, size)
        coverage = alpha(layer)
        assert coverage.getbbox() is not None, (channel, density)
        mip = icons / 'android' / f'mipmap-{density}'
        round_icon = Image.open(mip / 'ic_launcher_round.png').convert('RGBA')
        legacy = round(48 * scale)
        assert round_icon.size == (legacy, legacy) == Image.open(mip / 'ic_launcher.png').size
        assert alpha(round_icon).getbbox() == (0, 0, legacy, legacy)
        assert all(round_icon.getpixel((x, y))[3] == 0 for x in (0, legacy - 1) for y in (0, legacy - 1))
        # Raster quantization accounts for just under half a dp at mdpi.
        limit = 33 * scale + .5
        assert all(math.hypot(x + .5 - size / 2, y + .5 - size / 2) <= limit
                   for y in range(size) for x in range(size) if coverage.getpixel((x, y))), (channel, density)
        badge = Image.open(icons / 'android' / f'drawable-{density}' / 'ic_stat_pipaya.png')
        assert badge.size == (round(24 * scale),) * 2
        assert all(c.getextrema() == (255, 255) for c in badge.convert('RGB').split())
        mask = badge.getchannel('A')
        assert mask.getpixel((0, 0)) == 0 and mask.getbbox()
        # Keep the alpha-weighted center within half a physical pixel of the status bar center.
        rows = [sum(mask.crop((0, y, mask.width, y + 1)).tobytes()) for y in range(mask.height)]
        center = sum((y + .5) * weight for y, weight in enumerate(rows)) / sum(rows)
        assert abs(center - mask.height / 2) <= .5, (channel, density, center)
    if channel == 'stable':
        for name, size, inset in (('16', 16, 0), ('20', 20, 0), ('24', 24, 0), ('32', 32, 0), ('mac', 44, 4)):
            glyph = Image.open(icons / 'tray' / f'{name}.png')
            assert glyph.mode == 'RGBA' and glyph.size == (size, size), name
            box = alpha(glyph).getbbox()
            assert min(box[0], box[1], size - box[2], size - box[3]) == inset, (name, box)
            assert alpha(glyph).getpixel((0, 0)) == 0
    print(f'{channel}: Windows app/installer, Linux, macOS, iOS, Android and web icon exports verified')


if __name__ == '__main__':
    for key in ('stable', 'canary'):
        validate(key)