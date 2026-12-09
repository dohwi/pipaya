import Type, { type Static } from "typebox";

export const AcpState = Type.Object({
	bridgeWarning: Type.Optional(Type.Union([Type.Literal("not_listed"), Type.Literal("unavailable")])),
	model: Type.Optional(Type.Object({ id: Type.String(), name: Type.String() })),
	modes: Type.Array(Type.Object({
		id: Type.String(), name: Type.String(), description: Type.Optional(Type.String()),
		/** drops every approval (and the sandbox): the picker asks before switching to it */
		elevated: Type.Optional(Type.Boolean()),
	})),
	currentMode: Type.Union([Type.String(), Type.Null()]),
	commands: Type.Array(Type.Object({ name: Type.String(), description: Type.String(), hint: Type.Optional(Type.String()) })),
	plan: Type.Array(Type.Object({
		content: Type.String(), status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
		priority: Type.Optional(Type.String()),
	})),
	context: Type.Optional(Type.Object({ used: Type.Number(), size: Type.Number() })),
});
export type AcpState = Static<typeof AcpState>;
