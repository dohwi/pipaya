import type { Database } from "bun:sqlite";
import type { ThinkingLevel } from "../shared/thinking.ts";
import { AcpRpc, RpcError, type Wire } from "./rpc.ts";

/**
 * What an agent CLI offers to run a session on: its models and reasoning efforts, as it reports them over ACP when a
 * session opens (`configOptions` with category `model` / `thought_level`, or the older `models` field). pipaya keeps the
 * last answer per profile, so the model picker lists each account's real models; a session then asks the CLI for the
 * picked model and effort by the option ids the CLI gave (`session/set_config_option`).
 */

export interface AcpModelOption { value: string; name: string; description?: string }
/**
 * What one model of the CLI offers, read while that model was selected: both official adapters (Claude Code, Codex)
 * list efforts per model (a model without effort support has no effort option at all) and show their fast switch only
 * on a model that has it.
 */
export interface AcpModelCaps { efforts: AcpModelOption[]; fast: boolean }
/** The CLI's speed switch (`fast` / `fast-mode`, category `speed`): a boolean option, or an `on`/`off` select. */
export interface AcpFastOption { id: string; boolean: boolean }
export interface AcpCatalog {
	/** Account tier from Antigravity session metadata, not a model's speed tier. */
	agyPlan?: string;
	fetchedAt: number;
	/** The CLI's own config option that picks the model (`model` for most), or "set_model" for the older field. */
	modelOption?: string;
	models: AcpModelOption[];
	/** The model the CLI starts on when nothing is picked. */
	currentModel?: string;
	/** Default seen in a fresh probe; a running session’s selection must not replace it. */
	defaultModel?: string;
	/** When the default was queried independently of any conversation, even if the CLI omitted it. */
	defaultCheckedAt?: number;
	effortOption?: string;
	/** The efforts of the model that was selected when this was read (older catalogs only have this list). */
	efforts: AcpModelOption[];
	/** The speed switch of the model that was selected when this was read, when it has one. */
	fastOption?: AcpFastOption;
	/** Each model's own efforts and speed, by CLI model value (`default` included), as far as they were seen. */
	perModel?: Record<string, AcpModelCaps>;
}

/** Reads models and efforts out of a `session/new` (or `session/load`) result. */
export function readCatalog(res: Wire): Omit<AcpCatalog, "fetchedAt"> {
	const out: Omit<AcpCatalog, "fetchedAt"> = { models: [], efforts: [] };
	// agy usage reports buckets only. Never retain the rest of the tier (notably the upgrade URI).
	const name = res?._meta?.antigravity?.tier?.name;
	if (typeof name === "string" && /^[\p{L}\p{N}][\p{L}\p{N} .+()_-]{0,39}$/u.test(name.trim())) out.agyPlan = name.trim();
	const options: Wire[] = Array.isArray(res?.configOptions) ? res.configOptions : [];
	const select = (o: Wire) => o?.type === "select" && typeof o.id === "string" && Array.isArray(o.options);
	const values = (o: Wire): AcpModelOption[] => flat(o.options)
		.filter((x: Wire) => typeof x?.value === "string" && x.value)
		.map((x: Wire) => ({ value: x.value, name: typeof x.name === "string" && x.name ? x.name : x.value, ...(typeof x.description === "string" && x.description ? { description: x.description.slice(0, 300) } : {}) }));
	const model = options.find((o) => select(o) && (o.category === "model" || o.id === "model"));
	if (model) {
		out.modelOption = model.id;
		out.models = values(model);
		if (typeof model.currentValue === "string") out.currentModel = model.currentValue;
	} else if (Array.isArray(res?.models?.availableModels)) {
		// ACP's older (unstable) shape: `models: { currentModelId, availableModels: [{ modelId, name }] }`, set with session/set_model
		out.modelOption = "set_model";
		out.models = res.models.availableModels
			.filter((m: Wire) => typeof m?.modelId === "string" && m.modelId)
			.map((m: Wire) => ({ value: m.modelId, name: typeof m.name === "string" && m.name ? m.name : m.modelId, ...(typeof m.description === "string" && m.description ? { description: m.description.slice(0, 300) } : {}) }));
		if (typeof res.models.currentModelId === "string") out.currentModel = res.models.currentModelId;
	}
	const effort = options.find((o) => select(o) && o.category === "thought_level");
	if (effort) {
		out.effortOption = effort.id;
		out.efforts = values(effort);
	}
	const speed = options.find((o) => o?.category === "speed" && typeof o.id === "string"
		&& (o.type === "boolean" || (select(o) && ["on", "off"].every((v) => flat(o.options).some((x: Wire) => x?.value === v)))));
	if (speed) out.fastOption = { id: speed.id, boolean: speed.type === "boolean" };
	out.models = dedupe(out.models).slice(0, 100);
	out.efforts = dedupe(out.efforts).slice(0, 20);
	if (out.currentModel) out.perModel = { [out.currentModel]: { efforts: out.efforts, fast: !!out.fastOption } };
	return out;
}

/** Options may come grouped (`{ group, options: [...] }`). */
function flat(list: Wire[]): Wire[] {
	return list.flatMap((x) => (Array.isArray(x?.options) ? x.options : [x]));
}
function dedupe(list: AcpModelOption[]): AcpModelOption[] {
	const seen = new Set<string>();
	return list.filter((x) => (seen.has(x.value) ? false : (seen.add(x.value), true)));
}

/**
 * pipaya's reasoning strengths and the CLI's effort values that mean the same. A CLI's own "default" is the model's
 * default effort: no pipaya level maps to it, so leaving the strength unset keeps the CLI's choice.
 */
export function effortFor(level: ThinkingLevel | undefined, efforts: AcpModelOption[]): string | undefined {
	if (!level || !efforts.length) return undefined;
	const has = (v: string) => efforts.some((e) => e.value === v);
	if (level === "off") return has("none") ? "none" : has("minimal") ? "minimal" : undefined;
	return has(level) ? level : undefined;
}

/** The strengths a model of this CLI offers, in pipaya's terms (for the picker's strength menu). */
export function levelsOf(efforts: AcpModelOption[]): ThinkingLevel[] {
	const levels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	return levels.filter((l) => effortFor(l, efforts) !== undefined);
}

/**
 * One model's own efforts and speed: what was read while it was selected, else (for a catalog read before models were
 * told apart) the account-wide list. `known` says whether this model was seen itself.
 */
export function capsOf(c: AcpCatalog | undefined, value: string | undefined): AcpModelCaps & { known: boolean } {
	const key = value ?? c?.defaultModel ?? c?.currentModel ?? "default";
	const has = (k: string) => !!c?.perModel && Object.hasOwn(c.perModel, k);
	const own = has(key) ? c!.perModel![key] : !value && has("default") ? c!.perModel!.default : undefined;
	if (own) return { ...own, known: true };
	return { efforts: c?.efforts ?? [], fast: false, known: false };
}

/** A new reading on top of what was known: models seen again replace their entry, the rest stay while still listed. */
export function mergePerModel(before: AcpCatalog | undefined, next: Omit<AcpCatalog, "fetchedAt">): Record<string, AcpModelCaps> | undefined {
	const merged = { ...before?.perModel, ...next.perModel };
	const listed = new Set(["default", ...next.models.map((m) => m.value)]);
	for (const k of Object.keys(merged)) if (next.models.length && !listed.has(k)) delete merged[k];
	return Object.keys(merged).length ? merged : undefined;
}

/** One catalog per profile, kept in the settings table so the picker lists models without starting the CLI. */
export class AcpCatalogs {
	private probes = new Map<string, Promise<AcpCatalog | null>>();
	private rpcs = new Map<string, AcpRpc>();
	private bindings = new Map<string, symbol>();
	private superseded = new WeakSet<Promise<AcpCatalog | null>>();
	private closed = false;

	/** A retiring process may finish its chat, but cannot publish state for a different login. */
	bind(profileId: string) {
		const binding = this.bindings.get(profileId) ?? Symbol();
		this.bindings.set(profileId, binding);
		return () => !this.closed && this.bindings.get(profileId) === binding;
	}

	/** Ends every running probe (server shutdown); later probes do nothing. */
	async close(): Promise<void> {
		this.closed = true;
		await Promise.all([...this.rpcs.values()].map((r) => r.close()));
		await Promise.all([...this.probes.values()]);
	}

	constructor(private db: Database) {}

	get(profileId: string): AcpCatalog | undefined {
		const row = this.db.query("SELECT data FROM settings WHERE key = $k").get({ k: key(profileId) }) as { data: string } | null;
		if (!row) return undefined;
		try {
			const c = JSON.parse(row.data) as AcpCatalog;
			return Array.isArray(c?.models) && Array.isArray(c.efforts) ? c : undefined;
		} catch {
			return undefined;
		}
	}

	set(profileId: string, catalog: Omit<AcpCatalog, "fetchedAt">, fromProbe = false): AcpCatalog {
		// A live session supersedes any earlier background read, even if only the selection changed.
		const probe = this.probes.get(profileId);
		if (probe) this.superseded.add(probe);
		return this.store(profileId, catalog, fromProbe);
	}

	private store(profileId: string, catalog: Omit<AcpCatalog, "fetchedAt">, fromProbe: boolean): AcpCatalog {
		const known = this.get(profileId);
		const previous = fromProbe ? undefined : known;
		const now = Date.now();
		const perModel = mergePerModel(known, catalog);
		// Config-only updates don't repeat session metadata; a fresh session replaces it even if absent.
		const full = { ...(previous?.agyPlan ? { agyPlan: previous.agyPlan } : {}), ...catalog, ...(perModel ? { perModel } : {}), defaultModel: fromProbe ? catalog.currentModel : previous?.defaultModel, defaultCheckedAt: fromProbe ? now : previous?.defaultCheckedAt, fetchedAt: now };
		return this.save(profileId, full);
	}

	private save(profileId: string, full: AcpCatalog) {
		this.db.query("INSERT INTO settings (key, data) VALUES ($k, $d) ON CONFLICT(key) DO UPDATE SET data = $d").run({ k: key(profileId), d: JSON.stringify(full) });
		return full;
	}

	cancel(profileId: string): void {
		this.bindings.delete(profileId);
		this.cancelProbe(profileId);
	}

	/** Disabling pauses background reads but does not replace a live chat’s credentials. */
	cancelProbe(profileId: string): void {
		this.probes.delete(profileId);
		void this.rpcs.get(profileId)?.close();
	}

	delete(profileId: string): void {
		this.cancel(profileId);
		this.db.query("DELETE FROM settings WHERE key = $k").run({ k: key(profileId) });
	}

	probing(profileId: string): boolean { return this.probes.has(profileId); }

	/**
	 * Opens a throwaway session in the CLI to read what it offers, then ends the process. One probe per profile at a time;
	 * a CLI that needs a login first answers "Authentication required" and the old catalog stays.
	 */
	probe(profileId: string, launch: { command: string; args: string[]; env: Record<string, string> }, cwd: string, onHealth?: (h: AcpProbeHealth) => void, kind?: string): Promise<AcpCatalog | null> {
		const running = this.probes.get(profileId);
		if (running) return running;
		if (this.closed) return Promise.resolve(null);
		const run: Promise<AcpCatalog | null> = Promise.resolve().then(async () => {
			// A live update wins, but the probe can still fill missing defaults and per-model capabilities.
			const current = () => !this.closed && this.probes.get(profileId) === run;
			if (!current()) return null;
			const health = (h: AcpProbeHealth) => { if (current() && !this.superseded.has(run)) onHealth?.(h); };
			let rpc: AcpRpc;
			// a missing or unrunnable binary throws while spawning, before there is a connection to close
			try { rpc = new AcpRpc(launch, cwd, () => {}, async () => { throw new RpcError(-32601, "Method not found"); }); }
			catch (e) {
				health({ kind: "fault", message: `the agent CLI could not start: ${e instanceof Error ? e.message : String(e)}` });
				return null;
			}
			this.rpcs.set(profileId, rpc);
			let timedOut = false;
			let read: ReturnType<typeof readCatalog>;
			const timer = setTimeout(() => { timedOut = true; void rpc.close(); }, PROBE_TIMEOUT_MS);
			try {
				await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "pipaya", version: "1" } });
				let res: Wire;
				try { res = await rpc.request("session/new", { cwd, mcpServers: [] }); }
				catch (e) {
					// the CLI started and answered: only the login is missing
					if (isAuthError(e, kind)) { health({ kind: "auth" }); return null; }
					throw e;
				}
				health({ kind: "ok" });
				read = readCatalog(res);
				if (typeof res?.sessionId === "string") {
					await readEachModel(rpc, res.sessionId, read, () => timedOut || !current());
					await rpc.request("session/close", { sessionId: res.sessionId }).catch(() => {});
				}
			} catch (e) {
				// shutting down closes running reads: that is not the CLI's fault
				health({ kind: "fault", message: timedOut ? `the agent CLI did not answer within ${PROBE_TIMEOUT_MS / 1000}s` : e instanceof Error ? e.message : String(e) });
				return null;
			} finally {
				clearTimeout(timer);
				if (this.rpcs.get(profileId) === rpc) this.rpcs.delete(profileId);
				await rpc.close();
			}
			// Publish the cache only after teardown: a live session may register the same list in the meantime.
			if (!current() || !(read.models.length || read.efforts.length)) return null;
			if (!this.superseded.has(run)) return this.store(profileId, read, true);
			const live = this.get(profileId);
			if (!live) return null;
			const listed = (key: string) => live.models.some(m => m.value === key);
			let added = false;
			if (!live.defaultCheckedAt && read.currentModel && listed(read.currentModel)) {
				live.defaultModel = read.currentModel;
				live.defaultCheckedAt = Date.now();
				added = true;
			}
			for (const [model, caps] of Object.entries(read.perModel ?? {})) {
				if (!listed(model) || Object.hasOwn(live.perModel ?? {}, model)) continue;
				live.perModel = { ...live.perModel, [model]: caps };
				added = true;
			}
			return added ? this.save(profileId, live) : null;
		}).finally(() => { if (this.probes.get(profileId) === run) this.probes.delete(profileId); });
		this.probes.set(profileId, run);
		return run;
	}
}

/**
 * Selects each model in the throwaway probe session once, so every model's own efforts and speed are known before a
 * chat picks it (the CLI answers a model change with its options for that model). Nothing is sent to a model; a model
 * the CLI refuses keeps no entry, and the walk stops at its time budget, leaving the rest to be learnt from chats.
 */
async function readEachModel(rpc: AcpRpc, sessionId: string, read: Omit<AcpCatalog, "fetchedAt">, stopped: () => boolean): Promise<void> {
	if (!read.modelOption || read.modelOption === "set_model" || read.models.length < 2) return;
	const until = Date.now() + EACH_MODEL_BUDGET_MS;
	const perModel = { ...read.perModel };
	let fastOption = read.fastOption;
	for (const m of read.models) {
		if (stopped() || Date.now() > until) break;
		if (m.value === read.currentModel || Object.hasOwn(perModel, m.value)) continue;
		try {
			const r = readCatalog(await rpc.request("session/set_config_option", { sessionId, configId: read.modelOption, value: m.value }));
			perModel[m.value] = { efforts: r.efforts, fast: !!r.fastOption };
			fastOption ??= r.fastOption;
			if (!read.effortOption && r.effortOption) read.effortOption = r.effortOption;
		} catch { /* the CLI would not switch to it: its options stay unknown */ }
	}
	read.perModel = perModel;
	if (fastOption) read.fastOption ??= fastOption;
	// leave the CLI on the model it started with, in case it remembers the last selection for the account
	if (read.currentModel && !stopped()) await rpc.request("session/set_config_option", { sessionId, configId: read.modelOption, value: read.currentModel }).catch(() => {});
}

const key = (profileId: string) => `acp_catalog:${profileId}`;
const PROBE_TIMEOUT_MS = 45_000;
/** How long a probe may spend reading each model's options (inside the probe's own timeout). */
const EACH_MODEL_BUDGET_MS = 20_000;

export type AcpProbeHealth = { kind: "ok" } | { kind: "auth" } | { kind: "fault"; message: string };

/** Some adapters refuse `session/new` without a login, others only the first prompt: both read the same to the person. */
export const isAuthError = (e: unknown, kind?: string) => e instanceof RpcError && (
	// OpenCode forwards a provider 401 as this bare JSON-RPC error. Do not match tool-specific denials.
	(kind === "opencode" && /^internal error:\s*unauthorized$/i.test(e.message.trim())) ||
	((e.code === -32000 || /auth/i.test(e.message)) && /authenticat|log ?in|not logged/i.test(e.message))
);
