import { afterEach, expect, test } from "bun:test";
import Fastify from "fastify";
import { openDb } from "../src/db.ts";
import { HttpError } from "../src/errors.ts";
import { EventBus } from "../src/events.ts";
import { GroupManager, type Layout } from "../src/groups.ts";
import { registerGroupRoutes } from "../src/routes/groups-routes.ts";
import { makeSerializerCompiler, validatorCompiler } from "../src/typebox-provider.ts";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of dispose.splice(0)) await f(); });
const pane = (sessionId: string): Layout => ({ type: "pane", sessionId });
const split = (a: Layout, b: Layout): Layout => ({ type: "split", dir: "col", ratio: 0.37, a, b });
const pair = split(pane("b"), pane("c"));
const tree = split(pane("a"), pair);

function setup(layout: Layout) {
	const db = openDb(":memory:");
	const bus = new EventBus(db);
	const closed = new Set<string>();
	const groups = new GroupManager(db, bus, () => true, undefined, undefined, (id) => closed.has(id));
	const group = groups.create({ name: "Original", layout });
	const server = Fastify();
	server.setValidatorCompiler(validatorCompiler);
	server.setSerializerCompiler(makeSerializerCompiler(true));
	server.setErrorHandler((error, _, reply) => {
		if (error instanceof HttpError) return reply.status(error.status).send({ error: { message: error.message, code: error.code } });
		throw error;
	});
	registerGroupRoutes(server, groups);
	dispose.push(async () => { await server.close(); db.close(); });
	const close = async (id: string, updatedAt = 3) => {
		closed.add(id);
		bus.publish(id, "session_updated", { id, closed: true, updatedAt }, { ephemeral: true });
		await Promise.resolve();
	};
	const restore = (id: string, closedAt = 3) => {
		closed.delete(id);
		return server.inject({ method: "POST", url: `/groups/${group.id}/restore`, payload: { sessionId: id, closedAt } });
	};
	return { close, restore, groups, group, closed, bus };
}

test("a dissolved pair is recreated with the same id, name, creation time and exact ratio only once", async () => {
	const { close, restore, groups, group } = setup(pair);
	await close("b");
	expect(groups.list()).toEqual([]);
	expect((await restore("b", 2)).statusCode).toBe(409);
	const res = await restore("b");
	expect(res.statusCode).toBe(200);
	expect(res.json()).toMatchObject({ id: group.id, name: group.name, createdAt: group.createdAt, layout: pair });
	expect((await restore("b")).statusCode).toBe(409);
});

test("successive closures can be undone in reverse order without losing the nested split", async () => {
	const { close, restore, groups, group } = setup(tree);
	await close("a");
	await close("b");
	expect((await restore("b")).statusCode).toBe(200);
	expect(groups.get(group.id).layout).toEqual(pair);
	expect((await restore("a")).statusCode).toBe(200);
	expect(groups.get(group.id).layout).toEqual(tree);
});

test("explicit edits, even if reverted, invalidate the undo", async () => {
	const { close, restore, groups, group } = setup(tree);
	await close("a");
	groups.update(group.id, { name: "Changed" });
	groups.update(group.id, { name: group.name });
	expect((await restore("a")).statusCode).toBe(409);
	expect(groups.get(group.id).layout).toEqual(pair);
});

test("moving the surviving pane never steals it from the replacement group", async () => {
	const { close, restore, groups } = setup(pair);
	await close("b");
	const newer = groups.create({ layout: split(pane("c"), pane("new")) });
	expect((await restore("b")).statusCode).toBe(409);
	expect(groups.list()).toEqual([newer]);
});

test("a closed sibling or missing snapshot leaves the reopened chat alone", async () => {
	const { close, restore, groups, group, closed } = setup(tree);
	await close("a");
	closed.add("c");
	expect((await restore("a")).statusCode).toBe(409);
	expect((await restore("unknown")).statusCode).toBe(409);
	expect(groups.get(group.id).layout).toEqual(pair);
});
