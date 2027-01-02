#!/usr/bin/env python3
"""Run with memcap -- python3 scripts/ui-session-rows.py after .agents/bin/dev-up.sh.
Exercise the real sidebar with in-memory sessions only; no server credentials or data required.
"""
from io import BytesIO
from pathlib import Path

from PIL import Image
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PORT = next(line.split('=', 1)[1] for line in (ROOT / 'tmp/dev/env').read_text().splitlines() if line.startswith('CLIENT_PORT='))
SEED = """async () => {
    const {app} = await import('/src/lib/store.svelte.ts');
    const {ServerLink} = await import('/src/lib/server-link.svelte.ts');
    const server = {id:'demo', name:'dev', baseUrl:location.origin};
    const link = new ServerLink(server, {});
    link.net = 'online';
    link.listed = true;
    link.data.sessions = ['pipaya-정리', 'stable-J1', 'AQ1', 'long-running-session-한글', 'canary-version'].map((name,i) => ({
        name, id:'x'+i, cwd:i && i < 4 ? '/repo'+i : '/repo', listedUnder:i === 3 ? 'x2' : i && i < 4 ? 'x0' : undefined,
        title:'모델별 조건부 지침 기능을 설계하고 구현하는 작업', createdAt:i, updatedAt:i,
    }));
    link.repos = Object.fromEntries(link.data.sessions.map(({cwd}) =>
        [cwd, {root:'/repo', top:cwd, branch:'fix/sidebar-very-long-branch'}]));
    link.data.running = {x3:true, x0:true};
    const {setLiveDraft} = await import('/src/lib/composer/draft-state.svelte.ts');
    const {draftStorageKey} = await import('/src/lib/composer/saved-drafts.ts');
    setLiveDraft(draftStorageKey('demo', 'x3'), true, false);
    app.sidebar.pinnedTabs = {demo:['x0']};
    app.sidebar.pinned = {demo:['/repo','/repo1']};
    app.schedules.lists = {demo:['x0','x3'].map(sessionId => ({enabled:true,sessionId,nextRunAt:null}))};
    app.links = {demo:link};
    app.servers = [server];
    app.sidebar.open = true;
    window.demo = app;
}"""
CHECK = """rows => {
    const rect = e => e.getBoundingClientRect();
    const errors = [];
    const center = e => rect(e).x + rect(e).width/2;
    const step = (a, b, label, columns=1) => {
        const delta = (center(b) - center(a)) / zoom;
        if (Math.abs(delta - columns*20) > .25) errors.push([label, delta]);
    };
    const project = rows[0].closest('.projblock');
    const projectIcon = project.querySelector('.proj .dicon');
    const zoom = rect(rows[0].querySelector('.lead')).width / 16;
    for (const dir of project.querySelectorAll('.dirblock > .dir')) {
        step(projectIcon, dir.querySelector('.chev'), 'folder chevron', 0);
        step(projectIcon, dir.querySelector('.dicon'), 'folder icon', 1);
    }
    for (const row of rows) {
        const dir = row.closest('.dirblock').querySelector('.dir .dicon');
        const lead = row.querySelector('.lead');
        step(dir, lead, row.dataset.sidebarTab);
        const fold = row.querySelector('.gfold');
        if (fold) step(dir, fold, 'session chevron', 0);
        const edge = rect(row.closest('.srv')).right;
        const open = row.querySelector('.open');
        const who = open.querySelector('.who');
        const more = row.querySelector('.more');
        const end = rect(more).width ? rect(more).left : edge;
        if (who.offsetWidth < 16 || !open.dataset.tip.includes(who.textContent) || !open.dataset.tip.includes('조건부') ||
            (row.matches('.member') && !open.dataset.tip.includes('sidebar-very-long-branch'))) errors.push(open.dataset.tip);
        const title = open.querySelector('.title');
        if (title && rect(title).width && rect(title).left - rect(who).right < 3.5 * zoom)
            errors.push(['handle touching title',who.textContent]);
        for (const mark of open.querySelectorAll('.marks')) {
            if (rect(mark).left < rect(who).right && rect(mark).right > rect(who).left)
                errors.push(['mark over handle',who.textContent]);
        }
        for (const e of open.querySelectorAll('.lead,.who,.title,.from,.marks,.fn')) {
            const {width,right} = rect(e);
            if (!width) continue;
            if (right > end || (e.matches('.title') && e.offsetWidth < 40) ||
                (e.matches('.from') && e.querySelector('.fn').offsetWidth < 28))
                errors.push([who.textContent, e.className, width, right, end]);
        }
    }
    return errors;
}"""

def check_scrollbar(page):
    nav = page.locator('.side nav.list')
    nav.evaluate('el => el.scrollTop = 0')
    thumb = nav.locator('.scroll-thumb')
    expect(thumb).to_be_visible()
    box = nav.bounding_box()
    head = nav.locator('.srvhead').first.bounding_box()
    assert abs(head['x'] + head['width'] - box['x'] - box['width']) < 1, 'gap at the scrollbar'
    assert nav.evaluate('el => el.scrollWidth === el.clientWidth && el.scrollHeight > el.clientHeight')
    bar = thumb.bounding_box()
    x = bar['x'] + bar['width'] / 2
    page.mouse.move(x, bar['y'] + bar['height'] / 2)
    page.mouse.down()
    page.mouse.move(x, box['y'] + box['height'] - 1, steps=4)
    page.mouse.up()
    assert nav.evaluate('el => el.scrollHeight - el.clientHeight - el.scrollTop < 2'), 'thumb cannot reach end'
    assert nav.bounding_box() == box, 'drag resized the sidebar'
    page.mouse.wheel(0, -200)
    page.wait_for_function('el => el.scrollHeight - el.clientHeight - el.scrollTop > 100', arg=nav.element_handle())
    nav.evaluate('el => el.scrollTop = 0')
    page.mouse.move(700, 50)


def check_selection(page):
    # The selection starts after the guide and includes the menu column even while hidden.
    page.evaluate("""() => {
        demo.serverId = 'demo';
        demo.activeId = 'line0';
        demo.links.demo.data.sessions[0].title = '정리';
    }""")
    row = page.locator('.side .item.active')
    paint = page.locator('.side .list > .slide-ind')
    def fits():
        page.wait_for_function("""() => {
            const row = document.querySelector('.side .item.active');
            const r = s => row.querySelector(s).getBoundingClientRect();
            const lead = r('.lead'), scale = lead.width / 16;
            const mark = document.querySelector('.side .list > .slide-ind').getBoundingClientRect();
            const tips = document.querySelectorAll('.side .trunk ~ .fold > .item > .selection');
            for (const tip of tips) {
                const branch = getComputedStyle(tip, '::before');
                const active = tip.parentElement === row;
                const width = parseFloat(branch.width);
                if (!Number.isFinite(width) || Math.abs(width - (active ? 4 : 8)) > 0.1) return false;
                const axis = tip.getBoundingClientRect().left + parseFloat(branch.left) * scale;
                if (active && Math.abs(mark.left - axis - (width + 2) * scale) >= 1) return false;
            }
            return tips.length > 1 && Array.from(tips).includes(row.querySelector('.selection'))
                && Math.abs(mark.left - lead.left + 6 * scale) < 1 && Math.abs(mark.right - row.getBoundingClientRect().right) < 1
                && Math.abs(mark.top - r('.open').top) < 1 && Math.abs(mark.height - r('.open').height) < 1;
        }""", timeout=3000)
    fits()
    button = row.locator('.open').bounding_box()
    resting = paint.bounding_box()
    assert row.locator('.open').evaluate('''e => {
        const r = e.getBoundingClientRect();
        return e.contains(document.elementFromPoint(r.left + 12, r.top + r.height / 2));
    }'''), 'empty space is still clickable'
    page.evaluate("demo.links.demo.data.sessions[0].title = '긴 제목 '.repeat(30)")
    expect(row.locator('.title[data-over]')).to_be_visible()
    fits()
    assert row.locator('.open').bounding_box() == button
    row.hover()
    expect(row.locator('.more')).to_be_visible()
    fits()
    assert paint.bounding_box() == resting
    more = row.locator('.more').bounding_box()
    assert more['x'] + more['width'] < resting['x'] + resting['width']
    # Keep the pointer on the row: the moving duplicate must not keep a shorter title scrolling.
    track = row.locator('.title .mq-track')
    expect(row.locator('.title .dup')).to_be_visible()
    page.evaluate("demo.links.demo.data.sessions[0].title = '정리'")
    expect(row.locator('.title:not([data-over])')).to_be_visible()
    assert not track.evaluate('el => el.getAnimations().length')
    expect(row.locator('.title .dup')).to_be_hidden()
    page.mouse.move(0, 0)
    page.evaluate("demo.activeId = 'line1'")
    expect(row).to_have_attribute('data-sidebar-tab', 'line1')
    fits()


def check_pane_marquee(page):
    # A moving duplicate must not change the flex budget at the overflow threshold.
    page.evaluate("""() => {
        const link = demo.links.demo;
        const pane = sessionId => ({type:'pane',sessionId});
        link.data.sessions[0].title = '디자인 시스템 문서 정리';
        link.data.groups = [{id:'split', name:'Split', createdAt:1, updatedAt:1,
            layout:{type:'split', dir:'row', ratio:0.65, a:pane('line0'), b:pane('line1')}}];
        demo.activeId = 'line0';
    }""")
    title = page.locator('.pane.focused .bar .t')
    expect(title).to_be_visible()
    track = title.locator('.mq-track')
    for _ in range(2):
        page.evaluate('demo.links.demo.data.groups[0].layout.ratio = 0.2')
        expect(title.locator('.dup')).to_be_visible()
        assert track.evaluate('el => el.offsetWidth === el.querySelector(".mq").offsetWidth && el.getAnimations().length === 1')
        page.evaluate('demo.links.demo.data.groups[0].layout.ratio = 0.65')
        expect(title.locator('.dup')).to_be_hidden()
        assert title.evaluate('el => !el.hasAttribute("data-over") && getComputedStyle(el).maskImage === "none"')
        assert not track.evaluate('el => el.getAnimations().length')


def check_guide(page):
    # A bounding box can be correct even when a row wash covers the line. Check the
    # painted branches, including a hovered parent and the gaps around chevrons.
    page.evaluate("""() => {
        const link = demo.links.demo;
        const paths = ['/work', '/work/a', '/work/b', '/notes'];
        demo.sidebar.pinned = {demo: []};
        demo.sidebar.openDirs = paths.map(p => 'demo' + String.fromCharCode(0) + p);
        link.repos = Object.fromEntries(paths.map(p => [p, null]));
        link.data.groups = [];
        link.data.sessions = [...paths, '/work/b', '/notes'].map((cwd, i) => ({...link.data.sessions[0], cwd, id:'line'+i, name:'line'+i}));
    }""")
    root = page.locator('[data-block="dir:/work"]')
    last = page.locator('[data-block="dir:/work/b"]')
    expect(last.locator('.item')).to_have_count(2)
    solo = page.locator('[data-block="dir:/notes"]')
    expect(solo.locator('.item').last).to_be_visible()
    expect(page.locator('.dirblock .fold.folding')).to_have_count(0)
    root.locator('.item').hover()
    page.evaluate('() => Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(()=>{})))')
    guide = last.locator('.guide').bounding_box()
    trunk = root.locator('.trunk').bounding_box()
    heading = last.locator('.dir').bounding_box()
    chat = last.locator('.item').first.bounding_box()
    previous = page.locator('[data-block="dir:/work/a"] .item').bounding_box()
    assert abs(heading['y'] - previous['y'] - previous['height'] - 5) < 0.5, 'folder gap'
    assert abs(chat['y'] - heading['y'] - heading['height'] - 1) < 0.5, 'first chat gap'
    x, y = round(guide['x']), round(heading['y'] + heading['height']/2) - 1
    start = round(trunk['y']) + 2
    image = Image.open(BytesIO(page.screenshot())).convert('RGB')
    color = image.getpixel((x, start))
    assert color != image.getpixel((x-2, start))
    def ink(i, j):
        return max(abs(a-b) for a, b in zip(image.getpixel((i, j)), color)) < 20
    assert round(trunk['x']) == x
    first = page.locator('[data-block="dir:/work/a"]')
    for block in (root, first, last, solo):
        icon = block.locator('.dicon').bounding_box()
        axis = round(icon['x'] + icon['width']/2)
        assert block.locator('.trunk').bounding_box()['x'] == axis
        start = round(icon['y'] + icon['height']/2) + 12
        for row in block.locator('.item').all():
            box = row.bounding_box()
            mid = round(box['y'] + box['height']/2)
            end = round(row.locator('.lead').bounding_box()['x'])
            assert all(ink(axis, j) for j in range(start, mid-5)), 'interrupted folder guide'
            assert all(ink(i, mid-1) for i in range(axis+4, end-4)), 'missing curved branch'
            assert not any(ink(i, mid-1) for i in range(end-4, end)), 'branch touches icon'
            start = mid
        if block is not root:
            assert not any(ink(axis, j) for j in range(mid, round(box['y'] + box['height']))), 'guide past last chat'
    for row in (first, last):
        box = row.locator('.dir').bounding_box()
        cy = round(box['y'] + box['height']/2)
        assert ink(x, cy-10) and not ink(x, cy-6), 'guide overlaps chevron'
        assert ink(x, cy+10) == (row is first), 'only continue towards a following heading'
    assert ink(x, round(previous['y'] + previous['height']/2)), 'missing parent segment'
    last.locator('.dirfold').click()
    expect(last.locator('.item')).to_have_count(0)
    expect(last.locator('.trunk')).to_have_count(0)
    image = Image.open(BytesIO(page.screenshot())).convert('RGB')
    assert ink(x, y-10) and not ink(x, y+10), 'folded guide must stop before the chevron'
    solo.locator('.dirfold').click()
    expect(solo.locator('.trunk')).to_have_count(0)
    last.locator('.dirfold').click()
    expect(last.locator('.item')).to_have_count(2)
    expect(page.locator('.dirblock .fold.folding')).to_have_count(0)

    # At fractional zoom a snapped 1px border and a -1px layout offset can differ by a device pixel.
    page.evaluate('demo.prefs.setUiScale(170)')
    children = page.locator('.dirblock.nested')
    expect(children).to_have_count(2)
    image = Image.open(BytesIO(page.screenshot())).convert('RGB')
    for row in children.all():
        guide = row.locator('.guide').bounding_box()
        heading = row.locator('.dir').bounding_box()
        x = round(guide['x'])
        y = round(heading['y'] + heading['height']/2)
        assert ink(x, y-18) and not ink(x, y-10), 'missing chevron gap'
        assert not ink(x-1, y-10), 'guide protrudes to the left'
    check_selection(page)


with sync_playwright() as pw:
    # Playwright normally hides classic scrollbars, masking gaps beside full-width sticky headers.
    browser = pw.chromium.launch(ignore_default_args=['--hide-scrollbars'])
    for viewport in (1440, 820, 390, 320):
        page = browser.new_page(viewport={'width': viewport, 'height': 900}, has_touch=viewport < 900)
        page.goto(f'http://127.0.0.1:{PORT}', wait_until='networkidle')
        page.evaluate(SEED)
        rows = page.locator('.srv .item.tab')
        rows.nth(4).wait_for()
        assert page.locator('.item.member').count() == 3
        # A state change reuses the same logo and keeps the title column fixed.
        expect(rows.locator('.lead .agent')).to_have_count(5)
        expect(rows.locator('.lead .agent.working')).to_have_count(2)
        expect(rows.locator('.lead .agent.idle')).to_have_count(3)
        logo = page.locator('.item[data-sidebar-tab="x0"] .lead .agent').element_handle()
        page.evaluate("demo.links.demo.data.running.x0 = false")
        expect(rows.locator('.lead .agent.idle')).to_have_count(4)
        assert logo.evaluate("el => el.isConnected && el.classList.contains('idle')")
        page.evaluate("demo.links.demo.data.running.x0 = true")
        expect(rows.locator('.lead .agent.working')).to_have_count(2)
        if viewport < 900:
            folder = page.locator('.dirblock').first
            expect(folder.locator('.listbtn')).to_be_hidden()
            add = folder.locator('.dirnew:not(.listbtn)')
            assert add.bounding_box()['width'] == 36
            page.evaluate('() => {demo.prepareChat=()=>{};demo.openSessions=(s,f)=>window.historySelection=[s,f.cwd]}')
            add.tap()
            history = page.locator('[role="menuitem"]:visible').nth(2)
            history.tap()
            assert page.evaluate('window.historySelection') == ['demo', folder.get_attribute('data-block')[4:]]
        assert page.locator('.item .draft').count() == 1
        page.evaluate('document.fonts.ready')
        handles = rows.locator('.who')
        for width in ([220, 240, 288, 560] if viewport == 1440 else [None]):
            for scale in ((100, 150, 170, 190, 200) if viewport <= 390 else (100, 150, 200)):
                page.evaluate('([w,s]) => {demo.sidebar.width=w; demo.prefs.setUiScale(s)}', [width, scale])
                page.evaluate('() => Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(()=>{})))')
                for hover in (False, True):
                    rows.evaluate_all('(rows,v)=>rows.forEach(r=>r.toggleAttribute("data-hovered",v))', hover)
                    assert rows.count() == 5 and page.locator('.item .clock').count() == 2
                    positions = handles.evaluate_all('els => els.map(e => e.getBoundingClientRect().left)')
                    if not hover:
                        resting = positions
                        if width == 220 and scale == 100:
                            for name in ('@canary-version', '@stable-J1'):
                                who = handles.filter(has_text=name)
                                assert who.evaluate('e => e.scrollWidth <= e.clientWidth'), name
                    else:
                        assert positions == resting, (positions, resting)
                    errors = rows.evaluate_all(CHECK)
                    assert not errors, (viewport, width, scale, hover, errors)
                    if width == 560:
                        assert page.locator('.item .from:visible').count() == 3
        if viewport <= 390:
            # Touch has no hover. A visible menu button must not displace the handle or status marks.
            rows.evaluate_all("rows => rows.forEach(r=>r.classList.add('active'))")
            assert not (errors := rows.evaluate_all(CHECK)), (viewport, 'active', errors)
            rows.evaluate_all("rows => rows.forEach(r=>r.classList.remove('active'))")
        if viewport == 1440:
            page.evaluate('() => {demo.prefs.setUiScale(100); demo.sidebar.width=220}')
            row = page.locator('.item.member').filter(has_text='@stable-J1')
            row.locator('.open').press('F2')
            row.locator('input').wait_for()
            assert row.locator('input').bounding_box()['width'] >= 40
            row.locator('input').press('Escape')
        # A split tab's panes and their children share the same column. The elbow ends before the icon.
        page.evaluate("""() => {
            const pane = sessionId => ({type:'pane',sessionId});
            demo.links.demo.data.groups = [{id:'split',name:'Split',createdAt:1,updatedAt:1,
                layout:{type:'split',dir:'row',ratio:0.5,a:pane('x0'),b:pane('x4')}}];
        }""")
        group = page.locator('.grp.railed')
        child = group.locator(':scope > .members > .item.member').first
        child.wait_for(timeout=3000)
        pane = group.locator('.panes .item.member .lead').first
        lead = child.locator('.lead').bounding_box()
        elbow = child.locator('.branch').bounding_box()
        assert abs(lead['x'] - pane.bounding_box()['x']) < 1, (viewport, lead, elbow)
        assert elbow['x'] + elbow['width'] <= lead['x'] + 1, (viewport, lead, elbow)
        # A split rail occupies the space before the icon; don't draw through it.
        assert group.evaluate("""g => {
            const line = g.closest('.dirblock, .projblock').querySelector(':scope > .trunk');
            return !g.nextElementSibling && !line.getClientRects().length;
        }"""), 'tail overlaps split rail'
        # A separate bracket or peer fold takes over the guide column. The preceding
        # tab must end at its elbow, even when it isn't the folder's last child.
        page.evaluate("""() => {
            const link = demo.links.demo;
            demo.sidebar.pinnedTabs = {demo: []};
            demo.sidebar.tabOrder = {demo: ['first', 'second', 'split']};
            link.data.sessions.push(...['first', 'second'].map(id => ({...link.data.sessions[0], id, name:id})));
        }""")
        tips = page.locator('.side .trunk ~ .fold > .item > .selection')
        def continuations():
            return tips.evaluate_all("els => els.map(e => getComputedStyle(e, '::after').content !== 'none')")
        expect(page.locator('.side .item + .item + .grp.railed')).to_have_count(1)
        assert continuations() == [True, False], 'dangling line before split'
        page.evaluate('demo.links.demo.data.groups = []')
        expect(page.locator('.side .item + .item + .grp:not(.railed)')).to_have_count(1)
        assert continuations() == [True, False, False], 'dangling line before peer fold'
        # Inline checkouts render their tabs directly under the project. A moved chat
        # must still be revealed, even when another chat is selected.
        if viewport == 1440:
            page.evaluate("""() => {
                const link = demo.links.demo;
                demo.sidebar.pinned = {demo: ['/repo']};
                link.data.groups = [];
                link.data.sessions = Array.from({length: 42}, (_, i) => ({
                    ...link.data.sessions[0], id: 'test' + i, name: 'test' + i, createdAt:i, updatedAt:i,
                }));
            }""")
            inline = page.locator('.projblock .single-tabs .item')
            inline.nth(41).wait_for(timeout=4000)
            target = inline.last
            check_scrollbar(page)
            assert target.bounding_box()['y'] > 900
            page.evaluate("id => demo.revealMovedRow('demo', id)", target.get_attribute('data-sidebar-tab'))
            expect(target).to_be_in_viewport(ratio=0.95)
            line = page.locator('.projblock > .trunk').bounding_box()
            assert line['x'] + 8 == target.locator('.lead').bounding_box()['x']-4, 'single checkout tail'
            assert target.locator('.selection').evaluate("el => getComputedStyle(el,'::after').content === 'none'"), 'last branch continues'
            # A chat just under the pinned heading is geometrically in the viewport but not readable.
            covered = inline.nth(10)
            covered.evaluate('''row => {
                const list = row.closest('.list');
                list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - 2;
            }''')
            head = page.locator('section.srv .srvhead').first.bounding_box()
            top = page.locator('.side .list').first.bounding_box()['y']
            assert abs(head['y'] - top) < 1 and head['height'] == 36
            assert top <= covered.bounding_box()['y'] < top + head['height']
            page.evaluate("id => demo.revealMovedRow('demo', id)", covered.get_attribute('data-sidebar-tab'))
            page.wait_for_function('''row => row.getBoundingClientRect().top >=
                row.closest('.srv').querySelector('.srvhead').getBoundingClientRect().bottom''', arg=covered.element_handle())
            page.mouse.move(700, 50)
            check_guide(page)
            check_pane_marquee(page)
        if viewport == 320:
            # A zoomed drawer moves status marks to the left, between the two tree axes.
            page.evaluate("""() => {
                const link = demo.links.demo;
                demo.sidebar.pinned = {demo: []};
                demo.sidebar.openDirs = ['demo' + String.fromCharCode(0) + '/notes'];
                link.repos = {'/notes': null};
                link.data.groups = [];
                link.data.sessions = [{...link.data.sessions[0], id:'x0', cwd:'/notes'}];
            }""")
            solo = page.locator('[data-block="dir:/notes"]')
            clock = solo.locator('.clock svg').bounding_box()
            line = solo.locator('.trunk').bounding_box()
            assert clock['x'] + clock['width'] < line['x'], (line, clock)
        page.close()
    browser.close()
print('Session rows: PASS')
