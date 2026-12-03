import type { FastifyInstance } from "fastify";
import { acpAgentList, AcpProfilesBody, AcpProfilesResult, type AcpProfiles } from "../acp/profiles.ts";
import type { EventBus } from "../events.ts";
import { errors } from "../schemas.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

/** Agent profiles: official agent CLIs (Claude Code, Codex, Antigravity) a session can run on, each with its own login folder. */
export function registerAcpRoutes(server: FastifyInstance, profiles: AcpProfiles, bus: EventBus): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	const view = () => ({ profiles: profiles.list().map((p) => profiles.view(p)), agents: acpAgentList() });
	app.get("/acp/profiles", {
		schema: { response: { 200: AcpProfilesResult, ...errors(401) } },
		handler: async () => view(),
	});
	app.put("/acp/profiles", {
		schema: { body: AcpProfilesBody, response: { 200: AcpProfilesResult, ...errors(400, 401) } },
		handler: async (req) => {
			profiles.set(req.body.profiles);
			bus.publish(null, "configuration_updated", { scope: "acp" });
			return view();
		},
	});
}
