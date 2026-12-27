import type { Database } from "bun:sqlite";
import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { HttpError } from "../errors.ts";
import type { EventBus } from "../events.ts";
import { errors } from "../schemas.ts";
import { describeSeedUnavailable, findSeedSource, importFromStable, inspectSeedSource, SEED_UNAVAILABLE_REASONS } from "../seed.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

const SeedCounts = Type.Object({
	settings: Type.Integer(),
	credentials: Type.Integer(),
	customProviders: Type.Integer(),
	icons: Type.Integer(),
	extensions: Type.Integer(),
	sharedLogins: Type.Integer(),
});

const SeedPreviewResponse = Type.Object({
	available: Type.Boolean(),
	reason: Type.Optional(Type.Union(SEED_UNAVAILABLE_REASONS.map((r) => Type.Literal(r)))),
	source: Type.Optional(Type.String()),
	counts: Type.Optional(SeedCounts),
	skippedOAuth: Type.Optional(Type.Array(Type.String())),
	lastImportedAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

const SeedImportBody = Type.Optional(
	Type.Object(
		{
			mode: Type.Optional(Type.Union([Type.Literal("merge"), Type.Literal("overwrite")])),
			include: Type.Optional(
				Type.Object(
					{
						settings: Type.Optional(Type.Boolean()),
						credentials: Type.Optional(Type.Boolean()),
						extensions: Type.Optional(Type.Boolean()),
						sharedLogins: Type.Optional(Type.Boolean()),
					},
					{ additionalProperties: false },
				),
			),
		},
		{ additionalProperties: false },
	),
);

const SeedImportResponse = Type.Object({
	icons: Type.Object({ copied: Type.Integer(), skipped: Type.Integer(), errors: Type.Integer() }),
	source: Type.String(),
	settings: Type.Integer(),
	credentials: Type.Integer(),
	skippedOAuth: Type.Array(Type.String()),
	extensions: Type.Array(Type.String()),
	sharedLogins: Type.Array(Type.String()),
	errors: Type.Array(Type.String()),
	backupPath: Type.Optional(Type.String()),
	restartRecommended: Type.Boolean(),
});

export interface SeedRoutesDeps {
	dataDir: string;
	db: Database;
	bus: EventBus;
	/** Candidate stable data dirs (PATH-delimited); defaults to `process.env.PIPAYA_SEED_FROM`. */
	sources?: () => string | undefined;
}

/** Admin-only routes to preview and re-import configuration from the stable server on this machine. */
export function registerSeedRoutes(server: FastifyInstance, deps: SeedRoutesDeps): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	const getSources = () => (deps.sources ? deps.sources() : process.env.PIPAYA_SEED_FROM);

	app.get("/server/import-stable", {
		schema: { response: { 200: SeedPreviewResponse, ...errors(401, 403) } },
		handler: async () => inspectSeedSource({ dataDir: deps.dataDir, sources: getSources() }),
	});

	app.post("/server/import-stable", {
		schema: { body: SeedImportBody, response: { 200: SeedImportResponse, ...errors(400, 401, 403, 404) } },
		handler: async (req) => {
			const sources = getSources();
			const { source, reason } = findSeedSource(sources, deps.dataDir);
			if (!source) throw new HttpError(404, "not_found", describeSeedUnavailable(reason ?? "unset"));
			const result = importFromStable({
				dataDir: deps.dataDir,
				db: deps.db,
				sources,
				mode: req.body?.mode ?? "merge",
				include: req.body?.include,
			});
			deps.bus.publish(null, "configuration_updated", { scope: "defaults" });
			if (result.icons.copied) deps.bus.publish(null, "tool_icons_updated", {}, { ephemeral: true });
			const restartRecommended =
				result.settings > 0 || result.credentials > 0 || result.extensions.length > 0 || result.sharedLogins.length > 0;
			return { ...result, restartRecommended };
		},
	});
}
