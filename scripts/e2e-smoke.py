#!/usr/bin/env python3
"""Screen smoke test: opens the built client in a real browser and walks the main flows once.

Usage: python3 scripts/e2e-smoke.py [--build] [--headed] [--out DIR] [--webkit-lifecycle]
For the focused WebKit checks, run `playwright install webkit` first.
Needs: bun, client/node_modules + server/node_modules (bun install), `pip install playwright` + `playwright install chromium`.
Needs client/dist (cd client && bun run build), or pass --build.

It starts everything itself and removes it on exit (success, failure, Ctrl+C):
  - a pipaya server (loopback, free port, throw-away data dir, no push) with an echo model behind it
    (server/scripts/echo-upstream.ts: answers "hello" with "Echo: hello"),
  - `vite preview` serving client/dist on a free port.
Elements are found by visible text, role or aria-label, never by file path or CSS class. The UI language is pinned to
Korean through localStorage `pipaya.lang`. Nothing waits with a fixed sleep: every step waits for what it expects.
On failure: tmp/e2e/<step>.png and console.log in the output dir (CI: $E2E_OUT or tmp/e2e), exit code 1.
The access token is never printed; it is only typed into the connect form and compared against request URLs.
"""
import argparse, base64, contextlib, json, os, pathlib, re, shutil, signal, socket, subprocess, sys, tempfile, time, urllib.request

from playwright.sync_api import expect, sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
TIMEOUT = 20_000  # ms; generous on purpose, a slow CI runner must not turn into a red check
DEAD_URL = "http://127.0.0.1:9/v1"  # port 9 (discard) refuses connections

# Console errors that are expected, by exact text, and why. Anything else fails the run.
ALLOWED_CONSOLE_ERRORS: list[str] = []

procs: list[subprocess.Popen] = []


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def spawn(cmd, cwd, env=None, log=None):
    full = {**os.environ, **(env or {})}
    full = {k: v for k, v in full.items() if v is not None}  # None = unset
    p = subprocess.Popen(cmd, cwd=cwd, env=full, stdout=log or subprocess.DEVNULL, stderr=subprocess.STDOUT,
                         text=True, start_new_session=True)  # own process group: only what we started gets signalled
    procs.append(p)
    return p


def stop_all():
    for p in reversed(procs):
        if p.poll() is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(p.pid, signal.SIGTERM)
    deadline = time.time() + 5
    for p in procs:
        with contextlib.suppress(Exception):
            p.wait(max(0.1, deadline - time.time()))
        if p.poll() is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(p.pid, signal.SIGKILL)
    procs.clear()


def wait_http(url, what, proc, seconds=60):
    end = time.time() + seconds
    while time.time() < end:
        if proc.poll() is not None:
            raise RuntimeError(f"{what} exited early (code {proc.returncode}); see the server log in the data dir")
        try:
            with urllib.request.urlopen(url, timeout=2):
                return
        except Exception:
            time.sleep(0.2)  # polling a port that is not open yet, not a UI wait
    raise RuntimeError(f"{what} did not answer at {url} within {seconds}s")


class Api:
    def __init__(self, base, token):
        self.base, self.token = base, token

    def call(self, method, path, body=None):
        req = urllib.request.Request(self.base + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": f"Bearer {self.token}", **({"content-type": "application/json"} if body is not None else {})})
        with urllib.request.urlopen(req, timeout=15) as r:
            raw = r.read()
        return json.loads(raw) if raw else None

    def default_model(self, provider, model):
        self.call("PUT", "/configuration/defaults", {"provider": provider, "model": model})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--build", action="store_true", help="build client/dist first")
    ap.add_argument("--headed", action="store_true")
    ap.add_argument("--webkit-lifecycle", action="store_true", help="only connect, reload and resize in WebKit")
    ap.add_argument("--out", default=os.environ.get("E2E_OUT") or str(ROOT / "tmp/e2e"), help="failure screenshots and console log")
    a = ap.parse_args()
    out = pathlib.Path(a.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*"):
        if old.is_file():
            old.unlink()

    dist = ROOT / "client/dist/index.html"
    if a.build:
        subprocess.run(["bun", "run", "build"], cwd=ROOT / "client", check=True, stdout=subprocess.DEVNULL)
    if not dist.exists():
        sys.exit("e2e-smoke: client/dist is missing. Run `cd client && bun run build` first (or pass --build).")

    base_tmp = pathlib.Path(os.environ.get("RUNNER_TEMP") or ROOT / "tmp")
    base_tmp.mkdir(parents=True, exist_ok=True)
    work = pathlib.Path(tempfile.mkdtemp(prefix="pipaya-e2e-", dir=base_tmp))
    log = (work / "processes.log").open("w")
    failed = None
    console: list[str] = []
    try:
        data = work / "data"
        data.mkdir()
        # echo model
        up = spawn(["bun", "scripts/echo-upstream.ts"], ROOT / "server", log=subprocess.PIPE)
        line = up.stdout.readline()
        if not line.startswith("READY "):
            raise RuntimeError("echo upstream did not start")
        ready = json.loads(line[6:])
        # server
        sport = free_port()
        # PIPAYA_SELF_UPDATE=0: a CI runner looks supervised (INVOCATION_ID) and a pushed main is ahead of the release tag, so the
        # server offers itself an update; the settings button then reads "설정 · 서버 업데이트 있음" and the exact name lookup fails.
        server_env = {"PIPAYA_HOST": "127.0.0.1", "PIPAYA_PORT": str(sport), "PIPAYA_DATA_DIR": str(data), "PIPAYA_PUSH_FCM": "0", "PIPAYA_LOG_LEVEL": "warn", "PIPAYA_SELF_UPDATE": "0"}
        for k in ("PIPAYA_TOKEN", "PIPAYA_WORKSPACE", "PIPAYA_DB", "PIPAYA_PROVIDER", "PIPAYA_MODEL", "PIPAYA_RESTRICT_WORKSPACE"):
            server_env[k] = None  # the developer's own settings must not leak into the run
        srv = spawn(["bun", "src/index.ts"], ROOT / "server", env=server_env, log=log)
        api_base = f"http://127.0.0.1:{sport}"
        wait_http(api_base + "/health", "server", srv)
        token = (data / "token").read_text().strip()
        api = Api(api_base, token)
        api.call("PUT", "/configuration/providers/echo", ready["provider"])
        api.call("PUT", "/configuration/providers/dead", {"name": "Dead upstream", "baseUrl": DEAD_URL, "api": "openai-completions", "authRequired": False,
                                                          "models": [{"id": "dead-model", "name": "Dead", "contextWindow": 8192, "maxTokens": 1024, "reasoning": False, "vision": False}]})
        # the same echo behind a model that can see pictures, so attached images go in inline (`#imageN`), not as files
        seer = {**ready["provider"], "name": "Seer upstream",
                                                          "models": [{**ready["provider"]["models"][0], "id": "seer-model", "name": "Seer", "vision": True}]}
        api.call("PUT", "/configuration/providers/seer", seer)
        api.default_model("echo", ready["model"])
        # client
        cport = free_port()
        vite = ROOT / "client/node_modules/.bin/vite"
        pv = spawn([str(vite), "preview", "--host", "127.0.0.1", "--port", str(cport), "--strictPort"], ROOT / "client", log=log)
        client_url = f"http://127.0.0.1:{cport}"
        wait_http(client_url + "/", "vite preview", pv)

        failed = run_flows(a, out, client_url, api_base, token, api, console, work, seer)
    except BaseException as e:  # includes KeyboardInterrupt / SIGTERM
        failed = failed or f"setup: {type(e).__name__}: {str(e).replace(locals().get('token') or chr(0), '***')[:300]}"
    finally:
        stop_all()
        with contextlib.suppress(Exception):
            log.close()
            if failed:  # keep the process log (no token in it: the server logs at warn level) next to the screenshots
                shutil.copy(work / "processes.log", out / "processes.log")
        shutil.rmtree(work, ignore_errors=True)
        if console:
            (out / "console.log").write_text("\n".join(console) + "\n")
    if failed:
        print(f"FAIL {failed}\n(screenshots and logs: {out})")
        sys.exit(1)
    print("PASS e2e smoke")


def run_flows(a, out, client_url, api_base, token, api, console, work, seer):
    """Runs the steps in order; returns None, or "<step>: <reason>" for the first one that failed."""
    requests: list[str] = []
    errors: list[str] = []
    state = {"step": "start"}

    def scrub(s):
        return s.replace(token, "***")

    with sync_playwright() as p:
        browser = (p.webkit.launch(headless=not a.headed) if a.webkit_lifecycle else
                   p.chromium.launch(headless=not a.headed, ignore_default_args=["--hide-scrollbars"]))
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        ctx.set_default_timeout(TIMEOUT)
        ctx.add_init_script("if(!sessionStorage.__seeded){localStorage.setItem('pipaya.lang','ko');sessionStorage.__seeded=1}")
        ctx.add_init_script("if (!localStorage.getItem('pipaya.keys')) localStorage.setItem('pipaya.keys',JSON.stringify({skills:'Mod+B+S',workdir:'Alt+W',openGraph:'Mod+G',focusInput:'Mod+L'}))")
        page = ctx.new_page()
        page.on("request", lambda r: requests.append(r.url))
        page.on("websocket", lambda w: requests.append(w.url))
        page.on("pageerror", lambda e: errors.append(f"pageerror: {scrub(str(e))[:300]}"))
        page.on("console", lambda m: m.type == "error" and errors.append(f"console.error: {scrub(m.text)[:300]}"))
        page.on("console", lambda m: console.append(f"[{m.type}] {scrub(m.text)[:300]}"))

        def step(name, fn):
            state["step"] = name
            t = time.time()
            fn()
            print(f"ok   {name} ({time.time() - t:.1f}s)", flush=True)

        def a_first_screen():
            channel = "canary" if os.environ.get("VITE_PIPAYA_CHANNEL") == "canary" else "stable"
            prefix = f"/brand/{channel}/"
            page.goto(client_url + "/")
            expect(page.get_by_role("button", name="주소와 토큰으로 연결")).to_be_visible()
            expect(page.locator('link[rel="apple-touch-icon"]')).to_have_attribute("href", prefix + "apple-icon.png")
            expect(page.locator('link[rel="icon"][sizes="32x32"]')).to_have_attribute("href", prefix + "favicon-32.png")
            logo = page.locator(".logo[data-logo-frame] [data-pipaya-logo]")
            expect(logo).to_be_visible()
            page.wait_for_function("src => performance.getEntriesByName(new URL(src, location.href).href).length > 0", arg=prefix + "mark.png")
            assert logo.evaluate("node => node.shadowRoot === null")
            expect(page.get_by_text("서버가 아직 없나요?")).to_be_visible()  # the "how to get a server" help
            page.get_by_role("button", name="주소와 토큰으로 연결").click()
            dialog = page.get_by_role("dialog", name="서버 추가")
            # No real credential is entered until the final, local address is in place.
            address = dialog.get_by_label("서버 주소")
            credential = dialog.get_by_label("액세스 토큰")
            address.fill("https://example.test")
            credential.fill("fixture")
            address.fill("https://EXAMPLE.test:443/path")
            expect(credential).to_have_value("fixture")
            address.fill("http://192.168.0.1:8787")
            expect(credential).to_have_value("")
            expect(dialog.get_by_text("암호화되지 않은 http 주소입니다.", exact=False)).to_be_visible()
            address.fill(api_base)
            dialog.get_by_label("액세스 토큰").fill(token)
            dialog.get_by_role("button", name="추가", exact=True).click()
            expect(composer()).to_be_visible()
            # The editor mounts before the server catalog and its default model arrive.
            expect(page.locator('[data-part="composer"]').get_by_role("button", name=re.compile("Echo"))).to_be_visible()
            check_centered_input()
            check_new_chat_effect()
            if not a.webkit_lifecycle:  # Chromium font inspection and caret paging semantics
                check_composer_hangul()
                check_composer_paging()

        def reload_and_resize():
            # WebKit can fire pagehide before visibilitychange. The last presence PUT must survive navigation.
            def presence(response):
                request = response.request
                return (request.method == "PUT" and "/notifications/devices/" in response.url
                        and request.post_data_json.get("focused") is False)

            with page.expect_response(presence) as report:
                page.reload()
            assert report.value.ok, report.value.status
            expect(composer()).to_be_visible()
            # Cross the <main> width threshold both ways. Re-subscribing the observer during delivery
            # can leave a ResizeObserver loop error even when the final layout looks right.
            for width, height in [(820, 1180), (390, 844), (820, 1180), (1280, 800)]:
                page.set_viewport_size({"width": width, "height": height})
                page.wait_for_function("""w => {
                    const main = document.querySelector('main');
                    return innerWidth === w && main?.clientWidth > 0 &&
                        main.classList.contains('narrow-main') === (main.clientWidth <= 960);
                }""", arg=width)
                page.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))")
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
            check_centered_input()

        def shared_tooltips():
            search = page.locator('.side .brandrow .iconbtn').first
            tip = page.locator('#pipaya-tooltip[role="tooltip"]')
            expect(search).to_have_accessible_name("대화 찾기")
            assert search.get_attribute("title") is None
            search.hover()
            # Auto-scrolling replies are a sibling, not an ancestor of the trigger. Exercise both the dwell and open hint.
            transcript = page.locator("main").first
            transcript.dispatch_event("scroll")
            expect(tip.locator("kbd")).to_have_text("Ctrl+K")
            expect(tip.locator("span")).to_have_text("대화 찾기")
            transcript.dispatch_event("scroll")
            expect(search).to_have_attribute("aria-describedby", "pipaya-tooltip")
            assert tip.bounding_box()["y"] >= search.bounding_box()["y"] + search.bounding_box()["height"]
            page.keyboard.press("Escape")
            expect(tip).to_have_count(0)
            assert search.get_attribute("aria-describedby") is None
            search.focus()
            page.keyboard.press("Tab")
            expect(tip.locator("span")).to_have_text("사이드바 접기")
            page.locator(".side .brandrow").first.dispatch_event("scroll")
            expect(tip).to_have_count(0)
            search.click()
            dialog = page.locator('[data-part="palette"]')
            expect(dialog).to_be_visible()
            page.mouse.move(0, 0)  # closing the scrim must not re-hover the search button during the touch check
            page.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
            composer().focus()
            expect(tip).to_have_count(0)
            # Replacing a trigger must not leave a floating label, or overwrite an existing accessible description.
            page.evaluate("""() => {
                const host = document.createElement('button');
                host.id = 'tip-test'; host.dataset.tip = 'outer';
                host.style.cssText = 'position:fixed;bottom:0;right:0;z-index:999';
                const child = document.createElement('span');
                child.dataset.tip = 'inner'; child.textContent = 'hint';
                child.setAttribute('aria-describedby', 'existing');
                host.append(child); document.body.append(host);
            }""")
            child = page.locator('#tip-test span')
            try:
                child.dispatch_event('pointerover', {'pointerType': 'touch'})
                page.wait_for_timeout(500)
                expect(tip).to_have_count(0)
                child.evaluate("e => e.style.cssText='display:block;width:400px'")
                rect = child.bounding_box()
                x, y = rect["x"] + 90, rect["y"] + rect["height"] / 2
                page.mouse.move(x + 80, y)
                page.mouse.move(x, y)
                expect(tip).to_have_text('inner')
                expect(tip).to_be_visible()
                bounds = tip.bounding_box()
                assert abs(bounds["x"] + bounds["width"] / 2 - x) <= 2, bounds
                expect(child).to_have_attribute('aria-describedby', 'existing')
                child.evaluate("e => e.dataset.tip = 'updated'")
                expect(tip).to_have_text('updated')
                child.evaluate('e => e.remove()')
                expect(tip).to_have_count(0)
            finally:
                page.locator('#tip-test').evaluate('e => e.remove()')

        def check_centered_input():
            pane = page.locator('.pane.centered')
            heading = pane.get_by_role("heading", name="무엇을 해볼까요?")
            expect(heading).to_be_visible()
            expect(pane.get_by_role("textbox")).to_have_count(1)
            expect(pane.locator('[data-pipaya-logo]')).to_have_count(0)
            # The sidebar can still be moving after a resize. Measure all centres in the same frame.
            boxes = pane.evaluate("""p => [p, p.querySelector('h1'), p.querySelector('[data-part="composer.box"]'),
                    p.querySelector('[data-part="composer"]'), p.querySelector('[data-part="welcome"] .where')].map(e => {
                if (!e) return null;
                const r = e.getBoundingClientRect(); return { cx: r.x + r.width / 2, top: r.top, bottom: r.bottom, width: r.width };
            })""")
            area, title, box, wrap, folder = boxes
            setup = pane.locator('[data-part="statusline"]').get_by_role('button', name='기타', exact=True)
            expect(setup).to_be_visible()
            assert setup.evaluate("""b => {
                const center = el => { const r = el.getBoundingClientRect(); return r.x + r.width / 2; };
                const box = b.closest('[data-part="composer"]').querySelector('[data-part="composer.box"]');
                return !b.parentElement.querySelector('.metrics').childElementCount && Math.abs(center(b) - center(box)) < 1;
            }"""), "the setup button should be centered under the empty composer"
            assert abs(box['cx'] - area['cx']) < 1 and box['width'] <= 641, boxes
            assert abs((title['top'] - area['top']) - (area['bottom'] - wrap['bottom'])) <= 2, boxes
            welcome = pane.locator('[data-part="welcome"]')
            if welcome.count():
                expect(welcome.get_by_role("button", name=re.compile("^작업 폴더:"))).to_be_visible()
                assert folder and abs(folder['cx'] - area['cx']) < 1, boxes
                assert 0 < folder['top'] - title['bottom'] <= 9, boxes
                assert 0 < box['top'] - folder['bottom'] <= 13, boxes
            else:
                assert 0 < box['top'] - title['bottom'] <= 25, boxes

        def check_composer_hangul():
            # Check painted glyphs: document.fonts.check() can succeed even with missing syllables.
            field = composer()
            cdp = ctx.new_cdp_session(page)
            try:
                field.fill("앱앶숮슽쳌힣")
                field.evaluate("e => { e.getBoundingClientRect(); return document.fonts.ready.then(() => true) }")
                cdp.send("DOM.enable")
                cdp.send("CSS.enable")
                root = cdp.send("DOM.getDocument")["root"]["nodeId"]
                editor = cdp.send("DOM.querySelector", {"nodeId": root, "selector": ".pane.centered .editor"})
                fonts = cdp.send("CSS.getPlatformFontsForNode", editor)["fonts"]
                assert len(fonts) == 1 and fonts[0]["isCustomFont"] and fonts[0]["glyphCount"] == 6, fonts
            finally:
                cdp.detach()
                field.fill("")

        def check_composer_paging():
            # Simulate off-screen content at either shell boundary. Chromium can scroll
            # even overflow:hidden ancestors sideways when paging a contenteditable.
            field = composer()
            field.fill("어디서")
            try:
                for shell in ("[data-part=app]", "body"):
                    style = page.add_style_tag(content=f"{shell} {{position:relative}} {shell}::after {{content:'';position:absolute;left:100%;top:0;width:120px;height:1px}}")
                    try:
                        x = field.bounding_box()["x"]
                        for key, offset in (("PageUp", 0), ("PageDown", 3)):
                            field.press(key)
                            page.wait_for_timeout(300)  # allow asynchronous browser scrolling
                            assert field.bounding_box()["x"] == x, (shell, key)
                            assert field.evaluate("() => getSelection().focusOffset") == offset, key
                    finally:
                        style.evaluate("s => s.remove()")
            finally:
                field.fill("")

        def check_new_chat_effect():
            # on by default on the empty screen, never in the way of the composer
            fx = page.locator('.pane.centered .dunes')
            expect(fx).to_have_count(1)
            expect(fx).to_have_css('pointer-events', 'none')
            assert composer().evaluate("e => { const r = e.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!hit && e.contains(hit); }"), "new chat effect covers the composer"
            # Reduced motion keeps the scene but stops the fireflies, stars and clouds.
            landscape = fx.locator('.landscape')
            fly = fx.locator('.firefly').first
            sky = fx.locator('.sky')
            star = fx.locator('.glint').first
            try:
                page.emulate_media(color_scheme="dark")
                expect(landscape).to_have_css('background-image', re.compile('.*dunes-night.*'))
                expect(fly).to_be_visible()
                expect(star).to_be_visible()
                assert fly.evaluate("e => getComputedStyle(e).animationName") != "none"
                page.emulate_media(color_scheme="dark", reduced_motion="reduce")
                expect(fly).to_have_css("animation-name", "none")
                expect(star).to_have_css("animation-name", "none")
                expect(landscape).to_be_visible()
                page.emulate_media(color_scheme="light", reduced_motion="reduce")
                expect(landscape).to_have_css('background-image', re.compile('.*dunes-day.*'))
                expect(fly).to_be_hidden()
                expect(star).to_be_hidden()
                assert sky.evaluate("e => getComputedStyle(e, '::before').animationName") == "none"
                page.emulate_media(color_scheme="light", reduced_motion="no-preference")
                page.wait_for_function("() => getComputedStyle(document.querySelector('.dunes .sky'), '::before').animationName !== 'none'")
            finally:
                page.emulate_media(color_scheme="light", reduced_motion="no-preference")

        def composer():
            return page.get_by_role("textbox", name="메시지 보내기 · / 명령 · @ 파일")

        def folder_drafts():
            root = work / "data/workspace"
            folder = root / "nested"
            folder.mkdir(parents=True, exist_ok=True)

            # Tab commits a folder chip instead of extending its path with the next syllable.
            field = composer()
            field.focus()
            page.keyboard.type("#nes")
            expect(page.get_by_role("option", selected=True).filter(has_text="nested/")).to_be_visible()
            page.keyboard.press("Tab")  # The open menu changes the textbox role to combobox.
            expect(field).to_have_attribute("data-value", "#nested/ ")
            page.keyboard.insert_text("에")
            expect(field).to_have_attribute("data-value", "#nested/ 에")
            expect(field.locator("[data-token]")).to_have_attribute("data-token", "#nested/")
            field.fill("")

            def choose(path):
                page.get_by_role("button", name=re.compile("^작업 폴더: ")).click()
                picker = page.get_by_role("dialog", name="작업 폴더 선택")
                field = picker.get_by_label("경로", exact=True)
                expect(field).not_to_have_value("")
                field.fill(str(path))
                # A verified exact path can now be confirmed without adding a trailing slash.
                expect(picker.get_by_role("button", name="여기서 시작")).to_be_enabled()
                field.press("Enter")
                expect(picker).to_have_count(0)
                expect(page.get_by_role("button", name="작업 폴더: " + str(path), exact=True)).to_be_visible()

            composer().fill("root only")
            box = page.locator('[data-part="composer.box"]')
            original_height = box.bounding_box()["height"]
            composer().press("Control+Shift+l")
            unlock = page.get_by_role("button", name="잠금 해제", exact=True)
            expect(unlock).to_be_visible()
            assert box.bounding_box()["height"] == original_height
            expect(unlock).to_have_text("입력창 잠김")
            centers = unlock.evaluate("""button => [button.querySelector(".lock-status"), button.closest('[data-part="composer.box"]')].map(el => {
                const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2];
            })""")
            assert all(abs(a - b) < 1 for a, b in zip(*centers)), centers
            expect(page.locator('[data-part="composer.bar"] [inert] .trigger.inline')).to_have_count(1)
            draft = page.locator("[data-composer]")
            expect(draft).to_be_hidden()
            expect(draft).to_have_attribute("aria-readonly", "true")
            expect(page.get_by_role("button", name="보내기", exact=True)).to_be_disabled()
            page.keyboard.type("oops")
            for key in ["Enter", "Control+Enter", "Alt+Enter", "Control+Shift+Enter"]:
                page.keyboard.press(key)
            expect(draft).to_have_attribute("data-value", "root only")
            expect(page.get_by_role("dialog")).to_have_count(0)
            choose(folder)
            expect(composer()).to_have_attribute("data-value", "")
            expect(page.get_by_role("button", name="입력창 잠금", exact=True)).to_be_visible()
            composer().fill("nested only")
            choose(root)
            unlock.click()
            expect(composer()).to_be_focused()
            expect(page.get_by_role("button", name="보내기", exact=True)).to_be_enabled()
            expect(composer()).to_have_attribute("data-value", "root only")
            composer().fill("")
            choose(folder)
            expect(composer()).to_have_attribute("data-value", "nested only")
            composer().fill("")
            choose(root)
            expect(composer()).to_have_attribute("data-value", "")

        def b_send():
            composer().fill("hello smoke")
            expect(composer()).to_have_attribute("data-value", "hello smoke")
            assert page.locator('[data-part="composer.bar"]').evaluate("""bar => {
                const mic = bar.querySelector('.mic'), send = bar.querySelector('.send');
                return Math.abs(send.getBoundingClientRect().left - mic.getBoundingClientRect().right - 4) < 0.5;
            }"""), "expected 4px between the desktop microphone and Send"
            page.get_by_role("button", name="보내기", exact=True).click()
            expect(page.locator('[data-part="message.user"]').get_by_text("hello smoke")).to_be_visible()
            assert page.locator('[data-part="message.user"]').get_by_text("hello smoke").text_content() == "hello smoke", "unexpected whitespace around user text"
            expect(page.get_by_text("Echo: hello smoke")).to_be_visible()
            expect(page.locator('.pane.centered')).to_have_count(0)
            expect(page.get_by_role("heading", name="무엇을 해볼까요?")).to_have_count(0)
            expect(page.locator('.dunes')).to_have_count(0)  # the new chat effect leaves with the first message
            wrap = page.locator('[data-part="composer"]')
            assert wrap.evaluate("e => Math.abs(e.getBoundingClientRect().bottom - e.closest('.pane').getBoundingClientRect().bottom) <= 1"), "composer did not dock after send"
            expect(composer()).to_have_attribute("data-value", "")

            # A metric is a padded block even before hover, not a highlight tight against the glyphs.
            metric = page.locator('.statusline .metrics button[data-icon="gauge"]').first
            expect(metric).to_be_visible()
            page.mouse.move(1, 1)
            expect(metric).to_have_css("padding-inline", "8px")
            def surface():
                return metric.evaluate("b => getComputedStyle(b).backgroundColor")
            rest = surface()
            assert rest != "rgba(0, 0, 0, 0)"
            bounds = metric.bounding_box()
            metric.hover()
            expect(metric).not_to_have_css("background-color", rest)
            assert metric.bounding_box() == bounds, "metric moved on hover"
            page.mouse.move(1, 1)

        def pane_space_menu():
            messages = page.locator('[data-part="messages"]')
            menu = page.get_by_role("menu")
            # The transcript gutter belongs to this conversation, not to a split group.
            messages.click(position={"x": 6, "y": 12}, button="right")
            expect(menu.get_by_role("menuitem", name="세션 설정", exact=True)).to_be_visible()
            expect(menu.get_by_text("그룹에서 빼기")).to_have_count(0)
            expect(menu.get_by_text("크게 보기")).to_have_count(0)
            page.keyboard.press("Escape")
            expect(menu).to_have_count(0)
            for target in [page.get_by_text("Echo: hello smoke", exact=True), composer()]:
                target.click(button="right")
                expect(menu).to_have_count(0)

        def folder_menu():
            tree = page.locator('[data-part="workspace-tree"]')
            tree.get_by_role("button", name="파일 뷰어 펼치기").click()
            tree.locator('[data-file="nested"]').click(button="right")
            items = page.get_by_role("menuitem")
            front = ["새 파일", "새 폴더", "이름 바꾸기", "경로 복사", "더 보기", "삭제"]
            expect(items).to_have_text(front)
            more = page.get_by_role("menuitem", name="더 보기", exact=True)
            more.hover()
            submenu = page.get_by_role("menu", name="더 보기", exact=True)
            expect(submenu).to_be_visible()
            expect(more).to_be_visible()
            submenu.get_by_role("menuitem").last.hover()
            more.focus()
            page.keyboard.press("ArrowRight")
            page.keyboard.press("ArrowUp")
            expect(items.last).to_be_focused()
            for action in ("폴더 복사", "잘라내기", "폴더 복제"):
                expect(page.get_by_role("menuitem", name=action, exact=True)).to_be_visible()
            page.keyboard.press("ArrowLeft")
            expect(more).to_be_focused()
            expect(items).to_have_text(front)
            # The tab strip has its own menu host: clicking + must replace, not stack, the folder menu.
            add = page.get_by_role("button", name="새 대화 또는 터미널")
            add.hover()
            expect(items).to_have_text(front)
            add.click()
            expect(page.get_by_role("menu")).to_have_count(1)
            expect(items.first).to_have_text("새 대화")
            add.click()
            expect(page.get_by_role("menu")).to_have_count(0)
            tree.get_by_role("button", name="파일 뷰어 접기").press("Enter")
            expect(tree.get_by_role("button", name="파일 뷰어 펼치기")).to_be_focused()

        def b_fork_once():
            original = page.locator('[data-part="pane"][data-pane]').first.get_attribute('data-pane')
            pattern = f"**/sessions/{original}/fork"
            held = []
            def hold(route):
                if route.request.method == "POST":
                    held.append(route)
                else:
                    route.continue_()
            page.route(pattern, hold)
            try:
                button = page.get_by_role("button", name="여기서 분기", exact=True)
                dialog = page.get_by_role("alertdialog", name="여기서 대화를 분기할까요?")
                page.get_by_role("button", name="여기서 분기해 다시 쓰기", exact=True).click()
                expect(dialog.get_by_text("원래 대화는 그대로 두고 새 대화에서 이 메시지를 다시 씁니다.")).to_be_visible()
                expect(dialog.get_by_role("button", name="취소")).to_be_focused()
                page.keyboard.press("Enter")
                expect(dialog).to_have_count(0)
                expect(page.locator(f'[data-pane="{original}"]')).to_be_visible()
                page.keyboard.press("Control+Alt+b")
                expect(dialog).to_be_visible()
                page.keyboard.press("Escape")
                expect(dialog).to_have_count(0)
                button.evaluate("e => { e.click(); e.click(); e.click(); }")
                expect(dialog).to_have_count(1)
                remove = dialog.get_by_role("switch", name="원래 대화 삭제")
                expect(remove).not_to_be_checked()
                expect(dialog).to_have_count(1)
                remove.click()
                expect(dialog.get_by_role("button", name="분기하고 원래 대화 삭제")).to_be_visible()
                dialog.get_by_role("button", name="취소").click()
                expect(dialog).to_have_count(0)
                button.click()
                expect(remove).not_to_be_checked()
                expect(dialog).to_have_count(1)
                assert not held, "a fork was submitted before confirmation"
                with page.expect_request(lambda r: r.method == "POST" and r.url.endswith("/fork")):
                    dialog.get_by_role("button", name="분기하기", exact=True).click()
                busy = page.get_by_role("button", name="분기 중…", exact=True)
                expect(busy).to_be_disabled()
                expect(page.get_by_role("status").get_by_text("분기 중…", exact=True)).to_be_visible()
                assert len(held) == 1, f"{len(held)} fork requests"
                with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/fork")) as reply:
                    held[0].continue_()
                branch = reply.value.json()["id"]
                dest = page.locator(f'[data-pane="{branch}"]')
                expect(dest.get_by_text("Echo: hello smoke", exact=True)).to_be_visible()
                expect(page.get_by_role("status").get_by_text("분기 중…", exact=True)).to_have_count(0)
                page.get_by_role("button", name="원래 대화로", exact=True).click()
                expect(page.locator(f'[data-pane="{original}"]')).to_be_visible()
                expect(button).to_be_enabled()
                assert [s["id"] for s in api.call("GET", "/sessions")["sessions"] if s.get("parentId") == original] == [branch]
            finally:
                page.unroute(pattern, hold)

        def b_settings_link():
            composer().fill("[단축키 열기](pipaya://settings/keys)")
            page.get_by_role("button", name="보내기", exact=True).click()
            link = page.locator('[data-part="message.assistant"] a[data-settings]').last
            expect(link).to_be_visible()
            expect(page.get_by_role("dialog", name="설정")).to_have_count(0)
            link.click()
            dialog = page.get_by_role("dialog", name="설정")
            expect(dialog.get_by_role("tab", name="단축키", selected=True)).to_be_visible()
            page.keyboard.press("Escape")
            expect(dialog).to_have_count(0)

        def b_chat_paths():
            import zipfile
            out = work / "data/workspace/nested/결과 폴더"
            out.mkdir()
            (out / "report.txt").write_text("one\ntwo\nthree" + "\nline" * 100)
            (out / "README").write_text("extensionless text")
            # Exercise the no-plugin path even on Chromium builds that have a desktop PDF reader.
            fixture = ctx.new_page()
            try:
                fixture.set_content('<style>body{margin:0}div{height:100vh;break-after:page}</style>'
                                    '<div style="background:red"></div><div style="background:blue"></div>')
                fixture.pdf(path=out / "pages.PDF", width="4in", height="3in", print_background=True)
            finally:
                fixture.close()

            def check_pdf(host):
                canvas = host.locator('.pdf canvas')
                expect(canvas).to_have_attribute("aria-label", "pages.PDF · 1 / 2")
                pixel = "c => Array.from(c.getContext('2d').getImageData(c.width/2,c.height/2,1,1).data)"
                assert canvas.evaluate(pixel) == [255, 0, 0, 255]
                host.get_by_role("button", name="다음", exact=True).click()
                expect(canvas).to_have_attribute("aria-label", "pages.PDF · 2 / 2")
                assert canvas.evaluate(pixel) == [0, 0, 255, 255]
                expect(host.get_by_role("button", name="다음", exact=True)).to_be_disabled()

            (out / "bundle.zip").write_bytes(b"PK\x03\x04binary")
            (out / "mixed.bin").write_bytes(b"a" * 5000 + b"\x00\xff")
            path = "nested/결과%20폴더"
            external = work / "other.vue"
            external.write_text("one\nother worktree")
            composer().fill(f"[결과]({path}/) [보고서]({path}/report.txt#L2) [압축]({path}/bundle.zip) "
                            f"[설명]({path}/README) [외부](<{external.as_posix()}#L2>) [혼합]({path}/mixed.bin)\n\n[폴더]({path})")
            page.get_by_role("button", name="보내기", exact=True).click()
            links = page.locator('[data-part="message.assistant"] .wd-file')
            expect(links).to_have_count(7)
            expect(links.last.locator(".result-path")).to_have_text("nested/결과 폴더")
            results = page.get_by_role("button", name="결과물 모아보기", exact=True).last
            results.click()
            dialog = page.get_by_role("dialog", name="결과물 모아보기")
            expect(dialog.locator("[data-list-key]")).to_have_count(7)
            dialog.locator('[data-list-key$="report.txt:2"]').click()
            expect(page.locator('.file-preview .hl[data-ln="2"]')).to_contain_text("two")
            page.keyboard.press("Escape")
            expect(page.get_by_role("dialog")).to_have_count(0)
            results.click()
            dialog.get_by_role("button", name="원본 메시지로 이동").first.click()
            page.get_by_role("button", name="모아보기로 돌아가기").click()
            expect(dialog).to_be_visible()
            page.keyboard.press("Escape")
            expect(page.get_by_role("dialog")).to_have_count(0)
            tree = page.locator('[data-part="workspace-tree"]')
            folder = tree.locator('[data-file="nested/결과 폴더"].on')
            links.first.click()
            expect(folder).to_have_attribute("aria-expanded", "true")
            expect(folder).to_be_focused()
            expect(page.get_by_role("dialog")).to_have_count(0)
            page.evaluate("Object.defineProperty(navigator, 'pdfViewerEnabled', {configurable:true, value:false}); void 0")
            tree.locator('[data-file="nested/결과 폴더/pages.PDF"]').click()
            pane = page.locator('[data-part="workspace-file-pane"]')
            check_pdf(pane)
            page.keyboard.press("Control+d")
            expect(pane).to_have_count(0)
            page.evaluate("delete navigator.pdfViewerEnabled")
            tree.get_by_role("button", name="파일 뷰어 접기").click()
            links.nth(1).press("Enter")
            expect(page.locator('.file-preview .hl[data-ln="2"]')).to_have_text(re.compile("two"))
            page.keyboard.press("Escape")
            expect(page.get_by_role("dialog")).to_have_count(0)
            item = lambda label: page.get_by_role("menuitem", name=label, exact=True)
            links.nth(1).click(button="right")
            item("파일 위치 열기").click()
            expect(tree.locator('[data-file="nested/결과 폴더/report.txt"].on')).to_be_focused()
            links.last.click()  # no slash, drawer already open
            expect(folder).to_be_focused()
            tree.get_by_role("button", name="파일 뷰어 접기").click()
            composer().fill("existing")
            links.last.click(button="right")
            expect(item("시스템 탐색기에서 보기")).to_have_count(0)
            with page.expect_download() as folder_saved:
                item("폴더 ZIP 다운로드").click()
            assert folder_saved.value.suggested_filename == "결과 폴더.zip"
            with zipfile.ZipFile(folder_saved.value.path()) as archive:
                assert archive.read("결과 폴더/report.txt") == (out / "report.txt").read_bytes()
            links.last.click(button="right")
            expect(item("폴더 열기")).to_be_visible()
            expect(item("미리보기")).to_have_count(0)
            expect(item("파일 다운로드")).to_have_count(0)
            item("입력창에 넣기").click()
            expect(composer()).to_have_attribute("data-value", re.compile("existing #nested/결과 폴더/"))
            composer().fill("")
            links.nth(2).click()
            expect(item("파일 다운로드")).to_be_visible()
            expect(item("미리보기")).to_have_count(0)
            expect(page.get_by_role("dialog")).to_have_count(0)
            # A committed download must finish even if the user opens another preview.
            delayed = []
            pattern = "**/sessions/*/files?*bundle.zip*"
            page.route(pattern, lambda route: delayed.append(route) if route.request.method == "GET" else route.continue_())
            try:
                with page.expect_request(lambda req: req.method == "GET" and "bundle.zip" in req.url):
                    item("파일 다운로드").click()
                links.nth(1).click()
                expect(page.locator(".file-preview")).to_be_visible()
                with page.expect_download() as saved:
                    delayed[0].continue_()
                page.keyboard.press("Escape")
                expect(page.locator(".file-preview")).to_have_count(0)
            finally:
                page.unroute(pattern)
            assert saved.value.suggested_filename == "bundle.zip"
            assert saved.value.path().read_bytes() == (out / "bundle.zip").read_bytes()
            links.nth(3).click()
            expect(page.locator(".file-preview")).to_contain_text("extensionless text")
            page.keyboard.press("Escape")
            expect(page.get_by_role("dialog")).to_have_count(0)

            links.nth(5).click()
            expect(item("파일 다운로드")).to_be_visible()
            expect(item("미리보기")).to_have_count(0)
            page.keyboard.press("Escape")
            links.nth(4).click(button="right")
            expect(item("절대 경로 복사")).to_be_visible()
            expect(item("파일 위치 열기")).to_have_count(0)
            item("입력창에 넣기").click()
            expect(composer()).to_have_attribute("data-value", re.compile(re.escape(external.as_posix())))
            composer().fill("")
            links.nth(4).click()
            expect(page.locator('.file-preview .hl[data-ln="2"]')).to_contain_text("other worktree")
            page.keyboard.press("Escape")
            expect(page.get_by_role("dialog")).to_have_count(0)
            sid = page.locator('[data-part="pane"][data-pane]').first.get_attribute("data-pane")
            with page.expect_popup() as opened:
                page.evaluate("""sid => { window.open('#conversation?' + new URLSearchParams({
                    session: sid, server: JSON.parse(localStorage.getItem('pipaya.server'))
                }), '_blank'); }""", sid)
            detached = opened.value
            try:
                detached_links = detached.locator('[data-part="message.assistant"] .wd-file')
                detached_links.first.click()
                expect(detached.locator(".file-preview .entries")).to_contain_text("report.txt")
                detached.evaluate("Object.defineProperty(navigator, 'pdfViewerEnabled', {value:false}); void 0")
                detached.locator(".file-preview .entries").get_by_text("pages.PDF", exact=True).click()
                check_pdf(detached.locator(".file-preview"))
                detached.locator(".file-preview [data-back]").click()
                expect(detached.locator(".file-preview .entries")).to_contain_text("report.txt")
                detached.keyboard.press("Escape")
                expect(detached.locator(".file-preview")).to_have_count(0)
                detached_links.nth(1).click(button="right")
                expect(detached.get_by_role("menuitem", name="미리보기")).to_be_visible()
                expect(detached.get_by_role("menuitem", name="파일 위치 열기")).to_have_count(0)
            finally:
                detached.close()

        def live_attachments():
            # File links stay live, but each message owns the picture it showed.
            root = work / "data/workspace"
            sid = page.locator('.pane[data-pane]').first.get_attribute('data-pane')

            def publish(version):
                (root / "live.txt").write_text(f"revision {version}")
                (root / "live.svg").write_text(f'<svg xmlns="http://www.w3.org/2000/svg" width="10{version}" height="80">'
                                               '<rect width="100%" height="100%" fill="teal"/></svg>')
                api.call("POST", f"/sessions/{sid}/messages", {"text": "[문서](live.txt) ![그림](live.svg)"})

            publish(1)
            pictures = page.locator('[data-part="message.assistant"] img[data-wd-src="live.svg"]')
            expect(pictures.first).to_have_js_property("naturalWidth", 101)
            page.locator('[data-part="message.assistant"] a[data-file="live.txt"]').first.click()
            preview = page.locator('.file-preview')
            expect(preview).to_contain_text("revision 1")
            publish(2)
            expect(preview).to_contain_text("revision 2")
            page.keyboard.press("Escape")
            expect(preview).to_have_count(0)
            expect(pictures).to_have_count(2)
            expect(pictures.first).to_have_js_property("naturalWidth", 101)
            expect(pictures.last).to_have_js_property("naturalWidth", 102)
            pictures.last.click()
            picture = page.locator('.lb img')
            expect(picture).to_have_js_property("naturalWidth", 102)
            publish(3)
            expect(pictures).to_have_count(3)
            expect(pictures.last).to_have_js_property("naturalWidth", 103)
            expect(picture).to_have_js_property("naturalWidth", 102)
            page.keyboard.press("Escape")
            expect(picture).to_have_count(0)
            for i in range(3):
                expect(pictures.nth(i)).to_have_js_property("naturalWidth", 101 + i)

        def updated_models(route, *, available=True):
            response = route.fetch()
            body = response.json()
            echo = next(m for m in body["models"] if m["provider"] == "echo")
            body["models"].append({**echo, "available": available, "id": "deepseek-4.1-flash", "name": "DeepSeek 4.1 Flash"})
            route.fulfill(response=response, json=body)

        def file_shortcuts():
            # A file can replace a busy conversation or share the stage with it. Only the chat owns Stop.
            sid = page.locator('[data-part="pane"][data-pane]').get_attribute('data-pane')
            abort = f"/sessions/{sid}/abort"
            start = len(requests)
            composer().fill("!bash sleep 60")
            composer().press("Enter")
            running = page.get_by_role("textbox", name=re.compile("작업 중 · Enter"))
            expect(running).to_be_visible()
            tree = page.locator('[data-part="workspace-tree"]')
            tree.get_by_role("button", name="파일 뷰어 펼치기").click()
            tree.locator('[data-file="nested"]').press("Escape")
            page.keyboard.press("Control+l")
            expect(running).to_be_focused()
            path = 'nested/결과 폴더/report.txt'
            row = tree.locator(f'[data-file="{path}"]')
            row.click()
            file = page.locator('[data-part="workspace-file-pane"]')
            line = file.locator('[data-frow="0"] .txt')
            line.click()  # non-focusable text can leave the key target on body
            page.keyboard.press("Escape")
            page.keyboard.press("F2")
            expect(page.locator('input.inline-rename')).to_have_count(0)
            line.dblclick()
            file.locator('textarea.earea').press("Escape")
            expect(line).to_be_visible()
            line.click()
            page.keyboard.press("Control+d")
            expect(file).to_have_count(0)
            expect(running).to_be_visible()
            # Dock the same file, keeping the chat input mounted with a draft.
            running.fill("keep this draft")
            row.drag_to(page.locator('[data-part="pane"]'), target_position={"x": 10, "y": 100})
            expect(line).to_be_visible()
            scroller = file.locator('.cscroll')
            for key in ("Escape", "Control+s"):
                running.focus()
                line.dblclick()
                editor = file.locator('textarea.earea')
                expect(editor).to_be_focused()
                editor.press(key)
                expect(scroller).to_be_focused()
                page.keyboard.press("Escape")
            first_line = file.locator('.lnbtn').first
            comment = file.get_by_role("dialog")
            running.focus()
            first_line.click()
            expect(comment.get_by_role("textbox")).to_be_focused()
            comment.get_by_role("button", name="닫기").click()
            expect(comment).to_have_count(0)
            expect(first_line).to_be_focused()
            page.keyboard.press("Escape")
            first_line.press("Enter")
            expect(comment.get_by_role("textbox")).to_be_focused()
            comment.get_by_role("button", name="닫기").press("Escape")
            expect(comment).to_have_count(0)
            line.click()
            page.keyboard.press("Control+l")
            expect(running).to_be_focused()
            line.click()
            page.keyboard.press("Control+k")
            palette = page.get_by_role("dialog", name="대화 찾기")
            expect(palette).to_be_visible()
            page.keyboard.press("Escape")
            # Focus rescue may run before the outgoing modal releases its shortcut layer.
            expect(page.locator('[data-part="palette"]')).to_have_count(0)
            expect(scroller).to_be_focused()
            page.keyboard.press("PageDown")
            page.wait_for_function("el => el.scrollTop > 0", arg=scroller.element_handle())
            page.keyboard.press("Escape")
            page.keyboard.press("Alt+Enter")
            expect(running).to_have_attribute("data-value", "keep this draft")
            page.keyboard.press("Control+d")
            expect(file).to_have_count(0)
            expect(page.locator(f'[data-file-tab="{path}"]')).to_have_count(1)
            expect(running).to_be_visible()
            assert not any(url.endswith(abort) for url in requests[start:]), "file shortcut aborted the chat"
            with page.expect_request(lambda req: req.url.endswith(abort)):
                running.press("Escape")
            expect(composer()).to_be_visible()
            composer().fill("")
            page.locator('[data-file-tab] .x').click()
            tree.get_by_role("button", name="파일 뷰어 접기").click()

        def b_shortcut_toggles():
            dialog = page.get_by_role("dialog")
            for key, name in [("Control+Shift+a", re.compile("탭 .*개 모두 보기")), ("Control+k", "대화 찾기"),
                              ("Control+m", "모델 선택"), ("Alt+w", "작업 폴더 선택"), ("Control+,", "설정")]:
                composer().focus()
                page.keyboard.press(key)
                expect(page.get_by_role("dialog", name=name)).to_be_visible()
                page.keyboard.press("Control+g")  # don't toggle the graph behind the dialog
                expect(composer()).to_be_visible()
                if name == "설정":
                    settings = page.get_by_role("dialog", name="설정")
                    settings.get_by_role("tab", name="대화 관리", exact=True).click()
                    expect(settings.get_by_role("switch", name="오래된 대화 자동 삭제")).to_be_visible()
                    prompt = settings.get_by_role("textbox", name="기본 시스템 프롬프트", exact=True)
                    original_prompt = prompt.input_value()
                    prompt.fill("pending prompt edit")
                    settings.get_by_role("tab", name="프롬프트 템플릿", exact=True).click()
                    settings.get_by_role("tab", name="기본 설정", exact=True).click()
                    expect(prompt).to_have_value("pending prompt edit")
                    prompt.fill(original_prompt)
                    settings.get_by_role("tab", name="백업", exact=True).click()
                    expect(settings.get_by_role("tab", name="항목별 백업")).to_be_visible()
                    drop = settings.locator(".drop input[type=file]")
                    expect(drop).to_be_visible()
                    drop.focus()
                    page.keyboard.press("Shift+Tab")
                    page.keyboard.press("Tab")
                    expect(drop).to_be_focused()
                    assert drop.evaluate("e => getComputedStyle(e.closest('.drop')).outlineWidth") == "2px"
                    settings.get_by_role("tab", name="기기 설정 이전").click()
                    pick_file = settings.get_by_role("button", name="파일에서 불러오기", exact=True)
                    with page.expect_file_chooser() as chooser:
                        pick_file.click()
                    assert not chooser.value.element.is_visible(), "button must be the only tab stop for file import"
                    settings.get_by_role("tab", name="모델", exact=True).click()
                    row = settings.get_by_role("tablist", name="모델 세부 구역")
                    # The agent CLIs share one tab between API and PI SDK.
                    defaults_tab = row.get_by_role("tab", name="기본 모델", exact=True)
                    cli_tab = row.get_by_role("tab", name="CLI", exact=True)
                    api_tab = row.get_by_role("tab", name="API", exact=True)
                    expect(cli_tab).to_be_visible()
                    expect(row.get_by_role("tab")).to_have_text(["기본 모델", "API", "CLI", "PI SDK"])
                    # The first sub-tab holds the server-wide model choices (they take any model, not only API ones).
                    expect(defaults_tab).to_have_attribute("aria-selected", "true")
                    expect(settings.get_by_role("tablist", name="CLI 선택")).to_have_count(0)
                    # Follow label ink boxes (not the moving underline) from the long default-model pane to a short CLI pane
                    # and back. Compare in scroll-content coordinates so intentional horizontal scrolling is allowed.
                    labels = """row => Array.from(row.querySelectorAll('button'), button => {
                        const r = document.createRange(); r.selectNodeContents(button.querySelector('.subopt'));
                        return r.getBoundingClientRect().left + row.scrollLeft;
                    })"""
                    expect(settings.get_by_role("button", name="새 대화 기본 모델", exact=True)).to_be_visible()
                    # Wait for the settings pane entrance, not for a tab switch (the defect occurs during switching).
                    row.evaluate("row => Promise.all(row.closest('[role=tabpanel]').getAnimations().map(a => a.finished.catch(() => {})))")
                    widths = row.locator("button").evaluate_all("es => es.map(e => e.getBoundingClientRect().width)")
                    assert max(widths) - min(widths) <= 1, f"unequal model tabs despite ample space: {widths}"
                    before = row.evaluate(labels)
                    cli_tab.click()
                    expect(cli_tab).to_have_attribute("aria-selected", "true")
                    expect(settings.get_by_role("tablist", name="CLI 선택")).to_have_count(0)
                    add_acct = settings.get_by_role("button", name="계정 추가", exact=True)
                    expect(add_acct).to_be_visible()
                    expect(settings.get_by_text("세션 표시 방식", exact=True)).to_have_count(0)
                    assert row.evaluate(labels) == before, "model tab labels moved when the panel height changed"
                    # Adding an account asks which CLI to add, while all CLIs share this one pane.
                    add_acct.click()
                    add_dlg = page.get_by_role("dialog", name="계정 추가")
                    expect(add_dlg).to_be_visible()
                    expect(add_dlg.get_by_role("button", name="Claude Code")).to_be_visible()
                    expect(add_dlg.get_by_role("button", name="Codex")).to_be_visible()
                    expect(add_dlg.get_by_role("button", name="Antigravity")).to_be_visible()
                    page.keyboard.press("Escape")
                    expect(add_dlg).to_have_count(0)
                    # The API pane reads newer models than the server link had at startup.
                    page.route("**/models?configured=true", lambda route: updated_models(route), times=1)
                    api_tab.click()
                    expect(api_tab).to_have_attribute("aria-selected", "true")
                    # The API tab keeps only the connections; the default model is on its own tab.
                    expect(settings.get_by_role("button", name="API 연결 추가", exact=True)).to_be_visible()
                    settings.get_by_role("button", name="API 연결 추가", exact=True).click()
                    connect = page.locator(".cm")
                    connect.get_by_role("tab", name="API", exact=True).click()
                    connect.locator("button.custom").click()
                    name_field = connect.locator('input[aria-label="이름"]')
                    name_field.fill("unsaved connection")
                    connect.get_by_role("button", name="닫기", exact=True).click()
                    confirm = page.get_by_role("alertdialog")
                    confirm.get_by_role("button", name="계속 편집", exact=True).click()
                    expect(name_field).to_have_value("unsaved connection")
                    connect.get_by_role("button", name="닫기", exact=True).click()
                    confirm.get_by_role("button", name="저장하지 않고 닫기", exact=True).click()
                    expect(connect).to_have_count(0)
                    card = settings.locator('[data-provider="echo"]')
                    card.get_by_role("button", name="이 연결의 기본 모델", exact=True).click()
                    endpoint = page.get_by_role("dialog", name="이 연결의 기본 모델")
                    expect(endpoint.get_by_text("DeepSeek 4.1 Flash", exact=True)).to_be_visible()
                    page.keyboard.press("Escape")
                    expect(endpoint).to_have_count(0)
                    # A different editor removed a model. Cancel the rejected draft and reopen
                    # without refreshing upstream: the stale row cannot reappear or be saved.
                    edit = settings.locator('[data-provider="seer"]').get_by_role("button", name="수정", exact=True)
                    edit.click()
                    editor = page.get_by_role("dialog", name="연결 수정")
                    info_tab = editor.get_by_role("tab", name="연결 정보", exact=True)
                    keys_tab = editor.get_by_role("tab", name="API 키와 프록시", exact=True)
                    models_tab = editor.get_by_role("tab", name="모델 (1)", exact=True)
                    expect(info_tab).to_have_attribute("aria-selected", "true")
                    keys_tab.click()
                    expect(editor.get_by_role("tabpanel", name="API 키와 프록시")).to_be_visible()
                    models_tab.click()
                    expect(models_tab).to_have_attribute("aria-selected", "true")
                    expect(editor.locator(".mname")).to_have_text("Seer")
                    provider_path = "/configuration/providers/seer"
                    replacement = {"name": "Seer upstream", "api": "openai-completions", "baseUrl": DEAD_URL,
                                   "authRequired": False, "models": [{"id": "replacement", "name": "Replacement", "contextWindow": 8192,
                                                                    "maxTokens": 1024, "reasoning": False, "vision": False}]}
                    try:
                        api.call("PUT", provider_path, replacement)
                        save = editor.get_by_role("button", name="저장", exact=True)
                        with page.expect_response(lambda r: r.request.method == "PUT" and r.url.endswith(provider_path) and r.status == 409):
                            save.click()
                        expect(editor.get_by_text("다른 곳에서 모델 설정이 변경되어", exact=False)).to_be_visible()
                        conflict = "console.error: Failed to load resource: the server responded with a status of 409 (Conflict)"
                        if conflict in errors:
                            errors.remove(conflict)
                        editor.get_by_role("button", name="취소", exact=True).click()
                        expect(editor).to_have_count(0)
                        edit.click()
                        expect(info_tab).to_have_attribute("aria-selected", "true")
                        models_tab.click()
                        expect(editor.locator(".mname")).to_have_text("Replacement")
                        # Saving from the unsaved-changes dialog must commit even on the model detail page.
                        editor.locator(".mopen").click()
                        editor.get_by_placeholder("ID와 같으면 비워 두세요").fill("Edited replacement")
                        editor.get_by_role("button", name="닫기", exact=True).click()
                        with page.expect_response(lambda r: r.request.method == "PUT" and r.url.endswith(provider_path) and r.status == 200):
                            confirm.get_by_role("button", name="저장", exact=True).click()
                        expect(editor).to_have_count(0)
                    finally:
                        api.call("PUT", provider_path, seer)
                    expect(settings.get_by_role("button", name="새 대화 기본 모델", exact=True)).to_have_count(0)
                    cli_tab.click()
                    expect(cli_tab).to_have_attribute("aria-selected", "true")
                    expect(add_acct).to_be_visible()
                    cli_tab.press("Home")
                    expect(defaults_tab).to_be_focused()
                    sdk_tab = row.get_by_role("tab", name="PI SDK", exact=True)
                    for current, following in [(defaults_tab, api_tab), (api_tab, cli_tab), (cli_tab, sdk_tab)]:
                        current.press("ArrowRight")
                        expect(following).to_be_focused()
                        expect(following).to_have_attribute("aria-selected", "true")
                    sdk_tab.press("Home")
                    expect(defaults_tab).to_have_attribute("aria-selected", "true")
                    settings.get_by_role("button", name="새 대화 기본 모델", exact=True).click()
                    picker = page.get_by_role("dialog", name="새 대화 기본 모델")
                    expect(picker).to_be_visible()
                    page.keyboard.press(key)  # the settings shortcut must not dismiss the picker or settings
                    expect(picker).to_be_visible()
                    expect(settings).to_be_visible()
                    page.keyboard.press("Escape")
                    expect(picker).to_have_count(0)
                page.keyboard.press(key)
                expect(dialog).to_have_count(0)
            for opening in [True, False]:
                page.keyboard.press("Control+b")
                page.keyboard.press("s")
                if opening:
                    expect(page.get_by_role("dialog", name="스킬", exact=True)).to_be_visible()
                else:
                    expect(dialog).to_have_count(0)
            page.keyboard.press("Control+f")
            find = page.get_by_role("textbox", name="대화에서 찾기")
            expect(find).to_be_focused()
            find.fill("hello")
            page.get_by_role("button", name="전체 기록 검색").click()
            page.get_by_role("button", name="내 메시지", exact=True).click()
            hit = page.locator(".find + .results .hit").first
            expect(hit).to_contain_text("hello")
            hit.click()
            expect(hit).to_have_count(0)
            page.keyboard.press("Control+f")
            expect(find).to_have_count(0)
            expect(composer()).to_be_focused()
            page.keyboard.press("Control+Shift+p")
            commands = page.get_by_role("dialog", name="명령 팔레트")
            commands.get_by_role("combobox").fill("searchMessages")
            commands.get_by_role("combobox").press("Enter")
            across = page.get_by_role("dialog", name=re.compile("^열린 대화 내용 검색"))
            across.get_by_role("combobox").fill("hello")
            across.get_by_role("combobox").press("Enter")
            expect(across.get_by_role("option").first).to_contain_text(re.compile("hello", re.I))
            page.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
            page.keyboard.press("Control+k")
            finder = page.get_by_role("dialog", name="대화 찾기")
            finder.get_by_role("button", name="작업 현황").click()
            page.get_by_role("dialog", name="작업 현황").get_by_role("button", name="최근 사용 대화").click()
            expect(page.get_by_role("dialog", name="최근 사용 대화")).to_be_visible()
            # Back returns through the lists one by one (each as it was left) before it closes the dialog
            here = page.url
            page.go_back()
            expect(page.get_by_role("dialog", name="작업 현황")).to_be_visible()
            page.go_back()
            expect(finder).to_be_visible()
            page.go_back()
            expect(dialog).to_have_count(0)
            assert page.url == here, "back left the app"
            expect(composer()).to_be_visible()
            # Settings: section -> section -> sub-tab, then back through them
            page.keyboard.press("Control+,")
            settings = page.get_by_role("dialog", name="설정")
            # an open dropdown takes the first Back, not the window behind it
            dropdown = settings.locator(".sel button").first
            dropdown.scroll_into_view_if_needed()
            page.wait_for_timeout(300)  # a scroll while the window settles closes an open list
            dropdown.click()
            expect(dropdown).to_have_attribute("aria-expanded", "true")
            page.go_back()
            expect(dropdown).to_have_attribute("aria-expanded", "false")
            expect(settings).to_be_visible()
            display = settings.get_by_role("tab", name="화면", exact=True)
            display.press("ArrowDown")
            expect(settings.get_by_role("tab", name="입력", exact=True)).to_have_attribute("aria-selected", "true")
            expect(settings.locator(".nav .picker .srvbar")).to_be_visible()
            expect(settings.locator(".pane .srvbar, .subtabs")).to_have_count(0)
            page.go_back()
            expect(display).to_have_attribute("aria-selected", "true")
            settings.get_by_role("tab", name="백업", exact=True).click()
            settings.get_by_role("tab", name="기기 설정 이전").click()
            page.go_back()
            expect(settings.get_by_role("tab", name="항목별 백업")).to_have_attribute("aria-selected", "true")
            page.go_back()
            expect(settings.get_by_role("tab", name="화면", exact=True)).to_have_attribute("aria-selected", "true")
            # A detail replaces the list heading, even after a search. Back takes one step at a time.
            ext = {"name": "demo", "title": "Demo settings", "settingsId": "demo", "version": "1.0.0",
                   "tools": [], "commands": [], "commandFamilies": [], "methods": [], "providers": [], "flags": [], "events": []}
            endpoint = api_base + "/server-extensions"
            # A reload must rescan files, not just GET the existing list. Change the same entry in place.
            settings.get_by_role("tab", name="서버 확장").click()
            expect(settings.locator(".srvbar")).to_be_visible()
            reload_ext = settings.get_by_role("button", name="서버 확장 다시 불러오기", exact=True)
            expect(reload_ext).to_be_enabled()
            fixture = work / "data/extensions/reload-demo.js"
            fixture.parent.mkdir(parents=True, exist_ok=True)
            fixture.write_text('export default () => { throw new Error("demo load failure"); };')
            posts = []
            def count_reload(request):
                if request.url == endpoint + "/reload" and request.method == "POST":
                    posts.append(request.method)
            page.on("request", count_reload)
            reload_ext.evaluate("el => { el.click(); el.click(); }")
            expect(settings.get_by_text("서버 확장 1개를 불러오지 못했습니다. 목록에서 오류를 확인하세요.")).to_be_visible()
            expect(settings.get_by_text("demo load failure", exact=True)).to_be_visible()
            fixture.write_text('export default () => {};')
            reload_ext.click()
            expect(reload_ext).to_be_enabled()
            expect(settings.get_by_text("demo load failure", exact=True)).to_have_count(0)
            assert len(posts) == 2, "double click must submit only one reload"
            page.remove_listener("request", count_reload)
            # A partial refresh must not announce success if only the tool list fails.
            tools_url = api_base + "/tools"
            page.route(tools_url, lambda r: r.fulfill(status=200, body="not JSON"))
            try:
                reload_ext.click()
                expect(settings.get_by_text("확장 목록은 갱신했지만 명령과 도구를 불러오지 못했습니다. 다시 시도하세요.")).to_be_visible()
            finally:
                page.unroute(tools_url)
            reload_ext.click()
            expect(reload_ext).to_be_enabled()
            expect(settings.get_by_text("확장 목록은 갱신했지만 명령과 도구를 불러오지 못했습니다. 다시 시도하세요.")).to_have_count(0)
            demo = settings.get_by_role("article", name="reload-demo")
            demo.locator(".expand").click()
            remove = settings.get_by_role("button", name="삭제", exact=True)
            expect(remove).to_be_visible()
            assert remove.evaluate("el => el.closest('.page').lastElementChild.contains(el)")
            remove.click()
            confirm = page.get_by_role("alertdialog")
            expect(confirm.get_by_role("button", name="취소")).to_be_focused()
            wipe = confirm.get_by_role("switch", name="설정값도 함께 삭제")
            def settled_controls(action):
                # A parent entry transition can still scale both controls after the dialog receives focus.
                confirm.evaluate("""async e => {
                    await document.fonts.ready;
                    await new Promise(resolve => requestAnimationFrame(resolve));
                    const animations = e.getAnimations({subtree:true});
                    for (let p = e.parentElement; p; p = p.parentElement) animations.push(...p.getAnimations());
                    await Promise.allSettled(animations.filter(a => a.effect?.getComputedTiming().endTime < Infinity).map(a => a.finished));
                }""")
                return wipe.bounding_box(), action.bounding_box()
            delete = confirm.get_by_role("button", name="삭제", exact=True)
            before = settled_controls(delete)
            wipe.press("Space")
            expect(wipe).to_be_checked()
            both = confirm.get_by_role("button", name="확장과 설정값 삭제", exact=True)
            after = settled_controls(both)
            assert after == before, f"extension removal controls moved: {before} -> {after}"
            wipe.press("Space")
            expect(wipe).not_to_be_checked()
            delete.click()
            expect(reload_ext).to_be_enabled()
            expect(demo).to_have_count(0)
            assert not fixture.exists()
            # A generic server extension works with the built-in form before any optional page code runs.
            ext["tools"] = ["diagnostic_tool"]
            ext["settings"] = [{"key": "mode", "label": "Demo mode", "type": "select", "default": "off",
                                "options": [{"value": "off", "label": "Off"}, {"value": "on", "label": "On"}]},
                               {"key": "extra", "label": "Demo extra", "description": "Help for this option", "type": "boolean", "tab": "General", "when": {"key": "mode", "equals": "on"}},
                               {"key": "title", "label": "Demo title", "type": "string", "tab": "General"},
                               {"key": "note", "label": "Demo note", "type": "string", "tab": "Options"}]
            ext["ui"] = {"components": ["Demo"], "mounts": [], "replaces": {"extension.settings": "Demo"}}
            ui_path = endpoint + "/demo/ui"
            demo_sources = {**ext["ui"], "components": {"Demo": "<p>Demo view</p>"}}
            page.route(ui_path, lambda r: r.fulfill(json=demo_sources))
            page.route(endpoint, lambda r: r.fulfill(json={"extensions": [ext], "commands": []}))
            reload_ext.click()
            opener = settings.get_by_role("article", name=ext["title"]).locator(".expand")
            back = settings.get_by_role("button", name="뒤로", exact=True)
            search = settings.locator(".searchbar input")
            for from_search in (False, True):
                if from_search:
                    search.fill("서버 확장")
                    settings.get_by_role("option", name=re.compile("^서버 확장")).first.click()
                opener.click()
                expect(settings.locator(".phead")).to_have_count(0)
                expect(back).to_be_focused()
                heading = settings.get_by_role("heading", name=ext["title"], exact=True)
                assert heading.evaluate("""h => {
                    const b = h.closest('.detail-heading').querySelector('button').getBoundingClientRect();
                    const t = h.getBoundingClientRect();
                    return b.right <= t.left && Math.abs(b.top + b.bottom - t.top - t.bottom) < 1;
                }"""), "extension Back must sit beside the detail title"
                detail = settings.locator('[id="extension-srv:demo"]')
                expect(detail.get_by_text("diagnostic_tool", exact=True)).to_have_count(0)
                expect(detail.locator("textarea")).to_have_count(0)
                permission = detail.get_by_role("switch", name="확장 설정 화면 사용")
                expect(permission).not_to_be_checked()
                assert permission.evaluate("el => el === el.closest('.page').querySelector('[role=switch]')")
                consent = page.get_by_role("alertdialog", name=re.compile("demo.*화면 코드"))
                allow = consent.get_by_role("button", name="이 기기에서 허용")
                expect(consent).to_have_count(0)
                if not from_search:
                    # An inert fixture in this isolated browser. The next visit has different code.
                    permission.press("Space")
                    expect(consent.get_by_role("button", name="취소")).to_be_focused()
                    expect(detail.get_by_text("Demo view", exact=True)).to_have_count(0)
                    page.keyboard.press("Escape")
                    expect(consent).to_have_count(0)
                    expect(permission).not_to_be_checked()
                    for attempt in range(2):
                        permission.click()
                        allow.click()
                        expect(permission).to_be_checked()
                        expect(detail.get_by_text("Demo view", exact=True)).to_be_visible()
                        if not attempt:
                            permission.click()
                            expect(permission).not_to_be_checked()
                            expect(detail.get_by_text("Demo view", exact=True)).to_have_count(0)
                    demo_sources["components"]["Demo"] = "<p>Not approved</p>"
                else:
                    expect(detail.locator("small").filter(has_text="코드 변경 · 재승인 필요")).to_be_visible()
                    permission.click()
                    expect(consent.get_by_text(re.compile("서버 토큰"))).to_be_visible()
                    expect(allow).to_be_visible()
                    consent.get_by_role("button", name="취소").click()
                    expect(permission).not_to_be_checked()
                    expect(detail.get_by_text("Not approved")).to_have_count(0)
                    detail.get_by_role("button", name=re.compile("^제공 기능")).click()
                    expect(detail.get_by_text("diagnostic_tool", exact=True)).to_be_visible()
                    detail.get_by_role("combobox", name="Demo mode").click()
                    page.get_by_role("option", name="On", exact=True).click()
                    expect(detail.get_by_role("switch", name="Demo extra")).to_be_visible()
                    tabs = detail.get_by_role("tablist", name="확장 설정")
                    # Control edges and title centres share a grid even with help text below the switch.
                    assert tabs.evaluate("""bar => {
                        const form = bar.closest('form'), bounds = form.getBoundingClientRect();
                        const rect = el => el.getBoundingClientRect();
                        const last = rect(form.querySelector('button[type=submit]'));
                        const choices = [...form.querySelectorAll('.choice')];
                        return choices.length === 2 && Math.abs(last.right - bounds.right) < 1 &&
                            Math.abs(last.bottom - bounds.bottom) < 1 && choices.every(row => {
                                const label = rect(row.firstElementChild), control = rect(row.lastElementChild);
                                return Math.abs(label.left - bounds.left) < 1 && Math.abs(control.right - bounds.right) < 1 &&
                                    Math.abs((label.top + label.bottom) - (control.top + control.bottom)) < 2;
                            });
                    }""")
                    detail.get_by_label("Demo title").fill("draft")
                    tabs.get_by_role("tab", name="General").press("ArrowRight")
                    expect(tabs.get_by_role("tab", name="Options")).to_have_attribute("aria-selected", "true")
                    expect(detail.get_by_label("Demo note")).to_be_visible()
                    tabs.get_by_role("tab", name="General").click()
                    expect(detail.get_by_label("Demo title")).to_have_value("draft")
                    detail.get_by_role("switch", name="Demo extra").click()
                    detail.get_by_role("combobox", name="Demo mode").click()
                    page.get_by_role("option", name="Off", exact=True).click()
                    submit = detail.get_by_role("button", name="설정 저장", exact=True)
                    expect(submit).to_be_disabled()
                    detail.get_by_role("button", name="숨겨진 변경 취소").click()
                    expect(submit).to_be_enabled()
                    expect(detail.get_by_label("Demo title")).to_have_value("draft")
                    advanced = detail.get_by_role("button", name=re.compile("^고급"))
                    advanced.click()
                    detail.locator("textarea").fill("{")
                    expect(detail.get_by_role("button", name="JSON 저장")).to_be_disabled()
                    advanced.click()
                    advanced.click()
                    expect(detail.locator("textarea")).to_have_value("{")
                    detail.locator("textarea").fill("{}")
                    expect(detail.get_by_role("button", name="JSON 저장")).to_be_enabled()
                    permission.click()
                    allow.click()
                    expect(detail.get_by_text("Not approved", exact=True)).to_be_visible()
                    expect(permission).to_be_checked()
                    permission.click()
                    expect(permission).not_to_be_checked()
                    expect(detail.get_by_role("combobox", name="Demo mode")).to_be_visible()
                back.click()
                expect(opener).to_be_focused()
                expect(settings.locator(".phead h3")).to_have_text("서버 확장")
            settings.get_by_role("button", name="검색 결과로 돌아가기").click()
            expect(search).to_have_value("서버 확장")
            expect(search).to_be_focused()
            search.fill("")
            page.unroute(endpoint)
            page.unroute(ui_path)
            page.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
            # the shortcut and the sidebar button open the same list (idle chats hidden), and the shortcut closes it again
            work_dialog = page.get_by_role("dialog", name="작업 현황")
            entry = page.get_by_role("button", name="작업 현황").first
            expect(entry).to_have_attribute("data-tip", re.compile(r"작업 현황 \(.+J\)"))
            for open_work in (lambda: page.keyboard.press("Control+Alt+j"), entry.click):
                open_work()
                expect(work_dialog.get_by_text("작업이 있는 대화")).to_be_visible()
                page.keyboard.press("Control+Alt+j")
                expect(work_dialog).to_have_count(0)

        def b_scope_tabs():
            # Only Global has rows. Refresh must not move someone who chose the empty Project tab to add an item.
            role = {"name": "reviewer", "scope": "global", "model": "removed/vendor/flash", "enabled": True, "tools": ["read"], "maxTurns": 12, "overridden": False}
            tpl = {"name": "review", "scope": "global", "path": "/demo/review.md", "body": "Review", "overridden": False}
            roles, templates = [role], [tpl]
            role_url, tpl_url = api_base + "/configuration/subagents?*", api_base + "/templates?*"
            page.route(role_url, lambda r: r.fulfill(json={"projectDir": "/demo", "tools": ["read"], "subagents": roles}))
            page.route(tpl_url, lambda r: r.fulfill(json={"projectDir": "/demo", "globalDir": "/global", "templates": templates, "warnings": []}))
            page.reload()
            # The counts are listed by name behind one button, at every width of the pane and of the window.
            setup = page.locator(".statusline").get_by_role("button", name="기타", exact=True)
            role_count = page.get_by_role("menuitem", name="서브에이전트 역할 1개", exact=True)
            for width, height in [(1280, 800), (390, 844)]:
                page.set_viewport_size({"width": width, "height": height})
                expect(setup).to_be_visible()
                assert setup.evaluate("""b => {
                    const line = b.closest('.statusline'), metrics = line.querySelector('.metrics');
                    const box = b.closest('[data-part="composer"]').querySelector('[data-part="composer.box"]').getBoundingClientRect();
                    const menu = b.getBoundingClientRect(), first = metrics.firstElementChild?.getBoundingClientRect();
                    const inset = parseFloat(getComputedStyle(b, '::before').right);
                    const left = first?.left ?? menu.left + inset;
                    return line.dataset.align === 'center' && !b.textContent.trim()
                        && Math.abs(left + menu.right - inset - box.left - box.right) < 2
                        && menu.right - inset <= box.right + 1 && line.scrollWidth <= line.clientWidth + 1;
                }"""), "center the visible badges and More circle together under the composer by default"
                assert setup.evaluate("""b => {
                    const line = b.closest('.statusline'), metrics = line.querySelector('.metrics');
                    const align = line.dataset.align;
                    line.dataset.align = 'start';
                    try {
                        const row = line.getBoundingClientRect(), menu = b.getBoundingClientRect();
                        const first = metrics.firstElementChild?.getBoundingClientRect();
                        if (!first) return Math.abs(menu.left + menu.right - row.left - row.right) < 2;
                        return Math.abs(menu.right - row.right) < 1 && Math.abs(first.left - row.left) < 1
                            && metrics.getBoundingClientRect().right <= menu.left && line.scrollWidth <= line.clientWidth + 1;
                    } finally { line.dataset.align = align; }
                }"""), "explicit start alignment keeps More at the right edge, clear of the scrollable metrics"
                expect(role_count).to_have_count(0)
                setup.click()
                expect(role_count).to_be_visible()
                page.keyboard.press("Escape")
                expect(role_count).to_have_count(0)
            page.set_viewport_size({"width": 1280, "height": 800})
            for name, endpoint, items in [("서브에이전트 역할", role_url, roles), ("프롬프트 템플릿", tpl_url, templates)]:
                setup.click()
                page.get_by_role("menuitem", name=f"{name} 1개", exact=True).click()
                dialog = page.get_by_role("dialog", name=name, exact=True)
                if endpoint == role_url:
                    row = dialog.locator('[data-role="reviewer"]')
                    expect(row.get_by_text("모델 사용 불가", exact=True)).to_be_visible()
                    expect(row.get_by_text("removed/vendor/flash", exact=True)).to_be_visible()
                    # A failed catalog read isn't an empty catalog. Retry must replace the warning
                    # with the current server's model without closing and reopening the list.
                    items[0]["model"] = "echo/deepseek-4.1-flash"
                    models = "**/models?configured=true"
                    refresh = dialog.get_by_role("button", name="새로고침")
                    page.route(models, lambda r: r.fulfill(status=200, body=""), times=1)
                    refresh.click()
                    stale = dialog.get_by_text("모델 목록을 확인하지 못했습니다. 새로고침해 주세요.", exact=True)
                    expect(stale).to_be_visible()
                    expect(row.get_by_text("모델 사용 불가", exact=True)).to_have_count(0)
                    page.route(models, updated_models, times=1)
                    refresh.click()
                    expect(stale).to_have_count(0)
                    expect(row.get_by_text("DeepSeek 4.1 Flash", exact=True)).to_be_visible()
                    # Keep the same role open while another editor changes the real test connection.
                    # The configuration event must refresh the preview without a second manual reload.
                    items[0]["model"] = "seer/seer-model"
                    refresh.click()
                    label = row.locator(".role-model")
                    expect(label).to_have_text("Seer")
                    provider_path = "/configuration/providers/seer"
                    try:
                        api.call("PUT", provider_path, {**seer, "models": [{**seer["models"][0], "name": "QA Live"}]})
                        expect(label).to_have_text("QA Live")
                        api.call("PUT", provider_path, {**seer, "models": []})
                        expect(row.get_by_text("모델 사용 불가", exact=True)).to_be_visible()
                        expect(label).to_have_text("seer/seer-model")
                    finally:
                        api.call("PUT", provider_path, seer)
                    expect(label).to_have_text("Seer")
                    expect(row.get_by_text("모델 사용 불가", exact=True)).to_have_count(0)
                    items[0].pop("model")  # the role now inherits the chat model
                tabs = dialog.get_by_role("tablist", name="적용 범위")
                expect(tabs.get_by_role("tab", selected=True)).to_contain_text("전역")
                tabs.get_by_role("tab", name=re.compile("^프로젝트")).click()
                items.append({**items[0], "name": "second"})
                dialog.get_by_role("button", name="새로고침").click()
                expect(tabs.get_by_role("tab", name=re.compile("^전역 2"))).to_be_visible()
                expect(tabs.get_by_role("tab", selected=True)).to_contain_text("프로젝트 0")
                dialog.get_by_role("button", name=f"{name} 추가").click()
                expect(dialog.locator(".mh h2")).to_have_text(f"{name} 추가")
                expect(dialog.locator(".mh-sub, .dbody [data-detail-start]")).to_have_count(0)
                expect(dialog.get_by_role("button", name="뒤로", exact=True)).to_be_focused()
                expect(dialog.get_by_role("button", name="프로젝트", exact=True)).to_have_attribute("aria-pressed", "true")
                # Back leaves the form for its list and keeps the typed text; Cancel drops it
                dialog.locator("form input").first.fill("half-typed")
                page.go_back()
                expect(dialog.locator("form")).to_have_count(0)
                expect(dialog.locator(".mh h2")).to_have_text(name)
                expect(dialog.locator(".mh-sub")).to_be_visible()
                assert dialog.locator(".mh-sub").evaluate("""e => {
                    const a = e.previousElementSibling.getBoundingClientRect(), b = e.getBoundingClientRect();
                    return b.top >= a.bottom || Math.abs(a.top + a.height/2 - b.top - b.height/2) < 0.5;
                }"""), "inline subtitle must share the title centre, not its baseline"
                dialog.get_by_role("button", name=f"{name} 추가").click()
                expect(dialog.locator("form input").first).to_have_value("half-typed")
                dialog.get_by_role("button", name="취소", exact=True).click()
                page.go_back()
                expect(tabs.get_by_role("tab", selected=True)).to_contain_text("전역")
                if endpoint == role_url:
                    expect(dialog.get_by_text("모델 사용 불가", exact=True)).to_have_count(0)
                    expect(row.get_by_text("대화 모델", exact=True)).to_be_visible()
                page.keyboard.press("Escape")
                expect(dialog).to_have_count(0)
                page.unroute(endpoint)

        def b_picker_shortcuts():
            original = page.evaluate("localStorage.getItem('pipaya.keys')")
            page.evaluate("v => localStorage.setItem('pipaya.keys', JSON.stringify({...JSON.parse(v), findChat:'Mod+ArrowUp', modelPicker:'Mod+ArrowDown'}))", original)
            page.reload()
            # Wait until the open chat has been restored before invoking its picker.
            expect(page.get_by_text("Echo: hello smoke", exact=True).first).to_be_visible()
            composer().focus()
            page.keyboard.press("Control+ArrowUp")
            palette = page.get_by_role("dialog", name="대화 찾기")
            expect(palette.locator('input[role="combobox"]')).to_be_focused()
            page.keyboard.press("Control+ArrowUp")
            expect(palette).to_have_count(0)
            for from_list in [False, True]:
                page.route("**/models?configured=true", lambda route: updated_models(route, available=from_list), times=1)
                page.keyboard.press("Control+ArrowDown")
                picker = page.get_by_role("dialog", name="모델 선택")
                expect(picker.get_by_role("textbox")).to_be_focused()
                deepseek = picker.locator(".pk-opt").filter(has_text="DeepSeek 4.1 Flash")
                expect(deepseek).to_have_attribute("aria-disabled", "false" if from_list else "true")
                if from_list:
                    page.keyboard.press("ArrowDown")  # an unmodified arrow still navigates
                    expect(picker.locator(".pk-opt:focus")).to_have_count(1)
                page.keyboard.press("Control+ArrowDown")
                expect(picker).to_have_count(0)
            page.evaluate("v => localStorage.setItem('pipaya.keys', v)", original)

        def b_scale_answers():
            # Arrows must not send a reply. Confirm a single choice, then toggle multiple
            # choices in reverse order and verify the submitted answer retains option order.
            questions = [
                {"question": "강도", "options": ["low", "medium", "high"], "scale": True, "recommended": "medium"},
                {"question": "포함 범위", "options": ["1", "2", "3"], "scale": True, "multiple": True, "allowFreeText": True},
            ]
            composer().fill("!ask_user " + json.dumps({"questions": questions}, ensure_ascii=False))
            composer().press("Enter")
            one = page.get_by_role("group", name="강도", exact=True)
            expect(one.get_by_role("img", name="추천")).to_be_visible()
            expect(one.locator('[aria-pressed="true"]')).to_have_count(0)
            one.get_by_role("button", name="low").press("ArrowRight")
            suggested = one.get_by_role("button", name=re.compile("medium"))
            expect(suggested).to_be_focused()
            expect(suggested).to_have_attribute("tabindex", "0")
            expect(one.locator('[tabindex="0"]')).to_have_count(1)
            expect(suggested).to_have_attribute("aria-pressed", "false")
            suggested.press("Enter")
            many = page.get_by_role("group", name="포함 범위", exact=True)
            last = many.get_by_role("button", name="3")
            last.press("Space")
            last.press("ArrowLeft")
            expect(last).to_be_focused()
            many.get_by_role("button", name="1").click()
            expect(many.locator('[aria-pressed="true"]')).to_have_count(2)
            question_box = page.locator(".work.warn").filter(has=many)
            draft = question_box.locator(".reply .free input")
            draft.fill("추가 초안")
            toggle = question_box.locator(".sumrow")
            for expanded in (True, False):
                toggle.click()
                expect(toggle).to_have_attribute("aria-expanded", str(expanded).lower())
                expect(question_box.locator(".reply")).to_have_count(1)
                expect(question_box.locator(".steps .reply" if expanded else ":scope > .ask .reply")).to_be_visible()
                expect(many.locator('[aria-pressed="true"]')).to_have_count(2)
                expect(draft).to_have_value("추가 초안")
            draft.fill("")
            page.get_by_role("tab", name="1. 강도").click()
            page.get_by_role("tab", name="2. 포함 범위").click()
            expect(many.locator('[aria-pressed="true"]')).to_have_count(2)
            page.get_by_role("button", name="2개 선택 완료").click()
            with page.expect_request(lambda r: r.method == "POST" and "/questions/" in r.url) as req:
                page.get_by_role("button", name="답변 2개 보내기").click()
            assert req.value.post_data_json["answers"] == ["medium", "1\n3"]
            expect(composer()).to_be_visible()

        def b_queue_shortcut():
            composer().fill("!bash sleep 60")  # hold the echo run open; the step stops it below
            composer().press("Enter")
            running_input = page.get_by_role("textbox", name=re.compile("작업 중 · Enter"))
            expect(running_input).to_be_empty()
            # Empty running draft: measure the visible Stop, not a fading Send or a queued action.
            bar = page.locator('[data-part="composer.bar"]')
            expect(bar.locator('.send.stop')).to_be_visible()
            expect(bar.locator('.slot')).to_have_count(0)
            assert bar.evaluate("""bar => {
                const rect = selector => bar.querySelector(selector).getBoundingClientRect();
                const center = r => r.left + r.width / 2;
                const [attach, lock] = [...bar.querySelectorAll('.tools > button')].map(b => center(b.getBoundingClientRect()));
                const logo = rect('.mlogo');
                return logo.width > 0 && Math.abs(lock - attach - 42) < 0.5 && Math.abs(center(logo) - lock - 42) < 0.5
                    && Math.abs(center(rect('.send.stop')) - center(rect('.mic')) - (lock - attach)) < 0.5;
            }"""), "expected matching 42px pitch on both sides of the desktop composer"
            # Enter variants and Escape in transient controls must not send or stop the chat.
            sid = page.locator('[data-part="pane"][data-pane]').get_attribute('data-pane')
            start = len(requests)
            running_input.fill("keep this draft")
            tab = page.locator(f'[data-tab="{sid}"]')
            tab.click(button="right")
            menu = page.get_by_role("menu")
            expect(menu).to_be_visible()
            page.keyboard.press("Alt+Enter")
            menu.get_by_role("menuitem").first.press("Alt+Enter")
            expect(menu).to_be_visible()
            page.keyboard.press("Escape")
            expect(menu).to_have_count(0)
            tab.click()
            page.keyboard.press("F2")
            rename = page.locator("input.inline-rename")
            expect(rename).to_be_focused()
            rename.press("Alt+Enter")
            expect(rename).to_have_count(0)
            running_input.press("Control+f")
            search = page.get_by_role("textbox", name="대화에서 찾기")
            search.fill("hello")
            search_box = page.get_by_role("search")
            search_box.get_by_role("button", name="전체 기록 검색").click()
            search_box.get_by_role("button", name="내 메시지", exact=True).press("Escape")
            expect(search).to_be_focused()
            search_box.get_by_role("button", name="닫기").press("Escape")
            expect(search).to_have_count(0)
            expect(running_input).to_be_focused()
            expect(running_input).to_have_attribute("data-value", "keep this draft")
            assert not any(url.endswith((f"/sessions/{sid}/abort", f"/sessions/{sid}/messages")) for url in requests[start:])
            running_input.fill("locked draft")
            running_input.press("Control+Shift+l")
            page.keyboard.press("Alt+Enter")
            expect(page.locator("[data-composer]")).to_have_attribute("data-value", "locked draft")
            expect(page.get_by_role("button", name="중지", exact=True)).to_be_enabled()
            page.keyboard.press("Control+Shift+l")
            expect(running_input).to_be_focused()
            (work / "data/workspace/queued.txt").write_text("above queue")
            for text in ["queue first", "queue second", "queue third #queued.txt"]:
                running_input.fill(text)
                running_input.press("Alt+Enter")
                expect(running_input).to_be_empty()
            waiting = page.get_by_role("list", name="전달 대기 중인 메시지")
            expect(waiting.get_by_role("listitem")).to_have_count(3)
            page.keyboard.press("Control+Shift+l")
            unlock = page.get_by_role("button", name="잠금 해제", exact=True)
            stop = page.get_by_role("button", name="중지", exact=True)
            unlock.click(trial=True)
            stop.click(trial=True)
            u, s = unlock.bounding_box(), stop.bounding_box()
            assert u["x"] + u["width"] <= s["x"] and u["y"] <= s["y"] < u["y"] + u["height"]
            waiting.get_by_role("button", name="queue first", exact=False).first.click(trial=True)
            surface = page.locator(".input-surface.locked").bounding_box()
            label = unlock.locator(".lock-status").bounding_box()
            for axis, size in [("x", "width"), ("y", "height")]:
                assert abs(label[axis] + label[size] / 2 - surface[axis] - surface[size] / 2) < 1
            page.mouse.click(surface["x"] + surface["width"] / 2, surface["y"] + surface["height"] / 2)
            expect(running_input).to_be_focused()

            dialog = page.get_by_role("dialog", name=re.compile("^대기열"))
            queue = dialog.get_by_role("listbox")
            page.keyboard.press("Control+Backslash")
            expect(queue).to_be_focused()
            selected = queue.get_by_role("option", selected=True)
            expect(selected).to_contain_text("queue first")
            # Force HTTP before SSE: acknowledge a swap, then perform it through the disposable server.
            swaps = []
            def defer_swap(route):
                swaps.append((route.request.url.split("/sessions/")[-1].split("/")[0], route.request.post_data_json))
                route.fulfill(status=200, json={"changed": True}, headers={"Access-Control-Allow-Origin": "*"})
            page.route("**/queue/change", defer_swap, times=1)
            with page.expect_response("**/queue/change"):
                page.keyboard.press("Control+ArrowDown")
            sid, change = swaps[0]
            assert api.call("POST", f"/sessions/{sid}/queue/change", change)["changed"]
            expect(queue.get_by_role("option").first).to_contain_text("queue second")
            expect(selected).to_contain_text("queue first")
            # The other way round: the live update lands while the reply is still out. Arrows must keep working.
            held = []
            page.route("**/queue/change", lambda route: held.append(route), times=1)
            with page.expect_request("**/queue/change"):
                page.keyboard.press("Control+ArrowUp")
            for _ in range(250):  # the request is announced before its route handler runs
                if held:
                    break
                page.wait_for_timeout(20)
            assert api.call("POST", f"/sessions/{sid}/queue/change", held[0].request.post_data_json)["changed"]
            expect(queue.get_by_role("option").first).to_contain_text("queue first")
            expect(selected).to_contain_text("queue first")
            page.keyboard.press("ArrowDown")
            expect(selected).to_contain_text("queue second")
            with page.expect_response("**/queue/change"):
                held[0].fulfill(status=200, json={"changed": True}, headers={"Access-Control-Allow-Origin": "*"})
            expect(selected).to_contain_text("queue second")
            page.keyboard.press("ArrowUp")
            expect(selected).to_contain_text("queue first")
            page.keyboard.press("ArrowDown")
            page.keyboard.press("Space")
            expect(page.get_by_role("dialog", name="대기열 2")).to_be_visible()
            page.keyboard.press("Escape")
            expect(queue).to_be_focused()
            # Enter takes the row out at once, with no detail view between. A held key must not remove another row or
            # send the restored draft.
            page.keyboard.down("Enter")
            page.keyboard.down("Enter")
            expect(queue.get_by_role("option")).to_have_count(3)
            page.keyboard.up("Enter")
            expect(dialog).to_have_count(0)
            expect(running_input).to_have_attribute("data-value", "queue second")
            expect(running_input).to_be_focused()
            expect(waiting.get_by_role("listitem")).to_have_count(2)
            expect(waiting.get_by_text("queue second")).to_have_count(0)

            waiting.get_by_text("queue third").click()
            dialog.locator(".full .tok.file").click()
            preview = page.locator(".modal.file-preview")
            expect(preview.locator("pre")).to_have_text("above queue")
            preview.locator("pre").click(trial=True)  # it must be above the queue, not just mounted
            page.keyboard.press("Escape")
            expect(preview).to_have_count(0)
            expect(dialog.get_by_role("button", name="아래로", exact=True)).to_be_disabled()
            dialog.get_by_role("button", name="위로", exact=True).click()
            expect(dialog).to_have_count(0)
            expect(waiting.get_by_role("listitem").first).to_contain_text("queue third")
            waiting.get_by_text("queue third").click()
            expect(dialog.get_by_role("button", name="위로", exact=True)).to_be_disabled()
            dialog.get_by_role("button", name="아래로", exact=True).click()
            expect(dialog).to_have_count(0)
            expect(waiting.get_by_role("listitem").first).to_contain_text("queue first")
            waiting.get_by_text("queue third").click()
            dialog.get_by_role("button", name="수정", exact=True).click()
            dialog.get_by_role("textbox", name="수정").fill("discard me")
            dialog.get_by_role("button", name="닫기", exact=True).click()
            expect(dialog).to_have_count(0)
            expect(running_input).to_have_attribute("data-value", "queue second")
            waiting.get_by_text("queue third").click()
            dialog.get_by_role("button", name="수정", exact=True).click()
            dialog.get_by_role("textbox", name="수정").fill("queue edited")
            dialog.get_by_role("button", name="저장", exact=True).click()
            expect(dialog).to_have_count(0)
            expect(waiting).to_contain_text("queue edited")
            expect(running_input).to_have_attribute("data-value", "queue second")
            # Pointer users can still preview the full text and remove it without returning to the list.
            waiting.get_by_text("queue first").click()
            expect(page.get_by_role("dialog", name="대기열 1")).to_be_visible()
            dialog.get_by_role("button", name="대기열에서 빼기").click()
            expect(dialog).to_have_count(0)
            expect(running_input).to_have_attribute("data-value", "queue first\nqueue second")
            expect(waiting.get_by_role("listitem")).to_have_count(1)
            expect(waiting).to_contain_text("queue edited")
            # An edit that loses its row goes back to the right input, never onto the wire.
            waiting.get_by_text("queue edited").click()
            dialog.get_by_role("button", name="수정", exact=True).click()
            dialog.get_by_role("textbox", name="수정").fill("draft only")
            assert api.call("POST", f"/sessions/{sid}/queue/cancel", {"mode": "follow_up", "text": "queue edited"})["cancelled"]
            dialog.get_by_role("button", name="입력창에 넣기", exact=True).click()
            expect(dialog).to_have_count(0)
            expect(running_input).to_have_attribute("data-value", "draft only\nqueue first\nqueue second")
            assert not api.call("GET", f"/sessions/{sid}/status")["queuedMessages"]
            page.get_by_role("button", name="중지", exact=True).click()
            expect(composer()).to_be_visible()
            composer().fill("")

        def b0_send_race():
            """The composer's send path: a fast double Enter sends once, and typing while it is in flight is kept."""
            # A second Enter while the first is still in flight must not send the same text twice. The echo upstream answers in
            # a few frames, so a held POST is what makes that window real here (a slow link or an upload is the everyday case).
            sent: list[str] = []

            def hold(route):
                if route.request.method == "POST" and route.request.url.endswith("/messages"):
                    sent.append(route.request.post_data or "")
                    time.sleep(0.8)
                route.continue_()
            page.route("**/*", hold)
            try:
                c = composer()
                c.fill("enter twice")
                c.press("Enter")
                c.press("Enter")
                # what is typed while the first message is still in flight stays in the input
                c.click()
                page.keyboard.type(" + typed")
                page.wait_for_timeout(1500)
                # one request, one message, and the input holds only what was typed after (not the sent text in front of it)
                assert len(sent) == 1, f"{len(sent)} sends: {sent}"
                expect(page.locator('[data-part="message.user"]').get_by_text("enter twice", exact=False)).to_have_count(1)
                expect(c).to_have_attribute("data-value", " + typed")
                c.fill("")
            finally:
                page.unroute("**/*", hold)

        def b0_edit_before_ack():
            # Release the POST after editing but before autosave. Waiting in the route handler would
            # block Playwright itself, so keep the route and continue it after the edit instead.
            held = []
            pattern = "**/sessions/*/messages"
            def delay(route):
                if route.request.method == "POST":
                    held.append(route)
                else:
                    route.continue_()
            page.route(pattern, delay)
            try:
                editor = page.locator('[data-part="composer"] [contenteditable="true"]').first
                for edit, expected in (("replace", "next draft"), ("append", " + pending"), ("undo", "")):
                    body = "edit before ack " + edit
                    editor.fill(body)
                    with page.expect_request(lambda r: r.method == "POST" and r.url.endswith("/messages")):
                        editor.press("Enter")
                    if edit == "replace":
                        editor.fill(expected)
                    elif edit == "append":
                        editor.press("End")
                        page.keyboard.type(expected)
                        expect(editor).to_have_attribute("data-value", body + expected)
                    else:
                        editor.press("End")
                        page.keyboard.type("X")
                        expect(editor).to_have_attribute("data-value", body + "X")
                        editor.press("Backspace")
                    assert len(held) == 1
                    held.pop().continue_()
                    expect(page.get_by_text("Echo: " + body, exact=True)).to_be_visible()
                    expect(composer()).to_have_attribute("data-value", expected)
            finally:
                page.unroute(pattern, delay)
                for route in held:
                    route.continue_()

        def b0b_queue_moves():
            """A message queued mid-run slides the strip above the input in (the rows are not flipped out of the flow)."""
            composer().fill("!bash sleep 20")  # holds the run open; stopped at the end of the step
            composer().press("Enter")
            expect(page.get_by_role("button", name="중지", exact=True)).to_be_visible(timeout=8000)
            running = page.get_by_role("textbox", name=re.compile("작업 중 · Enter"))
            # A busy CI renderer can skip every intermediate frame of a fast slide. Slow only the
            # animation clock in this Chromium step, not the app's timers or the server response.
            clock = page.context.new_cdp_session(page)
            try:
                clock.send("Animation.setPlaybackRate", {"playbackRate": 0.25})
                def capture():
                    page.evaluate("""() => {
                        const box = document.querySelector('[data-part="composer.box"]');
                        const heights = window.__queueHeights = [];
                        const tick = () => {
                            heights.push(Math.round(box.getBoundingClientRect().height));
                            if (window.__queueHeights === heights) requestAnimationFrame(tick);
                        };
                        tick();
                    }""")

                def check_slide(opening):
                    page.wait_for_function("""opening => {
                        const box = document.querySelector('[data-part="composer.box"]');
                        const heights = window.__queueHeights;
                        const delta = heights.at(-1) - heights[0];
                        if (opening ? delta <= 0 : delta >= 0) return false;
                        return !box.getAnimations({subtree:true}).some(a => a.effect?.target?.matches('.queued-wrap, .queued li')
                            && (a.pending || a.playState === 'running'));
                    }""", arg=opening, timeout=5000)
                    heights = page.evaluate("() => { const h = window.__queueHeights; delete window.__queueHeights; return h; }")
                    start, end = heights[0], heights[-1]
                    assert (end > start if opening else end < start) and any(
                        min(start, end) < h < max(start, end) for h in heights
                    ), f"expected a {'rising' if opening else 'falling'} height through an intermediate frame: {heights}"

                running.fill("queued and sliding")
                capture()
                running.press("Alt+Enter")
                waiting = page.get_by_role("list", name="전달 대기 중인 메시지")
                expect(waiting.get_by_role("listitem")).to_have_count(1, timeout=8000)
                check_slide(True)
                capture()
                waiting.get_by_role("button", name=re.compile("취소")).first.click()
                expect(page.locator(".queued-wrap")).to_have_count(0)
                check_slide(False)
            finally:
                page.evaluate("delete window.__queueHeights")
                clock.send("Animation.setPlaybackRate", {"playbackRate": 1})
                clock.detach()
            page.get_by_role("button", name="중지", exact=True).click()
            expect(composer()).to_be_visible()
            composer().fill("")

        def b2_draft_survives_reload():
            composer().fill("kept across a reload")
            expect(composer()).to_have_attribute("data-value", "kept across a reload")
            composer().press("Control+Shift+l")
            expect(page.get_by_role("button", name="잠금 해제", exact=True)).to_be_visible()
            # Hold the list until the intermediate state is observable: no provisional, writable blank pane.
            sid = page.locator(".pane[data-pane]").first.get_attribute("data-pane")
            lock_mark = page.locator(f'[data-tab="{sid}"] .tlock')
            expect(lock_mark).to_be_visible()
            expect(page.locator('[data-tab] .tlock')).to_have_count(1)
            held = []
            def delay_list(route):
                if route.request.method == "GET" and not held:
                    held.append(route)
                else:
                    route.continue_()
            page.route("**/sessions?*", delay_list)
            try:
                with page.expect_request(lambda r: r.method == "GET" and "/sessions?" in r.url):
                    page.reload(wait_until="domcontentloaded")
                expect(page.locator('[data-part="restoring-pane"]')).to_be_visible()
                expect(page.locator("[data-composer]")).to_have_count(0)
                page.keyboard.press("Control+Shift+l")
                page.keyboard.press("Enter")
                assert held, "expected a held session list"
            finally:
                for route in held:
                    route.continue_()
                page.unroute("**/sessions?*", delay_list)
            expect(page.locator(f'[data-pane="{sid}"] [data-composer]')).to_have_attribute("aria-readonly", "true")
            expect(page.locator("[data-composer]")).to_have_attribute("data-value", "kept across a reload")
            expect(page.get_by_role("button", name="보내기", exact=True)).to_be_disabled()
            expect(lock_mark).to_be_visible()
            page.get_by_role("button", name="잠금 해제", exact=True).click()
            expect(lock_mark).to_have_count(0)
            composer().fill("")
            expect(composer()).to_have_attribute("data-value", "")

        def switch_default(provider, model):
            # The API update precedes the browser's configuration_updated event. A new tab snapshots
            # serverDefault; refreshCatalog starts /system-model only after installing the new default.
            with page.expect_request(lambda r: r.method == "GET" and r.url.endswith("/system-model")):
                api.default_model(provider, model)

        def b3_attachments_survive_reload():
            png = work / "dot.png"
            png.write_bytes(base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="))
            note = work / "note.txt"
            note.write_text("a note")
            switch_default("seer", "seer-model")
            page.get_by_role("button", name="새 대화 또는 터미널").click()
            # Exercise fallback to a server that does not include the optional empty snapshot.
            # Even there the composer must not paint at the bottom while waiting for history.
            def legacy_create(route):
                response = route.fetch()
                body = response.json()
                body.pop("bootstrap", None)
                route.fulfill(response=response, json=body)
            page.route("**/sessions?view=chat", legacy_create, times=1)
            pending = []
            pattern = "**/sessions/*/messages?*"
            box = page.locator('[data-part="composer.box"]')
            def hold_history(route):
                if route.request.method == "GET":
                    pending.append(route)
                else:
                    route.continue_()
            page.route(pattern, hold_history)
            try:
                with page.expect_request(lambda r: r.method == "GET" and "/messages?" in r.url):
                    page.get_by_role("menuitem").first.click()
                expect(page.get_by_role("button", name=re.compile("Seer"))).to_be_visible()
                page.mouse.move(700, 400)
                expect(composer()).to_be_empty()
                check_centered_input()
                first_y = box.bounding_box()["y"]
            finally:
                for route in pending:
                    route.continue_()
                page.unroute(pattern, hold_history)
                page.unroute("**/sessions?view=chat", legacy_create)
            assert pending, "new transcript was not held"
            page.wait_for_timeout(250)
            check_centered_input()
            assert abs(box.bounding_box()["y"] - first_y) <= 1, "new session composer jumped"
            page.locator('[data-part="composer.bar"] input[type="file"][multiple]').set_input_files([str(png), str(note)])
            thumb = page.get_by_role("button", name="dot.png 크게 보기")
            chip = page.get_by_role("button", name="note.txt 미리보기")
            expect(thumb).to_be_visible()
            expect(chip).to_be_visible()
            expect(composer()).to_have_attribute("data-value", re.compile(r"#image1\s+#file1"))
            expect(composer().locator('.tok.image svg.ic')).to_have_count(1)
            expect(composer().locator('.tok.attachment svg.ic')).to_have_count(1)
            composer().press("End")
            composer().type(" look")
            # Regression: Home before a leading atomic chip then End must reach the end of the line, not stay stuck before the chip.
            composer().press("Home")
            composer().press("End")
            composer().type("!")
            height = box.bounding_box()["height"]
            composer().press("Control+Shift+l")
            expect(thumb).to_be_hidden()
            expect(chip).to_be_hidden()
            assert box.bounding_box()["height"] == height
            page.get_by_role("button", name="잠금 해제", exact=True).click()
            expect(thumb).to_be_visible()
            expect(chip).to_be_visible()
            assert box.bounding_box()["height"] == height
            page.reload()
            expect(composer()).to_have_attribute("data-value", re.compile(r"#image1\s+#file1\s+look!"))
            expect(composer().locator('.tok.image svg.ic')).to_have_count(1)
            expect(composer().locator('.tok.attachment svg.ic')).to_have_count(1)
            expect(thumb).to_be_visible()
            expect(page.get_by_role("img", name="dot.png")).to_have_js_property("naturalWidth", 1)
            expect(chip).to_be_visible()
            chip.click()
            expect(page.locator(".modal.file-preview pre")).to_have_text("a note")
            page.keyboard.press("Escape")
            expect(page.locator(".modal.file-preview")).to_have_count(0)
            expect(composer()).to_have_attribute("data-value", re.compile(r"#image1\s+#file1\s+look!"))
            page.get_by_role("button", name="dot.png 제거").click()
            page.get_by_role("button", name="note.txt 제거").click()
            # Removing an attachment drops its #imageN / #fileN token too.
            expect(composer()).to_have_attribute("data-value", re.compile(r"^\s*look!$"))
            composer().fill("")
            # Stand in for AndroidX on this reload only. The keyboard is not a DOM paste event.
            page.evaluate("sessionStorage.testKeyboard = '1'")
            page.add_init_script("""if (window === top && sessionStorage.testKeyboard) {
                delete sessionStorage.testKeyboard;
                window.pipayaKeyboard = Object.assign(new EventTarget(), { postMessage(id) { this.id = id; } });
            }""")
            page.reload()
            expect(page.get_by_role("button", name="dot.png 크게 보기")).to_have_count(0)
            expect(page.get_by_role("button", name="note.txt 미리보기")).to_have_count(0)
            expect(composer()).to_have_attribute("data-value", "")

        def b3_queue_hangul_ime():
            # Hold the run open so an echo cannot remove the queued row before we inspect it.
            composer().fill("!bash sleep 60")
            composer().press("Enter")
            field = page.get_by_role("textbox", name=re.compile("작업 중 · Enter"))
            expect(field).to_be_empty()
            waiting = page.get_by_role("list", name="전달 대기 중인 메시지")
            thumb = page.get_by_role("button", name="dot.png 크게 보기")
            sid = page.locator(".pane[data-pane]").first.get_attribute("data-pane")
            for timer in (False, True):
                page.locator('[data-part="composer.bar"] input[type="file"][multiple]').set_input_files(str(work / "dot.png"))
                expect(thumb).to_be_visible()
                draft = "#image1 정렬 확인 ㅇㅇ"
                field.fill(draft)
                field.press("End")
                # Simulate the browser's extra paragraph in the same task as the commit, or no compositionend at all.
                field.evaluate("""(el, timer) => {
                    const compose = (type, data) => el.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
                    compose('compositionstart', '');
                    compose('compositionupdate', 'ㅇ');
                    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', altKey: true, bubbles: true,
                        cancelable: true, isComposing: true, keyCode: 229 }));
                    if (timer) return;
                    compose('compositionend', 'ㅇ');
                    const line = document.createElement('div');
                    line.append(document.createElement('br'));
                    el.append(line);
                    el.dispatchEvent(new InputEvent('input', { inputType: 'insertParagraph', bubbles: true }));
                }""", timer)
                expect(waiting.get_by_role("listitem")).to_have_count(1)
                expect(waiting).to_contain_text(draft)
                expect(thumb).to_have_count(0)
                expect(field).to_be_empty()
                expect(field).to_be_focused()
                if timer:
                    field.evaluate("el => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'ㅇ' }))")
                expect(field).to_have_attribute("data-value", "")
                assert api.call("POST", f"/sessions/{sid}/queue/cancel", {"mode": "follow_up", "text": draft})["cancelled"]
                expect(waiting).to_have_count(0)
            page.get_by_role("button", name="중지", exact=True).click()
            expect(composer()).to_be_visible()
            composer().fill("")

        def b3_previews():
            # Start after the reloaded session has settled, not the transient new-chat composer.
            expect(page.get_by_role("button", name=re.compile("Seer"))).to_be_visible()
            expect(page.get_by_role("button", name="note.txt 미리보기")).to_have_count(0)
            def check_file_card(chip):
                # A fitting button can still paint the extension or size above/below its border.
                expect(chip).to_be_visible()
                assert chip.evaluate("""button => {
                    const box = button.getBoundingClientRect();
                    const row = sel => button.querySelector(sel).getBoundingClientRect();
                    const suffix = button.querySelector('.suffix');
                    const stem = button.querySelector('.stem');
                    const name = row('.nm'), size = row('.sz');
                    return stem.scrollWidth > stem.clientWidth && suffix.textContent === '.ps1'
                        && suffix.scrollWidth <= suffix.clientWidth + 1 && row('.suffix').height <= 20
                        && name.top >= box.top && name.bottom <= size.top && size.bottom <= box.bottom
                        && name.left >= box.left && name.right <= box.right && size.right <= box.right;
                }"""), "file name, extension and size must fit inside the chip"

            long_name = "화면_기록_2027-01-02_오후_11-04-30_최종_검토.ps1"
            # The optimistic chip has no path. It must become usable when this exact
            # send is confirmed, without a tab switch or history reload.
            page.locator('[data-part="composer.bar"] input[type="file"][multiple]').set_input_files([
                {"name": long_name, "mimeType": "application/octet-stream", "buffer": b'Write-Output "example"'},
                {"name": "empty.unknown", "mimeType": "application/octet-stream", "buffer": b""},
            ])
            expect(page.locator('[data-part="composer"] .filechip')).to_have_count(2)
            check_file_card(page.locator('[data-part="composer"] .filechip .open').first)
            composer().press("End")
            composer().type(" check attached files")
            with page.expect_request(lambda r: r.method == "POST" and r.url.endswith("/messages")) as sent:
                page.get_by_role("button", name="보내기", exact=True).click()
            assert [f["name"] for f in sent.value.post_data_json["files"]] == [long_name, "empty.unknown"]
            for name in (long_name, "empty.unknown"):
                chip = page.locator('[data-part="message.user"]').get_by_role("button", name=f"{name} 미리보기", exact=True)
                expect(chip).to_be_enabled()
                if name == long_name:
                    check_file_card(chip)
                chip.click()
                dialog = page.locator(".modal").last
                if name.endswith(".ps1"):
                    expect(dialog.locator("pre")).to_contain_text('Write-Output "example"')
                else:
                    expect(dialog.locator(".unsupported")).to_be_visible()
                page.keyboard.press("Escape")
                expect(dialog).not_to_be_visible()
            expect(composer()).to_have_attribute("data-value", "")

        def b4_annotate_attachment():
            # Generate a large transparent PNG with the browser (no fixture dependency) and a 1px image.
            def png(w, h):
                return base64.b64decode(page.evaluate("""([w,h]) => {
                    const c = Object.assign(document.createElement('canvas'), {width:w, height:h});
                    if (w > 1) {
                        // An opaque noisy center makes the PNG exceed the photo-compression threshold.
                        const ctx = c.getContext('2d'), patch = ctx.createImageData(w - 40, h - 40);
                        let rng = 17;
                        for (let i = 0; i < patch.data.length; i++) {
                            rng = Math.imul(rng, 1664525) + 1013904223;
                            patch.data[i] = i % 4 === 3 ? 255 : (rng >>> 24);
                        }
                        ctx.putImageData(patch, 20, 20);
                    }
                    return c.toDataURL().split(',')[1];
                }""", [w, h]))

            def upload(images):
                page.locator('[data-part="composer.bar"] input[type="file"][multiple]').set_input_files([
                    {"name": name, "mimeType": "image/png", "buffer": data} for name, data in images
                ])
                for name, _ in images:
                    expect(thumb(name)).to_be_visible()

            def thumb(name):
                return page.get_by_role("button", name=f"{name} 크게 보기")

            def src(name):
                return thumb(name).locator("img").get_attribute("src")

            view = page.get_by_role("dialog", name="이미지 보기")
            editor = page.get_by_role("dialog", name="이미지 편집")
            canvas = editor.locator("canvas")
            done = editor.get_by_role("button", name="완료")

            def edit(name=None):
                if name:
                    thumb(name).click()
                view.get_by_role("button", name="이미지 편집").click()
                expect(canvas).to_be_visible()
                expect(done).to_be_enabled()

            def pos(x, y):
                rect = canvas.bounding_box()
                return rect["x"] + x * rect["width"], rect["y"] + y * rect["height"]

            def stroke(x1, y1, x2, y2):
                page.mouse.move(*pos(x1, y1))
                page.mouse.down()
                page.mouse.move(*pos(x2, y2), steps=4)
                page.mouse.up()

            def pixel(x, y):
                return canvas.evaluate("""(c,[x,y]) => [...c.getContext('2d').getImageData(
                    Math.floor(x*c.width), Math.floor(y*c.height), 1, 1).data]""", [x, y])

            small, large = png(1, 1), png(2000, 600)
            assert len(large) > 600_000
            # Deliver a keyboard image first. It must survive editing and be present exactly once on send below.
            composer().focus()
            page.wait_for_function("() => !!window.pipayaKeyboard?.id")
            page.evaluate(r"""png => {
                const k = window.pipayaKeyboard, prefix = new TextEncoder().encode(k.id + '\n');
                const frame = new Uint8Array([...prefix, ...Uint8Array.from(atob(png), c => c.charCodeAt(0))]);
                k.dispatchEvent(new MessageEvent('message', {data:frame.buffer}));
            }""", base64.b64encode(small).decode())
            expect(thumb("pasted.png")).to_be_visible()
            expect(composer()).to_have_attribute("data-value", re.compile(r"^#image1\s*$"))
            upload([("two.png", large), ("three.png", small)])
            first, middle, last = (src(name) for name in ("pasted.png", "two.png", "three.png"))
            assert middle.startswith("data:image/png;")
            draft = page.locator("[data-composer]")
            original = draft.get_attribute("data-value")
            draft.focus()
            # WebKit does not focus buttons on mouse click.
            thumb("two.png").evaluate("el => el.addEventListener('mousedown', e => e.preventDefault(), {once:true})")
            thumb("two.png").click()
            expect(view).to_be_visible()
            # A late composer focus request must not turn the viewer/editor shortcuts into draft text.
            draft.evaluate("el => el.focus()")
            page.keyboard.press("e")
            expect(canvas).to_be_visible()
            expect(done).to_be_enabled()
            draft.evaluate("el => el.focus()")
            page.keyboard.press("p")
            expect(editor.get_by_role("button", name="펜", exact=True)).to_have_attribute("aria-pressed", "true")
            editor.evaluate("el => el.focus()")
            page.keyboard.press("a")
            expect(editor.get_by_role("button", name="화살표", exact=True)).to_have_attribute("aria-pressed", "true")
            page.evaluate("document.activeElement.blur()")
            page.keyboard.press("r")
            expect(editor.get_by_role("button", name="사각형", exact=True)).to_have_attribute("aria-pressed", "true")
            expect(draft).to_have_attribute("data-value", original)
            expect(canvas).to_have_js_property("width", 1568)
            expect(canvas).to_have_js_property("height", 470)
            done.click()
            expect(view).to_be_visible()
            assert src("two.png") == middle
            page.keyboard.press("Escape")
            expect(thumb("two.png")).to_be_focused()
            page.keyboard.press("Enter")
            edit()
            stroke(.22, .2, .64, .7)
            assert pixel(.4, .2) == [235, 38, 60, 255], "box should be in image coordinates"
            page.keyboard.press("Control+z")
            assert pixel(.4, .2) != [235, 38, 60, 255]
            page.keyboard.press("Control+Shift+z")
            assert pixel(.4, .2) == [235, 38, 60, 255]
            # A keyboard can pick a mark, move it in image coordinates and undo without leaving the editor.
            canvas.press("Enter")
            canvas.press("Shift+ArrowDown")
            assert pixel(.4, .2) != [235, 38, 60, 255]
            canvas.press("Control+z")
            assert pixel(.4, .2) == [235, 38, 60, 255]
            expect(editor).to_be_visible()
            done.click()
            expect(view.locator("img")).not_to_have_attribute("src", middle)
            edited = view.locator("img").get_attribute("src")
            assert src("two.png") == edited and src("pasted.png") == first and src("three.png") == last

            edit()
            assert pixel(.4, .2) == [235, 38, 60, 255] and pixel(0, 0)[3] == 0
            editor.get_by_role("button", name="화살표").click()
            editor.get_by_role("button", name="파랑").click()
            stroke(.25, .82, .48, .82)
            assert pixel(.35, .82) == [36, 104, 242, 255]
            # A drawn arrow hands back the select tool with the arrow picked: drag it, undo the move; delete it, undo the delete.
            tools = editor.get_by_role("group", name="그리기 도구")
            expect(tools.get_by_role("button", name="선택", exact=True)).to_have_attribute("aria-pressed", "true")
            remove = editor.get_by_role("button", name="선택한 표시 삭제")
            expect(remove).to_be_enabled()
            page.mouse.click(*pos(.9, .3))
            expect(remove).to_be_disabled()
            stroke(.35, .82, .35, .62)
            assert pixel(.35, .62) == [36, 104, 242, 255] and pixel(.35, .82) != [36, 104, 242, 255]
            expect(remove).to_be_enabled()
            page.keyboard.press("Control+z")
            assert pixel(.35, .82) == [36, 104, 242, 255] and pixel(.35, .62) != [36, 104, 242, 255]
            page.mouse.click(*pos(.35, .82))
            page.keyboard.press("Delete")
            assert pixel(.35, .82) != [36, 104, 242, 255]
            page.keyboard.press("Control+z")
            assert pixel(.35, .82) == [36, 104, 242, 255]
            # Zoom in and out again: marks keep their image coordinates.
            editor.get_by_role("button", name="확대").click()
            expect(editor.get_by_role("button", name="맞춤")).to_have_text("140%")
            page.keyboard.press("0")
            expect(editor.get_by_role("button", name="맞춤")).to_have_text("100%")
            assert pixel(.35, .82) == [36, 104, 242, 255]
            editor.get_by_role("button", name="텍스트", exact=True).click()
            page.mouse.click(*pos(.15, .3))
            field = editor.get_by_role("textbox", name="이미지에 넣을 텍스트")
            expect(field).to_be_focused()
            page.keyboard.type("epar")
            expect(field).to_have_value("epar")
            field.fill("   ")
            field.press("Enter")
            expect(editor.get_by_role("button", name="추가")).to_be_disabled()
            field.fill("한글")
            field.dispatch_event("compositionstart")
            field.dispatch_event("keydown", {"key": "Enter", "code": "Enter", "isComposing": True, "bubbles": True})
            expect(field).to_have_value("한글")
            expect(field).to_be_focused()
            expect(done).to_be_disabled()
            field.dispatch_event("compositionend")
            field.press("Enter")
            expect(field).to_have_value("")
            done.click()
            cumulative = view.locator("img").get_attribute("src")
            assert cumulative not in (edited, middle)
            page.keyboard.press("Escape")
            page.reload()
            expect(thumb("two.png").locator("img")).to_have_attribute("src", cumulative)
            edit("two.png")
            assert pixel(.4, .2) == [235, 38, 60, 255] and pixel(.35, .82) == [36, 104, 242, 255] and pixel(0, 0)[3] == 0
            # Previously saved marks stay selectable even after closing the viewer and reloading the app.
            expect(tools.get_by_role("button", name="선택", exact=True)).to_have_attribute("aria-pressed", "true")
            page.mouse.click(*pos(.155, .31))
            label = editor.get_by_role("textbox", name="선택한 텍스트 수정")
            expect(label).to_have_value("한글")
            label.fill("수정한 메모")
            label.press("Enter")
            stroke(.35, .82, .35, .62)
            assert pixel(.35, .82) != [36, 104, 242, 255], "moving must reveal the original pixels, not a baked-in arrow"
            assert pixel(.35, .62) == [36, 104, 242, 255]
            done.click()
            cumulative = view.locator("img").get_attribute("src")
            edit()
            assert pixel(.35, .62) == [36, 104, 242, 255] and pixel(.35, .82) != [36, 104, 242, 255]
            page.mouse.click(*pos(.155, .31))
            expect(label).to_have_value("수정한 메모")
            editor.get_by_role("button", name="사각형").click()
            stroke(.1, .6, .2, .9)
            # The first Esc lets go of the box just drawn (and picked), the second leaves without keeping it.
            page.keyboard.press("Escape")
            expect(editor).to_be_visible()
            page.keyboard.press("Escape")
            expect(view.locator("img")).to_have_attribute("src", cumulative)
            page.keyboard.press("Escape")

            edit("pasted.png")
            expect(canvas).to_have_js_property("width", 1)
            editor.get_by_role("button", name="펜").click()
            # Use real touch input on the 1px attachment (scaled up on screen).
            cdp = ctx.new_cdp_session(page)
            x, y = pos(.5, .5)
            cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
            cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
            cdp.detach()
            expect(editor.get_by_role("button", name="실행 취소")).to_be_enabled()
            done.click()
            expect(view.locator("img")).not_to_have_attribute("src", first)
            page.keyboard.press("Escape")
            edit("pasted.png")
            page.mouse.click(*pos(.5, .5))
            editor.get_by_role("button", name="선택한 표시 삭제").click()
            done.click()
            expect(view.locator("img")).to_have_attribute("src", first)  # last mark removed: byte-for-byte original
            page.keyboard.press("Escape")

            edit("three.png")
            editor.get_by_role("button", name="펜").click()
            page.mouse.click(*pos(.5, .5))
            # Dispatch directly to model another action removing the attachment while the overlay owns focus.
            page.get_by_role("button", name="three.png 제거").dispatch_event("click")
            done.click()
            expect(view.get_by_role("status")).to_contain_text("편집 내용을 적용하지 못했습니다")
            expect(thumb("three.png")).to_have_count(0)
            page.keyboard.press("Escape")

            edit("two.png")
            editor.get_by_role("button", name="사각형").click()
            stroke(.1, .6, .2, .9)
            send = page.get_by_role("button", name="보내기", exact=True)
            with page.expect_request(lambda r: r.method == "POST" and r.url.endswith("/messages")) as sent:
                send.dispatch_event("click")
            assert sent.value.post_data_json["images"] == [
                {"type": "image", "mimeType": "image/png", "data": url.split(",", 1)[1]} for url in (first, cumulative)
            ]
            done.click()
            expect(view.get_by_role("status")).to_contain_text("편집 내용을 적용하지 못했습니다")
            expect(thumb("two.png")).to_have_count(0)
            page.keyboard.press("Escape")
            sent_images = page.locator('[data-part="message.user"]').last.get_by_role("button", name="이미지 크게 보기")
            sent_images.nth(1).click()
            expect(view.get_by_role("button", name="이미지 편집")).to_have_count(0)
            expect(view.locator("img")).to_have_attribute("src", cumulative)
            page.keyboard.press("Escape")

        def c_stream_auth():
            events = [u for u in requests if re.search(r"/events(\?|$)", u)]
            assert events, "the page never opened /events"
            assert all("ticket=" in u for u in events), "an /events request has no ticket="
            leaked = [u.split("?")[0] for u in requests if token in u]
            assert not leaked, f"the server token is in {len(leaked)} request URL(s), e.g. {leaked[0]}"

        def d_retry_notice():
            switch_default("dead", "dead-model")
            # a fresh conversation takes the new default (the first one may keep the model it started with)
            page.keyboard.press("Escape")
            page.get_by_role("button", name="새 대화 또는 터미널").click()
            page.get_by_role("menuitem").first.click()
            # the new conversation is ready when its composer shows the new default model; typing earlier gets wiped by the remount
            expect(page.get_by_role("button", name=re.compile("Dead"))).to_be_visible()
            page.mouse.move(700, 400)  # the "+" menu opens on hover and can stay open under the pointer; it does not matter here
            expect(composer()).to_be_empty()
            composer().fill("will fail")
            expect(composer()).to_have_attribute("data-value", "will fail")
            page.get_by_role("button", name="보내기", exact=True).click()
            status = page.get_by_role("status").filter(has_text="다시 시도 중")
            expect(status).to_be_visible()
            expect(status).to_contain_text(re.compile(r"\d+/\d+"))
            status.get_by_role("button", name="중지").click()
            expect(status).to_be_hidden()
            # stopped: the stop button of the running composer is gone and the send button is back
            expect(page.get_by_role("button", name="중지")).to_have_count(0)
            expect(page.get_by_role("button", name="보내기", exact=True)).to_be_visible()

        def reading_position():
            other = page.locator('[role="tab"][data-tab][aria-selected="true"]').get_attribute("data-tab")
            sid = api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "Reading"})["id"]
            tab = page.locator(f'[data-tab="{sid}"]')
            view = page.locator(f'[data-pane="{sid}"] [data-part="messages"]')
            for text in ("previous", "!long"):
                api.call("POST", f"/sessions/{sid}/messages", {"text": text, "mode": "prompt"})
                expect(tab).to_have_attribute("data-tip", re.compile("작업 완료"))
                tab.click()
                expect(view.get_by_text("Paragraph 1" if text == "!long" else "Echo: previous", exact=True)).to_be_in_viewport()
                if text == "previous":
                    page.locator(f'[data-tab="{other}"]').click()
            question = view.locator('[data-part="message.user.bubble"]').last
            inset = question.bounding_box()["y"] - view.bounding_box()["y"]
            assert 0 <= inset <= 16, inset
            view.evaluate("e => e.scrollTop += 430")
            expect(view.get_by_text("Paragraph 1", exact=True)).not_to_be_in_viewport()
            offset = view.evaluate("e => e.scrollTop")
            page.locator(f'[data-tab="{other}"]').click()
            expect(view).to_be_hidden()
            tab.click()
            expect(view).to_be_visible()
            assert abs(view.evaluate("e => e.scrollTop") - offset) <= 1

        def graph_window():
            active = page.locator('[role="tab"][data-tab][aria-selected="true"]')
            original = active.get_attribute("data-tab")
            page.locator('button.navbtn[aria-label="그래프 뷰"]').click()
            def check_menu(view):
                sid = api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "Menu target"})["id"]
                target = view.locator(f'.card.session[data-card$="/{sid}"]')
                canvas = view.locator(".graph")
                menu = view.get_by_role("menu")
                if view == page:
                    # A touch hold opens only the menu, not the chat underneath. A pan does neither.
                    touch = {"pointerId": 7, "pointerType": "touch", "isPrimary": True, "buttons": 1, "clientX": 160, "clientY": 120}
                    target.dispatch_event("pointerdown", touch)
                    target.dispatch_event("pointermove", {**touch, "clientX": 164})
                    expect(menu).to_have_count(0)
                    page.wait_for_timeout(450)
                    target.dispatch_event("pointerup", {**touch, "buttons": 0})
                    expect(menu).to_be_visible()
                    expect(view.get_by_role("dialog")).to_have_count(0)
                    view.keyboard.press("Escape")
                    expect(menu).to_be_hidden()
                    target.dispatch_event("pointerdown", touch)
                    target.dispatch_event("pointermove", {**touch, "clientX": 185})
                    target.dispatch_event("pointerup", {**touch, "buttons": 0, "clientX": 185})
                    expect(menu).to_have_count(0)
                canvas.focus()
                target.click(button="right")
                expect(menu.get_by_role("separator")).to_have_count(1)
                view.keyboard.press("ArrowLeft")
                expect(target).to_have_class(re.compile(r"\bsel\b"))
                view.keyboard.press("Escape")
                expect(menu).to_be_hidden()
                expect(target).to_have_class(re.compile(r"\bsel\b"))
                canvas.press("Shift+F10")
                expect(menu.get_by_role("menuitem").first).to_be_focused()
                view.get_by_role("menuitem", name="세션 설정").click()
                settings = page.get_by_role("dialog", name="세션 설정")
                expect(settings.get_by_text(sid, exact=True)).to_be_visible()
                settings.get_by_role("button", name="취소").click()
                target.click(button="right")
                view.get_by_role("menuitem", name="닫기", exact=True).click()
                expect(target).to_have_count(0)
                expect(view.locator(f'.card.session[data-card$="/{original}"]')).to_be_visible()

            check_menu(page)
            with page.expect_popup() as opened:
                page.get_by_role("button", name="그래프 뷰를 새 창에서 열기").click()
            graph = opened.value
            try:
                expect(page.locator(".graph")).to_have_count(0)
                expect(graph.locator(".graph .card.session").first).to_be_visible()
                check_menu(graph)
                # A session created after detaching must arrive over the graph's own stream.
                sid = api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "Graph test"})["id"]
                card = graph.locator(f'.card.session[data-card$="/{sid}"]')
                card.click()
                expect(card).to_have_class(re.compile(r"\bsel\b"))
                expect(active).to_have_attribute("data-tab", original)
                card.dblclick()
                expect(active).to_have_attribute("data-tab", sid)
                expect(card).to_be_visible()
                graph.locator(f'.card.session[data-card$="/{original}"]').click()
                graph.keyboard.press("Enter")
                expect(active).to_have_attribute("data-tab", original)
                with ctx.expect_page() as popup:
                    card.dblclick(modifiers=["Shift"])
                chat = popup.value
                expect(chat.locator(f'[data-pane="{sid}"]')).to_be_visible()
                expect(card.locator(".separate")).to_be_visible()
                # An online window with a failed transcript must offer retry, not wait forever or send blind.
                transcript = f"**/sessions/{sid}/messages?*"
                chat.route(transcript, lambda r: r.fulfill(status=503, json={"error": "synthetic transcript error"}))
                chat.reload()
                retry = chat.get_by_role("button", name="다시 시도", exact=True)
                expect(retry).to_be_visible()
                expect(chat.locator(f'[data-pane="{sid}"]')).to_have_count(0)
                chat.unroute(transcript)
                retry.click()
                expect(chat.locator(f'[data-pane="{sid}"]')).to_be_visible()
                expect(active).to_have_attribute("data-tab", original)
                box = chat.get_by_role("textbox", name="메시지 보내기 · / 명령 · @ 파일")
                box.fill("from separate window")
                box.press("Enter")
                expect(chat.get_by_text("Echo: from separate window")).to_be_visible()
                card.dblclick()
                expect(active).to_have_attribute("data-tab", original)
                card.click(button="right")
                with chat.expect_event("close"):
                    graph.get_by_role("menuitem", name="메인 창으로 가져오기").click()
                expect(card.locator(".separate")).to_have_count(0)
                expect(active).to_have_attribute("data-tab", sid)
                expect(page.get_by_text("Echo: from separate window")).to_be_visible()
                page.locator(f'[data-tab="{original}"]').click()
            finally:
                graph.close()

            # No graph open: launch a background session from the sidebar, then manage it from its tab.
            sidebar = page.locator('[data-part="sidebar"]')
            row = sidebar.locator(".item.tab").filter(has_text="Graph test").first
            if not row.is_visible():
                sidebar.locator('.dirfold[aria-expanded="false"]').first.click()
            row.click(button="right")
            expect(page.get_by_role("menuitem", name="더 보기", exact=True)).to_have_count(1)
            page.get_by_role("menuitem", name="더 보기", exact=True).click()
            with ctx.expect_page() as popup:
                page.get_by_role("menuitem", name="세션을 새 창에서 열기").click()
            chat = popup.value
            expect(chat.locator(f'[data-pane="{sid}"]')).to_be_visible()
            expect(active).to_have_attribute("data-tab", original)
            tab = page.locator(f'[data-tab="{sid}"]')
            expect(page.get_by_role("menu")).to_have_count(0)
            tab.click(button="right")
            expect(page.get_by_role("menuitem", name="더 보기", exact=True)).to_have_count(1)
            page.get_by_role("menuitem", name="더 보기", exact=True).click()
            expect(page.get_by_role("menuitem", name="세션을 새 창에서 열기")).to_have_count(0)
            page.get_by_role("menuitem", name="세션 창으로 이동").click()
            expect(active).to_have_attribute("data-tab", original)
            expect(page.get_by_role("menu")).to_have_count(0)
            row.hover()
            row.locator(".more").hover()
            expect(page.get_by_role("menuitem", name="더 보기", exact=True)).to_have_count(1)
            page.get_by_role("menuitem", name="더 보기", exact=True).click()
            with chat.expect_event("close"):
                page.get_by_role("menuitem", name="메인 창으로 가져오기").click()
            expect(active).to_have_attribute("data-tab", sid)
            # Detaching an already active session transfers the draft, not a second writable copy.
            composer().fill("before detach")
            expect(page.get_by_role("menu")).to_have_count(0)
            tab.click(button="right")
            expect(page.get_by_role("menuitem", name="더 보기", exact=True)).to_have_count(1)
            page.get_by_role("menuitem", name="더 보기", exact=True).click()
            with ctx.expect_page() as opened:
                page.get_by_role("menuitem", name="세션을 새 창에서 열기").click()
            child = opened.value
            try:
                editor = child.get_by_role("textbox", name="메시지 보내기 · / 명령 · @ 파일")
                expect(editor).to_have_attribute("data-value", "before detach")
                expect(page.locator(f'[data-pane="{sid}"] [data-part="composer"]')).to_have_count(0)
                editor.fill("/clear")
                child.keyboard.press("Enter")
                expect(child.get_by_text("메인 창에서 사용하세요", exact=True).first).to_be_visible()
                editor = child.locator('[data-part="composer"] [contenteditable="true"]').first
                expect(editor).to_have_attribute("data-value", "/clear")
                editor.fill("changed in separate window")
                child.locator('[data-part="composer.bar"] input[type="file"][multiple]').set_input_files({"name":"note.txt", "mimeType":"text/plain", "buffer":b"draft"})
                expect(child.locator(".filechip")).to_have_count(1)
                with child.expect_event("close"):
                    child.get_by_role("button", name="메인 창으로 가져오기").click()
                expect(composer()).to_have_attribute("data-value", re.compile("changed in separate window"))
                # Tab-strip navigation retains keyboard focus on the invoking tab; otherwise the editor takes it.
                expect(active).to_have_attribute("data-tab", sid)
                assert composer().evaluate("(editor,id) => document.hasFocus() && (document.activeElement === editor || document.activeElement?.closest('[data-tab]')?.dataset.tab === id)", sid)
                expect(page.locator(".filechip")).to_have_count(1)
                page.locator(f'[data-tab="{original}"]').click()
                tab.click()
                expect(composer()).to_have_attribute("data-value", re.compile("changed in separate window"))
                expect(page.locator(".filechip")).to_have_count(1)
            finally:
                if not child.is_closed():
                    child.close()
            # Keep the pointer away from tab overflow while switching menu owners.
            page.mouse.move(0, 0)
            expect(page.get_by_role("menu")).to_have_count(0)
            page.locator('[data-part="header.title"]').click(button="right")
            expect(page.get_by_role("menuitem", name="세션을 새 창에서 열기")).to_be_visible()
            page.get_by_role("menuitem", name="세션 설정", exact=True).click()
            prefs = page.get_by_role("dialog", name="세션 설정")
            note = prefs.get_by_role("textbox", name=re.compile("개인 메모"))
            note.fill("private local note")
            prefs.get_by_role("button", name="저장", exact=True).click()
            expect(prefs).to_have_count(0)
            page.locator('[data-part="header.title"]').click(button="right")
            page.get_by_role("menuitem", name="세션 설정", exact=True).click()
            expect(note).to_have_value("private local note")
            prefs.get_by_role("button", name="취소").click()
            expect(prefs).to_have_count(0)
            page.locator('[data-part="header.title"]').click(button="right")
            # Right-click does not move keyboard focus out of the restored draft.
            action = page.get_by_role("menuitem", name="이 설정으로 새 대화")
            expect(action).to_be_visible()
            action.press("Escape")
            expect(page.get_by_role("menu")).to_have_count(0)
            page.locator(f'[data-tab="{original}"]').click()

        def goal_history():
            # A goal on an empty session starts the transcript with an automatic prompt, not a user bubble.
            sid = api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "Goal history"})["id"]
            page.locator(f'[data-tab="{sid}"]').click()
            pane = page.locator(f'[data-pane="{sid}"]')
            expect(pane.get_by_role("textbox")).to_be_visible()
            page.locator('[data-part="header.title"]').click(button="right")
            page.get_by_role("menuitem", name="결과물 모아보기").click()
            expect(page.get_by_text("아직 답변에 연결된 파일이나 폴더가 없습니다.", exact=True)).to_be_visible()
            page.keyboard.press("Escape")
            expect(page.get_by_role("dialog")).to_have_count(0)
            history = pane.locator('[data-part="messages"]')
            start = history.get_by_role("separator", name=re.compile("^목표로 대화 시작 · "))
            path = f"/sessions/{sid}/goal"
            objective = "Check the full transcript"
            api.call("PUT", path, {"objective": objective, "tokenBudget": 2000})
            try:
                expect(history.get_by_role("separator", name="목표를 이어서 진행").first).to_be_visible()
            finally:
                api.call("PATCH", path, {"status": "paused"})
            expect(start).to_have_count(1)
            expect(history.get_by_text(objective, exact=True)).to_have_count(1)
            page.reload()
            expect(start).to_be_visible()
            expect(history.get_by_text(objective, exact=True)).to_be_visible()
            # Replacing the goal must not rewrite the opening of the old conversation.
            api.call("PUT", path, {"objective": "A later goal", "replace": True, "tokenBudget": 2000})
            api.call("PATCH", path, {"status": "paused"})
            expect(pane.get_by_text("A later goal", exact=True)).to_be_visible()
            expect(history.get_by_text(objective, exact=True)).to_have_count(0)
            expect(history.get_by_text("A later goal", exact=True)).to_have_count(0)
            expect(start).to_be_visible()

        def e_phone_settings():
            api.default_model("echo", "echo-model")
            ph = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, device_scale_factor=1)
            ph.set_default_timeout(TIMEOUT)
            # This disposable phone has paired-device permissions, not the owner's credential.
            pairing = api.call("POST", "/pairing")
            device_credential = api.call("POST", "/pairing/redeem", {"code": pairing["code"]})["token"]
            ph.add_init_script("if(!sessionStorage.__seeded){localStorage.setItem('pipaya.lang','ko');"
                               f"localStorage.setItem('pipaya.servers',JSON.stringify([{{id:'smoke',name:'smoke',baseUrl:{json.dumps(api_base)},token:{json.dumps(device_credential)}}}]));"
                               "localStorage.setItem('pipaya.server',JSON.stringify('smoke'));sessionStorage.__seeded=1}")
            pp = ph.new_page()
            pp.on("pageerror", lambda e: errors.append(f"pageerror(phone): {scrub(str(e))[:300]}"))
            # The update and canary import previews are owner-only. Verify the denial on
            # the paired device instead of suppressing any other failed phone request.
            owner_previews = {api_base + "/server/update", api_base + "/server/import-stable"}
            def check_owner_preview(response):
                if response.url in owner_previews and (response.request.method != "GET" or response.status != 403):
                    errors.append(f"unexpected owner preview response to paired device: {response.status}")
            installs = []
            pp.on("response", check_owner_preview)
            pp.on("console", lambda m: m.type == "error" and not (
                (m.location["url"] in owner_previews or (installs == ["sample", "sample"] and m.location["url"] == api_base + "/server-extensions/install")) and "403 (Forbidden)" in m.text
            ) and errors.append(f"console.error(phone): {scrub(m.text)[:300]}"))
            # A running extension with an update, beside one without. No real package, download or install.
            ext = {"name": "sample", "title": "Sample", "settingsId": "sample", "version": "1.0.0-canary.120",
                   "tools": [], "commands": [], "commandFamilies": [], "methods": [], "providers": [], "flags": [], "events": []}
            other = {**ext, "name": "other", "title": "Other", "settingsId": "other", "version": "1.0.0"}
            update = {"id": "sample", "name": "Sample", "kind": "server", "version": "1.0.1-canary.121",
                      "source": {"type": "git", "repo": "example/sample", "ref": "main", "commit": "a" * 40}}
            # The paired reader can see versions, not install. Later change only this mock response
            # to exercise a previously allowed update that is denied by the server at click time.
            access = {"extensions": [ext, other], "commands": [], "canManage": False}
            pp.route(api_base + "/server-extensions", lambda r: r.fulfill(json=access))
            def mock_install(route):
                installs.append(route.request.post_data_json["id"])
                if len(installs) == 1:
                    # Transport success isn't a successful update if the reloaded entry errored.
                    ext["error"] = "Demo failed to load"
                    route.fulfill(json={"extensions": [ext, other]})
                    return
                route.fulfill(status=403, json={"error": {"code": "admin_only", "message": "fixture owner only"}})
            pp.route(api_base + "/server-extensions/install", mock_install)
            stable = {**update, "version": "1.0.0"}
            second = {**stable, "id": "other", "name": "Other"}
            catalog = {"name": "Demo", "extensions": [stable, second],
                       "previews": [update, {**second, "version": "1.1.0-canary.2"}]}
            pp.route("**/pipaya-marketplace/main/index.json*", lambda r: r.fulfill(json=catalog))
            pp.route("https://api.github.com/repos/example/sample", lambda r: r.fulfill(json={"stargazers_count": 1}))
            pp.route("https://raw.githubusercontent.com/example/sample/**", lambda r: r.fulfill(content_type="image/png", body=base64.b64decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")))
            state["phone"] = pp
            pp.goto(client_url + "/")
            pp.get_by_role("button", name="사이드바 열기").tap()
            pp.get_by_role("button", name=re.compile(r"^설정(?: · 업데이트 있음)?$")).tap()
            settings = pp.get_by_role("dialog", name="설정")
            tabs = settings.get_by_role("tab")
            expect(settings.get_by_role("tab", name="모델")).to_be_visible()
            expect(settings.get_by_role("tab", name="확장")).to_be_visible()
            assert tabs.count() >= 5, f"expected a list of sections, found {tabs.count()}"
            expect(settings.get_by_role("button", name="뒤로")).to_have_count(0)
            # The web fallback zooms DOM rects, not clientWidth. Check real touch hits, not just CSS visibility.
            settings.get_by_role("tab", name="화면", exact=True).tap()
            zoom = settings.get_by_role("slider", name="화면 배율")
            language = settings.get_by_role("combobox", name="언어", exact=True)
            assert language.bounding_box()["height"] >= 44
            for factor in (1.3, 2):
                zoom.evaluate("(e, z) => {e.value = z; e.dispatchEvent(new Event('input', {bubbles:true}))}", factor * 100)
                pp.wait_for_function("z => parseFloat(document.documentElement.style.zoom) === z", arg=factor)
                lang = settings.locator("#lang-pref")
                lang.tap()
                menu = pp.get_by_role("listbox").last
                expect(menu).to_be_in_viewport(ratio=1)
                chosen = menu.locator('[role="option"][aria-selected="true"]')
                expect(chosen).to_have_count(1)
                expect(chosen.locator("svg")).to_have_count(0)
                assert "inset" in chosen.evaluate("e => getComputedStyle(e).boxShadow")
                frame = menu.locator("..")
                frame.evaluate("e => Promise.allSettled(e.getAnimations().map(a => a.finished))")
                anchor, popup = lang.bounding_box(), frame.bounding_box()
                # A menu wider than its trigger clamps to the 8px viewport gutter at high zoom.
                left = min(anchor["x"], pp.viewport_size["width"] - popup["width"] - 8*factor)
                assert abs(left - popup["x"]) < 1, (anchor, popup)
                assert abs(popup["y"] - anchor["y"] - anchor["height"] - 6*factor) < 1, (anchor, popup)
                lang.press("Escape")
                expect(menu).to_have_count(0)
                color = settings.locator(".custom-accent")
                color.tap()
                panel = pp.locator(".color-panel")
                expect(panel).to_be_in_viewport(ratio=1)
                field = panel.get_by_role("textbox", name="색상 코드")
                field.fill("#ZZZZZZ")
                field.press("Enter")
                expect(field).to_have_attribute("aria-invalid", "true")
                expect(field).to_have_accessible_description(re.compile("0–9"))
                apply = panel.get_by_role("button", name="적용")
                expect(apply).to_be_disabled()
                field.fill("1A2B3C")
                expect(field).to_have_attribute("aria-invalid", "false")
                expect(apply).to_be_enabled()
                pp.keyboard.press("Escape")
                expect(panel).to_have_count(0)
                expect(color).to_be_focused()
            settings.get_by_role("button", name="뒤로").tap()
            settings.get_by_role("button", name="닫기", exact=True).tap()
            pp.get_by_role("button", name="사이드바 열기").tap()
            opener = pp.locator("button.settings:visible").first
            expect(opener).to_be_in_viewport(ratio=1)
            opener.tap()
            settings.get_by_role("tab", name="화면", exact=True).tap()
            settings.get_by_role("button", name="100%로").tap()
            expect(zoom).to_have_value("100")
            settings.get_by_role("button", name="뒤로").tap()
            # A folded row remains searchable. Back returns to those results, not the list or the chat.
            settings.get_by_role("tab", name="입력", exact=True).tap()
            terminal = settings.locator("details.set-group").filter(has_text="앱 단축키 우선")
            expect(terminal.locator("summary")).to_be_visible()
            expect(terminal.get_by_role("switch", name="앱 단축키 우선")).to_have_count(0)
            settings.get_by_role("button", name="뒤로").tap()
            search = settings.locator(".searchbar input")
            search.fill("앱 단축키 우선")
            settings.get_by_role("option", name=re.compile("^앱 단축키 우선")).first.tap()
            expect(terminal.get_by_role("switch", name="앱 단축키 우선")).to_be_in_viewport()
            settings.get_by_role("button", name="뒤로").tap()
            expect(search).to_have_value("앱 단축키 우선")
            search.fill("")
            settings.get_by_role("tab", name="모델").tap()
            expect(settings.get_by_role("button", name="뒤로")).to_be_visible()
            expect(settings.get_by_role("heading", name="모델")).to_be_visible()
            expect(settings.get_by_role("tab", name="확장")).to_have_count(0)
            settings.get_by_role("button", name="뒤로").tap()
            expect(settings.get_by_role("tab", name="확장")).to_be_visible()
            expect(settings.get_by_role("button", name="뒤로")).to_have_count(0)
            extensions = settings.get_by_role("tab", name="확장")
            extensions.locator("..").get_by_role("button", name="하위 항목 펼치기").tap()
            sample = settings.get_by_role("tab", name=re.compile(r"^Sample"))
            expect(sample.get_by_role("img", name="업데이트 있음")).to_be_visible()
            assert sample.evaluate("""el => {
                const badge = el.querySelector('.badge').getBoundingClientRect();
                const arrow = el.querySelector('.upmark').getBoundingClientRect();
                return Math.abs(arrow.left - badge.right - 8) < 1 &&
                    Math.abs((arrow.top + arrow.bottom - badge.top - badge.bottom) / 2) < 1;
            }"""), "running badge separated from update arrow"
            other_tab = settings.get_by_role("tab", name=re.compile(r"^Other"))
            expect(other_tab.get_by_role("img", name="업데이트 있음")).to_have_count(0)
            extensions.tap()
            expect(settings.get_by_role("button", name="서버 확장 다시 불러오기")).to_have_count(0)
            expect(settings.get_by_text(re.compile("서버 확장을 다시 불러오려면 관리자 권한"))).to_be_visible()
            with pp.expect_request(lambda req: req.url == api_base + "/extensions/settings" and req.method == "GET"):
                settings.get_by_role("button", name="목록 새로고침", exact=True).tap()
            card = settings.get_by_role("article", name="Sample")
            back = settings.get_by_role("button", name="뒤로", exact=True)
            card.locator(".expand").tap()
            expect(settings.locator(".mh h2")).to_have_text("Sample")
            expect(settings.get_by_role("button", name="v1.0.0으로 업데이트")).to_be_disabled()
            expect(settings.get_by_role("button", name="삭제", exact=True)).to_have_count(0)
            expect(settings.locator(".layout [data-detail-start]")).to_have_count(0)
            expect(back).to_be_focused()
            back.tap()
            expect(card.locator(".expand")).to_be_focused()
            # The preview choice lives on the extension's page, not on its list card.
            expect(card.get_by_role("switch")).to_have_count(0)
            expect(card.get_by_role("button", name="v1.0.0으로 업데이트")).to_be_visible()
            card.locator(".expand").tap()
            opt = settings.get_by_role("switch", name="Sample 프리뷰 버전 사용")
            expect(opt).not_to_be_checked()
            opt.tap()
            expect(opt).to_be_checked()
            back.tap()
            expect(card.get_by_role("button", name="v1.0.1-canary.121으로 업데이트")).to_be_visible()
            expect(card.get_by_role("button", name="v1.0.1-canary.121으로 업데이트")).to_be_disabled()
            assert card.evaluate("""el => {
                const name = el.querySelector('.who');
                const open = el.querySelector('.expand').getBoundingClientRect();
                const update = el.querySelector('.btn.update').getBoundingClientRect();
                return name.scrollWidth <= name.clientWidth && (open.right <= update.left || open.bottom <= update.top);
            }"""), "extension version overlaps the update button"
            settings.get_by_role("button", name=re.compile("확장 마켓플레이스")).tap()
            market = pp.get_by_role("dialog", name="마켓플레이스", exact=True)
            market_opt = market.get_by_role("switch", name="Sample 프리뷰 버전 사용")
            expect(market_opt).to_be_checked()
            expect(market.get_by_role("button", name="업데이트", exact=True).first).to_be_disabled()
            auto = market.get_by_role("switch", name="공식 마켓 자동 조회")
            expect(auto).to_be_checked()
            auto.tap()
            expect(auto).not_to_be_checked()
            expect(market_opt).to_be_checked()
            market.get_by_role("button", name="새로고침").tap()
            expect(market_opt).to_be_checked()
            auto.tap()
            expect(auto).to_be_checked()
            other_opt = market.get_by_role("switch", name="Other 프리뷰 버전 사용")
            expect(other_opt).not_to_be_checked()
            other_opt.tap()
            market.get_by_role("button", name="닫기").tap()
            expect(settings.get_by_role("button", name="모두 업데이트 (2)")).to_have_count(0)
            assert not installs
            access["canManage"] = True
            settings.get_by_role("button", name="목록 새로고침", exact=True).tap()
            expect(settings.get_by_role("button", name="모두 업데이트 (2)")).to_be_visible()
            card.get_by_role("button", name="v1.0.1-canary.121으로 업데이트").tap()
            expect(settings.get_by_text("서버 확장 1개를 불러오지 못했습니다. 목록에서 오류를 확인하세요.")).to_be_visible()
            expect(pp.get_by_text(re.compile("Sample.*업데이트했습니다"))).to_have_count(0)
            ext.pop("error")
            card.get_by_role("button", name="v1.0.1-canary.121으로 업데이트").tap()
            denied = pp.get_by_role("alertdialog", name="업데이트하지 못했습니다", exact=True)
            expect(denied.get_by_text(re.compile("페어링 기기에서는 서버 정책상"))).to_be_visible()
            expect(pp.get_by_text("서버 확장 목록을 새로고쳤습니다.", exact=True)).to_have_count(0)
            assert installs == ["sample", "sample"]
            denied.get_by_role("button", name="확인", exact=True).tap()
            expect(card.get_by_role("button", name="v1.0.1-canary.121으로 업데이트")).to_be_disabled()
            expect(settings.get_by_role("button", name="모두 업데이트 (2)")).to_have_count(0)
            access["canManage"] = False
            settings.get_by_role("button", name=re.compile("확장 마켓플레이스")).tap()
            catalog["previews"] = []
            market.get_by_role("button", name="새로고침").tap()
            expect(market.get_by_text("프리뷰 버전 사용 · 현재 없음")).to_have_count(2)
            market_opt.tap()
            expect(market_opt).to_have_count(0)
            market.get_by_role("button", name="닫기").tap()
            expect(card.get_by_role("button", name="v1.0.0으로 업데이트")).to_be_visible()
            expect(settings.get_by_role("button", name="모두 업데이트 (2)")).to_have_count(0)
            settings.get_by_role("button", name="뒤로", exact=True).tap()
            # Routine metadata should fit beside a short name without pushing the switch below the title.
            # Use a local response only; this never sets up or contacts a real MCP server.
            tools = [{"tool": f"tool{i}", "name": f"mcp_browser_tool{i}", "description": ""} for i in range(12)]
            server = {"name": "browser", "status": "ready", "enabled": True, "transport": "http",
                      "url": "https://example.org/browser", "skills": ["guide"], "tools": tools}
            servers = [{**server, "name": f"demo{i}", "tools": [], "skills": []} for i in range(18)] + [server]
            pp.route(api_base + "/mcp", lambda route: route.fulfill(json={"servers": servers, "ready": len(servers), "tools": len(tools)}))
            settings.get_by_role("tab", name=re.compile(r"^MCP")).first.tap()
            card = settings.locator(".item").filter(has=pp.get_by_role("switch", name="browser")).first
            expect(card).to_contain_text("도구 12개")
            expect(card).to_contain_text("가이드 1개")
            expect(card.get_by_role("switch", name="browser")).to_be_checked()
            assert card.evaluate("""el => {
                const box = selector => el.querySelector(selector).getBoundingClientRect();
                const center = sel => box(sel).top + box(sel).height / 2;
                return box('.expand').height >= 44 && box('.expand').right < box('[role=switch]').left &&
                    box('.line').height <= 20 && Math.abs(center('.item-icon') - center('[role=switch]')) < 1;
            }"""), "short MCP row wrapped or lost its switch alignment"
            # The icon opens the same action as Enter. Neither the tall list's offset nor a stale focus
            # should follow it into the form; on Back the original row returns to the same spot.
            opener = card.locator(".expand")
            opener.evaluate("el => el.scrollIntoView({block:'center'})")
            scroller = settings.locator(".layout > .body")
            offset = scroller.evaluate("el => el.scrollTop")
            assert offset > 0
            card.locator(".item-icon").tap()
            expect(settings.locator(".mh h2")).to_have_text("MCP 서버 수정")
            expect(settings.locator(".layout [data-detail-start]")).to_have_count(0)
            expect(back).to_be_focused()
            expect(settings.locator(".detail-card")).to_contain_text("HTTP")
            assert scroller.evaluate("el => el.scrollTop") == 0
            assert scroller.evaluate("""el => Math.abs(el.getBoundingClientRect().bottom -
                el.querySelector('.form-actions').getBoundingClientRect().bottom) <= 1"""), "gap under sticky form actions"
            back.tap()
            expect(opener).to_be_focused()
            assert abs(scroller.evaluate("el => el.scrollTop") - offset) <= 1
            opener.press("Enter")
            name = settings.locator('form input[placeholder="github"]')
            name.fill("unsaved-name")
            settings.get_by_role("button", name="뒤로", exact=True).tap()
            expect(opener).to_be_focused()
            expect(opener).to_contain_text("작성 중")
            # Rebuild the entire pane, then reopen this draft. Cancel, unlike Back, clears it.
            settings.get_by_role("button", name="뒤로", exact=True).tap()
            settings.get_by_role("tab", name=re.compile(r"^MCP")).first.tap()
            opener.tap()
            expect(name).to_have_value("unsaved-name")
            settings.locator("form").get_by_role("button", name="취소", exact=True).tap()
            expect(opener).to_be_focused()
            expect(opener).not_to_contain_text("작성 중")
            opener.tap()
            expect(name).to_have_value("browser")
            back.tap()
            add = settings.get_by_role("button", name="MCP 서버 추가", exact=True)
            add.tap()
            expect(settings.locator(".mh h2")).to_have_text("MCP 서버 추가")
            expect(back).to_be_focused()
            back.tap()
            expect(add).to_be_focused()
            back.tap()
            pp.unroute(api_base + "/mcp")
            settings.get_by_role("tab", name="입력", exact=True).tap()
            terminal.locator("summary").tap()
            font = settings.locator("#terminal-font")
            chevron = terminal.locator(".trigger.edit .chev")
            assert font.bounding_box()["height"] >= 44
            assert min(chevron.bounding_box()[side] for side in ("width", "height")) >= 44
            chevron.tap()
            expect(font).to_have_attribute("aria-expanded", "true")
            font.press("Escape")
            expect(font).to_have_attribute("aria-expanded", "false")
            font.press("ArrowDown")
            font.fill("Smoke Mono")
            font.press("Enter")
            expect(font).to_have_value("Smoke Mono")
            expect(font).to_have_attribute("aria-expanded", "false")
            font.press("ArrowDown")
            font.press("ArrowDown")
            font.press("Enter")
            expect(font).to_have_value("Maple Mono")

        def group_cli_menus():
            # The fixture is installed only in this disposable server. No real agent/login is needed.
            adapter = work / "data/acp-tools/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"
            adapter.parent.mkdir(parents=True, exist_ok=True)
            adapter.write_text("import " + json.dumps((ROOT / "server/test/fixtures/fake-acp-agent.ts").as_uri()) + ";")
            profile_dir = work / "data/acp-profiles/demo"
            profile_dir.mkdir(parents=True, exist_ok=True)
            (profile_dir / ".fake-login").touch()  # the synthetic adapter reports signed in
            api.call("PUT", "/acp/profiles", {"profiles": [{"id": "demo", "label": "Demo", "agent": "claude", "enabled": True}]})
            cli = api.call("POST", "/sessions", {"provider": "acp-claude", "model": "demo", "title": "CLI demo"})["id"]
            other = api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "API demo"})["id"]
            api.call("POST", "/groups", {"name":"Demo group", "layout": {"type":"split", "dir":"row", "ratio":0.5,
                     "a":{"type":"pane", "sessionId":other}, "b":{"type":"pane", "sessionId":cli}}})
            chips = page.get_by_role("navigation", name="Demo group 그룹의 대화")
            chip = chips.get_by_role("button", name=re.compile("CLI demo$"))
            api_chip = chips.get_by_role("button", name=re.compile("API demo$"))
            api_chip.click()
            # Switching full-size panes must snap even if the initial expansion hasn't finished.
            page.locator(f'[data-pane="{other}"] header.bar').dblclick(position={"x": 3, "y": 10})
            zoomed = page.locator(".cell.zoomed")
            expect(zoomed.locator(f'[data-pane="{other}"]')).to_be_visible()
            def expect_instant_switch(sid):
                expect(zoomed.locator(f'[data-pane="{sid}"]')).to_be_visible()
                assert zoomed.evaluate("e => e.offsetWidth === e.parentElement.offsetWidth && !e.getAnimations().length"), "full-size pane switch animated"
            page.keyboard.press("F6")
            expect_instant_switch(cli)
            api_chip.click()
            expect_instant_switch(other)
            zoomed.get_by_role("button", name="작게 보기", exact=True).click()
            chip.click(button="right")  # not the focused session
            menu = page.get_by_role("menu")
            menu.get_by_role("menuitem", name="더 보기", exact=True).click()
            expect(menu.get_by_role("menuitem", name="세션을 새 창에서 열기")).to_be_visible()
            expect(menu.get_by_role("menuitem", name="그룹 자동 정렬")).to_be_visible()
            expect(menu.get_by_role("menuitem", name=re.compile("다른 에이전트로 이어가기"))).to_have_count(0)
            expect(menu.get_by_role("menuitem", name=re.compile("(채팅|터미널)으로 보기"))).to_have_count(0)
            page.keyboard.press("Escape")
            # RowMenu stays in the DOM during its exit transition. Wait for it to leave
            # before opening another session menu with identical accessible item names.
            expect(menu).to_have_count(0)
            pane = page.locator(f'[data-pane="{cli}"]')
            header = pane.locator("header.bar")
            header.click(button="right")
            expect(menu.get_by_role("menuitem", name="크게 보기")).to_be_visible()
            menu.get_by_role("menuitem", name="더 보기", exact=True).click()
            expect(menu.get_by_role("menuitem", name="세션을 새 창에서 열기")).to_be_visible()
            expect(menu.get_by_role("menuitem", name="그룹 자동 정렬")).to_be_visible()
            expect(menu.get_by_role("menuitem", name=re.compile("다른 에이전트로 이어가기"))).to_have_count(0)
            expect(menu.get_by_role("menuitem", name=re.compile("(채팅|터미널)으로 보기"))).to_have_count(0)
            page.keyboard.press("Escape")
            entry = pane.get_by_role("textbox", name="메시지 보내기 · / 명령 · @ 파일")
            trigger = pane.locator('button[data-tip="모델 선택"]')
            expect(trigger).to_contain_text("Default (recommended)", timeout=10000)
            trigger.locator(".mname").click()
            initial_picker = page.get_by_role("dialog").last
            expect(initial_picker.locator("button.pk-opt").filter(has_text="Big 1")).to_be_visible()
            initial_picker.get_by_role("button", name="닫기", exact=True).last.click()
            expect(initial_picker).to_have_count(0)
            assert api.call("GET", f"/sessions/{cli}/messages")["messages"] == []
            entry.click()  # settle pane focus before filling its session-scoped draft
            # The active element may change while the first request is awaiting its ACK.
            # A late selection update must not focus the old contenteditable and reactivate its pane.
            held = []
            def delay_cli(route):
                if route.request.method == "POST":
                    held.append(route)
                else:
                    route.continue_()
            path = f"**/sessions/{cli}/messages"
            other_editor = page.locator(f'[data-pane="{other}"] [data-part="composer"] [contenteditable="true"]')
            page.route(path, delay_cli)
            try:
                entry.fill("which model")
                with page.expect_request(lambda r: r.method == "POST" and r.url.endswith(f"/sessions/{cli}/messages")):
                    pane.get_by_role("button", name="보내기", exact=True).click()
                other_editor.click()
                expect(other_editor).to_be_focused()
                assert len(held) == 1
                held.pop().continue_()
            finally:
                page.unroute(path, delay_cli)
            expect(pane.locator('[data-part="message.assistant"]')).to_be_visible()
            expect(entry).to_have_attribute("data-value", "")
            expect(other_editor).to_be_focused()
            expect(pane.locator("[data-terminal]")).to_have_count(0)
            expect(pane.locator('[data-part="message.assistant"]')).to_contain_text("/")  # fixture replies with model/effort
            trigger = pane.locator('button[data-tip="모델 선택"]')
            expect(trigger).to_contain_text("Default (recommended)")  # live session model, not its account label
            trigger.locator(".mname").click()
            picker = page.get_by_role("dialog").last
            # Limits live in the header strip only; the picker and settings no longer repeat them.
            pp = state["phone"]
            mobile_settings = pp.get_by_role("dialog", name="설정")
            expect(picker.locator("summary.pk-group")).to_have_count(0)
            expect(picker.locator(".pk-group").filter(has_text="Claude Code CLI")).to_be_visible()
            expect(picker.locator(".pk-group").filter(has_text="demo")).to_have_count(0)
            expect(picker.get_by_role("switch", name="계정 잔량 표시")).to_have_count(0)
            mobile_settings.get_by_role("button", name="닫기", exact=True).last.tap()
            # the limit strip already read the accounts (always on where there are CLI accounts): a later read that fails
            # (an outdated server's 404) keeps the last numbers instead of blanking them.
            gauge = page.locator('[data-part="header"] [role="group"][aria-label="계정 잔량"] button').first
            expect(gauge).to_have_attribute("aria-label", re.compile(r"10%"))
            assert gauge.locator("svg.glyph").count() == 1, "a gauge shows the CLI's mark"
            def old_server(route):
                route.fulfill(json={"message":"route not found"}, status=404)
            picker.get_by_role("button", name="닫기", exact=True).last.click()  # the desktop picker covers the header
            expect(picker).to_have_count(0)
            tile = page.locator('[data-part="header"] [role="group"][aria-label="계정 잔량"] button').first
            page.route("**/acp/usage*", old_server)
            tile.click()
            # a click pins the gauge's popover (every account with its bars); "전체 보기" opens the sheet
            limits_pop = page.locator(".lpop")
            expect(limits_pop).to_contain_text("10%")
            limits_pop.get_by_role("button", name="전체 보기").click()
            expect(limits_pop).to_have_count(0)
            limits_sheet = page.get_by_role("dialog", name="계정 잔량")
            limits_sheet.get_by_role("button", name="잔량 다시 조회").first.click()
            expect(limits_sheet.get_by_text("서버 업데이트 필요", exact=True)).to_be_visible()
            expect(limits_sheet.locator(".acct").first).to_contain_text("10%")
            page.unroute("**/acp/usage*", old_server)
            # the 5-hour window reads first and the weekly one under it, whatever order the CLI gave them
            quota_calls = []
            def quota_fixture(route):
                quota_calls.append(1)
                now = int(time.time() * 1000)
                reset = now + 15000 * 60_000
                route.fulfill(json={"quotas": [
                    {"agent":"claude", "profileId":"demo", "status":"ok", "windows":[
                        {"label":"Weekly","usedPercent":100,"windowMinutes":10080}, {"label":"5-hour","usedPercent":27,"windowMinutes":300,"resetsAt":now+37*60_000}]},
                    {"agent":"mistral", "profileId":"budget", "status":"ok", "windows":[
                        {"label":"Monthly", "usedPercent":5, "windowMinutes":43200, "resetsAt":reset, "amount":{"used":7.19,"limit":150,"currency":"USD"}},
                        {"label":"Monthly · API", "usedPercent":4, "windowMinutes":43200, "resetsAt":reset, "amount":{"used":0.56,"limit":14.99,"currency":"USD"}}]},
                ]})
            page.route("**/acp/usage*", quota_fixture)
            limits_sheet.get_by_role("button", name="잔량 다시 조회").first.click()
            expect(limits_sheet.get_by_text("서버 업데이트 필요", exact=True)).to_have_count(0, timeout=20000)
            # the sheet draws each account like the popover: a bar per window, 5-hour first, a used-up account greyed
            demo_sheet = limits_sheet.locator(".acct").first
            expect(demo_sheet.locator("[role=meter] .label")).to_have_text(["5시간", "주간"])
            expect(demo_sheet.locator("[role=meter] .value")).to_have_text(["73%", "0%"])
            # used up: the card is switched off (greyed), and says so to a screen reader
            expect(demo_sheet).to_have_class(re.compile(r"\boff\b"))
            expect(demo_sheet.get_by_text("소진", exact=True)).to_be_visible()
            expect(demo_sheet.locator(".sr-only")).to_have_text("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다")
            # Center each icon on the two identity lines, independent of the number of readings.
            assert limits_sheet.locator(".acct .who").evaluate_all("""rows => rows.length && rows.every(row => {
                const mark = row.querySelector('.mark').getBoundingClientRect();
                const name = row.querySelector('.identity').getBoundingClientRect();
                const plan = row.querySelector('.meta').getBoundingClientRect();
                return Math.abs((mark.top + mark.bottom - name.top - plan.bottom) / 2) <= 0.5;
            })"""), "account icon not centered on the identity and plan"
            # Both spend lines start directly under their reset, regardless of amount length.
            budget = limits_sheet.locator('[data-tile="mistral"] .sub')
            expect(budget.locator('.amount')).to_have_count(2)
            assert budget.evaluate_all('''rows => rows.every(row => {
                const reset = row.querySelector('.reset').getBoundingClientRect();
                const amount = row.querySelector('.amount').getBoundingClientRect();
                return amount.top >= reset.bottom - 0.5 && Math.abs(amount.left - reset.left) < 0.5;
            })'''), "budget amounts did not align under their resets"
            assert quota_calls, "the sheet never read the limits"
            limits_sheet.get_by_role("button", name="닫기", exact=True).last.click()
            expect(limits_sheet).to_have_count(0)
            tile.click()
            expect(limits_pop.locator(".row .label")).to_have_text(["5시간", "주간"])
            limits_pop.screenshot(path=str(out / "limits-popover-order.png"))
            page.keyboard.press("Escape")
            page.unroute("**/acp/usage*", quota_fixture)
            expected_404 = "console.error: Failed to load resource: the server responded with a status of 404 (Not Found)"
            while expected_404 in errors: errors.remove(expected_404)  # synthetic outdated server responses only
            trigger.locator(".mname").click()
            picker = page.get_by_role("dialog").last
            big = picker.locator("button.pk-opt").filter(has_text="Big 1")
            endpoint = f"**/sessions/{cli}"
            def refused(route):
                if route.request.method == "PATCH":
                    route.fulfill(status=409, json={"error": "synthetic rejected switch"})
                else:
                    route.continue_()
            page.route(endpoint, refused)
            big.click()
            expect(picker.get_by_role("alert")).to_be_visible()
            expect(big).to_have_attribute("aria-pressed", "false")
            expected_resource_error = "console.error: Failed to load resource: the server responded with a status of 409 (Conflict)"
            if expected_resource_error in errors:
                errors.remove(expected_resource_error)  # only the deliberately rejected PATCH
            page.unroute(endpoint, refused)
            big.click()
            expect(big).to_have_attribute("aria-pressed", "true")
            assert "inset" in big.evaluate("e => getComputedStyle(e.closest('.pk-row')).boxShadow")
            picker.get_by_role("button", name="닫기", exact=True).last.click()
            expect(trigger).to_contain_text("Big 1")
            assert api.call("GET", f"/sessions/{cli}")["model"] == "demo/big"
            entry.click()  # settle pane focus before filling its session-scoped draft
            entry.fill("which model")
            pane.get_by_role("button", name="보내기", exact=True).click()
            expect(pane.locator('[data-part="message.assistant"]').last).to_contain_text("big/")
            # CLI and API chats have the same default order. Repeated Alt+Enter must not interrupt.
            entry.fill("hang")
            entry.press("Enter")
            expect(pane.locator('[data-part="message.assistant"]').last).to_contain_text("waiting")
            running = pane.get_by_role("textbox", name="작업 중 · Enter 끼워 넣기")
            waiting = pane.get_by_role("list", name="전달 대기 중인 메시지")
            for n in range(3):
                running.fill("테스트")
                with page.expect_request(lambda r: r.method == "POST" and r.url.endswith(f"/sessions/{cli}/messages")) as req:
                    if n == 1:
                        pane.locator("button.mode.secondary").click()
                    else:
                        running.press("Alt+Enter")
                assert req.value.post_data_json["mode"] == "follow_up", "queue shortcut interrupted the current answer"
                expect(waiting.get_by_role("listitem")).to_have_count(n + 1)
                expect(running).to_be_empty()
            assert [q["text"] for q in api.call("GET", f"/sessions/{cli}/status")["queuedMessages"]] == ["테스트"] * 3
            running.fill("say hello")
            expect(pane.locator("button.mode.primary")).to_have_accessible_name("끼워 넣기")
            with page.expect_request(lambda r: r.method == "POST" and r.url.endswith(f"/sessions/{cli}/messages")) as req:
                running.press("Enter")
            assert req.value.post_data_json["mode"] == "steer"
            expect(entry).to_be_visible(timeout=10000)
            expect(waiting).to_have_count(0)
            expect(pane.locator('[data-part="message.assistant"]').filter(has_text="테스트")).to_have_count(3)
            pane.screenshot(path=str(out / "acp-chat.png"))
            chips.get_by_role("button", name=re.compile("API demo$")).click(button="right")
            menu.get_by_role("menuitem", name="더 보기", exact=True).click()
            expect(menu.get_by_role("menuitem", name="예약 추가")).to_be_visible()
            expect(menu.get_by_role("menuitem", name="터미널로 보기")).to_have_count(0)
            page.keyboard.press("Escape")

            # Picking another endpoint must neither navigate nor transfer the draft/context before Send.
            original = api.call("GET", f"/sessions/{cli}/messages")["messages"]
            entry.click()
            entry.fill("use the selected endpoint")
            trigger.locator(".mname").click()  # the button's centre is the strength tag now, which opens only its own menu
            picker = page.get_by_role("dialog").last
            echo = picker.locator("button.pk-opt").filter(has=page.get_by_text("Echo", exact=True))
            expect(big).to_be_visible()
            expect(echo).to_be_visible()
            picker.screenshot(path=str(out / "all-chat-models.png"))
            echo.click()
            expect(echo).to_have_attribute("aria-pressed", "true")
            picker.get_by_role("button", name="닫기", exact=True).last.click()
            expect(entry).to_have_text("use the selected endpoint")
            assert api.call("GET", f"/sessions/{cli}")["model"] == "demo/big"
            page.reload()
            expect(trigger).to_contain_text("Echo")
            expect(entry).to_have_text("use the selected endpoint")
            endpoint = "**/sessions/*/messages"
            def deny_send(route):
                if route.request.method == "POST":
                    route.fulfill(status=409, json={"error": "synthetic refused send"})
                else:
                    route.continue_()
            page.route(endpoint, deny_send)
            with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/messages") and r.status == 409):
                pane.get_by_role("button", name="보내기", exact=True).click()
            page.unroute(endpoint, deny_send)
            expect(entry).to_have_text("use the selected endpoint")
            failed_child = next(s for s in api.call("GET", "/sessions?limit=200")["sessions"] if s.get("parentId") == cli)
            if expected_resource_error in errors:
                errors.remove(expected_resource_error)
            pane.get_by_role("button", name="보내기", exact=True).click()
            sent = page.locator('[data-part="message.assistant"]').filter(has_text="use the selected endpoint")
            expect(sent.first).to_be_visible()
            assert len(api.call("GET", f"/sessions/{cli}/messages")["messages"]) == len(original)
            child = next(s for s in api.call("GET", "/sessions?limit=200")["sessions"] if s.get("parentId") == cli)
            assert child["id"] == failed_child["id"]
            expect(page.locator(f'[data-pane="{child["id"]}"] [data-part="composer"] [contenteditable="true"]')).to_be_focused()
            assert child["provider"] == "echo" and child["model"] == "echo-model"
            assert len([m for m in api.call("GET", f"/sessions/{child['id']}/messages")["messages"] if m.get("role") == "user"]) == 1

            assert not any("/tty/ws" in u or "/tty/inbox" in u for u in requests), "ACP chat must not attach to a PTY"
            # A separately created ordinary shell still owns its terminal socket and xterm view.
            shell = api.call("POST", "/terminals", {"title":"Smoke shell"})["id"]
            page.locator(f'[data-tab="{shell}"]').click()
            expect(page.locator(f'[data-terminal="{shell}"] .xterm')).to_be_visible()
            api.call("DELETE", "/terminals/" + shell)

            # A client updated before its server must not attach a terminal or send a prompt to an old TUI.
            legacy_body = api.call("GET", "/sessions?limit=200")
            for session in legacy_body["sessions"]:
                if session["id"] == cli:
                    session["runtime"] = "acp-tty"
            def legacy_list(route):
                route.fulfill(json=legacy_body)
            page.route("**/sessions?*", legacy_list)
            page.reload()
            chip.click()
            expect(pane.get_by_text("이 CLI 대화를 채팅으로 열려면 연결된 서버를 업데이트하세요.")).to_be_visible()
            expect(entry).to_have_count(0)
            assert not any("/tty/ws" in u or "/tty/inbox" in u for u in requests)
            page.unroute_all(behavior="wait")

        def thought_scroll():
            pane = page.locator('[data-part="pane"]').last
            editor = pane.locator("[data-composer]")
            editor.fill("!thought")
            editor.press("Enter")
            expect(pane.get_by_text("Thought complete", exact=True)).to_be_visible()
            toggle = pane.locator(".work button.sumrow").last
            toggle.click()
            box = pane.locator(".work .thought .tbody").last
            expect(box).to_contain_text("Step 80")

            def at_bottom():
                page.wait_for_function("""e => e.scrollTop > 0 && e.scrollHeight - e.clientHeight - e.scrollTop < 2""",
                                       arg=box.element_handle())

            # Grow the same Markdown root, as when a stream continues or an image loads late.
            def grow():
                box.evaluate("""e => {
                    const line = document.createElement('p');
                    line.style.height = '120px';
                    e.firstElementChild.append(line);
                }""")
                page.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))")

            at_bottom()
            grow()
            at_bottom()
            box.evaluate("e => e.scrollTop = 100")
            grow()
            assert abs(box.evaluate("e => e.scrollTop") - 100) < 2
            box.evaluate("e => e.scrollTop = e.scrollHeight")
            page.wait_for_function("e => e.scrollTop > 100", arg=box.element_handle())
            page.evaluate("new Promise(r => requestAnimationFrame(() => r(true)))")
            grow()
            at_bottom()
            toggle.click()
            expect(box).to_have_count(0)
            toggle.click()
            at_bottom()

        def follow_up_shortcuts():
            # Echo the embedded JSON through the helper too, so these are real, session-scoped suggestions.
            api.call("PUT", "/system-model", {"model": {"provider": "echo", "model": "echo-model"},
                "tasks": {"followUpSuggestions": True, "sessionTitle": False, "sessionPurpose": False, "sessionName": False}})
            choices = ["Run tests", "Show changes", "Explain next steps"]
            def seed(title):
                sid = api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": title})["id"]
                api.call("POST", f"/sessions/{sid}/messages", {"text": json.dumps({"suggestions": choices}), "mode": "prompt"})
                return sid
            left, right = seed("First replies"), seed("Second replies")
            api.call("POST", "/groups", {"name": "Replies", "layout": {"type": "split", "dir": "row", "ratio": 0.5,
                "a": {"type": "pane", "sessionId": left}, "b": {"type": "pane", "sessionId": right}}})
            page.get_by_role("navigation", name="Replies 그룹의 대화").get_by_role("button", name=re.compile("First replies$")).click()
            first, second = [page.locator(f'[data-pane="{sid}"]') for sid in (left, right)]
            for pane in (first, second):
                expect(pane.locator(".followup-btn")).to_have_text(choices)
            # The background reply stays unread until selected. Its header must clear on that very click.
            expect(second).to_have_attribute("data-activity", "done")
            second.locator("header.bar").click()
            expect(second).to_have_class(re.compile(r"\bfocused\b"))
            expect(second).to_have_attribute("data-activity", "idle")
            expect(second.locator("header.bar .agent")).to_have_attribute("aria-label", "대기")
            first.locator("header.bar").click()
            # A hold beside the other conversation's messages must target that pane on release.
            gutter = second.locator('[data-part="messages"]')
            touch = {"pointerId": 7, "pointerType": "touch", "isPrimary": True, "clientX": 400, "clientY": 200}
            gutter.dispatch_event("pointerdown", touch)
            page.wait_for_timeout(450)
            expect(page.get_by_role("menu")).to_have_count(0)
            gutter.dispatch_event("pointerup", touch)
            menu = page.get_by_role("menu")
            expect(menu.get_by_text("그룹에서 빼기", exact=True)).to_be_visible()
            menu.get_by_text("이름 바꾸기", exact=True).click()
            expect(second.locator("input.inline-rename")).to_be_focused()
            page.keyboard.press("Escape")
            editor = first.locator("[data-composer]")
            editor.fill("/")
            expect(first.get_by_role("listbox")).to_be_visible()
            page.keyboard.press("Control+1")
            editor.fill("draft")
            expect(first.get_by_role("listbox")).to_have_count(0)
            editor.press("Control+Shift+l")
            expect(first.get_by_role("button", name="잠금 해제", exact=True)).to_be_visible()
            # The locked editor is inert: F6 must not strand typing in the previous chat.
            other = second.locator("[data-composer]")
            other.fill("untouched")
            page.keyboard.press("Shift+F6")
            expect(first.locator("header.bar")).to_be_focused()
            page.keyboard.type("not for the other chat")
            expect(other).to_have_attribute("data-value", "untouched")
            page.keyboard.press("F6")
            expect(other).to_be_focused()
            other.fill("")
            page.keyboard.press("Shift+F6")
            expect(first.locator("header.bar")).to_be_focused()
            expect(second.locator("[data-composer]")).to_be_editable()
            expect(second.get_by_role("button", name=re.compile("입력창 잠금$")).first).to_be_enabled()
            page.keyboard.press("Control+1")
            page.keyboard.press("Control+Shift+3")
            expect(editor).to_have_attribute("data-value", "draft")
            first.get_by_role("button", name="잠금 해제", exact=True).click()
            page.keyboard.press("Control+Shift+3")
            expect(editor).to_have_attribute("data-value", "draft\nExplain next steps")
            # Hardware and fallback history keys switch mounted composers like F6.
            other.click()
            page.keyboard.press("Alt+ArrowLeft")
            expect(editor).to_be_focused()
            editor.evaluate("el => el.dispatchEvent(new KeyboardEvent('keydown', {code:'BrowserForward', key:'BrowserForward', bubbles:true, cancelable:true}))")
            expect(other).to_be_focused()
            # Visit both panes repeatedly: the old registration can tear down after its successor.
            for move in ("click", "keyboard"):
                for pane, key in [(second, "F6"), (first, "Shift+F6")]:
                    draft = pane.locator("[data-composer]")
                    if move == "click":
                        draft.click()
                    else:
                        page.keyboard.press(key)
                        expect(draft).to_be_focused()
                        page.keyboard.press("F2")
                        rename = pane.locator("input.inline-rename")
                        expect(rename).to_be_focused()
                        rename.press("Escape")
                        expect(draft).to_be_focused()
                    expect(pane.locator(".suggestion .shortcut")).to_have_count(len(choices))
                    before = draft.get_attribute("data-value") or ""
                    page.keyboard.press("Control+Shift+1")
                    expect(draft).to_have_attribute("data-value", (before + "\n" if before else "") + choices[0])
                    draft.fill(before)
            second.locator("[data-composer]").click()
            row = second.locator(".suggestion").nth(1)
            fill, send = row.locator(".followup-btn"), row.locator(".iconbtn")
            expect(fill).to_have_attribute("aria-keyshortcuts", "Control+Shift+2")
            expect(send).to_have_attribute("aria-keyshortcuts", "Control+2")
            expect(first.locator(".suggestion .shortcut")).to_have_count(0)
            # Change both actions in Settings while the suggestions are on screen. No reload.
            page.keyboard.press("Control+/")
            keys = page.get_by_role("dialog", name="설정")
            for name, combo in [("바로 보내기", "Alt+7"), ("입력창에 채우기", "Ctrl+Enter")]:
                item = keys.locator(".shortcut li").filter(has_text="추천 질문 2번 " + name)
                item.locator("button.key").click()
                page.keyboard.press(combo.replace("Ctrl+", "Control+"))
                item.get_by_role("button", name="이 단축키로 저장").click()
                expect(item.locator("button.key")).to_have_text(combo)
            keys.get_by_role("button", name="추천 질문 1번 바로 보내기 단축키 없애기", exact=True).click()
            page.keyboard.press("Escape")
            expect(keys).to_have_count(0)
            expect(second.locator(".suggestion").first.locator(".shortcut")).to_have_count(0)
            expect(row.locator(".shortcut")).to_have_text("Alt+7")
            expect(send).to_have_attribute("aria-keyshortcuts", "Alt+7")
            expect(send).to_have_attribute("data-tip", "바로 보내기: Show changes (Alt+7)")
            expect(fill).to_have_attribute("aria-keyshortcuts", "Control+Enter")
            expect(fill).to_have_attribute("data-tip", "입력창에 채우기 (Ctrl+Enter)")
            draft = second.locator("[data-composer]")
            draft.fill("draft")
            for combo in ("Control+1", "Control+2", "Control+Shift+2"):
                page.keyboard.press(combo)
            expect(draft).to_have_attribute("data-value", "draft")
            for extra in ({"repeat": True}, {"isComposing": True}, {"keyCode": 229}):
                draft.dispatch_event("keydown", {"code": "Digit7", "key": "7", "altKey": True, **extra})
                draft.dispatch_event("keyup", {"code": "Digit7", "key": "7", "altKey": True})
            page.keyboard.press("Control+Enter")
            expect(draft).to_have_attribute("data-value", "draft\nShow changes")
            page.keyboard.press("Alt+7")
            expect(second.get_by_text("Echo: Show changes", exact=True)).to_be_visible()
            expect(second.locator(".followup-btn")).to_have_count(0)
            expect(first.locator(".followup-btn")).to_have_count(3)
            expect(editor).to_have_attribute("data-value", "draft\nExplain next steps")
            for sid, count in [(left, 1), (right, 2)]:
                messages = api.call("GET", f"/sessions/{sid}/messages")["messages"]
                assert sum(m.get("role") == "user" for m in messages) == count

        def drop_files_anywhere():
            # Starts on the two panes of the step before. CDP sends the browser's own drag events, with a real file.
            cdp = ctx.new_cdp_session(page)
            first, second = [page.locator('[data-part="pane"]').nth(i) for i in (0, 1)]

            def drag(name, x, y, drop=True):
                path = work / name
                path.write_text("dropped")
                data = {"items": [], "files": [str(path)], "dragOperationsMask": 1}
                for kind in ("dragEnter", "dragOver") + (("drop",) if drop else ()):
                    cdp.send("Input.dispatchDragEvent", {"type": kind, "x": x, "y": y, "data": data})

            def middle(loc, up=0.3):
                r = loc.bounding_box()
                return r["x"] + r["width"] / 2, r["y"] + r["height"] * up

            def chips(first_n, second_n):
                expect(first.locator(".filechip")).to_have_count(first_n)
                expect(second.locator(".filechip")).to_have_count(second_n)

            second.locator("[data-composer]").click()
            zone = page.get_by_text("파일을 놓아서 첨부")
            drag("hover.txt", *middle(first), drop=False)
            expect(first.get_by_text("파일을 놓아서 첨부")).to_be_visible()
            expect(zone).to_have_count(1)
            drag("other-pane.txt", *middle(first))  # the pane under the pointer, though the other one is focused
            chips(1, 0)
            expect(zone).to_have_count(0)
            expect(first).to_have_class(re.compile(r"\bfocused\b"))  # attaching puts the caret there, as before
            second.locator("[data-composer]").click()
            expect(second).to_have_class(re.compile(r"\bfocused\b"))
            drag("sidebar.txt", 100, 400)  # outside every pane: the focused one, once
            chips(1, 1)
            drag("input.txt", *middle(second.locator('[data-part="composer.box"]'), 0.5))
            chips(1, 2)
            # nothing attaches behind a dialog
            page.get_by_role("button", name="설정", exact=True).click()
            dialog = page.locator(".modal").last
            expect(dialog).to_be_visible()
            drag("dialog.txt", *middle(dialog), drop=False)
            page.wait_for_timeout(200)
            expect(zone).to_have_count(0)
            drag("dialog.txt", *middle(dialog))
            page.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
            chips(1, 2)
            # an image dragged inside the page is not a new file, but a cancelled drag (a row's logo) changes nothing
            start = "stop => { if (stop) document.body.addEventListener('dragstart', (e) => e.preventDefault(), { once: true });" \
                " document.body.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true })); }"
            page.evaluate(start, False)
            drag("inner.txt", 100, 400)
            page.wait_for_timeout(200)
            chips(1, 2)
            page.evaluate(start, True)
            drag("after-cancel.txt", 100, 400)
            chips(1, 3)
            # an embedded preview does not swallow the drop
            page.evaluate("""() => { const f = document.createElement('iframe'); f.id = 'e2e-frame'; f.srcdoc = 'x';
                f.style.cssText = 'position:fixed;left:20px;top:300px;width:200px;height:200px;z-index:9'; document.body.append(f); }""")
            drag("frame.txt", 5, 280, drop=False)
            drag("frame.txt", 100, 400)
            chips(1, 4)
            # ... nor when the file comes from another window straight onto it
            page.mouse.move(600, 300)
            leave = "pointerType => document.dispatchEvent(new PointerEvent('pointerleave', { pointerType }))"
            page.evaluate(leave, "touch")  # a lifted finger must leave previews usable
            expect(page.locator("html.file-drag")).to_have_count(0)
            page.evaluate(leave, "mouse")
            expect(page.locator("html.file-drag")).to_have_count(1)
            drag("frame-direct.txt", 100, 400)
            chips(1, 5)
            page.mouse.move(610, 310)
            expect(page.locator("html.file-drag")).to_have_count(0)
            expect(zone).to_have_count(0)
            page.evaluate("document.getElementById('e2e-frame').remove()")
            # leave both inputs empty for the next step
            for pane in (first, second):
                while pane.locator(".filechip").count():
                    left = pane.locator(".filechip").count()
                    pane.get_by_role("button", name=re.compile(r"\.txt 제거$")).first.click()
                    expect(pane.locator(".filechip")).to_have_count(left - 1)
                pane.locator("[data-composer]").fill("")

        def drag_manual_project():
            # The active row is revealed on reload. Keep it and the pinned drag fixtures on screen
            # even when the earlier steps left a long list of conversations open.
            page.set_viewport_size({"width": 1280, "height": 1400})
            root = work / "data/workspace"
            paths = [str(root / name) for name in ("alpha", "beta", "loose", "hidden1", "hidden2")]
            for path in paths:
                pathlib.Path(path).mkdir(parents=True, exist_ok=True)
            projects = [{"id": "pair", "name": "QA pair", "dirs": paths[:2]},
                        {"id": "empty", "name": "QA empty", "dirs": paths[3:]}]
            endpoint = "/client-settings/sidebar"
            api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "QA scheduled", "scheduled": True})
            # In a local checkout these temporary folders share a Git root; isolate the ungrouped
            # rows so a late repository lookup cannot move the title between hover and pointerdown.
            api.call("PUT", endpoint, {"value": {"projects": projects, "pinnedDirs": paths[:3],
                                                 "ungrouped": [str(root), paths[2]],
                                                 "dirOrder": [str(root)] + paths[3:] + paths[:3] + ["manual:empty"]}})
            page.reload()
            panel = page.locator('[data-part="sidebar"]')
            pair = panel.locator('[data-block="project:manual:pair"]')
            empty = panel.locator('[data-block="project:manual:empty"]')
            expect(panel.locator(".schedblock")).to_be_visible()
            expect(pair.locator(".dirblock")).to_have_count(2)
            expect(empty.locator(".dirblock")).to_have_count(0)

            def drag_after(source, target):
                header = source.locator(".projtoggle").first
                # Wait for the restored conversation and its sidebar fold before measuring a drag.
                expect(panel.locator(".srv.stale, .folding")).to_have_count(0)
                header.hover()
                expect(header).to_be_in_viewport(ratio=1)
                box = header.bounding_box()
                x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
                page.mouse.down()
                page.mouse.move(x + 10, y)
                expect(panel.locator(".srv.dirdrag")).to_have_count(1)
                expect(source).to_have_class(re.compile(r"\bcarried\b"))
                expect(target).to_be_in_viewport(ratio=1)
                end = target.evaluate("e => e.getBoundingClientRect().bottom - 5")
                page.mouse.move(x, end, steps=8)
                expect(target).to_have_class(re.compile(r"\bafter\b"))
                with page.expect_response(lambda r: r.request.method == "PUT" and r.url.endswith(endpoint)) as saved:
                    page.mouse.up()
                assert saved.value.ok
                value = api.call("GET", endpoint)["value"]
                assert value["projects"] == projects and value["pinnedDirs"] == paths[:3], value

            drag_after(pair, empty)
            page.reload()
            expect(empty).to_be_visible()
            expect(pair.locator(".dirblock")).to_have_count(2)
            assert pair.bounding_box()["y"] > empty.bounding_box()["y"]
            drag_after(empty, pair)
            expect(empty).to_be_visible()
            assert pair.bounding_box()["y"] < empty.bounding_box()["y"]
            # A previously closed folder must appear at the moved project's new slot.
            api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "QA reopened", "cwd": paths[3]})
            expect(empty.locator(".dirblock")).to_have_count(1)
            assert pair.bounding_box()["y"] < empty.bounding_box()["y"]

            # A sidebar row is a more specific selection than the project, even for the already-open chat.
            for name, path in zip(("alpha", "beta"), paths):
                api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "QA " + name, "cwd": path})
            alpha, beta = [pair.locator(".item.tab").filter(has_text="QA " + name) for name in ("alpha", "beta")]
            expect(beta).to_be_visible()
            project = pair.locator(".projtoggle")
            alpha.locator(".open").click()
            project.click()
            expect(project).to_have_attribute("aria-current", "true")
            beta.locator(".open").click()
            expect(beta).to_have_class(re.compile(r"\bactive\b"))
            expect(pair.locator(".proj.shown")).to_have_count(0, timeout=1000)
            project.click()
            beta.locator(".open").click()
            expect(pair.locator(".proj.shown")).to_have_count(0, timeout=1000)
            project.click()
            pair.locator(f'[data-block="dir:{paths[0]}"] .dirtoggle').click()
            expect(alpha).to_have_class(re.compile(r"\bactive\b"))
            expect(pair.locator(".proj.shown")).to_have_count(0)

            # A short viewport simulates a long multi-server list. Browsing the last folder
            # must not pull the user back up to the selected conversation.
            nav = panel.locator("nav.list")
            nav.evaluate("e => { e.style.maxHeight = '100px'; e.scrollTop = e.scrollHeight }")
            toggle = panel.locator(".schedblock .dirfold")
            expect(toggle).to_be_in_viewport()
            expect(alpha).not_to_be_in_viewport()
            for expanded in ("true", "false"):
                toggle.click()
                expect(toggle).to_have_attribute("aria-expanded", expanded)
                page.wait_for_timeout(500)  # include the delayed post-transition reveal
                expect(toggle).to_be_in_viewport()
                expect(alpha).not_to_be_in_viewport()
            nav.evaluate("e => e.style.removeProperty('max-height')")

        def recover_project_picture():
            # Use the manual project from e5. Lose both attempts to read its picture, not the saved choice.
            png = page.evaluate("() => document.createElement('canvas').toDataURL().split(',')[1]")
            icon = api.call("POST", "/configuration/icons", {"data": png})["icon"]
            def choose(value):
                api.call("PUT", "/sidebar/icons", {"key": "manual:pair", "icon": value})
            choose({"image": icon})
            page.add_init_script("""{
                const fetch = window.fetch;
                window.pictureReads = 0;
                window.fetch = (...args) => {
                    if (String(args[0]).endsWith('/configuration/icons/%s') && ++window.pictureReads <= 2)
                        return Promise.reject(new TypeError('offline'));
                    return fetch(...args);
                };
                window.EventSource = class extends EventSource {
                    constructor(...args) { super(...args); if (this.url.includes('/events?')) window.stream = this; }
                };
            }""" % icon.removeprefix("img:"))
            page.reload()
            mark = page.locator('[data-block="project:manual:pair"] .projtoggle .dicon')
            # Both views stay mounted. The rail must share the fallback, recovered picture and live edits.
            rail = page.locator('[data-part="rail"] .agent[aria-label^="QA pair,"]')
            page.wait_for_function("window.pictureReads === 2")
            expect(rail.locator(".tile")).to_have_text("Q")
            expect(mark).to_have_text("Q")
            page.evaluate("window.stream.dispatchEvent(new Event('error'))")
            expect(mark.locator("img")).to_have_js_property("complete", True)
            assert mark.locator("img").evaluate("img => img.naturalWidth > 0")
            expect(rail.locator("img")).to_have_attribute("src", mark.locator("img").get_attribute("src"))
            choose({"text": "P"})
            expect(rail.locator(".tile")).to_have_text("P")
            expect(mark).to_have_text("P")
            choose({"image": icon})
            expect(mark.locator("img")).to_be_visible()
            assert page.evaluate("window.pictureReads") == 3  # reuses the recovered blob
            choose(None)
            expect(rail.locator(".tile")).to_have_text("Q")
            expect(mark).to_have_text("Q")

        def parent_folder_rail():
            # Siblings stay separate. A real parent can fold them without taking their icons or tabs.
            parent = work / "data/workspace/rail-demo"
            folder = parent / "team-tools"
            folder.mkdir(parents=True, exist_ok=True)
            def no_repo(route):
                route.fulfill(json={"repos": {p: None for p in route.request.post_data_json["paths"]}})
            page.route(api_base + "/fs/repos", no_repo)
            try:
                api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "QA rail", "cwd": str(folder)})
                api.call("PUT", "/sidebar/icons", {"key": str(folder), "icon": {"text": "Z"}})
                group = page.locator(f'[data-part="sidebar"] [data-block="project:{parent}"]')
                row = page.locator(f'[data-part="sidebar"] [data-block="dir:{folder}"]')
                child = row.locator(".dirtoggle")
                expect(child.locator(".tile")).to_have_text("Z")
                expect(group).to_have_count(0)
                sibling = parent / "team-docs"
                sibling.mkdir(exist_ok=True)
                api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "QA sibling", "cwd": str(sibling)})
                sibling_row = page.locator(f'[data-part="sidebar"] [data-block="dir:{sibling}"]')
                expect(sibling_row).to_be_visible()
                expect(group).to_have_count(0)
                api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "QA parent", "cwd": str(parent)})
                parent_row = page.locator(f'[data-part="sidebar"] [data-block="dir:{parent}"]')
                expect(row).to_have_class(re.compile(r"\bnested\b"))
                expect(sibling_row).to_have_class(re.compile(r"\bnested\b"))
                expect(group).to_have_count(0)
                header = parent_row.locator(".dir")
                header.hover()
                expect(header.locator(".dirnew:not(.listbtn)")).to_have_css("opacity", "1")
                header.locator(".dirfold").click()
                expect(row).to_have_count(0)
                expect(sibling_row).to_have_count(0)
                header.locator(".dirfold").click()
                expect(child.locator(".tile")).to_have_text("Z")
                if row.locator(".dirfold").get_attribute("aria-expanded") != "true":
                    child.press("ArrowRight")
                expect(row.locator(".item .lead").first).to_be_visible()
                # One child step only. A deeper path uses a relative heading, not another indent.
                deep = folder / "lib/icons"
                deep.mkdir(parents=True, exist_ok=True)
                api.call("POST", "/sessions", {"provider": "echo", "model": "echo-model", "title": "QA deep", "cwd": str(deep)})
                sub = page.locator(f'[data-part="sidebar"] [data-block="dir:{deep}"]')
                expect(sub.locator(".prefix")).to_have_text("lib/")
                expect(sub.locator(".leaf")).to_have_text("icons")
                expect(sub.locator(".dirtoggle")).to_have_accessible_name(re.compile(r"team-tools/lib/icons"))
                sub.locator(".dirtoggle").press("ArrowRight")
                expect(sub.locator(".item .lead").first).to_be_visible()
                xs = [block.locator(".item .lead").first.bounding_box()["x"] for block in (parent_row, row, sub)]
                assert abs(xs[1] - xs[0] - 20) < 0.5 and abs(xs[2] - xs[1]) < 0.5, xs
                expect(parent_row.locator(".trunk")).to_have_count(1)
                expect(sub.locator(".guide")).to_have_count(1)
                # Each folder starts its own tree on its icon axis, not the outer guide.
                expect(sub.locator(".fold.folding")).to_have_count(0)
                assert sub.evaluate("""row => {
                    const icon = row.querySelector('.dicon').getBoundingClientRect();
                    const line = row.querySelector('.trunk').getBoundingClientRect();
                    const tab = row.querySelector('.selection');
                    const branch = getComputedStyle(tab, '::before');
                    return Math.abs(line.left - (icon.left + icon.right) / 2) < 1 &&
                        Math.abs(line.left - tab.getBoundingClientRect().left - parseFloat(branch.left)) < 1 &&
                        parseFloat(branch.borderBottomLeftRadius) > 0 && branch.borderBottomStyle === 'solid';
                }""")
                plus_x = [block.locator(".dirnew:not(.listbtn)").bounding_box()["x"] for block in (parent_row, row, sub)]
                assert max(plus_x) - min(plus_x) < 0.5, plus_x
                child.press("ArrowLeft")
                expect(sub.locator(".item .lead").first).to_be_visible()
                child.press("ArrowLeft")
                expect(header.locator(".dirtoggle")).to_be_focused()
                child.click()
                rail = page.locator('[data-part="rail"] .agent.dir[aria-label^="team-tools"]')
                expect(rail.locator(".tile")).to_have_text("Z")
                api.call("PUT", "/sidebar/icons", {"key": str(folder), "icon": None})
                expect(rail.locator(".tile")).to_have_text("T")
            finally:
                page.unroute(api_base + "/fs/repos", no_repo)

        def phone_composer_fit():
            # Match a keyboard-sized viewport with all three running actions, voice and both model tags.
            ctx = browser.new_context(viewport={"width": 820, "height": 900}, is_mobile=True, has_touch=True,
                                      storage_state=state["phone"].context.storage_state())
            pp = ctx.new_page()
            state["phone"] = pp
            pp.set_default_timeout(TIMEOUT)
            api.call("PUT", "/configuration/providers/seer", {**seer, "models": [
                {**seer["models"][0], "reasoning": True, "serviceTiers": ["priority"]}]})
            sid = api.call("POST", "/sessions", {"provider": "seer", "model": "seer-model", "thinkingLevel": "medium"})["id"]

            configured = False

            def voice(route):
                response = route.fetch()
                view = response.json()
                view["settings"]["enabled"] = True
                if configured:
                    view["settings"]["baseUrl"] = "https://voice.example.com"
                    view.update(hasKey=True, endpoint="https://voice.example.com/v1/audio/transcriptions")
                route.fulfill(response=response, json=view)

            pp.route(api_base + "/voice", voice)
            pp.add_init_script("localStorage.setItem('pipaya.accentColor', JSON.stringify('violet'))")
            pp.add_init_script(f"localStorage.setItem('pipaya.active.smoke', JSON.stringify({json.dumps(sid)}))")
            pp.goto(client_url + "/")
            pane = pp.locator(f'[data-pane="{sid}"]')
            bar = pane.locator('[data-part="composer.bar"]')
            # Enabled alone must not replace the empty send circle with a setup shortcut.
            for width in (1280, 390):
                pp.set_viewport_size({"width": width, "height": 800})
                expect(bar.locator(".send-slot .slot:not(.folded) .send")).to_be_visible()
                mic = bar.locator(".voice button")
                expect(mic).to_be_visible()
                expect(mic).to_be_disabled()
                if width == 390:
                    assert bar.evaluate("""b => {
                        const attach = b.querySelector('.tools > button'), model = b.querySelector('.model-slot button');
                        return Math.abs(model.getBoundingClientRect().left - attach.getBoundingClientRect().right - 4) < 1;
                    }""")
            tools = bar.get_by_role("button", name="첨부 및 입력창 잠금")
            draft = pane.locator("[data-composer]")
            draft.fill("잠금 전 초안")
            tools.tap()
            expect(pp.get_by_role("menuitem", name="파일 첨부", exact=True)).to_be_visible()
            pp.get_by_role("menuitem", name="입력창 잠금").tap()
            pane.get_by_role("button", name="잠금 해제").tap()
            expect(tools).to_be_enabled()
            expect(draft).to_have_attribute("data-value", "잠금 전 초안")
            draft.fill("")
            configured = True
            pp.set_viewport_size({"width": 820, "height": 900})
            pp.reload()
            expect(bar.locator(".voice button")).to_be_enabled()
            expect(bar.locator(".send-slot .slot.folded")).to_have_count(1)
            expect(bar.locator('[data-opt="level"]')).to_be_visible()
            expect(bar.locator('[data-opt="tier"]')).to_be_visible()
            editor = pane.locator("[data-composer]")
            # Empty → first character → clear must not move Attach (including its ink), Lock or model shortcuts.
            def toolbar():
                return bar.evaluate("""async b => {
                    await document.fonts.ready;
                    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    await Promise.allSettled(b.getAnimations({subtree:true})
                        .filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished));
                    const box = b.closest('[data-part="composer.box"]').getBoundingClientRect();
                    const left = [...b.querySelectorAll('.tools > button, .tools > button svg, .model-slot, .trigger, .mname, .tag')]
                        .filter(e => e.offsetWidth || e.getBoundingClientRect().width).map(e => {
                            const r = e.getBoundingClientRect();
                            return [r.left - box.left, r.width];
                        });
                    const mic = b.querySelector('.mic'), send = b.querySelector('.send');
                    const active = b.querySelector('.slot.folded') ? mic : send;
                    const r = active.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
                    const hit = el => { const t = el.getBoundingClientRect();
                        return el.contains(document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2)); };
                    if (!hit(mic) || !hit(active)) throw new Error('mic or send covered');
                    const clip = b.querySelector('.tools > button svg').getBoundingClientRect();
                    if (Math.abs(clip.left + clip.width / 2 - box.left - (box.right - x)) > 0.5)
                        throw new Error('unequal toolbar insets');
                    const mid = el => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
                    const buttons = [...b.querySelectorAll('.tools > button')], logo = b.querySelector('.mlogo');
                    const pitch = send.offsetWidth === 32 ? 44 : 46;
                    if (buttons.length === 1) {
                        const picker = b.querySelector('.model-slot button').getBoundingClientRect();
                        if (Math.abs(picker.left - buttons[0].getBoundingClientRect().right - 4) > 0.5)
                            throw new Error(`wide gap between Attach and picker at ${innerWidth}px`);
                        if (innerWidth === 390 && (!logo?.offsetWidth || Math.abs(mid(logo) - mid(buttons[0]) - 35) > 0.5))
                            throw new Error('expected compact 35px Attach-to-logo spacing');
                    } else {
                        if (logo?.offsetWidth) buttons.push(logo);
                        for (let i = 1; i < buttons.length; i++) {
                            if (Math.abs(mid(buttons[i]) - mid(buttons[i - 1]) - pitch) > 0.5)
                                throw new Error(`unequal leading icon pitch at ${innerWidth}px`);
                        }
                    }
                    if (active === send && Math.abs(mid(send) - mid(mic) - pitch) > 0.5)
                        throw new Error(`unequal trailing icon pitch at ${innerWidth}px`);
                    // The folded mic must land exactly on the centre of the Send it replaces.
                    if (b.querySelector('.slot.folded') && Math.abs(mid(mic) - mid(send)) > 0.5)
                        throw new Error('folded mic is off the send centre');
                    return {left, end: [box.right - x, box.bottom - y]};
                }""")

            # The device colour belongs to the action, not the working indicator.
            violet, blue = pp.evaluate("""() => ['violet', 'blue'].map(name => {
                const sample = document.body.appendChild(document.createElement('span'));
                sample.style.color = `var(--preset-${name})`;
                const color = getComputedStyle(sample).color;
                sample.remove();
                return color;
            })""")
            for width in (320, 341, 390, 480, 481, 820):
                pp.set_viewport_size({"width": width, "height": 900})
                empty = toolbar()
                editor.fill("ㄴ")
                expect(bar.locator(".slot:not(.folded) .send")).to_be_visible()
                typed = toolbar()
                expect(bar.locator('.send.on')).to_have_css('background-color', violet)
                editor.fill("")
                expect(bar.locator(".slot.folded")).to_have_count(1)
                assert empty == typed == toolbar(), f"composer moved at {width}px: {empty} → {typed}"
            api.call("POST", f"/sessions/{sid}/messages", {"text": "!bash sleep 60", "mode": "prompt"})
            stop = bar.get_by_role("button", name="중지", exact=True)
            expect(stop).to_be_visible()
            editor.fill("일단은 지금")
            expect(bar.locator(".mode.secondary")).to_be_visible()
            expect(bar.locator('.mode.primary')).to_have_css('background-color', violet)
            expect(pp.locator('.agent.working').first).to_have_css('color', blue)
            box = pane.locator('[data-part="composer.box"].glow-working')
            # Typing must not override the thinking-level border with focus or activity blue.
            expect(box).to_have_attribute("data-level", "medium")
            expect(box).to_have_css('--glow', pp.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--lv-medium').trim()"))
            pp.wait_for_function("bar => !bar.getAnimations({subtree:true}).some(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity)", arg=bar.element_handle())
            for width in (320, 341, 362, 390, 420, 421, 480, 362):
                pp.set_viewport_size({"width": width, "height": 487})
                expect(stop).to_be_in_viewport(ratio=1)
                pp.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))")
                assert bar.evaluate("""bar => {
                    const box = bar.closest('[data-part="composer.box"]').getBoundingClientRect();
                    const buttons = [...bar.querySelectorAll('button')].filter(b => getComputedStyle(b).clipPath === 'none')
                        .map(b => b.getBoundingClientRect()).filter(r => r.width);
                    const mid = el => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
                    const logo = bar.querySelector('.mlogo'), attach = bar.querySelector('.tools > button');
                    const picker = bar.querySelector('.model-slot button').getBoundingClientRect();
                    if (Math.abs(picker.left - attach.getBoundingClientRect().right - 4) > 0.5) return false;
                    if (innerWidth === 390 && (!logo?.offsetWidth || Math.abs(mid(logo) - mid(attach) - 31) > 0.5)) return false;
                    return buttons.length === (innerWidth <= 420 ? 5 : 6) && buttons.every((r, i) => r.left >= (i ? buttons[i-1].right : box.left)
                        && r.right < box.right && r.width >= 30 && r.height >= 30)
                        && [...bar.querySelectorAll('.tag,.chev')].every(el => !el.offsetWidth ||
                            el.getBoundingClientRect().right <= el.closest('button').getBoundingClientRect().right);
                }"""), f"composer controls do not fit at {width}px"
                if width in (362, 390, 420):
                    expect(bar.locator('[data-opt="level"]')).to_be_hidden()
                    expect(bar.locator('[data-opt="tier"]')).to_be_hidden()
                    assert bar.locator('.mname').evaluate("e => e.clientWidth >= Math.min(72, e.scrollWidth)")

            primary = bar.get_by_role("button", name="끼워 넣기", exact=True)
            queue = bar.get_by_role("button", name="대기열", exact=True)
            expect(primary).to_have_accessible_description("길게 눌러 바로 대기열에 넣기")
            # Exercise the real DOM handlers and HTTP sends; !bash stays busy during both actions.
            sent = []
            pp.on("request", lambda r: sent.append(r.post_data_json["mode"]) if r.method == "POST" and r.url.endswith(f"/sessions/{sid}/messages") else None)
            primary.hover()
            pp.mouse.down()
            pp.mouse.move(2, 2)
            pp.mouse.up()
            for event in ("pointercancel", "pointermove"):
                primary.dispatch_event("pointerdown", {"pointerType": "touch", "button": 0})
                primary.dispatch_event(event, {"pointerType": "touch", "clientX": 1, "clientY": 1})
                primary.dispatch_event("click", {"detail": 1})
            pp.wait_for_timeout(450)
            assert not sent, sent
            primary.hover()
            pp.mouse.down()
            expect(editor).to_have_attribute("data-value", "")
            pp.mouse.up()
            expect(editor).to_be_empty()
            assert sent == ["follow_up"], sent
            editor.fill("키보드")
            primary.focus()
            primary.press("Shift+Tab")
            expect(queue).to_be_focused()
            queue.press("Enter")
            expect(editor).to_be_empty()
            for draft in ("일단은 지금", "키보드"):
                assert api.call("POST", f"/sessions/{sid}/queue/cancel", {"mode": "follow_up", "text": draft})["cancelled"]
            editor.fill("짧게")
            primary.tap()
            expect(editor).to_be_empty()
            assert sent == ["follow_up", "follow_up", "steer"], sent
            assert api.call("POST", f"/sessions/{sid}/queue/cancel", {"mode": "steer", "text": "짧게"})["cancelled"]
            editor.fill("일단은 지금")
            stop.tap()
            expect(stop).to_have_count(0)
            expect(editor).to_have_attribute("data-value", "일단은 지금")

            # In landscape a long mixed draft must leave the editor and send bar above the home indicator.
            pp.set_viewport_size({"width": 568, "height": 320})
            pp.evaluate("document.documentElement.style.setProperty('--sab', '34px')")
            def mixed_draft(pane):
                editor = pane.locator('[data-composer]')
                bar = pane.locator('[data-part="composer.bar"]')
                editor.fill("긴 초안\n" * 14)
                bar.locator('input[type="file"][multiple]').set_input_files([str(work / "dot.png"), str(work / "note.txt")])
                # Neither strip may push the other out of view or overlap the editable lines.
                strips = pane.locator(".draft-media .strip")
                expect(strips).to_have_count(2)
                for group in strips.all():
                    expect(group).to_be_in_viewport(ratio=1)
                strips.evaluate_all("els => Promise.all(els.flatMap(e => e.getAnimations()).map(a => a.finished))")
                assert strips.evaluate_all("""rows => {
                    const [a,b] = rows.map(el => el.getBoundingClientRect());
                    const editor = rows[0].closest('.draft-content').querySelector('.editor').getBoundingClientRect();
                    return a.top === b.top && a.right <= b.left && Math.max(a.bottom,b.bottom) <= editor.top
                        && editor.height >= 56 && rows.every(el => el.scrollHeight <= el.clientHeight);
                }""")
                # Compact mode: two full text rows inside the actual composer, not just the outer strip.
                assert pane.locator(".draft-media .filechip .open").evaluate("""el => {
                    const chip = el.getBoundingClientRect();
                    const name = el.querySelector('.nm').getBoundingClientRect();
                    const size = el.querySelector('.sz').getBoundingClientRect();
                    return chip.height === 36 && name.top >= chip.top && size.top >= name.bottom
                        && size.bottom <= chip.bottom && name.height === 16 && size.height === 16;
                }""")
                for name in ("dot.png 제거", "note.txt 제거"):
                    remove = pane.get_by_role("button", name=name)
                    remove.scroll_into_view_if_needed()
                    expect(remove).to_be_in_viewport(ratio=1)
                expect(editor).to_be_in_viewport(ratio=1)
                expect(bar).to_be_in_viewport(ratio=1)
                assert bar.evaluate("el => el.getBoundingClientRect().bottom <= innerHeight - 34")

            mixed_draft(pane)
            # Start without the existing session so the welcome row also competes for height.
            fresh_ctx = browser.new_context(viewport={"width": 568, "height": 320}, is_mobile=True, has_touch=True,
                                            storage_state=state["phone"].context.storage_state())
            try:
                api.default_model("seer", "seer-model")
                guest = fresh_ctx.new_page()
                guest.on("pageerror", lambda e: errors.append(f"pageerror(fresh): {scrub(str(e))[:300]}"))
                guest.add_init_script("localStorage.removeItem('pipaya.active.smoke')")
                guest.goto(client_url + "/")
                guest.evaluate("document.documentElement.style.setProperty('--sab', '34px')")
                fresh = guest.locator('.pane.centered:has([data-part="welcome"])')
                expect(fresh.locator('.where')).to_be_visible()
                expect(guest.locator('[data-part="tabbar"]:not(.empty)')).to_be_visible()
                expect(fresh.get_by_role("button", name=re.compile("Seer")).first).to_be_visible()
                mixed_draft(fresh)
                expect(fresh.locator('.where')).to_be_in_viewport(ratio=1)
                expect(fresh.locator('.send-slot .send').first).to_be_in_viewport(ratio=1)
            finally:
                fresh_ctx.close()
                api.default_model("echo", "echo-model")

        def f_no_errors():
            bad = [e for e in errors if not any(ok in e for ok in ALLOWED_CONSOLE_ERRORS)]
            assert not bad, f"{len(bad)} error(s): " + " | ".join(bad[:3])

        try:
            step("a. first screen -> connect", a_first_screen)
            if not a.webkit_lifecycle:  # run before reload so the lock test starts with a fresh focus history
                step("a0t. shared hover and keyboard hints", shared_tooltips)
            step("a0. presence survives reload and the layout crosses phone widths", reload_and_resize)
            if a.webkit_lifecycle:
                step("a2. thought scroll follows growth unless reading above", thought_scroll)
                step("f. no page or console errors", f_no_errors)
                return None
            step("a1. selected paths and unsent drafts stay in the same folder", folder_drafts)
            step("b. send a message, see the echo", b_send)
            step("b0. chat gutters open the session menu without taking over text or input", pane_space_menu)
            step("b0m. folder transfers stay behind More", folder_menu)
            step("b0f. fork asks first and repeated clicks create only one confirmed branch", b_fork_once)
            step("b0s. chat link opens shortcut settings", b_settings_link)
            step("b0p. chat paths open the explorer, preserve line links and offer only usable actions", b_chat_paths)
            step("b0r. file previews refresh while reply images and open zoom stay pinned", live_attachments)
            step("b0k. file shortcuts never abort or send to the underlying chat", file_shortcuts)
            step("b1. view shortcuts open and close", b_shortcut_toggles)
            step("b1s. open populated scope tabs and keep manual choices", b_scope_tabs)
            step("b1a. rebound arrows close pickers from search or list", b_picker_shortcuts)
            step("b1b. choose a queued message with arrows, preview with Space and remove with Enter", b_queue_shortcut)
            step("b1c. scale answers wait for confirmation and keep multiple picks", b_scale_answers)
            step("b0. double Enter sends once and keeps what was typed meanwhile", b0_send_race)
            step("b0a. replacement survives an early ACK and undo does not revive deleted text", b0_edit_before_ack)
            step("b0b. a queued message slides the strip above the input", b0b_queue_moves)
            step("b2. unsent input survives a reload", b2_draft_survives_reload)
            step("b3. attached picture and file survive a reload", b3_attachments_survive_reload)
            step("b3q. Alt+Enter mid-Hangul queues once and empties the input", b3_queue_hangul_ime)
            step("b3p. sent files open without a reload and empty unknown files show a fallback", b3_previews)
            step("b4. annotate, restore and send a draft image", b4_annotate_attachment)
            step("c. stream auth (ticket, no token in URLs)", c_stream_auth)
            step("d. model call fails -> retry notice -> stop", d_retry_notice)
            step("d1. completed turn and reading position", reading_position)
            step("d1g. detached graph routes chats to the main window", graph_window)
            step("d2. goal starts the transcript once, including after reload", goal_history)
            step("e. phone settings: list -> section -> back", e_phone_settings)
            step("e2. grouped CLI uses chat without view switches", group_cli_menus)
            step("e3. follow-up keys only send from the focused pane", follow_up_shortcuts)
            step("e3d. files dropped anywhere attach once to the right pane", drop_files_anywhere)
            step("e4. thought scroll follows growth unless reading above", thought_scroll)
            step("e5. reorder manual projects without changing membership", drag_manual_project)
            step("e6. recover a project picture after reconnect, change it and reset it", recover_project_picture)
            step("e6p. listed folders nest once and keep their rail icons", parent_folder_rail)
            step("e7. phone composer keeps running controls inside the box", phone_composer_fit)
            step("f. no page or console errors", f_no_errors)
            return None
        except Exception as e:
            msg = scrub(str(e)).strip().splitlines()
            reason = " ".join(msg[:3])[:400]
            for name, pg in (("page", page), ("phone", state.get("phone"))):
                if pg:
                    with contextlib.suppress(Exception):
                        pg.screenshot(path=str(out / f"{re.sub(r'[^a-z0-9]+', '-', state['step'].lower()).strip('-')}-{name}.png"))
            if errors:
                console.extend(f"[collected] {x}" for x in errors)
            return f"{state['step']}: {reason}"
        finally:
            browser.close()


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    main()
