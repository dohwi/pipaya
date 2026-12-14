# Example: a to-do extension

```ts
// ~/.pipaya/extensions/todo.ts
export default (pi) => {
  const T = pi.Type;

  // 1. a tool the model can call
  pi.registerTool({
    name: "todo_add",
    description: "Add an item to the session's todo list",
    parameters: T.Object({ text: T.String() }),
    execute: async (_id, p, ctx) => {
      ctx.appendEntry("todo", { text: p.text });   // saved on the session, not sent to the model
      return { content: [{ type: "text", text: `added: ${p.text}` }] };
    },
  });

  // 2. a policy: block commands before they run
  pi.on("tool_call", (e) =>
    e.toolName === "bash" && /rm\s+-rf\s+\//.test(String(e.args.command))
      ? { block: true, reason: "refused by todo" }
      : undefined);

  // 3. a /command handled by the server (returning a string sends it to the model as the user's message)
  pi.registerCommand("todos", {
    description: "List todos",
    handler: async (_args, ctx) => `Summarize these todos: ${JSON.stringify(ctx.entries("todo").map((e) => e.data))}`,
  });

  // 4. a method the client can call, and an event it can listen for
  pi.registerMethod("count", (_p, ctx) => ctx?.entries("todo").length ?? 0);
  pi.emit(null, "ready", { at: Date.now() }, { ephemeral: true });
};
```
