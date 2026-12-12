import type { FastifyInstance } from "fastify";
import Type from "typebox";
import type { DevicePrefsStore } from "../device-prefs.ts";
import { notFound } from "../errors.ts";
import type { EventBus } from "../events.ts";
import { errors } from "../schemas.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

const DeviceId = Type.String({ minLength: 1, maxLength: 80, pattern: "^[a-zA-Z0-9._-]+$" });
const Params = Type.Object({ deviceId: DeviceId });
const Keybinding = Type.Object({
	id: Type.String({ maxLength: 40 }),
	combo: Type.String({ maxLength: 80 }),
	default: Type.String({ maxLength: 80 }),
	fixed: Type.Optional(Type.Boolean()),
	label: Type.Optional(Type.String({ maxLength: 200 })),
	group: Type.Optional(Type.String({ maxLength: 40 })),
});
const Report = Type.Object({
	values: Type.Record(Type.String({ maxLength: 40 }), Type.Unknown()),
	keybindings: Type.Array(Keybinding, { maxItems: 300 }),
	languages: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 100 })),
	app: Type.Optional(Type.String({ maxLength: 60 })),
}, { additionalProperties: false });
const Entry = Type.Object({ deviceId: Type.String(), reportedAt: Type.Integer(), live: Type.Boolean({ description: "The app is open there now" }), focused: Type.Boolean({ description: "The app is in front there" }), ...Report.properties });
const Change = Type.Object({
	values: Type.Optional(Type.Record(Type.String({ maxLength: 40 }), Type.Unknown(), { description: "Preferences to set; terminal and footer may name only the fields to change" })),
	keybindings: Type.Optional(Type.Record(Type.String({ maxLength: 40 }), Type.Union([Type.String({ maxLength: 80 }), Type.Null()]), { description: "action id -> combo, \"\" to unbind, null for the default" })),
}, { additionalProperties: false });
const Pending = Type.Object({ id: Type.String(), deviceId: Type.String(), createdAt: Type.Integer(), by: Type.String(), ...Change.properties });
const Result = Type.Object({
	id: Type.String(),
	at: Type.Integer(),
	applied: Type.Array(Type.String()),
	skipped: Type.Array(Type.Object({ key: Type.String(), reason: Type.String() })),
});
const Ack = Type.Object({
	applied: Type.Array(Type.String({ maxLength: 80 }), { maxItems: 200 }),
	skipped: Type.Array(Type.Object({ key: Type.String({ maxLength: 80 }), reason: Type.String({ maxLength: 300 }) }), { maxItems: 200 }),
}, { additionalProperties: false });

/**
 * Device preferences an agent may change on the user's word (see device-prefs.ts). A device reports and applies; an agent
 * (or any admin/paired caller) reads them and queues a change. `wait` (seconds, up to 30) holds the answer until the device
 * applied it.
 */
export function registerDevicePrefsRoutes(server: FastifyInstance, store: DevicePrefsStore, bus: EventBus): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	app.get("/device-prefs", {
		schema: { description: "Devices that reported their preferences: in front first, then open, then closed in the last 10 minutes", response: { 200: Type.Object({ devices: Type.Array(Entry) }), ...errors(401) } },
		handler: async () => ({ devices: store.list() }),
	});
	app.get("/device-prefs/:deviceId", {
		schema: { params: Params, response: { 200: Entry, ...errors(401, 404) } },
		handler: async (req) => store.get(req.params.deviceId) ?? Promise.reject(notFound("device")),
	});
	app.put("/device-prefs/:deviceId", {
		schema: { params: Params, body: Report, response: { 200: Type.Object({ pending: Type.Array(Pending) }), ...errors(400, 401) } },
		handler: async (req) => {
			store.report(req.params.deviceId, req.body);
			return { pending: store.pendingFor(req.params.deviceId) };
		},
	});
	app.post("/device-prefs/:deviceId/changes", {
		schema: {
			params: Params,
			querystring: Type.Object({ wait: Type.Optional(Type.Integer({ minimum: 0, maximum: 30, description: "Seconds to wait for the device to apply it" })) }),
			body: Change,
			response: { 200: Type.Object({ change: Pending, result: Type.Union([Result, Type.Null()]) }), ...errors(400, 401, 404) },
		},
		handler: async (req) => {
			const change = store.request(req.params.deviceId, req.body, "api");
			bus.publish(null, "device_prefs_requested", { deviceId: change.deviceId, id: change.id }, { ephemeral: true });
			const wait = req.query.wait ?? 0;
			const result = wait > 0 ? await store.waitFor(change.id, wait * 1000) : null;
			return { change, result };
		},
	});
	app.get("/device-prefs/:deviceId/changes", {
		schema: { params: Params, response: { 200: Type.Object({ pending: Type.Array(Pending) }), ...errors(401) } },
		handler: async (req) => ({ pending: store.pendingFor(req.params.deviceId) }),
	});
	app.post("/device-prefs/:deviceId/changes/:id/ack", {
		schema: { params: Type.Object({ deviceId: DeviceId, id: Type.String({ maxLength: 80 }) }), body: Ack, response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(400, 401) } },
		handler: async (req) => ({ ok: store.acknowledge(req.params.deviceId, req.params.id, req.body) }),
	});
}
