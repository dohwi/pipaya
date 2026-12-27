import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAgent } from "../src/acp/agent.ts";
import type { AcpProbeHealth } from "../src/acp/catalog.ts";
import { LOGIN_MARK } from "../src/acp/login.ts";
import { AcpProfiles } from "../src/acp/profiles.ts";

const root = mkdtempSync(join(tmpdir(), "pipaya-acp-health-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

/** A data folder whose `bin` holds a fake `claude-agent-acp` running `script` (sh). */
function setup(script: string) {
	const dir = join(root, String(n++));
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const path = join(bin, "claude-agent-acp");
	writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	const db = new Database(":memory:", { strict: true });
	db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (provider TEXT, model TEXT);");
	const profiles = new AcpProfiles(db, dir, [bin]);
	const [p] = profiles.set([{ id: "acc", label: "Acc", agent: "claude", enabled: true }]);
	mkdirSync(profiles.configDir(p!), { recursive: true });
	let health = 0;
	profiles.listenHealth(() => health++);
	const rewrite = (next: string) => { writeFileSync(path, `#!/bin/sh\n${next}\n`); chmodSync(path, 0o755); };
	return { dir, bin, path, profiles, rewrite, healthCalls: () => health, setup: () => profiles.view(profiles.get("acc")!).setup };
}

/** A tiny ACP agent in sh: answers initialize, then session/new with `newReply` (a JSON-RPC result or error object). */
const acpScript = (newReply: string) => `
case "$*" in *"auth status"*) exit 0;; esac
while IFS= read -r line; do
	id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
	case "$line" in
		*'"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{}}}\\n' "$id";;
		*'"session/new"'*) printf '{"jsonrpc":"2.0","id":%s,${newReply}}\\n' "$id";;
		*'"session/prompt"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\\n' "$id";;
		*'"session/close"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\\n' "$id";;
	esac
done`;
const OK_NEW = `"result":{"sessionId":"s1","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"a","options":[{"value":"a","name":"A"}]}]}`;
const AUTH_NEW = `"error":{"code":-32000,"message":"Authentication required"}`;

async function waitFor(fn: () => boolean, ms = 5000) {
	for (let t = 0; t < ms && !fn(); t += 20) await Bun.sleep(20);
	expect(fn()).toBe(true);
}

test("background checks skip disabled and unrelated profiles; disabling discards pending model reads", async () => {
	const { profiles } = setup(acpScript(OK_NEW));
	const p = profiles.get("acc")!;
	try {
		await profiles.refreshStatus("other");
		expect(profiles.view(p).setup.loggedIn).toBeNull();
		await profiles.refreshStatus("acc");
		expect(profiles.view(p).setup.loggedIn).toBe(true);
		expect(profiles.refreshModels(p.id)).toBe(true);
		profiles.set([{ ...p, enabled: false }]);
		await profiles.refreshStatus();
		expect(profiles.catalogs.probing(p.id)).toBe(false);
		expect(profiles.catalogs.get(p.id)).toBeUndefined();
		expect(profiles.view(p).setup.loggedIn).toBeNull();
		expect(profiles.quotaCommand(p.id)).toHaveProperty("error");
		profiles.set([p]);
		await profiles.refreshStatus();
		expect(profiles.view(p).setup.loggedIn).toBe(true);
	} finally { await profiles.close(); }
});

test("a profile lookup error after a queued turn is granted releases its slot", async () => {
	const { profiles } = setup("exit 0");
	profiles.set([{ ...profiles.get("acc")!, maxConcurrent: 1 }]);
	const release = await profiles.acquireTurn("acc");
	const waiting = profiles.acquireTurn("acc");
	release(); // granted synchronously; the waiter checks the profile on the next microtask
	const lookup = spyOn(profiles, "get").mockImplementationOnce(() => { throw new Error("lookup failed"); });
	try {
		await expect(waiting).rejects.toThrow("lookup failed");
		const next = await profiles.acquireTurn("acc", AbortSignal.timeout(1000));
		next();
	} finally {
		lookup.mockRestore();
		await profiles.close();
	}
});

describe("agent CLI health", () => {
	test("a session's report marks the profile broken, a working start clears it", () => {
		const s = setup("exit 0");
		expect(s.setup().fault).toBeUndefined();
		s.profiles.report("acc", { kind: "fault", message: "agent process exited (code 1): boom" });
		expect(s.setup().fault?.message).toBe("agent process exited (code 1): boom");
		expect(typeof s.setup().fault?.at).toBe("number");
		expect(s.healthCalls()).toBe(1);
		// the same fault again is not news
		s.profiles.report("acc", { kind: "fault", message: "agent process exited (code 1): boom" });
		expect(s.healthCalls()).toBe(1);
		s.profiles.report("acc", { kind: "ok" });
		expect(s.setup().fault).toBeUndefined();
		expect(s.healthCalls()).toBe(2);
		// nothing to clear: no event
		s.profiles.report("acc", { kind: "ok" });
		expect(s.healthCalls()).toBe(2);
	});

	test("an empty or huge message is kept readable; unknown profiles are ignored", () => {
		const s = setup("exit 0");
		s.profiles.report("acc", { kind: "fault", message: "   " });
		expect(s.setup().fault?.message).toBe("the agent CLI stopped unexpectedly");
		s.profiles.report("acc", { kind: "fault", message: "x".repeat(5000) });
		expect(s.setup().fault?.message.length).toBe(600);
		expect(() => s.profiles.report("nope", { kind: "fault", message: "boom" })).not.toThrow();
	});

	test("a CLI saying it is not logged in shows as login needed, not as a fault", () => {
		const s = setup("exit 0");
		s.profiles.report("acc", { kind: "fault", message: "boom" });
		s.profiles.report("acc", { kind: "auth" });
		expect(s.setup().fault).toBeUndefined();
		expect(s.setup().loggedIn).toBe(false);
		expect(s.profiles.canLaunch("acp-claude", "acc")).toBe(false);
	});

	test("Antigravity: an old login marker cannot undo an auth refusal when the status cache ages", async () => {
		const { profiles } = setup("exit 0");
		const [p] = profiles.set([{ id: "agy1", label: "Agy", agent: "agy", enabled: true }]);
		const dir = profiles.configDir(p!);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, LOGIN_MARK), "old");
		const status = () => profiles.view(p!).setup.loggedIn;
		await profiles.refreshStatus();
		expect(status()).toBe(true);
		const old = spyOn(Date, "now").mockReturnValue(Date.now() - 120_000);
		try { profiles.report("agy1", { kind: "auth" }); } finally { old.mockRestore(); }
		await profiles.refreshStatus();
		expect(status()).toBe(false);
		profiles.report("agy1", { kind: "ok" });
		expect(status()).toBe(true);
		profiles.report("agy1", { kind: "auth" });
		profiles.forgetStatus("agy1");
		await profiles.refreshStatus();
		expect(status()).toBe(true);
		await profiles.close();
	});

	test("a missing CLI hides the fault (the install state says it), a reinstall forgets it", () => {
		const s = setup("exit 0");
		s.profiles.report("acc", { kind: "fault", message: "boom" });
		rmSync(s.path);
		expect(s.setup().installed).toBe(false);
		expect(s.setup().fault).toBeUndefined();
		s.rewrite("exit 0");
		expect(s.setup().fault?.message).toBe("boom");
		s.profiles.clearAgentFaults("claude");
		expect(s.setup().fault).toBeUndefined();
		s.profiles.clearAgentFaults("codex");
	});

	test("moving a profile to another folder or deleting it forgets its fault", () => {
		const s = setup("exit 0");
		s.profiles.report("acc", { kind: "fault", message: "boom" });
		s.profiles.set([{ id: "acc", label: "Acc", agent: "claude", enabled: true }]);
		expect(s.setup().fault?.message).toBe("boom");
		s.profiles.set([{ id: "acc", label: "Acc", agent: "claude", enabled: true, configDir: join(s.dir, "elsewhere") }]);
		expect(s.setup().fault).toBeUndefined();
		s.profiles.report("acc", { kind: "fault", message: "boom" });
		s.profiles.set([]);
		s.profiles.set([{ id: "acc", label: "Acc", agent: "claude", enabled: true, configDir: join(s.dir, "elsewhere") }]);
		expect(s.setup().fault).toBeUndefined();
	});

	test("a login check killed by a signal is not known and flags the CLI; a working check clears it", async () => {
		const s = setup("kill -9 $$");
		await s.profiles.refreshStatus();
		expect(s.setup().loggedIn).toBeNull();
		expect(s.setup().fault?.message).toContain("login check failed to run");
		s.rewrite("exit 1");
		s.profiles.forgetStatus("acc");
		expect(s.setup().fault).toBeUndefined();
		await s.profiles.refreshStatus();
		expect(s.setup().loggedIn).toBe(false);
		expect(s.setup().fault).toBeUndefined();
	});

	test("a login check that cannot be executed (126/127) flags the CLI; a plain non-zero exit only means logged out", async () => {
		const s = setup("exit 127");
		await s.profiles.refreshStatus();
		expect(s.setup().loggedIn).toBeNull();
		expect(s.setup().fault?.message).toContain("exit code 127");
		// a run fault outlives a new status check (only a working start clears it)
		s.profiles.report("acc", { kind: "fault", message: "agent process exited (code 1)" });
		s.rewrite("exit 1");
		s.profiles.forgetStatus("acc");
		await s.profiles.refreshStatus();
		expect(s.setup().loggedIn).toBe(false);
		expect(s.setup().fault?.message).toBe("agent process exited (code 1)");
	});

	test("recheck: a model read reports a crashing CLI, then clears once the CLI works", async () => {
		const s = setup(`case "$*" in *"auth status"*) exit 0;; esac\necho "segfault in adapter" >&2; exit 3`);
		await s.profiles.recheck("acc");
		await waitFor(() => !!s.setup().fault);
		expect(s.setup().fault?.message).toContain("agent process exited (code 3)");
		expect(s.setup().fault?.message).toContain("segfault in adapter");
		s.rewrite(acpScript(OK_NEW));
		let done = false;
		await s.profiles.recheck("acc", () => { done = true; });
		await waitFor(() => done);
		expect(s.setup().fault).toBeUndefined();
		expect(s.setup().loggedIn).toBe(true);
	});

	test("recheck: a CLI that answers 'Authentication required' is login needed", async () => {
		const s = setup(acpScript(AUTH_NEW));
		let done = false;
		await s.profiles.recheck("acc", () => { done = true; });
		await waitFor(() => done);
		expect(s.setup().fault).toBeUndefined();
		expect(s.setup().loggedIn).toBe(false);
	});

	test("recheck of an unknown profile is refused", async () => {
		const s = setup("exit 0");
		await expect(s.profiles.recheck("nope")).rejects.toThrow("does not exist");
	});
});

describe("ACP session health reports", () => {
	const agent = (command: string, args: string[], onHealth: (h: AcpProbeHealth) => void) => new AcpAgent({
		sessionId: "x", cwd: root, kind: "claude", launch: { command, args, env: { PATH: process.env.PATH ?? "" } },
		model: { id: "acc", provider: "acp-claude", api: "acp" } as never, messages: [], mcpServers: [],
		askPermission: async () => null, onHealth,
	});

	test("a binary that cannot be spawned reports a fault and the turn ends in an error", async () => {
		const seen: AcpProbeHealth[] = [];
		const a = agent(join(root, "missing-binary"), [], (h) => seen.push(h));
		await a.prompt("hi");
		expect(seen).toHaveLength(1);
		expect(seen[0]!.kind).toBe("fault");
		expect((seen[0] as { message: string }).message).toContain("could not start");
		expect(a.state.errorMessage).toContain("could not start");
		await a.dispose();
	});

	test("a CLI exiting during start reports a fault", async () => {
		const seen: AcpProbeHealth[] = [];
		const a = agent("sh", ["-c", "echo nope >&2; exit 2"], (h) => seen.push(h));
		await a.prompt("hi");
		expect(seen.map((h) => h.kind)).toEqual(["fault"]);
		expect((seen[0] as { message: string }).message).toContain("code 2");
		await a.dispose();
	});

	test("an auth refusal reports auth, a working start reports ok", async () => {
		const dir = join(root, "sess");
		mkdirSync(dir, { recursive: true });
		const auth = join(dir, "auth.sh"), ok = join(dir, "ok.sh");
		writeFileSync(auth, acpScript(AUTH_NEW), { mode: 0o755 });
		writeFileSync(ok, acpScript(OK_NEW), { mode: 0o755 });
		const seen: AcpProbeHealth[] = [];
		const a = agent("sh", [auth], (h) => seen.push(h));
		await a.prompt("hi");
		expect(seen.map((h) => h.kind)).toEqual(["auth"]);
		await a.dispose();
		const seen2: AcpProbeHealth[] = [];
		const b = agent("sh", [ok], (h) => seen2.push(h));
		await b.prompt("hi");
		expect(b.state.errorMessage).toBeUndefined();
		// closing the session afterwards is not a fault
		await b.dispose();
		expect(seen2.map((h) => h.kind)).toEqual(["ok"]);
	});

	test("a CLI dying mid-turn reports a fault after its working start", async () => {
		const dir = join(root, "midturn");
		mkdirSync(dir, { recursive: true });
		const script = join(dir, "die.sh");
		writeFileSync(script, acpScript(OK_NEW).replace(`*'"session/prompt"'*) printf`, `*'"session/prompt"'*) echo "adapter crashed" >&2; exit 9; printf`), { mode: 0o755 });
		const seen: AcpProbeHealth[] = [];
		const a = agent("sh", [script], (h) => seen.push(h));
		await a.prompt("hi");
		expect(seen.map((h) => h.kind)).toEqual(["ok", "fault"]);
		expect((seen[1] as { message: string }).message).toContain("code 9");
		expect(a.state.errorMessage).toContain("adapter crashed");
		await a.dispose();
	});

	test("a throwing listener does not break the turn", async () => {
		const a = agent(join(root, "missing-binary"), [], () => { throw new Error("listener"); });
		await a.prompt("hi");
		expect(a.state.errorMessage).toContain("could not start");
		await a.dispose();
	});
});
