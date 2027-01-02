import { expect, test } from "bun:test";
import { resolve } from "node:path";

// Run the same inline script as GitHub Actions with a read-only mock. The promotion
// check must not need to check out or execute any code from a pull request.
const ci = Bun.YAML.parse(await Bun.file(resolve(import.meta.dir, "../../.github/workflows/ci.yml")).text()) as {
	jobs: Record<string, { name: string; if: string; steps: { name: string; with?: { script: string } }[] }>;
};
const promotion = ci.jobs.promotion!;
const script = promotion.steps.find(s => s.name.startsWith("Promote only"))!.with!.script;
const evaluate = new Function("github", "context", `return (async () => {${script}})()`);
function check({ ref = "dev", dev = "dev", main = "base", parent = "base", second = "dev", tree = "tested", age = 25, tag = "dev", owner = "org/app", body = "Commit: dev" } = {}) {
	const github = { rest: {
		git: {
			getRef: async ({ ref }: { ref: string }) => ({ data: { object: { sha: ({ "heads/dev": dev, "heads/main": main, "tags/canary": tag } as Record<string, string>)[ref] } } }),
			getCommit: async ({ commit_sha }: { commit_sha: string }) => ({ data: commit_sha === "dev"
				? { tree: { sha: "tested" } } : { tree: { sha: tree }, parents: [{ sha: parent }, { sha: second }] } }),
		},
		repos: { getReleaseByTag: async () => ({ data: { updated_at: new Date(Date.now() - age * 3600_000).toISOString(), prerelease: true, draft: false, body } }) },
	} };
	return evaluate(github, { sha: "merge", repo: {}, payload: {
		repository: { full_name: "org/app" }, pull_request: { base: { sha: "base" }, head: { ref, sha: "dev", repo: { full_name: owner } } },
	} });
}

test("promotion uses the aged same-repository release and its exact proposed contents", async () => {
	await check();
	await check({ ref: "chore/release", age: 0 });
	for (const fields of [{ age: 23 }, { owner: "fork/app" }, { tag: "wrong" }, { body: "Commit: other" }]) {
		await expect(check(fields)).rejects.toThrow("Canary candidate");
	}
	for (const fields of [{ dev: "newer" }, { main: "newer" }, { parent: "old" }, { second: "other" }, { tree: "merged-different" }, { tree: "" }]) {
		await expect(check(fields)).rejects.toThrow("Canary tree");
	}
});

test("release runs and pull requests cannot produce the same promotion check name", () => {
	expect(promotion.if).toBe("github.event_name == 'pull_request' && github.base_ref == 'main'");
	expect(promotion.name).toBe("${{ " + promotion.if + " && 'promotion-gate' || 'not-a-promotion' }}");
});

const candidate = "rc/v1.0.0-canary.565-run.53323150077";
function checkRC(overrides: Record<string, unknown> = {}) {
	const old = new Date(Date.now() - 25 * 3600_000).toISOString();
	const refs: Record<string, string> = { "heads/main": "main", "heads/dev": "next", "tags/canary": "next",
		[`heads/${candidate}`]: "rc", "tags/rc/v1.0.0-canary.565": "rc", "tags/server-build/0.12.8-canary.565": "rc" };
	const run = { id: 53323150077, run_number: 565, head_sha: "rc", head_repository: { full_name: "org/app" },
		head_branch: "dev", event: "workflow_dispatch", path: ".github/workflows/client-release.yml", status: "completed", conclusion: "success", updated_at: old };
	const job = { name: "publish", head_sha: "rc", conclusion: "success", completed_at: old };
	const github = { rest: {
		git: {
			getRef: async ({ ref }: { ref: string }) => ({ data: { object: { sha: overrides[ref] ?? refs[ref] } } }),
			getCommit: async ({ commit_sha }: { commit_sha: string }) => ({ data: commit_sha === "rc" ? { tree: { sha: "tree" } } :
				{ tree: { sha: overrides.tree ?? "tree" }, parents: [{ sha: "main" }, { sha: "rc" }] } }),
		},
		actions: {
			getWorkflowRun: async () => ({ data: Object.assign({}, run, overrides.run) }),
			listJobsForWorkflowRun: async () => ({ data: { jobs: overrides.jobs ?? [Object.assign({}, job, overrides.job)] } }),
		},
		repos: {
			getContent: async () => ({ data: { content: Buffer.from('{"version":"0.12.8"}').toString("base64") } }),
			compareCommitsWithBasehead: async ({ basehead }: { basehead: string }) => {
				expect(basehead).toBe("rc...next");
				return { data: { status: overrides.history ?? "ahead" } };
			},
		},
	} };
	return evaluate(github, { sha: "merge", repo: {}, payload: { repository: { full_name: "org/app" },
		pull_request: { base: { sha: "main" }, head: { ref: overrides.ref ?? candidate, sha: "rc", repo: { full_name: overrides.owner ?? "org/app" } } } } });
}

test("a pinned Canary survives newer releases but not an invalid run, pin or merge", async () => {
	await checkRC();
	for (const fields of [
		{ ref: "rc/bad" }, { owner: "fork/app" }, { history: "diverged" }, { tree: "changed" }, { "heads/main": "other" },
		{ [`heads/${candidate}`]: "other" }, { "tags/rc/v1.0.0-canary.565": "other" }, { "tags/server-build/0.12.8-canary.565": "other" },
		{ jobs: [] }, { job: { conclusion: "skipped" } }, { job: { completed_at: new Date().toISOString() } }, { job: { head_sha: "other" } },
		...[{ id: 12 }, { run_number: 566 }, { head_sha: "other" }, { head_repository: { full_name: "fork/app" } },
			{ head_branch: "main" }, { event: "pull_request" }, { path: "wrong" }, { status: "queued" }, { conclusion: "failure" },
			{ updated_at: "invalid" }, { updated_at: new Date().toISOString() }].map(run => ({ run })),
	]) await expect(checkRC(fields)).rejects.toThrow();
});
