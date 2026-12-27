#!/usr/bin/env python3
"""Fast Playwright screenshots for a worktree's dev client.

Run from the worktree root. The CLI uses clean contexts (no saved server).
For signed-in fixtures import capture() into the script that owns the page.
No cache of live UI: every requested screenshot waits for the requested state.
"""
import argparse
import re
import time
from pathlib import Path

from playwright.sync_api import sync_playwright


SIZES = {"desktop": (1440, 900), "tablet": (820, 1180), "phone": (390, 844)}
MASK = 'input[type="password"], .tokenrow input, .pair .code, .qr, [data-capture-mask]'

# Visible isn't sufficient: a modal can still be sliding in or waiting for a webfont.
# Ignore infinite spinners; bound the wait for pages with continuously changing data.
STABLE = """async el => {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  let previous, stable = 0;
  for (let i = 0; i < 90; ++i) {
    await frame();
    if (!el.isConnected) throw Error('Capture target disappeared');
    const r = el.getBoundingClientRect();
    const box = [r.x, r.y, r.width, r.height, el.scrollWidth, el.scrollHeight].join();
    const moving = document.getAnimations().some(a => a.effect?.target instanceof Element && a.playState === 'running' &&
      a.effect?.getTiming().iterations !== Infinity && (el.contains(a.effect.target) || a.effect.target?.contains(el)));
    stable = !moving && box === previous && document.fonts.status === 'loaded' ? stable + 1 : 0;
    if (stable === 2) return;
    previous = box;
  }
  throw Error('Capture target did not settle');
}"""


def ready(page, selector, timeout=5000):
    """Pass a selector that becomes visible only once this view has its data."""
    target = page.locator(selector).first
    target.wait_for(state="visible", timeout=timeout)
    target.evaluate(STABLE, timeout=timeout)


def capture(page, path, selector, *, mask=(), timeout=5000, **options):
    """One lossless frame, extra masks are Playwright locators. Returns the PNG bytes."""
    ready(page, selector, timeout)
    return page.screenshot(path=path, type="png", animations="disabled", timeout=timeout,
                           mask=[page.locator(MASK), *mask], **options)


def client_url():
    # Read the port only, never access credentials or load another worktree's setup.
    with Path("tmp/dev/env").open() as stream:
        for line in stream:
            if line.startswith("CLIENT_PORT="):
                return f"http://127.0.0.1:{int(line.split('=', 1)[1])}/"
    raise ValueError("Run .agents/bin/dev-up.sh in this worktree first")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("name", help="file stem under tmp/shots/")
    ap.add_argument("--size", choices=SIZES, action="append", help="repeatable; default all three")
    ap.add_argument("--theme", choices=("light", "dark", "both"), default="both")
    ap.add_argument("--click", action="append", default=[], help="selector, repeat to navigate")
    ap.add_argument("--ready", default=".screen .ways", help="selector of the final state")
    args = ap.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", args.name):
        ap.error("Use a simple name, not a path")
    output = Path("tmp/shots")
    output.mkdir(parents=True, exist_ok=True)
    url = client_url()
    themes = ("light", "dark") if args.theme == "both" else (args.theme,)
    start = time.perf_counter()
    count = 0
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            for size in dict.fromkeys(args.size or SIZES):
                w, h = SIZES[size]
                context = browser.new_context(viewport={"width": w, "height": h}, color_scheme=themes[0],
                                              has_touch=w < 600, is_mobile=w < 600, reduced_motion="reduce")
                try:
                    page = context.new_page()
                    page.set_default_timeout(5000)
                    page.goto(url, wait_until="domcontentloaded", timeout=15000)
                    for selector in args.click:
                        page.locator(selector).first.click()
                    for theme in themes:
                        if theme != themes[0]:
                            page.emulate_media(color_scheme=theme)
                        page.locator(f'html[data-theme="{theme}"]').wait_for()
                        path = output / f"{args.name}-{w}x{h}-{theme}.png"
                        capture(page, path, args.ready)
                        print(path, flush=True)
                        count += 1
                finally:
                    context.close()
        finally:
            browser.close()
    print(f"{count} captures in {time.perf_counter() - start:.2f}s")


if __name__ == "__main__":
    main()
