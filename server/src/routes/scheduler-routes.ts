import type { FastifyInstance, FastifyRequest } from "fastify";
import { IdParams, Ok, errors } from "../schemas.ts";
import { CreateScheduleBody, PatchScheduleBody, ScheduleList, ScheduleQuery, ScheduleSchema, ScheduleSettingsBody, type Scheduler } from "../scheduler.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

/** Scheduled tasks: prompts sent to a session once or every so often. Changes reach the clients as `schedules_updated`. */
/**
 * `admin`: the request carries the owner's own token. Only then is a task written here the owner's: a paired device or an
 * extension acting through one makes or changes a task like an agent does, so its runs ask a person before a CLI's tool runs.
 */
export function registerSchedulerRoutes(server: FastifyInstance, scheduler: Scheduler, admin: (raw: FastifyRequest["raw"]) => boolean): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	app.get("/schedules", {
		schema: { querystring: ScheduleQuery, response: { 200: ScheduleList, ...errors(400, 401) } },
		handler: async (req) => ({ schedules: scheduler.list(req.query.sessionId), historyDays: scheduler.historyDays() }),
	});
	app.put("/schedules/settings", {
		schema: { body: ScheduleSettingsBody, response: { 200: ScheduleSettingsBody, ...errors(400, 401) } },
		handler: async (req) => ({ historyDays: scheduler.setHistoryDays(req.body.historyDays) }),
	});
	app.post("/schedules", {
		schema: { body: CreateScheduleBody, response: { 201: ScheduleSchema, ...errors(400, 401, 404) } },
		handler: async (req, reply) => reply.status(201).send(scheduler.create(req.body, { byAgent: !admin(req.raw) })),
	});
	app.patch("/schedules/:id", {
		schema: { params: IdParams, body: PatchScheduleBody, response: { 200: ScheduleSchema, ...errors(400, 401, 404) } },
		handler: async (req) => scheduler.update(req.params.id, req.body, { byAgent: !admin(req.raw) }),
	});
	app.delete("/schedules/:id", {
		schema: { params: IdParams, response: { 200: Ok, ...errors(401, 404) } },
		handler: async (req) => {
			scheduler.delete(req.params.id);
			return { ok: true };
		},
	});
	app.post("/schedules/:id/run", {
		schema: { params: IdParams, response: { 200: ScheduleSchema, ...errors(401, 404, 409) } },
		handler: async (req) => scheduler.runNow(req.params.id, { byAgent: !admin(req.raw) }),
	});
}
