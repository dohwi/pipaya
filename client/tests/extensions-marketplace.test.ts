import { afterEach, describe, expect, test } from "bun:test";
import { fetchCompanion, previewKey, selectCatalog, DEFAULT_MARKETPLACE_URL, marketIconUrl, compareVersions, fetchCatalog, hasMarketUpdate, fetchPackage, parseCatalog, safeUrl, sha256Hex, type MarketEntry } from "../src/lib/extensions/marketplace";

const pkg = { manifest: { id: "demo", name: "Demo", version: "1.0.0", sdkVersion: 1, permissions: [] }, code: "// demo" };
const body = JSON.stringify(pkg);
const entry = (over: Partial<MarketEntry> = {}): MarketEntry => ({
  id: "demo", kind: "client", name: "Demo", description: "", version: "1.0.0", source: { type: "url", url: "https://example.com/demo.json" }, ...over,
});
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const serve = (text: string, status = 200) => { globalThis.fetch = (async () => new Response(text, { status })) as typeof fetch; };

const C40 = "a".repeat(40);
const gitEntry = (id: string, source: unknown) => ({ id, kind: "server", name: id, version: "0.1.0", description: "d", source });

test("all client channels read the same public catalog", () => {
  expect(DEFAULT_MARKETPLACE_URL).toBe("https://raw.githubusercontent.com/dohwi/pipaya-marketplace/main/index.json");
});

const candidate = entry({ version: "1.1.0-canary.2", source: { type: "url", url: "https://example.com/preview.json", sha256: "a".repeat(64) } });
test("unusable previews never hide or replace the stable listing", () => {
  const stable = entry();
  const catalog = (previews: unknown, base = stable) => parseCatalog({ name: "Catalog", extensions: [base], previews });
  for (const version of ["1.0.0-canary.2", "0.9.9-canary.2", "1.1.0", "1.1.0-beta.1", "1.1.0-canary.01", "01.1.0-canary.1", "1.1.0-canary.9007199254740992", "1.1.0-canary.2 "]) {
    expect(catalog([{ ...candidate, version }])).toEqual(catalog([]));
  }
  for (const previews of [null, {}, [false], [{ ...candidate, id: "unknown" }], [{ ...candidate, kind: "server" }],
    [{ ...candidate, source: stable.source }], [{ ...candidate, source: { ...candidate.source, sha256: "bad" } }],
    [{ ...candidate, source: { type: "path", path: "demo" } }], [gitEntry("demo", {})]]) {
    expect(catalog(previews)).toEqual(catalog([]));
  }
  expect(catalog([candidate], entry({ version: "1.0.0-canary.1" })).previews).toBeUndefined();
});

test("selection is per extension, keeps pins and falls back without downgrading", () => {
  const server = entry({ id: "other", kind: "server", source: { type: "git", repo: "me/demo", ref: "v1", commit: C40 } });
  const newer = { ...server, version: "1.1.0-canary.3", source: { ...server.source, ref: "preview", commit: "b".repeat(40) } };
  const extensions = [server, entry()];
  const catalog = parseCatalog({ name: "Catalog", extensions, previews: [candidate, newer] });
  const opted = new Set([previewKey("server", "other"), previewKey("server", "demo")]);
  expect(selectCatalog(catalog, new Set()).extensions).toEqual(extensions);
  expect(selectCatalog(catalog, opted).extensions).toEqual([newer, entry()]);
  expect(catalog.extensions).toEqual(extensions);
  expect(selectCatalog({ name: "Catalog", extensions }, opted).extensions).toEqual(extensions);
  expect(hasMarketUpdate(server, newer.version)).toBe(false);
  expect(hasMarketUpdate({ ...server, version: "1.1.0" }, newer.version)).toBe(true);
});

test("companion downloads the selected pinned package", async () => {
  const payload = JSON.stringify({ ...pkg, manifest: { ...pkg.manifest, version: candidate.version } });
  const sha256 = await sha256Hex(new TextEncoder().encode(payload).buffer);
  const catalog = parseCatalog({ name: "Catalog", extensions: [entry()], previews: [{ ...candidate, source: { ...candidate.source, sha256 } }] });
  serve(payload);
  const selected = selectCatalog(catalog, new Set([previewKey("client", "demo")]));
  expect((await fetchCompanion("demo", selected)).manifest.version).toBe(candidate.version);
  await expect(fetchCompanion("demo", catalog)).rejects.toThrow();
});

test("only manual refreshes give each catalog request a fresh CDN key", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return Response.json({ name: "Catalog", extensions: [] });
  }) as typeof fetch;
  const url = `${DEFAULT_MARKETPLACE_URL}?channel=test`;
  for (const manual of [undefined, true, true, undefined]) await fetchCatalog(url, undefined, manual);
  expect(urls[0]).toBe(url);
  expect(urls[3]).toBe(url);
  expect(urls[1]).not.toBe(urls[2]);
  for (const refreshed of urls.slice(1, 3)) {
    const target = new URL(refreshed);
    expect(target.searchParams.get("refresh")).toBeTruthy();
    target.searchParams.delete("refresh");
    expect(target.href).toBe(url);
  }
});

test("only installed, strictly newer git server releases are actionable, even with a missing companion", () => {
  const server = entry({ kind: "server", companion: "app", source: { type: "git", repo: "me/demo", ref: "v1.0.0", commit: C40 } });
  expect(hasMarketUpdate(server, "0.9.9")).toBe(true);
  for (const have of [undefined, "", "1.0.0", "1.0.1"]) expect(hasMarketUpdate(server, have)).toBe(false);
  expect(hasMarketUpdate({ ...server, source: { type: "path", path: "demo" } }, "0.9.9")).toBe(false);
  expect(hasMarketUpdate(entry(), "0.9.9")).toBe(true);
});

describe("parseCatalog", () => {
  test("only IDs follow catalog rules, not names; first exact ID wins", () => {
    const name = "GitHub 도구 (QA)";
    const ids = ["2-team-tools", "a".repeat(80), "a".repeat(81), "My.Tools", "bad--id", "team_tools", "2-team-tools"];
    const c = parseCatalog({ name: "Catalog", extensions: ids.map((id, i) => entry({ id, name: i === 0 ? name : "Other" })) });
    expect(c.extensions.map((e) => [e.id, e.name])).toEqual([[ids[0], name], [ids[1], "Other"]]);
  });
  test("a retired entry keeps its reason and an in-catalog replacement, and is listed after the live ones", () => {
    const url = (id: string, more: Record<string, unknown> = {}) => ({ id, kind: "client", name: id, version: "1.0.0", description: "d", source: { type: "url", url: `https://e.test/${id}.json` }, ...more });
    const c = parseCatalog({ name: "m", extensions: [
      url("old", { deprecated: "  Use new  ", replacedBy: "new" }),
      url("gone", { deprecated: "x", replacedBy: "missing" }),
      url("self", { deprecated: "x", replacedBy: "self" }),
      url("loose", { replacedBy: "new" }),
      url("blank", { deprecated: " ", replacedBy: "new" }),
      url("new"),
    ] });
    expect(c.extensions.map((e) => e.id)).toEqual(["loose", "blank", "new", "old", "gone", "self"]);
    const by = Object.fromEntries(c.extensions.map((e) => [e.id, e]));
    expect([by.old!.deprecated, by.old!.replacedBy]).toEqual(["Use new", "new"]);
    expect(by.gone!.replacedBy).toBeUndefined();
    expect(by.self!.replacedBy).toBeUndefined();
    expect([by.loose!.deprecated, by.loose!.replacedBy]).toEqual([undefined, undefined]);
    expect(by.blank!.deprecated).toBeUndefined();
  });
  test("a server extension in its own repository is read with its pinned commit", () => {
    const c = parseCatalog({ name: "m", extensions: [gitEntry("solo", { type: "git", repo: "me/pipaya-extension-solo", ref: "v0.1.0", commit: C40.toUpperCase() })] });
    expect(c.extensions[0]?.source).toEqual({ type: "git", repo: "me/pipaya-extension-solo", ref: "v0.1.0", commit: C40 });
  });

  test("a folder of a repository is kept as `dir`", () => {
    const c = parseCatalog({ name: "m", extensions: [gitEntry("folder-a", { type: "git", repo: "dohwi/pipaya-extensions", dir: "folder-a", ref: "folder-a-v0.1.0", commit: C40 })] });
    expect(c.extensions[0]?.source).toEqual({ type: "git", repo: "dohwi/pipaya-extensions", dir: "folder-a", ref: "folder-a-v0.1.0", commit: C40 });
  });

  test("a git source that does not fit is left out, never trusted", () => {
    const bad = [
      { type: "git", repo: "not a repo", ref: "v1", commit: C40 },
      { type: "git", repo: "o/r", ref: "../x", commit: C40 },
      { type: "git", repo: "o/r", ref: "v1", commit: "abc" },
      { type: "git", repo: "o/r", ref: "v1" },
      { type: "git", repo: "o/r", dir: "../etc", ref: "v1", commit: C40 },
      { type: "git", repo: "o/r", dir: "/abs", ref: "v1", commit: C40 },
    ];
    expect(parseCatalog({ name: "m", extensions: bad.map((x, i) => gitEntry(`x${i}`, x)) }).extensions).toEqual([]);
  });

  test("keeps valid entries and drops the rest", () => {
    const c = parseCatalog({
      name: "m",
      extensions: [
        { id: "a", kind: "client", name: "A", version: "1.0.0", source: { type: "url", url: "https://x.dev/a.json" } },
        { id: "a", kind: "client", name: "dup", version: "1.0.0", source: { type: "url", url: "https://x.dev/a.json" } },
        { id: "Bad_Id", kind: "client", name: "B", version: "1.0.0", source: { type: "url", url: "https://x.dev/b.json" } },
        { id: "c", kind: "client", name: "C", version: "1.0.0", source: { type: "url", url: "http://evil.example/c.json" } },
        { id: "d", kind: "other", name: "D", version: "1.0.0", source: { type: "path", path: "x" } },
        { id: "e", kind: "server", name: "E", version: "0.1.0", source: { type: "path", path: "extensions/e" } },
      ],
    });
    expect(c.extensions.map(e => e.id)).toEqual(["a", "e"]);
  });
  test("rejects a non-catalog", () => {
    expect(() => parseCatalog(null)).toThrow();
    expect(() => parseCatalog({ name: "x" })).toThrow();
  });
  test("sha256 must be 64 hex characters", () => {
    const c = parseCatalog({ name: "m", extensions: [{ id: "a", kind: "client", name: "A", version: "1.0.0", source: { type: "url", url: "https://x.dev/a.json", sha256: "zz" } }] });
    expect((c.extensions[0]!.source as { sha256?: string }).sha256).toBeUndefined();
  });
});

test("safeUrl allows https and loopback http only", () => {
  expect(safeUrl("https://a.dev/x")).toBeDefined();
  expect(safeUrl("http://localhost:8080/x")).toBeDefined();
  expect(safeUrl("http://a.dev/x")).toBeUndefined();
  expect(safeUrl("javascript:alert(1)")).toBeUndefined();
  expect(safeUrl("nope")).toBeUndefined();
});

describe("fetchPackage", () => {
  test("installs a package whose hash matches", async () => {
    serve(body);
    const sha256 = await sha256Hex(new TextEncoder().encode(body).buffer as ArrayBuffer);
    const p = await fetchPackage(entry({ source: { type: "url", url: "https://example.com/demo.json", sha256 } }));
    expect(p.manifest.id).toBe("demo");
  });
  test("refuses a package whose hash differs", async () => {
    serve(body);
    await expect(fetchPackage(entry({ source: { type: "url", url: "https://example.com/demo.json", sha256: "0".repeat(64) } }))).rejects.toThrow();
  });
  test("a malformed catalog hash refuses installation without contacting the package host", async () => {
    const { extensions } = parseCatalog({ name: "Catalog", extensions: [entry({ source: { type: "url", url: "https://example.com/demo.json", sha256: "broken" } })] });
    const fetched: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => { fetched.push(String(url)); return new Response(body); }) as typeof fetch;
    await expect(fetchPackage(extensions[0]!)).rejects.toThrow();
    expect(fetched).toEqual([]);
  });
  test("refuses a package whose id differs from the catalog", async () => {
    serve(body);
    await expect(fetchPackage(entry({ id: "other" }))).rejects.toThrow();
  });
  test("refuses a failed download and server entries", async () => {
    serve("", 404);
    await expect(fetchPackage(entry())).rejects.toThrow();
    await expect(fetchPackage(entry({ kind: "server", source: { type: "path", path: "extensions/demo" } }))).rejects.toThrow();
  });
});

test("compareVersions", () => {
  expect(compareVersions("0.4.2", "0.4.1")).toBe(1);
  expect(compareVersions("0.4.1", "0.10.0")).toBe(-1);
  expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  expect(compareVersions("1.2.4-beta", "1.2.3")).toBe(1);
});

test("extension updates promote canary builds to stable without offering a downgrade", () => {
  expect(compareVersions("1.2.4", "1.2.4-canary.1")).toBe(1);
  expect(compareVersions("1.2.4-canary.1", "1.2.4")).toBe(-1);
  expect(compareVersions("1.2.4-canary.10", "1.2.4-canary.9")).toBe(1);
  expect(compareVersions("1.2.4-canary.1", "1.2.4-canary.1")).toBe(0);
  expect(compareVersions("1.2.4-canary.1", "1.2.3")).toBe(1);
});

import { entryPageUrl, formatStars, localizedDescription, parseCatalog as pc, repoLoc } from "../src/lib/extensions/marketplace";
import { describe as d2, expect as e2, test as t2 } from "bun:test";

d2("marketplace card helpers", () => {
  const base = { id: "example", kind: "server", name: "Example", description: "", version: "1.0.0" } as const;
  t2("localizedDescription picks tag, base language, then default", () => {
    const e = { ...base, description: "def", descriptions: { ko: "한글", "zh-CN": "中文" }, source: { type: "path", path: "x" } } as MarketEntry;
    e2(localizedDescription(e, "ko")).toBe("한글");
    e2(localizedDescription(e, "ko-KR")).toBe("한글");
    e2(localizedDescription(e, "zh-cn")).toBe("中文");
    e2(localizedDescription(e, "fr")).toBe("def");
  });
  t2("parseCatalog keeps only valid translations", () => {
    const c = pc({ name: "n", extensions: [{ id: "a", kind: "client", name: "A", version: "1", description: "d", descriptions: { ko: "k", "bad tag": "x", en: 3 }, source: { type: "path", path: "p" } }] });
    e2(c.extensions[0]!.descriptions).toEqual({ ko: "k" });
  });
  t2("repo detection", () => {
    const other = { ...base, homepage: "https://github.com/someone/ext/tree/v1/dir", source: { type: "path", path: "x" } } as MarketEntry;
    e2(repoLoc(other)).toEqual({ repo: "someone/ext", ref: "v1", dir: "dir" });
  });
  t2("entryPageUrl: git folder at its tag, https homepage, else none", () => {
    e2(entryPageUrl({ ...base, source: { type: "git", repo: "o/r", dir: "a/b", ref: "srv-v1.2", commit: "a".repeat(40) } } as MarketEntry)).toBe("https://github.com/o/r/tree/srv-v1.2/a/b");
    e2(entryPageUrl({ ...base, source: { type: "git", repo: "o/r", ref: "release/v1", commit: "a".repeat(40) } } as MarketEntry)).toBe("https://github.com/o/r/tree/release/v1");
    e2(entryPageUrl({ ...base, homepage: "https://github.com/o/r/tree/v1/x", source: { type: "path", path: "x" } } as MarketEntry)).toBe("https://github.com/o/r/tree/v1/x");
    e2(entryPageUrl({ ...base, homepage: "http://localhost/x", source: { type: "path", path: "x" } } as MarketEntry)).toBeUndefined();
    e2(entryPageUrl({ ...base, homepage: "", source: { type: "path", path: "x" } } as MarketEntry)).toBeUndefined();
    e2(entryPageUrl({ ...base, source: { type: "path", path: "x" } } as MarketEntry)).toBeUndefined();
  });
  t2("formatStars", () => { e2(formatStars(950)).toBe("950"); e2(formatStars(1200)).toBe("1.2k"); });
});

d2("server entry companion", () => {
  const git = { type: "git", repo: "o/r", ref: "v1", commit: "a".repeat(40) };
  test("only a server entry with a valid id keeps its companion", () => {
    const c = pc({ name: "n", extensions: [
      { id: "s", kind: "server", name: "S", version: "1", companion: "s-ui", source: git },
      { id: "s2", kind: "server", name: "S2", version: "1", companion: "Bad Id", source: git },
      { id: "c", kind: "client", name: "C", version: "1", companion: "x", source: { type: "path", path: "p" } },
    ] });
    expect(c.extensions.map(e => e.companion)).toEqual(["s-ui", undefined, undefined]);
  });
});

test("catalog icons use the git commit or client package homepage and reject unsafe paths", () => {
  expect(marketIconUrl(entry({ source: { type: "git", repo: "o/r", ref: "v1", commit: C40, dir: "demo" } }))).toBe(`https://raw.githubusercontent.com/o/r/${C40}/demo/icon.png`);
  expect(marketIconUrl(entry({ homepage: "https://github.com/o/r/tree/demo-v1/demo" }))).toBe("https://raw.githubusercontent.com/o/r/demo-v1/demo/icon.png");
  expect(marketIconUrl(entry({ homepage: "https://github.com/o/r/tree/main/../foo" }))).toBeUndefined();
  expect(marketIconUrl(entry({ homepage: "https://example.com/o/r" }))).toBeUndefined();
});
