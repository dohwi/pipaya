import type { FastifyInstance } from "fastify";
import Type from "typebox";
import type { EventBus } from "../events.ts";
import type { ExtensionSettings } from "../extension-settings.ts";
import { HttpError, notFound } from "../errors.ts";
import { IdParams, Ok, errors } from "../schemas.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

const SettingsObject = Type.Record(Type.String(), Type.Unknown(), { description: "Plain JSON object owned by the extension (max 16000 chars of JSON)" });
const Stored = Type.Object({
	value: SettingsObject,
	updatedAt: Type.Integer({ description: "Unix ms of the write that produced this value" }),
});
const AllSettings = Type.Object({ settings: Type.Record(Type.String(), Stored, { description: "Settings keyed by extension id" }) });
const SaveBody = Type.Object({
	settings: SettingsObject,
	at: Type.Optional(Type.Integer({ minimum: 0, description: "When the user made the change (ms); defaults to now. An older write does not replace a newer value" })),
	origin: Type.Optional(Type.String({ maxLength: 80, description: "Writing device id, echoed in the event" })),
	keys: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: 100, description: "Replace only these keys of the stored object with their value in `settings` (a listed key missing from `settings` is removed); every other stored key is kept. Without it the whole object is replaced. A settings form sends the keys it edits, so values the extension keeps for itself are not wiped" })),
});
const SaveResult = Type.Object({
	value: SettingsObject,
	updatedAt: Type.Integer(),
	applied: Type.Boolean({ description: "false when a newer value was already stored; the caller should adopt the returned one" }),
});

/** Generic per-extension settings store shared by every client of this server. */
export interface ServerSettingsCatalog {
	serverSettingsSchema(id: string): { key: string; secret?: boolean; readonly?: boolean }[] | undefined;
	hasServerSettingsOwner(id: string): boolean;
}

function projectServerStored(
	id: string,
	stored: { value: Record<string, unknown>; updatedAt: number },
	catalog?: ServerSettingsCatalog,
): { value: Record<string, unknown>; updatedAt: number } {
	const schema = catalog?.serverSettingsSchema(id);
	if (!schema) return stored;
	const projected: Record<string, unknown> = {};
	for (const field of schema) {
		if (!Object.hasOwn(stored.value, field.key)) continue;
		projected[field.key] = field.secret ? "" : stored.value[field.key];
	}
	return { value: projected, updatedAt: stored.updatedAt };
}

export function registerExtensionSettingsRoutes(
	server: FastifyInstance,
	store: ExtensionSettings,
	bus: EventBus,
	catalog?: ServerSettingsCatalog,
	isInternalCall: (raw: object) => boolean = () => false,
	deviceOf: (raw: object) => string | null = () => null,
): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	app.get("/extensions/settings", {
		schema: { response: { 200: AllSettings, ...errors(401) } },
		handler: async (req) => {
			const raw = store.listStored();
			if (isInternalCall(req.raw) || !catalog) return { settings: raw };
			const settings: Record<string, { value: Record<string, unknown>; updatedAt: number }> = {};
			for (const [id, item] of Object.entries(raw)) {
				settings[id] = projectServerStored(id, item, catalog);
			}
			return { settings };
		},
	});
	app.get("/extensions/:id/settings", {
		schema: { params: IdParams, response: { 200: Stored, ...errors(400, 401, 404) } },
		handler: async (req) => {
			const stored = store.getStored(req.params.id);
			if (!stored) throw notFound("settings");
			if (isInternalCall(req.raw) || !catalog) return stored;
			return projectServerStored(req.params.id, stored, catalog);
		},
	});
	app.put("/extensions/:id/settings", {
		schema: { params: IdParams, body: SaveBody, response: { 200: SaveResult, ...errors(400, 401, 409, 413) } },
		handler: async (req) => {
			const id = req.params.id;
			const internal = isInternalCall(req.raw);
			const schema = !internal ? catalog?.serverSettingsSchema(id) : undefined;
			let incoming: Record<string, unknown> = req.body.settings;
			let keys: readonly string[] | undefined = req.body.keys;
			if (schema) {
				const editable = schema.filter((f) => !f.readonly).map((f) => f.key);
				const editableSet = new Set(editable);
				const secretSet = new Set(schema.filter((f) => f.secret && !f.readonly).map((f) => f.key));
				const current = store.get(id) ?? {};
				const requestedKeys = keys ? keys.filter((k) => editableSet.has(k)) : editable;
				const sanitized: Record<string, unknown> = {};
				for (const k of requestedKeys) {
					if (secretSet.has(k)) {
						if (incoming[k] === null) continue; // explicit null clears the stored secret
						if (!Object.hasOwn(incoming, k) || incoming[k] === "") {
							if (Object.hasOwn(current, k)) sanitized[k] = current[k];
							continue;
						}
					}
					if (Object.hasOwn(incoming, k)) sanitized[k] = incoming[k];
				}
				incoming = sanitized;
				keys = requestedKeys;
			}
			const res = store.save(id, incoming, req.body.at, undefined, { keys });
			if (res.applied) bus.publish(null, "extension_settings_updated", { id, action: "saved", updatedAt: res.updatedAt, origin: req.body.origin });
			if (internal || !catalog) return res;
			const projected = projectServerStored(id, { value: res.value, updatedAt: res.updatedAt }, catalog);
			return { ...projected, applied: res.applied };
		},
	});
	app.delete("/extensions/:id", {
		schema: { params: IdParams, response: { 200: Ok, ...errors(400, 401, 403) } },
		handler: async (req) => {
			if (!isInternalCall(req.raw) && deviceOf(req.raw) !== null && catalog?.hasServerSettingsOwner(req.params.id)) {
				throw new HttpError(403, "admin_only", "server extension settings can only be deleted with the admin token");
			}
			store.delete(req.params.id);
			bus.publish(null, "extension_settings_updated", { id: req.params.id, action: "deleted" });
			return { ok: true };
		},
	});
}
