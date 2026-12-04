import type { Database } from "bun:sqlite";

/**
 * Everything pipaya keeps under an agent profile's id, moved to a new id in one transaction: the profile list, the
 * sessions on its models (`<id>` or `<id>/<value>`), each session's CLI conversation (chat and terminal), its model
 * catalog, the endpoint default of its CLI, and the default model, role models and delegate allowlist that name it.
 * Leftovers of an earlier profile with the new id are dropped first, as saving a profile list does for a re-added id.
 */
export function moveProfileData(db: Database, input: { from: string; to: string; provider: string; legacyProvider: string; profiles: unknown[] }): void {
	const { from, to, provider } = input;
	const swap = (model: string) => (model === from ? to : model.startsWith(`${from}/`) ? to + model.slice(from.length) : model);
	const isAcp = (p: unknown): p is string => p === provider || p === input.legacyProvider;
	const hasTable = (name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $n").get({ n: name });
	const setting = (key: string): unknown => {
		const row = db.query("SELECT data FROM settings WHERE key = $k").get({ k: key }) as { data: string } | null;
		if (!row) return undefined;
		try { return JSON.parse(row.data); } catch { return undefined; }
	};
	const put = (key: string, value: unknown) =>
		db.query("INSERT INTO settings (key, data) VALUES ($k, $d) ON CONFLICT(key) DO UPDATE SET data = $d").run({ k: key, d: JSON.stringify(value) });
	const suffix = (id: string) => `:${id}`;
	const tagged = "substr(key, 1, 16) = 'acp_tty_started:' AND substr(key, -length($s)) = $s";

	db.transaction(() => {
		put("acp_profiles", input.profiles);

		// a conversation another profile once kept under the new id belongs to a CLI folder that is gone
		const ttyTable = hasTable("acp_tty_sessions");
		db.query("DELETE FROM acp_sessions WHERE profile_id = $to").run({ to });
		if (ttyTable) db.query("DELETE FROM acp_tty_sessions WHERE profile_id = $to").run({ to });
		db.query(`DELETE FROM settings WHERE ${tagged}`).run({ s: suffix(to) });
		db.query("DELETE FROM settings WHERE key = $k").run({ k: `acp_catalog:${to}` });

		db.query("UPDATE sessions SET model = $to || substr(model, length($from) + 1) WHERE provider IN ($p, $legacy) AND (model = $from OR substr(model, 1, length($from) + 1) = $from || '/')")
			.run({ to, from, p: provider, legacy: input.legacyProvider });
		db.query("UPDATE acp_sessions SET profile_id = $to WHERE profile_id = $from").run({ to, from });
		if (ttyTable) db.query("UPDATE acp_tty_sessions SET profile_id = $to WHERE profile_id = $from").run({ to, from });
		db.query(`UPDATE settings SET key = substr(key, 1, length(key) - length($s)) || $t WHERE ${tagged}`).run({ s: suffix(from), t: suffix(to) });
		db.query("UPDATE settings SET key = $to WHERE key = $from").run({ to: `acp_catalog:${to}`, from: `acp_catalog:${from}` });

		const endpoints = db.query("SELECT key, data FROM settings WHERE key GLOB 'endpoint_default:*'").all() as { key: string; data: string }[];
		for (const row of endpoints) {
			let sel: { provider?: unknown; profile?: unknown; model?: unknown };
			try { sel = JSON.parse(row.data); } catch { continue; }
			if (!isAcp(sel?.provider) || sel.profile !== from || typeof sel.model !== "string") continue;
			db.query("DELETE FROM settings WHERE key = $k").run({ k: row.key });
			put(`endpoint_default:${JSON.stringify([sel.provider, to])}`, { ...sel, profile: to, model: swap(sel.model) });
		}

		const def = setting("default_model") as { provider?: unknown; model?: unknown } | undefined;
		if (def && isAcp(def.provider) && typeof def.model === "string" && swap(def.model) !== def.model) put("default_model", { ...def, model: swap(def.model) });

		const roles = setting("model_roles");
		if (roles && typeof roles === "object" && !Array.isArray(roles)) {
			let changed = false;
			const next: Record<string, unknown> = {};
			for (const [name, sel] of Object.entries(roles as Record<string, { provider?: unknown; model?: unknown }>)) {
				if (sel && isAcp(sel.provider) && typeof sel.model === "string" && swap(sel.model) !== sel.model) {
					next[name] = { ...sel, model: swap(sel.model) };
					changed = true;
				} else next[name] = sel;
			}
			if (changed) put("model_roles", next);
		}

		const policy = setting("delegate_policy") as { models?: unknown } | undefined;
		const allowed: unknown[] | undefined = policy && Array.isArray(policy.models) ? policy.models : undefined;
		if (allowed) {
			const models = allowed.map((m) => {
				if (typeof m !== "string") return m;
				const cut = m.indexOf("/");
				return cut > 0 && isAcp(m.slice(0, cut)) ? `${m.slice(0, cut)}/${swap(m.slice(cut + 1))}` : m;
			});
			if (models.some((m, i) => m !== allowed[i])) put("delegate_policy", { ...policy, models });
		}
	})();
}
