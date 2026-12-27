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
