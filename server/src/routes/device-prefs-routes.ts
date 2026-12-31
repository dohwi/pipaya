import type { FastifyInstance } from "fastify";
import Type from "typebox";
import type { DevicePrefsStore } from "../device-prefs.ts";
import { HttpError, notFound } from "../errors.ts";
import type { EventBus } from "../events.ts";
import { DevicePrefDeltas, errors } from "../schemas.ts";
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
const Pending = Type.Object({ id: Type.String(), deviceId: Type.String(), createdAt: Type.Integer(), by: Type.String(), quiet: Type.Optional(Type.Boolean()), trackChanges: Type.Optional(Type.Boolean()), ...Change.properties });
const ChangeBody = Type.Object({ ...Change.properties, quiet: Type.Optional(Type.Boolean({ description: "Apply without the notice on the device" })) }, { additionalProperties: false });
const Result = Type.Object({
	id: Type.String(),
	at: Type.Integer(),
	applied: Type.Array(Type.String()),
	skipped: Type.Array(Type.Object({ key: Type.String(), reason: Type.String() })),
});
const Ack = Type.Object({
	changes: Type.Optional(DevicePrefDeltas),
	applied: Type.Array(Type.String({ maxLength: 80 }), { maxItems: 200 }),
	skipped: Type.Array(Type.Object({ key: Type.String({ maxLength: 80 }), reason: Type.String({ maxLength: 300 }) }), { maxItems: 200 }),
}, { additionalProperties: false });

/**
 * Device preferences an agent may change on the user's word (see device-prefs.ts). A device reports and applies; an agent
 * (or the admin) reads them and queues a change. Paired callers see only their own devices. `wait` (seconds, up to 30) holds the answer until the device
 * applied it.
 */
export function registerDevicePrefsRoutes(
	server: FastifyInstance,
	store: DevicePrefsStore,
	bus: EventBus,
	callerOf: (raw: object) => string | null,
	canManage: (id: string, caller: string | null) => boolean,
): void {
	const check = (req: { raw: object; params: { deviceId: string } }) => {
		const caller = callerOf(req.raw);
		const { deviceId } = req.params;
		if (!store.canAccess(deviceId, caller) || !canManage(deviceId, caller)) {
			throw new HttpError(403, "forbidden", "device belongs to another paired token");
		}
		return caller;
	};
	const app = server.withTypeProvider<TypeBoxProvider>();
	app.get("/device-prefs", {
		schema: { description: "Devices that reported their preferences: in front first, then open, then closed in the last 10 minutes", response: { 200: Type.Object({ devices: Type.Array(Entry) }), ...errors(401, 403) } },
		handler: async (req) => {
			const caller = callerOf(req.raw);
			return { devices: store.list(caller).filter((d) => canManage(d.deviceId, caller)) };
		},
	});
	app.get("/device-prefs/:deviceId", {
		schema: { params: Params, response: { 200: Entry, ...errors(401, 403, 404) } },
		handler: async (req) => {
			check(req);
			const entry = store.get(req.params.deviceId);
			if (!entry) throw notFound("device");
			return entry;
		},
	});
	app.put("/device-prefs/:deviceId", {
		schema: { params: Params, body: Report, response: { 200: Type.Object({ pending: Type.Array(Pending) }), ...errors(400, 401, 403) } },
		handler: async (req) => {
			const caller = check(req);
			if (store.report(req.params.deviceId, req.body, caller)) bus.publish(null, "device_prefs_reported", { deviceId: req.params.deviceId }, { ephemeral: true });
			return { pending: store.pendingFor(req.params.deviceId) };
		},
	});
	app.post("/device-prefs/:deviceId/changes", {
		schema: {
			params: Params,
			querystring: Type.Object({ wait: Type.Optional(Type.Integer({ minimum: 0, maximum: 30, description: "Seconds to wait for the device to apply it" })) }),
			body: ChangeBody,
			response: { 200: Type.Object({ change: Pending, result: Type.Union([Result, Type.Null()]) }), ...errors(400, 401, 403, 404, 409) },
		},
		handler: async (req) => {
			check(req);
			const { quiet, ...wanted } = req.body;
			const change = store.request(req.params.deviceId, wanted, "api", quiet);
			bus.publish(null, "device_prefs_requested", { deviceId: change.deviceId, id: change.id }, { ephemeral: true });
			const wait = req.query.wait ?? 0;
			const result = wait > 0 ? await store.waitFor(change.id, wait * 1000) : null;
			if (quiet && wait > 0 && !result) store.cancel(change.id);
			return { change, result };
		},
	});
	app.get("/device-prefs/:deviceId/changes", {
		schema: { params: Params, response: { 200: Type.Object({ pending: Type.Array(Pending) }), ...errors(401, 403) } },
		handler: async (req) => {
			check(req);
			return { pending: store.pendingFor(req.params.deviceId) };
		},
	});
	app.post("/device-prefs/:deviceId/changes/:id/ack", {
		schema: { params: Type.Object({ deviceId: DeviceId, id: Type.String({ maxLength: 80 }) }), body: Ack, response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(400, 401, 403) } },
		handler: async (req) => {
			check(req);
			return { ok: store.acknowledge(req.params.deviceId, req.params.id, req.body) };
		},
	});
}
