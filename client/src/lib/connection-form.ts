import { t } from "./i18n";
import { directRouter, proxyTierApi } from "./service-tier";
import { compact } from "./format";
import { THINKING_LEVELS, type ApiFormat, type CatalogModel, type CustomModel, type CustomProvider, type CustomProviderInput, type CustomProviderKeyInput, type ThinkingLevel } from "./types";

/** One model line of the connection dialog, as typed (numbers are strings until validated). */
export interface Row {
	id: string;
	name: string;
	contextWindow: string;
	maxTokens: string;
	reasoning: boolean;
	vision: boolean;
	/** Makes pictures instead of text */
	imageGeneration: boolean;
	imageApi?: CustomModel["imageApi"];
	/** Chosen brand mark; undefined = automatic (from the id) */
	icon?: string;
	/** Switched off by the owner (hidden from the pickers) */
	disabled?: boolean;
	/** The last upstream ID. Editing the ID turns this into a manual model. */
	upstreamId?: string;
	/** Empty = automatic (looked up by name on the server) */
	thinkingLevels: ThinkingLevel[];
	/** OpenRouter model this upstream model is matched to. null = manual; undefined = not chosen yet (matched by name). */
	catalogId?: string | null;
	/** Where a new chat with this model starts; undefined = this device's last choice */
	defaultThinkingLevel?: ThinkingLevel;
	defaultServiceTier?: CustomModel["defaultServiceTier"];
	/** Speeds besides standard this proxy model passes on. undefined = the matched OpenRouter model's; empty = none. */
	serviceTiers?: NonNullable<CustomModel["serviceTiers"]>;
	/** What the server matched this model to, for display only */
	thinkingSource?: CustomModel["thinkingSource"];
	/** The upstream's model list no longer contains it */
	unavailable?: boolean;
	/** Most requests to this model at once, as typed; "" = only the connection's limit */
	maxConcurrent: string;
	/** This model's own compaction settings; undefined (or a field left out) = the server-wide one */
	compaction?: CustomModel["compaction"];
}

/** One API key line of the connection dialog. A saved key has `id` and its `hint`; a new one only what was typed. */
export interface KeyRow {
	maxConcurrent: string;
	initialLimit?: number;
	/** The saved key's id; undefined = typed in this dialog, not saved yet */
	id?: string;
	label: string;
	/** A new key's secret (sent once on save, never shown again) */
	key: string;
	/** As typed; a saved one carries the server's mask in place of its password */
	proxy: string;
	/** "…a1b2" of a saved key */
	hint?: string;
	/** Skipped until then (ms since the epoch) */
	coolingUntil?: number;
	/** Stable identity for the list (keyed each block) */
	uid: number;
}

/** What an untouched field shows for a saved secret, which the server never sends back: dots, then the last characters when known ("…a1b2"). */
export const savedSecretMask = (hint = ""): string => "••••••••" + hint.replace(/^…/, "");

let nextUid = 0;
export const newKeyRow = (): KeyRow => ({ maxConcurrent: "", label: "", key: "", proxy: "", uid: ++nextUid });

/** The first problem with a typed proxy address, or null ("" = none is fine). The server checks it again. */
export function proxyError(raw: string): string | null {
	const v = raw.trim();
	if (!v) return null;
	if (/^socks/i.test(v)) return t("API 연결 프록시는 http:// 또는 https:// 만 쓸 수 있습니다.");
	let u: URL | null = null;
	try { u = new URL(v); } catch { /* reported below */ }
	const ok = !!u && /^https?:$/.test(u.protocol) && !!u.hostname && (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash && !/\s/.test(v);
	return ok ? null : t("프록시 주소는 http://host:port 형식이어야 합니다 (로그인이 필요하면 user:password@host:port).");
}

export interface Form {
	modelRevision?: string;
	initiallyMissing?: string[];
	isNew: boolean;
	id: string;
	idTouched: boolean;
	name: string;
	baseUrl: string;
	api: ApiFormat;
	authRequired: boolean;
	/** The connection's own logo (a mark or an `img:` upload); undefined = the pipaya mark */
	icon?: string;
	/** Typed into a new connection; sent to the server only on save (never kept in the list). */
	apiKey: string;
	/** Most requests the connection runs at once, as typed; "" = no limit */
	maxConcurrent: string;
	/** Only used for the first key when creating a connection. */
	primaryLimit: string;
	keyRoundRobin: boolean;
	initialRoundRobin?: boolean;
	/** The connection's outbound proxy as typed; "" = none */
	proxy: string;
	/** An existing connection's keys in priority order (a new connection uses `apiKey`) */
	keys: KeyRow[];
	rows: Row[];
	/** Endpoint of a successful explicit discovery while this draft was open. */
	discoveredAt?: string;
}

/** Highest request limit the server accepts (MAX_CONCURRENT_LIMIT on the server). */
export const MAX_CONCURRENT = 64;

/** A typed request limit: undefined = none ("" or spaces), a number = valid, null = not a whole number from 1 to MAX_CONCURRENT. */
export function parseLimit(s: string): number | undefined | null {
	const v = s.trim();
	if (!v) return undefined;
	const n = Number(v);
	return /^\d+$/.test(v) && n >= 1 && n <= MAX_CONCURRENT ? n : null;
}

export const ALL_LEVELS: ThinkingLevel[] = [...THINKING_LEVELS];

/** The strengths an OpenRouter catalog entry offers, cut down to the ones we know. */
export const catalogLevels = (c: CatalogModel | null | undefined): ThinkingLevel[] =>
	(c?.levels ?? []).filter((l): l is ThinkingLevel => ALL_LEVELS.includes(l as ThinkingLevel));

/** The strengths the reasoning chips show as pressed: the owner's own list, else the matched catalog's. */
export const shownLevels = (r: Row, matched: CatalogModel | null | undefined): ThinkingLevel[] =>
	r.thinkingLevels.length ? ALL_LEVELS.filter((l) => r.thinkingLevels.includes(l)) : catalogLevels(matched);

/**
 * Turn one strength on or off. The owner's own list wins over the catalog, so a matched model can be narrowed too;
 * picking exactly the catalog's levels again means "follow the catalog", which is an empty list.
 * A matched model keeps at least one strength: switching off the last one would read as "no list", i.e. everything
 * back on, which is the opposite of what the tap meant. (Without a match, none left means "look it up by name".)
 */
export function toggleLevel(r: Row, matched: CatalogModel | null | undefined, level: ThinkingLevel) {
	const shown = shownLevels(r, matched);
	const next = ALL_LEVELS.filter((l) => (l === level ? !shown.includes(l) : shown.includes(l)));
	if (matched && !next.length) return;
	const catalog = catalogLevels(matched);
	r.thinkingLevels = next.length === catalog.length && next.every((l) => catalog.includes(l)) ? [] : next;
	// The starting strength must stay reachable: switching its level off drops it back to "this device's last choice".
	if (r.defaultThinkingLevel && !next.includes(r.defaultThinkingLevel)) r.defaultThinkingLevel = undefined;
}

/** True when this strength is the only one left on a matched model, so its chip cannot be switched off. */
export const isLastLevel = (r: Row, matched: CatalogModel | null | undefined, level: ThinkingLevel): boolean => {
	const shown = shownLevels(r, matched);
	return !!matched && shown.length === 1 && shown[0] === level;
};

/** Local runtimes that speak the OpenAI-compatible API without a key. The URL is reached from the server, so localhost means the server's machine. */
export const localPresets = [
	{ name: "Ollama", id: "ollama", baseUrl: "http://localhost:11434/v1" },
	{ name: "LM Studio", id: "lm-studio", baseUrl: "http://localhost:1234/v1" },
	{ name: "llama.cpp", id: "llama-cpp", baseUrl: "http://localhost:8080/v1" },
	{ name: "vLLM", id: "vllm", baseUrl: "http://localhost:8000/v1" },
];
export type LocalPreset = (typeof localPresets)[number];

export const newRow = (): Row => ({ id: "", name: "", contextWindow: "128000", maxTokens: "8192", reasoning: false, vision: false, imageGeneration: false, thinkingLevels: [], maxConcurrent: "" });

/** A connection id suggested from its name: lowercase, starts with a letter, only `a-z 0-9 _ -`. */
export const slug = (s: string) =>
	s
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^[^a-z]+/, "")
		.replace(/-+$/, "")
		.slice(0, 64);

export const ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export function newForm(preset?: LocalPreset): Form {
	return {
		isNew: true,
		id: preset?.id ?? "",
		idTouched: Boolean(preset),
		name: preset?.name ?? "",
		baseUrl: preset?.baseUrl ?? "",
		api: "openai-completions",
		authRequired: false,
		apiKey: "",
		maxConcurrent: "",
		primaryLimit: "",
		keyRoundRobin: false,
		proxy: "",
		keys: [],
		rows: [],
	};
}

export function formFromProvider(p: CustomProvider): Form {
	return {
		isNew: false,
		modelRevision: p.modelRevision,
		initiallyMissing: p.models.filter(m => m.unavailable).map(m => m.id),
		id: p.id,
		idTouched: true,
		name: p.name,
		baseUrl: p.baseUrl,
		api: p.api,
		authRequired: p.authRequired,
		icon: p.icon,
		apiKey: "",
		maxConcurrent: p.maxConcurrent ? String(p.maxConcurrent) : "",
		keyRoundRobin: !!p.keyRoundRobin,
		initialRoundRobin: !!p.keyRoundRobin,
		primaryLimit: "",
		proxy: p.proxy ?? "",
		keys: (p.keys ?? []).map((k) => ({ id: k.id, initialLimit: k.maxConcurrent, maxConcurrent: k.maxConcurrent ? String(k.maxConcurrent) : "", label: k.label ?? "", key: "", proxy: k.proxy ?? "", hint: k.hint, coolingUntil: k.coolingUntil, uid: ++nextUid })),
		rows: p.models.map((m) => ({
			id: m.id,
			name: m.name ?? "",
			contextWindow: String(m.contextWindow),
			maxTokens: String(m.maxTokens),
			reasoning: m.reasoning,
			vision: m.vision,
			imageGeneration: m.imageGeneration === true,
			imageApi: m.imageApi,
			icon: m.icon,
			upstreamId: m.fromUpstream ? m.id : undefined,
			disabled: m.disabled,
			thinkingLevels: m.thinkingLevels ?? [],
			catalogId: m.catalogId,
			defaultThinkingLevel: m.defaultThinkingLevel,
			defaultServiceTier: m.defaultServiceTier,
			...(m.serviceTiers ? { serviceTiers: [...m.serviceTiers] } : {}),
			thinkingSource: m.thinkingSource,
			unavailable: m.unavailable,
			maxConcurrent: m.maxConcurrent ? String(m.maxConcurrent) : "",
			...(m.compaction ? { compaction: { ...m.compaction } } : {}),
		})),
	};
}

/** Retain the last observed availability if an owner edits the ID and then restores it. */
export const isMissingRow = (r: Row) => !!r.unavailable && r.upstreamId === r.id.trim();
export const listingKey = (f: Form) => JSON.stringify([f.api, f.baseUrl.trim()]);

/** Merge into the draft without replacing tuned fields or deleting present-but-unlisted rows. */
export function mergeDiscovered(f: Form, models: { id: string; name?: string }[], match: (id: string) => CatalogModel | undefined) {
	const listed = new Map(models.map(m => [m.id, m]));
	f.rows = f.rows.filter(r => r.id.trim() || r.name.trim());
	for (const r of f.rows) {
		const id = r.id.trim();
		if (listed.has(id)) r.upstreamId = id;
		r.unavailable = !!r.upstreamId && !listed.has(r.upstreamId);
	}
	for (const r of f.rows) listed.delete(r.id.trim());
	let added = 0;
	for (const m of listed.values()) {
		if (f.rows.length >= 100) break;
		const row = { ...newRow(), id: m.id, name: m.name ?? "", upstreamId: m.id };
		const hit = match(m.id);
		if (hit) applyMatch(row, hit);
		f.rows.push(row);
		added++;
	}
	f.discoveredAt = listingKey(f);
	return { added, skipped: listed.size - added, gone: f.rows.filter(isMissingRow).length };
}

/** Choosing an OpenRouter match only fills limits and capabilities from it; the upstream model id is never touched. */
export function applyMatch(r: Row, c: CatalogModel | null) {
	if (!c) {
		r.catalogId = null;
		return;
	}
	r.catalogId = c.id;
	r.contextWindow = String(c.contextWindow);
	r.maxTokens = String(Math.min(c.maxTokens, c.contextWindow));
	r.vision = c.vision;
	r.reasoning = c.reasoning;
	r.imageGeneration = c.image;
	r.thinkingLevels = [];
	if (r.defaultThinkingLevel && !catalogLevels(c).includes(r.defaultThinkingLevel)) r.defaultThinkingLevel = undefined;
}

/** "128k": the context size under a model's name. */
export function ctxLabel(r: Row): string {
	const ctx = Number(r.contextWindow);
	return Number.isFinite(ctx) && ctx > 0 ? compact(ctx) : "";
}

/** The first problem with the connection's own fields (name, id, address, request limits), or null. */
export function headerError(f: Pick<Form, "name" | "id" | "baseUrl"> & Partial<Pick<Form, "maxConcurrent">>): string | null {
	if (!f.name.trim()) return t("이름을 입력하세요.");
	if (!ID_PATTERN.test(f.id)) return t("ID는 영문 소문자로 시작하고 소문자·숫자·-·_ 만 쓸 수 있습니다.");
	if (!f.baseUrl.trim()) return t("Endpoint URL을 입력하세요.");
	if (parseLimit(f.maxConcurrent ?? "") === null) return t("동시 요청 수는 1부터 {max}까지의 정수여야 합니다.", { max: MAX_CONCURRENT });
	return null;
}

/** The first problem with the proxies and keys, or null. */
export function keysError(f: Pick<Form, "proxy" | "keys" | "isNew" | "authRequired" | "apiKey" | "primaryLimit">): string | null {
	const invalid = (n: number) => t("{n}번째 API 키: {error}", { n, error: t("동시 요청 수는 1부터 {max}까지의 정수여야 합니다.", { max: MAX_CONCURRENT }) });
	if (f.isNew && f.authRequired && f.primaryLimit.trim()) {
		if (!f.apiKey.trim()) return t("{n}번째 API 키를 입력하세요.", { n: 1 });
		if (parseLimit(f.primaryLimit) === null) return invalid(1);
	}
	const p = proxyError(f.proxy);
	if (p) return p;
	for (const [i, k] of f.keys.entries()) {
		if (!k.id && !k.key.trim()) return t("{n}번째 API 키를 입력하세요.", { n: i + 1 });
		if (parseLimit(k.maxConcurrent) === null) return invalid(i + 1);
		const e = proxyError(k.proxy);
		if (e) return t("{n}번째 API 키: {error}", { n: i + 1, error: e });
	}
	return null;
}

/** A newly typed primary key and its cap must be saved together. Do not include a hidden credential. */
export function initialKey(f: Form): CustomProviderKeyInput | undefined {
	if (!f.isNew || !f.authRequired || !f.apiKey.trim()) return undefined;
	const maxConcurrent = parseLimit(f.primaryLimit);
	return { id: "primary", key: f.apiKey.trim(), ...(maxConcurrent ? { maxConcurrent } : {}) };
}

/** The keys part of a save: the order, labels and proxies of saved keys (by id) and the secrets of new ones. */
export function keysPayload(f: Pick<Form, "keys">): CustomProviderKeyInput[] {
	return f.keys.map((k) => {
		const key = k.key.trim();
		const limit = parseLimit(k.maxConcurrent);
		// Retyping the primary key on an origin change creates fresh metadata, even for the same ID.
		return {
			...(k.id ? { id: k.id } : {}),
			...(limit !== k.initialLimit || (key && k.id) ? { maxConcurrent: limit ?? null } : {}),
			...(k.label.trim() ? { label: k.label.trim() } : {}),
			...(key ? { key } : {}),
			proxy: k.proxy.trim(),
		};
	});
}

/** Build the full replacement only after validating both the connection and individual keys. */
export function connectionPayload(f: Form, models: CustomModel[]): CustomProviderInput & { createOnly?: boolean } {
	const first = initialKey(f);
	const keys = f.isNew ? (first ? [first] : undefined) : keysPayload(f);
	const maxConcurrent = parseLimit(f.maxConcurrent);
	const missing = f.rows.filter(isMissingRow).map(r => r.id.trim());
	// Older servers reject new fields. Only require availability support for real missing
	// rows or to clear a previous flag. A versioned edit always sends the full snapshot.
	const clearsFlag = f.initiallyMissing?.some(id => f.rows.some(r => r.id.trim() === id));
	const sendAvailability = f.discoveredAt === listingKey(f) &&
		(!!missing.length || (!f.isNew && (!!f.modelRevision || clearsFlag)));
	return {
		...(f.isNew ? { createOnly: true } : f.modelRevision ? { modelRevision: f.modelRevision } : {}),
		...(sendAvailability ? { missingModels: missing } : {}),
		name: f.name.trim(), baseUrl: f.baseUrl.trim(), api: f.api, authRequired: f.authRequired,
		...(f.icon ? { icon: f.icon } : {}),
		...(maxConcurrent ? { maxConcurrent } : {}),
		...(f.keyRoundRobin || f.initialRoundRobin ? { keyRoundRobin: f.keyRoundRobin } : {}),
		proxy: f.proxy.trim(), ...(keys ? { keys } : {}), models,
	};
}

// Older servers reject unknown fields. Never retry without the create guard, availability changes or key caps.
export function unsupportedKeySettings(message: string): boolean {
	return /body\/(?:createOnly|missingModels|modelRevision|keyRoundRobin|keys\/\d+\/maxConcurrent) schema is false/.test(message);
}

/** Move a key up (-1) or down (+1) in the priority order; out of range does nothing. */
export function moveKey(f: Pick<Form, "keys">, i: number, by: -1 | 1) {
	const j = i + by;
	if (i < 0 || j < 0 || i >= f.keys.length || j >= f.keys.length) return;
	const [k] = f.keys.splice(i, 1);
	f.keys.splice(j, 0, k!);
}

/**
 * Validate the form and build the models payload. `strict` (explicit save) also rejects a blank model and reports
 * its index in `at` so the dialog can jump to the model that needs fixing.
 * `matchedId` resolves the OpenRouter id a row is matched to; `catalogLoaded` says whether "no match" is meaningful.
 */
export function collectModels(
	f: Form,
	strict: boolean,
	matchedId: (r: Row) => string | undefined,
	catalogLoaded: boolean,
): { out: CustomModel[] } | { error: string; at?: number } {
	const head = headerError(f);
	if (head) return { error: head };
	const out: CustomModel[] = [];
	for (const [i, r] of f.rows.entries()) {
		if (!strict && !r.id.trim() && !r.name.trim()) continue; // a blank model still being typed
		const ctx = Number(r.contextWindow);
		const max = Number(r.maxTokens);
		const bad = (error: string) => ({ error, at: i });
		if (!r.id.trim()) return bad(t("{n}번째 모델의 ID를 입력하세요.", { n: i + 1 }));
		if (!Number.isInteger(ctx) || ctx < 128) return bad(t("{id}: 컨텍스트 크기는 128 이상의 정수여야 합니다.", { id: r.id }));
		if (!Number.isInteger(max) || max < 1) return bad(t("{id}: 최대 출력은 1 이상의 정수여야 합니다.", { id: r.id }));
		if (max > ctx) return bad(t("{id}: 최대 출력은 컨텍스트 크기를 넘을 수 없습니다.", { id: r.id }));
		const limit = parseLimit(r.maxConcurrent ?? "");
		if (limit === null) return bad(t("{id}: 동시 요청 수는 1부터 {max}까지의 정수여야 합니다.", { id: r.id, max: MAX_CONCURRENT }));
		const hit = matchedId(r);
		// A default the model does not offer would never be reachable, so it is dropped along with the strengths.
		const def = r.reasoning && !r.imageGeneration && r.defaultThinkingLevel && (!r.thinkingLevels.length || r.thinkingLevels.includes(r.defaultThinkingLevel)) ? r.defaultThinkingLevel : undefined;
		// A proxy model's speeds only on an OpenAI-format connection that is not OpenRouter (the server refuses the rest):
		// its own list, else (none given) the matched OpenRouter model's. Its starting speed must stay reachable: standard
		// or one of its own speeds; one that follows the catalog is checked against the catalog by the server.
		const router = directRouter(f.baseUrl);
		const proxy = !r.imageGeneration && !router && proxyTierApi(f.api);
		const tiers = proxy ? r.serviceTiers : undefined;
		const follows = proxy && !tiers && !!hit;
		const defTier = r.imageGeneration || !r.defaultServiceTier ? undefined
			: router || follows ? r.defaultServiceTier
			: tiers?.length && (r.defaultServiceTier === "default" || (tiers as string[]).includes(r.defaultServiceTier)) ? r.defaultServiceTier : undefined;
		out.push({
			id: r.id.trim(),
			...(r.upstreamId === r.id.trim() ? { fromUpstream: true } : {}),
			...(r.disabled ? { disabled: true } : {}),
			...(r.catalogId !== undefined ? { catalogId: r.catalogId } : hit ? { catalogId: hit } : catalogLoaded ? { catalogId: null } : {}),
			...(r.name.trim() ? { name: r.name.trim() } : {}),
			contextWindow: ctx,
			maxTokens: max,
			reasoning: r.reasoning && !r.imageGeneration,
			vision: r.vision,
			...(r.imageGeneration ? { imageGeneration: true, ...(r.imageApi ? { imageApi: r.imageApi } : {}) } : {}),
			...(r.icon ? { icon: r.icon } : {}),
			...(r.reasoning && !r.imageGeneration && r.thinkingLevels.length ? { thinkingLevels: ALL_LEVELS.filter((l) => r.thinkingLevels.includes(l)) } : {}),
			// A default outside the strengths this model offers would never be reachable, so it is dropped with them.
			...(def ? { defaultThinkingLevel: def } : {}),
			...(tiers ? { serviceTiers: tiers } : {}),
			...(defTier ? { defaultServiceTier: defTier } : {}),
			...(limit ? { maxConcurrent: limit } : {}),
			...(!r.imageGeneration && ownCompaction(r.compaction) ? { compaction: ownCompaction(r.compaction) } : {}),
		} as CustomModel);
	}
	if (new Set(out.map((m) => m.id)).size !== out.length) return { error: t("모델 ID가 중복되었습니다.") };
	return { out };
}

/** The fields actually set (a cleared one is left out); undefined when the model follows every server-wide value. */
export function ownCompaction(c: CustomModel["compaction"]): CustomModel["compaction"] {
	if (!c) return undefined;
	const out = Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined && v !== null)) as NonNullable<CustomModel["compaction"]>;
	return Object.keys(out).length ? out : undefined;
}

/** Everything the user can change, as one string: the dialog is "dirty" when it differs from the one taken on open. */
export const snapshot = (f: Form) => JSON.stringify([f.name, f.icon, f.id, f.baseUrl, f.api, f.authRequired, f.apiKey, f.maxConcurrent, f.primaryLimit, f.keyRoundRobin, f.proxy, f.keys.map(({ uid: _uid, coolingUntil: _c, ...k }) => k), f.rows, f.discoveredAt]);
