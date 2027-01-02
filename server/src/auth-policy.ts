import { ACP_BRIDGE_PATH } from "./acp/bridge.ts";
import { TERMINAL_SOCKET } from "./terminals.ts";
import { REALTIME_SOCKET } from "./voice-realtime.ts";

/** Paths reachable without the access token (the one-time pairing code is the credential). */
export const PUBLIC_PAIRING_PATH = "/pairing/redeem";

/** Sent by the client's `server-api` and `server.call` bridges so the server can enforce tighter boundaries on sandboxed Worker extensions. */
import { EXTENSION_CALLER_HEADER, EXTENSION_RPC_HEADER } from "./shared/protocol.ts";
export { EXTENSION_CALLER_HEADER, EXTENSION_RPC_HEADER };

/**
 * Only the admin token may open the door for another device: a paired phone must not be able to pair more phones,
 * install/remove server extensions, reconfigure stdio MCP servers, disable command guards, or trigger server self-updates.
 *
 * `path` must be the route pattern the router matched (`req.routeOptions.url`, e.g. `/devices/tokens/:id`), never the raw
 * request URL: the router decodes percent-escapes, so `/devices/token%73` reaches `/devices/tokens`.
 */
export const isAdminOnlyRoute = (method: string, path: string): boolean =>
	(path === "/pairing" && (method === "POST" || method === "DELETE")) ||
	(path === "/voice/credential" && method === "POST") ||
	path === "/devices/tokens" ||
	path.startsWith("/devices/tokens/") ||
	((path === "/server-extensions/reload" || path === "/server-extensions/install") && method === "POST") ||
	(path === "/server-extensions/:extension/execution" && method === "PUT") ||
	(path.startsWith("/server-extensions/") && method === "DELETE") ||
	(path === "/mcp" && (method === "PUT" || method === "POST")) ||
	(path === "/mcp/:name" && (method === "PATCH" || method === "DELETE")) ||
	(path === "/mcp/reload" && method === "POST") ||
	(path === "/guard" && method === "PUT") ||
	// makes the server reach any address typed in (a proxy) and reports what came back
	(path === "/configuration/providers/:id/proxy-check" && method === "POST") ||
	// a connection's address, proxy and keys decide where its saved API keys are sent: creating, editing, deleting a
	// connection, re-reading its model list and reading one through a typed proxy (or with the saved keys) stay with the owner
	(path === "/configuration/providers/:id" && (method === "PUT" || method === "DELETE")) ||
	(path === "/configuration/providers/:id/refresh" && method === "POST") ||
	(path === "/configuration/discover" && method === "POST") ||
	// Adopting a working folder changes instructions for future runs and schedules.
	(path === "/sessions/:id/home" && method === "POST") ||
	// agent profiles pick which agent CLI the server starts and the folder that holds its login
	(path === "/sessions/:id/acp/mode" && method === "POST") ||
	((path === "/acp/profiles" || path === "/acp/settings" || path === "/acp/compaction" || path === "/acp/failover") && method === "PUT") ||
	// an account's outbound address and its place in automatic switching are the owner's
	path === "/acp/profiles/:id/proxy-check" ||
	path === "/acp/profiles/:id/available" ||
	// installing an agent CLI and logging a profile in run programs on the server and bind accounts to it
	path === "/acp/profiles/add" ||
	path === "/acp/tools/:agent/install" ||
	path === "/acp/profiles/:id/login" ||
	path === "/acp/profiles/:id/models" ||
	path === "/acp/refresh" ||
	path === "/acp/profiles/:id/check" ||
	path.startsWith("/acp/logins/") ||
	path === "/server/update" ||
	path === "/server/import-stable";

/**
 * Endpoints a sandboxed client extension holding `server-api` may NOT invoke through `serverApi.request`.
 * Blocks admin actions, other extensions' settings/packages, command-guard & approval answers, shell terminals,
 * stream tickets, push spoofing, and model/voice credential management.
 */
export const isExtensionForbiddenRoute = (method: string, path: string): boolean =>
	isAdminOnlyRoute(method, path) ||
	path === PUBLIC_PAIRING_PATH ||
	path === ACP_BRIDGE_PATH ||
	path === "/ws" ||
	path === "/x/*" ||
	path.startsWith("/x/") ||
	path === "/extensions/settings" ||
	path === "/extensions/:id/settings" ||
	path === "/extensions/:id" ||
	path.startsWith("/extensions/") ||
	path === "/tool-icons" ||
	path === "/device-prefs" ||
	path.startsWith("/device-prefs/") ||
	path === "/sidebar/icons" ||
	path === "/sidebar/icon-file" ||
	path === "/client-settings" ||
	path === "/client-settings/:key" ||
	path.startsWith("/client-settings/") ||
	path === "/server-extensions/:extension/ui" ||
	path === "/server-extensions/:extension/client" ||
	path === "/server-extensions/:extension/methods/:method" ||
	path === "/server-extensions/:extension/panel" ||
	path === "/server-extensions/:extension/panel/event" ||
	path === "/server-extensions" ||
	path.startsWith("/server-extensions/") ||
	path === "/mcp" ||
	path.startsWith("/mcp/") ||
	(path === "/guard" && method !== "GET") ||
	(path.startsWith("/acp/") && !((path === "/acp/profiles" || path === "/acp/usage") && method === "GET")) ||
	path === "/sessions/:id/acp/mode" ||
	path === "/sessions/:id/acp/warm" ||
	path === "/sessions/:id/clear" ||
	path === "/sessions/:id/copy-settings" ||
	path === "/sessions/:id/delete-after-fork" ||
	path === "/sessions/:id/queue/change" ||
	/^\/sessions\/[^/]+\/queue\/drafts\//.test(path) ||
	path === "/sessions/:id/questions/:toolCallId" ||
	/^\/sessions\/[^/]+\/questions\//.test(path) ||
	path === "/sessions/:id/files" ||
	/^\/sessions\/[^/]+\/files$/.test(path) ||
	path.startsWith("/sessions/:id/workspace/") ||
	/^\/sessions\/[^/]+\/workspace\//.test(path) ||
	path === "/fs" ||
	path.startsWith("/fs/") ||
	path === "/context" ||
	path === "/skills/:name/source" ||
	/^\/skills\/[^/]+\/source$/.test(path) ||
	((path === "/skills" || path.startsWith("/skills/")) && method !== "GET") ||
	((path === "/templates" || path.startsWith("/templates/")) && method !== "GET") ||
	((path === "/schedules" || path.startsWith("/schedules/")) && method !== "GET") ||
	path === "/terminals" ||
	path.startsWith("/terminals/") ||
	TERMINAL_SOCKET.test(path) ||
	path === "/sessions/:id/runtime" ||
	path === "/stream-tickets" ||
	path === "/events/probe" ||
	path === "/notifications" ||
	path.startsWith("/notifications/") ||
	((path === "/providers" || path.startsWith("/providers/")) && method !== "GET") ||
	path === "/logins" ||
	path.startsWith("/logins/") ||
	path === "/configuration/discover" ||
	(path.startsWith("/configuration/") && method !== "GET") ||
	((path === "/voice" || path.startsWith("/voice/")) && method !== "GET") ||
	((path === "/locales" || path.startsWith("/locales/")) && method !== "GET");

/** Long-lived streaming endpoints (SSE or WebSocket) where browsers cannot send custom Authorization headers. */
export const isStreamPath = (path: string): boolean =>
	path === "/ws" ||
	path === "/events" ||
	path === REALTIME_SOCKET ||
	TERMINAL_SOCKET.test(path) ||
	/^\/sessions\/[^/]+\/(?:events|btw)$/.test(path);
