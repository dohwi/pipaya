#!/usr/bin/env python3
"""Refresh the felt mark in the README SVGs without changing their banner layout."""
import argparse
import base64
import io
import re
from pathlib import Path

from PIL import Image

LOGO = Path(__file__).resolve().parent
BANNERS = LOGO.parent / ".github" / "assets"
MARK_LAYER = re.compile(r'^<image id="felt-mark" .*?/>$', re.MULTILINE)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail if the embedded mark is stale")
    args = parser.parse_args()

    with Image.open(LOGO / "felt" / "stable-mark.png") as master:
        mark = master.convert("RGBA").resize((128, 128), Image.Resampling.LANCZOS)
    png = io.BytesIO()
    mark.save(png, format="PNG", optimize=True)
    data = base64.b64encode(png.getvalue()).decode("ascii")
    # Keep the PNG inside the SVG: GitHub renders it in image mode, which blocks external resources.
    image = (f'<image id="felt-mark" x="590" y="65" width="100" height="100" '
             f'href="data:image/png;base64,{data}"/>')
    for name in ("banner.svg", "banner-dark.svg", "banner.ko.svg", "banner.ko-dark.svg"):
        path = BANNERS / name
        original = path.read_text(encoding="utf-8")
        updated, count = MARK_LAYER.subn(lambda _: image, original)
        if count != 1:
            parser.exit(1, f"{path}: expected one felt-mark image layer\n")
        if args.check:
            if original != updated:
                parser.exit(1, f"{path}: run python3 logo/build_banners.py\n")
        else:
            path.write_text(updated, encoding="utf-8")


if __name__ == "__main__":
    main()
