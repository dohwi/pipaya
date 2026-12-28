'use strict';

// Never accept a green PR merge ref, fork run, different workflow or an older
// successful attempt when the current one is queued, cancelled or red.
module.exports = async function requireCI({ github, context, attempts = 1, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
	const { repo, sha, ref } = context;
	const branch = ref.slice('refs/heads/'.length);
	if (!['refs/heads/dev', 'refs/heads/main'].includes(ref)) throw Error('Untrusted release ref');
	const { actions, git } = github.rest;
	for (let i = 0; i < attempts; i++) {
		const { data: tip } = await git.getRef({ ...repo, ref: `heads/${branch}` });
		if (tip.object.sha !== sha) throw Error(`${branch} advanced; select a new candidate`);
		const { data } = await actions.listWorkflowRuns({ ...repo, workflow_id: 'ci.yml', branch, head_sha: sha, per_page: 100 });
		const run = data.workflow_runs.find(r => r.head_sha === sha && r.head_branch === branch &&
			r.head_repository?.full_name === `${repo.owner}/${repo.repo}` && r.path === '.github/workflows/ci.yml' &&
			(r.event === 'push' || r.event === 'workflow_dispatch'));
		if (run?.status === 'completed') {
			if (run.conclusion !== 'success') throw Error(`CI ${run.id} did not pass: ${run.conclusion}`);
			const { data: result } = await actions.listJobsForWorkflowRun({ ...repo, run_id: run.id, filter: 'latest', per_page: 100 });
			const gate = result.jobs.filter(j => j.name === 'ci-gate');
			if (gate.length !== 1 || gate[0].head_sha !== sha || gate[0].conclusion !== 'success') throw Error('Missing successful ci-gate');
			return;
		}
		if (i + 1 < attempts) await sleep(15_000);
	}
	throw Error(`Missing or unfinished CI for ${sha}. Run CI on ${branch} before releasing.`);
};
