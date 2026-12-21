import { CATALOG_ID_MAX, isCatalogId } from "@shared/catalog-id";
import { compareVersions as compareReleaseVersions, parseVersion } from "@shared/version";
import { uid } from "../format";
import { LocalizedError, t } from "../i18n";
import { sha256Bytes } from "./fingerprint";
import { isLocalUrl } from "./local-address";
import { MAX_PACKAGE_BYTES, parsePackage, type ExtensionPackage } from "./schema";

export const DEFAULT_MARKETPLACE_URL = "https://raw.githubusercontent.com/dohwi/pipaya-marketplace/main/index.json";
export const MAX_CATALOG_BYTES = 512 * 1024;

export type MarketSource =
  | { type: "path"; path: string }
  | { type: "url"; url: string; sha256?: string; invalidSha256?: boolean }
  /** A server extension: a GitHub repository, or the folder `dir` of one, pinned to the commit its tag pointed at. */
  | { type: "git"; repo: string; dir?: string; ref: string; commit: string };
export type MarketEntry = {
  id: string;
  kind: "server" | "client";
  name: string;
  description: string;
  /** Optional translations keyed by language tag (`ko`, `en`, `zh-CN`, ...). */
  descriptions?: Record<string, string>;
  version: string;
  author?: string;
  license?: string;
  homepage?: string;
  /** Server entries only: id of the client entry (same catalog) that must be installed on the device for this to work. */
  companion?: string;
  /** Retired by the catalog: why, in a line. Still installable; listed after the live ones. */
  deprecated?: string;
  /** Id of the entry (same catalog) that takes a retired one's place. */
  replacedBy?: string;
  source: MarketSource;
};
export type MarketCatalog = { name: string; description?: string; extensions: MarketEntry[]; previews?: MarketEntry[] };

const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);

/** Accept only https (plus http for loopback while developing). */
export function safeUrl(value: string): URL | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) return url;
  return undefined;
}

/** Read a catalog defensively: an entry that does not fit is left out, never trusted. */
export function parseCatalog(input: unknown): MarketCatalog {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new LocalizedError(t("마켓플레이스 형식이 올바르지 않습니다."));
  const raw = input as Record<string, unknown>;
  const name = str(raw.name, 80);
  if (!name || !Array.isArray(raw.extensions)) throw new LocalizedError(t("마켓플레이스 형식이 올바르지 않습니다."));
  const extensions = parseEntries(raw.extensions);
  const stable = new Map(extensions.map(e => [e.id, e]));
  const previews = Array.isArray(raw.previews) ? parseEntries(raw.previews).filter(e => {
    const base = stable.get(e.id);
    if (!base || base.kind !== e.kind || !canonicalVersion(base.version, false) || !canonicalVersion(e.version, true)) return false;
    const pinned = e.kind === "server" ? e.source.type === "git" : e.source.type === "url" && !!e.source.sha256;
    return pinned && compareReleaseVersions(e.version, base.version) === 1;
  }) : [];
  for (const x of [...extensions, ...previews]) if (x.replacedBy && !stable.has(x.replacedBy)) delete x.replacedBy;
  return { name, ...(str(raw.description, 300) ? { description: str(raw.description, 300) } : {}), extensions, ...(previews.length ? { previews } : {}) };
}

function canonicalVersion(version: string, preview: boolean): boolean {
  const parts = parseVersion(version);
  if (!parts || parts.length !== (preview ? 4 : 3)) return false;
  return version === parts.slice(0, 3).join(".") + (preview ? `-canary.${parts[3]}` : "");
}

function parseEntries(items: unknown[]): MarketEntry[] {
  const seen = new Set<string>();
  const extensions: MarketEntry[] = [];
  for (const item of items.slice(0, 500)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const id = str(e.id, CATALOG_ID_MAX.extension), ename = str(e.name, 80), version = str(e.version, 80);
    if (!id || !isCatalogId("extension", id) || seen.has(id) || !ename || !version) continue;
    if (e.kind !== "server" && e.kind !== "client") continue;
    const s = e.source as Record<string, unknown> | undefined;
    let source: MarketSource | undefined;
    if (s?.type === "path" && str(s.path, 200)) source = { type: "path", path: s.path as string };
    else if (s?.type === "git" && typeof s.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(s.repo) && typeof s.ref === "string" && /^\w[\w./-]*$/.test(s.ref) && typeof s.commit === "string" && /^[0-9a-f]{40}$/i.test(s.commit) && (s.dir === undefined || (typeof s.dir === "string" && /^(?!.*(^|\/)\.\.?(\/|$))[\w.-]+(\/[\w.-]+)*$/.test(s.dir)))) {
      source = { type: "git", repo: s.repo, ...(typeof s.dir === "string" ? { dir: s.dir } : {}), ref: s.ref, commit: s.commit.toLowerCase() };
    } else if (s?.type === "url" && typeof s.url === "string" && safeUrl(s.url)) {
      const sha = typeof s.sha256 === "string" && /^[0-9a-f]{64}$/i.test(s.sha256) ? s.sha256.toLowerCase() : undefined;
      const invalidSha256 = s.sha256 !== undefined && !sha;
      source = { type: "url", url: s.url, ...(sha ? { sha256: sha } : {}), ...(invalidSha256 ? { invalidSha256: true } : {}) };
    }
    if (!source) continue;
    seen.add(id);
    const dr = e.descriptions && typeof e.descriptions === "object" && !Array.isArray(e.descriptions) ? Object.entries(e.descriptions as Record<string, unknown>) : [];
    const descriptions = Object.fromEntries(dr.filter(([k, v]) => /^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(k) && typeof v === "string" && v.length > 0).slice(0, 20).map(([k, v]) => [k, (v as string).slice(0, 500)]));
    extensions.push({
      id, kind: e.kind, name: ename, version, source,
      description: typeof e.description === "string" ? e.description.slice(0, 500) : "",
      ...(Object.keys(descriptions).length ? { descriptions } : {}),
      ...(str(e.author, 80) ? { author: str(e.author, 80) } : {}),
      ...(str(e.license, 40) ? { license: str(e.license, 40) } : {}),
      ...(typeof e.homepage === "string" && safeUrl(e.homepage) ? { homepage: e.homepage } : {}),
      ...(e.kind === "server" && typeof e.companion === "string" && isCatalogId("extension", e.companion) ? { companion: e.companion } : {}),
      ...(typeof e.deprecated === "string" && e.deprecated.trim() ? { deprecated: e.deprecated.trim().slice(0, 300) } : {}),
      ...(typeof e.deprecated === "string" && e.deprecated.trim() && typeof e.replacedBy === "string" && e.replacedBy !== id && isCatalogId("extension", e.replacedBy) ? { replacedBy: e.replacedBy } : {}),
    });
  }
  return [...extensions.filter(x => !x.deprecated), ...extensions.filter(x => x.deprecated)];
}

export const previewKey = (kind: MarketEntry["kind"], id: string) => `${kind}:${id}`;

/** Select whole pinned entries, never splice a preview version onto a stable source. */
export function selectCatalog(catalog: MarketCatalog, opted: ReadonlySet<string>): MarketCatalog {
  const selected = new Map(catalog.previews?.filter(e => opted.has(previewKey(e.kind, e.id))).map(e => [e.id, e]));
  if (!selected.size) return catalog;
  return { ...catalog, extensions: catalog.extensions.map(e => selected.get(e.id) ?? e) };
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256Bytes(new Uint8Array(bytes));
}

async function readLimited(res: Response, limit: number): Promise<ArrayBuffer> {
  if (!res.ok) throw new LocalizedError(t("다운로드하지 못했습니다 ({status})", { status: res.status }));
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw new LocalizedError(t("파일이 너무 큽니다."));
  if (!res.body) {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > limit) throw new LocalizedError(t("파일이 너무 큽니다."));
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new LocalizedError(t("파일이 너무 큽니다."));
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out.buffer as ArrayBuffer;
}

/** Only explicit refreshes need a new CDN cache key. */
export async function fetchCatalog(url: string, signal?: AbortSignal, manual = false): Promise<MarketCatalog> {
  const target = safeUrl(url);
  if (!target) throw new LocalizedError(t("https 주소만 사용할 수 있습니다."));
  if (manual) target.searchParams.set("refresh", uid());
  const res = await fetch(manual ? target.href : url, { signal, cache: "no-cache", credentials: "omit", referrerPolicy: "no-referrer" });
  const buf = await readLimited(res, MAX_CATALOG_BYTES);
  return parseCatalog(JSON.parse(new TextDecoder().decode(buf)));
}

export const MAX_CUSTOM_CATALOG_URL = 2048;

/** Check the literal host. DNS resolution is browser-managed; never follow redirects or fetch catalog-provided resources. */
function publicHttpsUrl(value: string): URL | undefined {
  if (value.length > MAX_CUSTOM_CATALOG_URL || !/^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/i.test(value)) return;
  if ([...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return;
  const url = safeUrl(value);
  if (url?.protocol === "https:" && !url.username && !url.password && !isLocalUrl(url)) return url;
}

/** A separate, display-only projection: no package locators or companion/replacement actions cross this boundary. */
export type CustomCatalog = {
  origin: string;
  name: string;
  description?: string;
  entries: Pick<MarketEntry, "id" | "kind" | "name" | "version" | "description" | "descriptions" | "homepage">[];
};

export async function fetchCustomCatalog(input: string, signal: AbortSignal): Promise<CustomCatalog> {
  const url = publicHttpsUrl(input.trim());
  if (!url) throw new LocalizedError(t("인증 정보, 쿼리, 프래그먼트가 없는 공개 HTTPS 주소를 입력해 주세요."));
  let res: Response;
  try {
    res = await fetch(url.href, { signal, mode: "cors", cache: "no-store", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
  } catch {
    throw new LocalizedError(t("카탈로그를 불러오지 못했습니다. 주소와 CORS 설정을 확인해 주세요."));
  }
  if (res.redirected || (res.url && res.url !== url.href)) throw new LocalizedError(t("카탈로그를 불러오지 못했습니다. 주소와 CORS 설정을 확인해 주세요."));
  let buf: ArrayBuffer;
  try { buf = await readLimited(res, MAX_CATALOG_BYTES); } catch (cause) {
    if (cause instanceof LocalizedError) throw cause;
    throw new LocalizedError(t("카탈로그를 불러오지 못했습니다. 주소와 CORS 설정을 확인해 주세요."));
  }
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf)); } catch {
    throw new LocalizedError(t("마켓플레이스 형식이 올바르지 않습니다."));
  }
  const { name, description, extensions } = parseCatalog(raw);
  const entries = extensions.map(({ id, kind, name, version, description, descriptions, homepage }) => ({
    id, kind, name, version, description, descriptions,
    homepage: homepage ? publicHttpsUrl(homepage)?.href : undefined,
  }));
  return { origin: url.origin, name, description, entries };
}

/** Download a client extension, check its hash when the catalog gives one, and validate it as a package. */
export async function fetchPackage(entry: MarketEntry, signal?: AbortSignal): Promise<ExtensionPackage> {
  if (entry.kind !== "client" || entry.source.type !== "url") throw new LocalizedError(t("이 확장은 앱에서 설치할 수 없습니다."));
  if (entry.source.invalidSha256) throw new LocalizedError(t("패키지가 카탈로그의 해시와 다릅니다. 설치하지 않았습니다."));
  const res = await fetch(entry.source.url, { signal, cache: "no-cache", credentials: "omit", referrerPolicy: "no-referrer" });
  const buf = await readLimited(res, MAX_PACKAGE_BYTES);
  if (entry.source.sha256 && (await sha256Hex(buf)) !== entry.source.sha256) throw new LocalizedError(t("패키지가 카탈로그의 해시와 다릅니다. 설치하지 않았습니다."));
  const pkg = parsePackage(JSON.parse(new TextDecoder().decode(buf)));
  if (pkg.manifest.id !== entry.id) throw new LocalizedError(t("패키지 ID가 카탈로그와 다릅니다. 설치하지 않았습니다."));
  if (pkg.manifest.version !== entry.version) throw new LocalizedError(t("패키지 버전이 카탈로그와 다릅니다. 설치하지 않았습니다."));
  return pkg;
}

/** Both the installed list and the marketplace must offer the same upgrades. */
export function hasMarketUpdate(entry: MarketEntry, installed?: string): boolean {
  return !!installed && (entry.kind === "client" || entry.source.type === "git") && compareVersions(entry.version, installed) > 0;
}

/** A stable release supersedes canaries of the same version. Keep core-only comparison for other version formats. */
export function compareVersions(a: string, b: string): number {
  const release = compareReleaseVersions(a, b);
  if (release !== null) return release;
  const n = (v: string) => v.split("-")[0]!.split(".").map(x => Number.parseInt(x, 10) || 0);
  const x = n(a), y = n(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0) ? 1 : -1;
  return 0;
}

export type RepoLoc = { repo: string; ref: string; dir?: string };

/** Where an entry lives on GitHub: from its git source, else from a `github.com/<repo>/tree/<ref>/<dir>` homepage. */
export function repoLoc(entry: MarketEntry): RepoLoc | undefined {
  if (entry.source.type === "git") return { repo: entry.source.repo, ref: entry.source.commit, ...(entry.source.dir ? { dir: entry.source.dir } : {}) };
  const m = entry.homepage?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)(?:\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/);
  if (!m) return undefined;
  return { repo: m[1]!, ref: m[2] ?? "HEAD", ...(m[3] ? { dir: m[3] } : {}) };
}

/** Use the pinned GitHub folder, never a free-form image URL from a catalog. */
export function marketIconUrl(entry: MarketEntry): string | undefined {
  const loc = repoLoc(entry);
  if (!loc || entry.source.type === "path") return undefined;
  const parts = [...loc.repo.split("/"), loc.ref, ...(loc.dir ? loc.dir.split("/") : [])];
  if (parts.some(s => !/^[\w.-]+$/.test(s) || s === "." || s === "..")) return undefined;
  return `https://raw.githubusercontent.com/${parts.join("/")}/icon.png`;
}

/** The page to open for an entry's code: its GitHub folder at the catalog's tag, else its own https homepage. */
export function entryPageUrl(entry: MarketEntry): string | undefined {
  if (entry.source.type === "git") {
    const { repo, ref, dir } = entry.source;
    return `https://github.com/${repo}/tree/${encodeURIComponent(ref).replace(/%2F/g, "/")}${dir ? `/${dir}` : ""}`;
  }
  return entry.homepage && safeUrl(entry.homepage)?.protocol === "https:" ? entry.homepage : undefined;
}

/** The description in the user's language: exact tag, then base language, then the default `description`. */
export function localizedDescription(entry: Pick<MarketEntry, "description" | "descriptions">, lang: string): string {
  const d = entry.descriptions;
  const l = lang.toLowerCase();
  if (d) for (const k of [l, l.split("-")[0]!]) { const hit = Object.entries(d).find(([tag]) => tag.toLowerCase() === k); if (hit) return hit[1]; }
  return entry.description;
}

const STAR_KEY = "pipaya.marketplace.stars";
const STAR_TTL = 60 * 60 * 1000;
/** Short cooldown for failed lookups (e.g. GitHub 403 rate limit) so re-opening the marketplace does not hammer the API. */
export const STAR_FAIL_TTL = 5 * 60 * 1000;
/** Keep stale star counts in localStorage for offline/rate-limited fallback up to 7 days, capped at 200 repos. */
const STAR_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_STAR_ENTRIES = 200;
const starCache = new Map<string, { promise: Promise<number | undefined>; at: number; ttl: number }>();

function pruneStarStore(store: Record<string, { n: number; at: number }>, now: number): Record<string, { n: number; at: number }> {
  const kept = Object.entries(store)
    .filter(([, v]) => v && typeof v.n === "number" && typeof v.at === "number" && now - v.at < STAR_MAX_AGE)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_STAR_ENTRIES);
  return Object.fromEntries(kept);
}

/** GitHub star count of a repository, cached for an hour (the unauthenticated API allows 60 calls an hour). */
export function fetchStars(repo: string): Promise<number | undefined> {
  const now = Date.now();
  const hit = starCache.get(repo);
  if (hit && now - hit.at < hit.ttl) return hit.promise;
  const promise = (async () => {
    let store: Record<string, { n: number; at: number }> = {};
    try {
      const parsed = JSON.parse(localStorage.getItem(STAR_KEY) || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) store = parsed as Record<string, { n: number; at: number }>;
    } catch { /* ignore */ }
    const cached = store[repo];
    if (cached && typeof cached.n === "number" && typeof cached.at === "number" && Date.now() - cached.at < STAR_TTL) return cached.n;
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}`, { headers: { Accept: "application/vnd.github+json" }, credentials: "omit", referrerPolicy: "no-referrer" });
      if (!res.ok) return cached?.n;
      const n = ((await res.json()) as { stargazers_count?: unknown }).stargazers_count;
      if (typeof n !== "number") return cached?.n;
      const tNow = Date.now();
      store[repo] = { n, at: tNow };
      try { localStorage.setItem(STAR_KEY, JSON.stringify(pruneStarStore(store, tNow))); } catch { /* ignore */ }
      return n;
    } catch { return cached?.n; }
  })();
  const entry = { promise, at: now, ttl: STAR_TTL };
  starCache.delete(repo);
  starCache.set(repo, entry);
  if (starCache.size > MAX_STAR_ENTRIES) {
    for (const [k, v] of starCache) {
      if (now - v.at >= v.ttl) starCache.delete(k);
    }
    while (starCache.size > MAX_STAR_ENTRIES) {
      const oldest = starCache.keys().next().value;
      if (oldest === undefined || oldest === repo) break;
      starCache.delete(oldest);
    }
  }
  void promise.then((v) => {
    if (v === undefined && starCache.get(repo) === entry) {
      entry.ttl = STAR_FAIL_TTL;
    }
  });
  return promise;
}

/** Clear in-memory star cache (tests). */
export function clearStarCache(): void {
  starCache.clear();
}

export const formatStars = (n: number): string => n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, "")}k` : String(n);

/** Finds the client extension `id` in the marketplace catalog and downloads it, so a server extension can offer "install the client half". */
export async function fetchCompanion(id: string, catalog: MarketCatalog | null, signal?: AbortSignal): Promise<ExtensionPackage> {
  const entry = catalog?.extensions.find((e) => e.id === id && e.kind === "client");
  if (!entry) throw new LocalizedError(t("마켓플레이스에서 ‘{id}’ 확장을 찾을 수 없습니다.", { id }));
  return fetchPackage(entry, signal);
}
