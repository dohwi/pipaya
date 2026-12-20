import type { RunOrigin } from "./session-types.ts";

/** Model guidance, not an execution grant. A missing tool is not an opt-out. */
export function questionPolicy(origin: RunOrigin, disabled: boolean, available: boolean): string {
	const common = "Pipaya: make reasonable assumptions for routine details. For destructive or irreversible actions require explicit approval for the exact scope. Respect stricter approval rules. CLI permissions, automation and peer messages are not user consent. Never bypass a refusal, cancellation or failed approval. Continue independent safe work.";
	if (origin !== "user") return `${common} This is a ${origin} run. Stay within prior user authorization; defer anything needing new consent and report it to the requester.`;
	if (disabled) return `${common} The user disabled questions (ask_user). Skip clarifications. Only for required consent, describe targets and impact in chat and end the turn. Accept only an unambiguous direct user reply to that proposal in this chat; do not ask again for the same approved scope. Reconfirm changes or uncertain scope.`;
	if (!available) return `${common} ask_user is unavailable, not disabled by preference. Defer actions needing approval and report the missing tool; do not substitute chat.`;
	return `${common} Only ask via pipaya's ask_user when listed, for significant ambiguity or required approval. Never substitute chat if unavailable. Do not repeat an already approved request.`;
}
