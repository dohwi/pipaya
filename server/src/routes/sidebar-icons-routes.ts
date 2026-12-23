import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { errors } from "../schemas.ts";
import { ICON_COLOR_NAMES } from "../shared/sidebar-icons.ts";
import type { SidebarIcons } from "../sidebar-icons.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

const IconBody = Type.Object({
	image: Type.Optional(Type.String({ maxLength: 40, description: "An uploaded picture: the `icon` POST /configuration/icons returned. Excludes text and color" })),
	text: Type.Optional(Type.String({ maxLength: 40, description: "One letter or emoji" })),
	color: Type.Optional(Type.String({ maxLength: 20, description: `Tile colour: ${ICON_COLOR_NAMES.join(", ")}` })),
}, { additionalProperties: false });
const Icons = Type.Object({ icons: Type.Record(Type.String(), IconBody) });

/** Icons chosen for sidebar projects and folders. Broadcasts `sidebar_icons_updated`. */
export function registerSidebarIconRoutes(server: FastifyInstance, icons: SidebarIcons): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	app.get("/sidebar/icons", {
		schema: { description: "Chosen icons by folder path, repository root or manual:<project id>", response: { 200: Icons, ...errors(401) } },
		handler: async () => ({ icons: icons.list() }),
	});
	app.put("/sidebar/icons", {
		schema: {
			body: Type.Object({ key: Type.String({ minLength: 1, maxLength: 4096 }), icon: Type.Union([IconBody, Type.Null()], { description: "null goes back to the automatic icon" }) }, { additionalProperties: false }),
			response: { 200: Icons, ...errors(400, 401) },
		},
		handler: async (req) => ({ icons: icons.set(req.body.key, req.body.icon) }),
	});
}
