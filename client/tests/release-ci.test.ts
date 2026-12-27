import { expect, test } from "bun:test";
import requireCI from "../../.github/scripts/release-ci.cjs";

const sha = "1".repeat(40);
const context = { repo: { owner: "org", repo: "app" }, sha, ref: "refs/heads/dev" };
const ok = { id: 7, head_sha: sha, head_branch: "dev", head_repository: { full_name: "org/app" }, event: "push",
	path: ".github/workflows/ci.yml", status: "completed", conclusion: "success" };
const gate = { name: "ci-gate", head_sha: sha, conclusion: "success" };
function check(runs: typeof ok[], jobs = [gate], tip = sha, attempts = 1) {
	const github = { rest: {
		git: { getRef: async () => ({ data: { object: { sha: tip } } }) },
		actions: {
			listWorkflowRuns: async () => ({ data: { workflow_runs: runs } }),
			listJobsForWorkflowRun: async () => ({ data: { jobs } }),
		},
	} };
	return requireCI({ github, context, attempts, sleep: async () => { runs.shift(); } });
}
test("release only after the exact tip and its own latest CI and gate succeeded", async () => {
	await check([ok]);
	await check([{ ...ok, event: "workflow_dispatch" }]);
	await check([{ ...ok, status: "queued" }, ok], [gate], sha, 2);
	await expect(check([ok], [gate], "moved")).rejects.toThrow("advanced");
	await expect(check([])).rejects.toThrow("Missing");
	for (const edit of [{ head_sha: "other" }, { head_branch: "main" }, { head_repository: { full_name: "fork/app" } },
		{ path: "other" }, { event: "pull_request" }]) await expect(check([{ ...ok, ...edit }])).rejects.toThrow("Missing");
	for (const edit of [{ status: "queued" }, { conclusion: "cancelled" }, { conclusion: "failure" }]) {
		await expect(check([{ ...ok, ...edit }, ok])).rejects.toThrow();
	}
	for (const jobs of [[], [gate, gate], [{ ...gate, head_sha: "other" }], [{ ...gate, conclusion: "skipped" }]]) {
		await expect(check([ok], jobs)).rejects.toThrow("ci-gate");
	}
});
