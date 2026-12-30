'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');

function check(ok, message) {
	if (!ok) throw new Error(message);
}

function digest(data) {
	return 'sha256:' + createHash('sha256').update(data).digest('hex');
}

function parseVersion(version, canary) {
	const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-canary\.([1-9]\d*))?$/.exec(version);
	check(match && Boolean(match[4]) === canary, `Invalid channel version: ${version}`);
	return { base: match.slice(1, 4).map(BigInt), run: Number(match[4]) };
}

function compareBase(next, prev) {
	for (let i = 0; i < 3; i++) {
		if (next[i] !== prev[i]) return next[i] > prev[i] ? 1 : -1;
	}
	return 0;
}

function field(body, name, optional = false) {
	const lines = body.split(/\r?\n/).filter(line => line.startsWith(name + ':'));
	if (optional && !lines.length) return;
	check(lines.length === 1, `Missing or ambiguous ${name}`);
	return lines[0].slice(name.length + 1).trim();
}

// Older rolling releases didn't include Run. Android's versionCode depends on
// this number even for stable, independently of the three-part app version.
async function previousRun(github, repo, release, previous) {
	const run = field(release.body, 'Run', true);
	if (run !== undefined) {
		check(/^[1-9]\d*$/.test(run), 'Invalid public run');
		return Number(run);
	}
	if (release.prerelease) return previous.run;
	const id = /\/actions\/runs\/([1-9]\d*)\)$/.exec(field(release.body, 'Build'))?.[1];
	check(id, 'Missing previous build run');
	const { data } = await github.rest.actions.getWorkflowRun({ ...repo, run_id: Number(id) });
	check(data.head_sha === field(release.body, 'Commit'), 'Previous build SHA mismatch');
	return data.run_number;
}

function metadata({ canary, sha, version, run, runNumber, product }) {
	const body = [
		`Rolling ${canary ? 'canary' : 'stable'} build. Previous assets are replaced.`,
		'',
		`Commit: ${sha}`,
		`Version: ${version}`,
		`Build: [GitHub Actions](${run})`,
		`Run: ${runNumber}`,
		'',
		'- Windows x64: `pipaya-windows-x64-setup.exe` (unsigned installer; SmartScreen may warn).',
		'- macOS Apple Silicon: `pipaya-macos-arm64.dmg` (ad-hoc signed, not notarized; Gatekeeper may block the first launch).',
		'- Android ARM64: `pipaya-android-arm64.apk` (release APK signed with the persistent project key).',
		'- macOS: copy the app to Applications, then use System Settings → Privacy & Security → Open Anyway if blocked (only for a trusted download).',
		'- Verify downloads using `SHA256SUMS.txt`.',
		'',
		'Windows and macOS apps bundle a local server ("This PC") that starts with the app, so no server install is needed. Android connects to a server: enter its URL and authentication token.',
		'Windows and macOS apps update themselves (Settings → General → App updates); Android detects new builds and opens the APK download. Unsigned installs update by reinstalling.'
	].map(line => line.replace(/`pipaya-/g, '`' + product + '-')).join('\n');
	return { name: `${canary ? 'Canary' : 'Stable'} client build (v${version})`, body, prerelease: canary, draft: false };
}

// Source servers learn the CI build number behind a commit from these additive
// lightweight refs. A missing tag is created; an existing one is only verified
// and never moved. Failures warn: the public release is already committed, so a
// tag problem must not trigger a rollback.
async function tagBuilds({ git, repo, core, tags }) {
	const failures = [];
	for (const [version, sha] of new Map(tags)) {
		const ref = `refs/tags/server-build/${version}`;
		try {
			let existing;
			try {
				existing = (await git.getRef({ ...repo, ref: ref.slice(5) })).data.object;
			} catch (error) {
				if ((error.status ?? error.response?.status) !== 404) throw error;
			}
			if (existing) {
				check(existing.type === 'commit', `${ref} is not a lightweight commit tag`);
				check(existing.sha === sha, `${ref} points at ${existing.sha}, not ${sha}`);
			}
			else await git.createRef({ ...repo, ref, sha });
		} catch (error) {
			failures.push(`${ref} (${error.message})`);
		}
	}
	if (failures.length) core.warning(`Could not verify build tags: ${failures.join('; ')}`);
}

function verifyFile(asset, expected) {
	check(asset && asset.state === 'uploaded' && asset.size === expected.size && asset.digest === expected.digest,
		`Asset mismatch: ${expected.name}`);
}

// Verify the old public set too: never roll back to an already mixed release.
function verifyManifest(files, version, baseUrl, names) {
	const [windows, , dmg, mac, , apk] = names;
	const manifest = JSON.parse(files.get('latest.json').data);
	check(manifest.version === version, 'Manifest version mismatch');
	for (const [platform, name] of [['windows-x86_64', windows], ['darwin-aarch64', mac]]) {
		const entry = manifest.platforms[platform];
		const sig = files.get(name + '.sig').data.toString().trim();
		check(sig && entry?.signature === sig && entry.url === `${baseUrl}/${name}`, `Invalid manifest: ${platform}`);
	}
	const sums = [windows, dmg, apk].map(name => `${files.get(name).digest.slice(7)}  ${name}\n`).join('');
	check(files.get('SHA256SUMS.txt').data.toString() === sums, 'Installer checksums mismatch');
}

module.exports = async function publish({ github, context, core, tag, version, read = readFileSync }) {
	const { repo, sha, runNumber } = context;
	const { repos, git } = github.rest;
	const canary = tag === 'canary';
	const branch = canary ? 'dev' : 'main';
	check((canary || tag === 'latest') && context.ref === `refs/heads/${branch}`, 'Unexpected release channel or branch');
	const product = canary ? 'pipaya-canary' : 'pipaya';
	const url = `${context.serverUrl}/${repo.owner}/${repo.repo}`;
	const baseUrl = `${url}/releases/download/${tag}`;
	const ref = `tags/${tag}`;
	const names = ['windows-x64-setup.exe', 'windows-x64-setup.exe.sig', 'macos-arm64.dmg',
		'macos-arm64.app.tar.gz', 'macos-arm64.app.tar.gz.sig', 'android-arm64.apk'].map(s => `${product}-${s}`);
	names.push('SHA256SUMS.txt', 'latest.json'); // switch the feed last
	version = version.replace(/^v/, '');
	const next = parseVersion(version, canary);
	check(Number.isSafeInteger(runNumber) && runNumber > 0 && (!canary || next.run === runNumber), 'Unexpected candidate run');
	const files = new Map(names.map(name => {
		const data = read(`release-assets/${name}`);
		check(data.length, `Empty payload: ${name}`);
		return [name, { name, data, size: data.length, digest: digest(data) }];
	}));
	verifyManifest(files, version, baseUrl, names);
	const target = metadata({ canary, product, sha, version, runNumber, run: `${url}/actions/runs/${context.runId}` });
	const release = async tag => (await repos.getReleaseByTag({ ...repo, tag })).data;
	const getSha = async ref => {
		const { data } = await git.getRef({ ...repo, ref });
		check(data.object.type === 'commit', `Not a lightweight ref: ${ref}`);
		return data.object.sha;
	};
	async function checkTip() {
		if (canary) {
			const stable = await release('latest');
			check(!stable.draft && !stable.prerelease && compareBase(next.base, parseVersion(field(stable.body, 'Version'), false).base) >= 0,
				'Canary base behind stable');
		}
		check(await getSha(`heads/${branch}`) === sha, `Branch ${branch} advanced`);
	}

	// Neither a missing tag nor a partial release is a safe bootstrap signal.
	const old = await release(tag);
	const oldSha = await getSha(ref);
	const oldVersion = field(old.body, 'Version');
	const previous = parseVersion(oldVersion, canary);
	check(!old.draft && old.prerelease === canary && old.tag_name === tag && field(old.body, 'Commit') === oldSha,
		'Public tag and release disagree');
	const oldRun = await previousRun(github, repo, old, previous);
	check(Number.isSafeInteger(oldRun) && oldRun > 0 && (!canary || previous.run === oldRun), 'Invalid public run');
	check(compareBase(next.base, previous.base) >= 0 && runNumber >= oldRun, 'Version or run regression');
	if (oldVersion === version) check(sha === oldSha, 'Same version with different SHA');
	else check(runNumber > oldRun, 'Run must increase');
	// Only canary builds carry a CI build number; stable versions are not builds.
	const buildTags = async () => {
		if (canary) await tagBuilds({ git, repo, core, tags: [[oldVersion, oldSha], [version, sha]] });
	};
	async function checkDownloads(assets, version) {
		const files = new Map(assets);
		for (const name of names) {
			if (!name.endsWith('.sig') && name !== 'SHA256SUMS.txt' && name !== 'latest.json') continue;
			const asset = files.get(name);
			const { data } = await repos.getReleaseAsset({ ...repo, asset_id: asset.id, headers: { accept: 'application/octet-stream' } });
			const bytes = Buffer.from(data);
			check(digest(bytes) === asset.digest, `Download mismatch: ${name}`);
			files.set(name, { ...asset, data: bytes });
		}
		verifyManifest(files, version, baseUrl, names);
	}
	const original = new Map(old.assets.map(asset => [asset.name, asset]));
	check(old.assets.length === names.length, 'Unexpected assets; inspect interrupted release before retrying');
	for (const name of names) {
		const asset = original.get(name);
		check(asset && asset.size > 0 && /^sha256:[a-f0-9]{64}$/.test(asset.digest) &&
			asset.state === 'uploaded' && asset.browser_download_url === `${baseUrl}/${name}`, `Invalid public asset: ${name}`);
	}
	await checkDownloads(original, oldVersion);
	if (oldVersion === version) {
		for (const file of files.values()) verifyFile(original.get(file.name), file);
		await checkTip();
		await buildTags();
		core.notice(`Already published ${tag} ${version} at ${sha}`);
		return;
	}
	if (sha !== oldSha) {
		const { data } = await repos.compareCommitsWithBasehead({ ...repo, basehead: `${oldSha}...${sha}`, per_page: 1 });
		check(data.status === 'ahead', 'Candidate is not a descendant of the public tag');
	}

	const release_id = old.id;
	const prefix = `rolling-${randomUUID()}-`;
	const staged = new Map();
	let movingTag = false;
	let editingRelease = false;
	const rename = (asset, name) => repos.updateReleaseAsset({ ...repo, asset_id: asset.id, name });
	const setMetadata = ({ name, body, draft, prerelease }) => repos.updateRelease({
		...repo, release_id, name, body, draft, prerelease, make_latest: canary ? 'false' : 'true',
	});
	function matches(actual, expected) {
		return actual.id === release_id && actual.tag_name === tag && actual.name === expected.name &&
			actual.body === expected.body && actual.draft === expected.draft && actual.prerelease === expected.prerelease;
	}
	async function verify(expected, expectedSha, assets) {
		const current = await release(tag);
		check(matches(current, expected) && await getSha(ref) === expectedSha, 'Release metadata or tag mismatch');
		for (const [name, asset] of assets) {
			const actual = current.assets.find(a => a.name === name);
			verifyFile(actual, asset);
			check(actual.id === asset.id && actual.browser_download_url === `${baseUrl}/${name}`, `Public URL or ID mismatch: ${name}`);
		}
		return current.assets;
	}
	async function cleanup(assets) {
		for (const asset of assets) await repos.deleteReleaseAsset({ ...repo, asset_id: asset.id });
	}

	// A failed request can have succeeded remotely. Re-read by ID rather than
	// assuming which side of a rename/ref/metadata write failed.
	async function rollback() {
		const current = await release(tag);
		check(matches(current, old) || (editingRelease && matches(current, target)), 'Concurrent release edit');
		const currentSha = await getSha(ref);
		check(currentSha === oldSha || (movingTag && currentSha === sha), 'Concurrent tag edit');
		const failures = [];
		async function attempt(fn) {
			try { await fn(); } catch (e) { failures.push(e.message); }
		}
		for (const name of names) {
			const replacement = staged.get(name);
			const prior = current.assets.find(a => a.id === original.get(name).id);
			if (replacement && current.assets.some(a => a.id === replacement.id && a.name === name)) {
				await attempt(() => rename(replacement, prefix + 'new-' + name));
			}
			if (prior?.name === prefix + 'old-' + name) await attempt(() => rename(prior, name));
		}
		if (currentSha !== oldSha) await attempt(async () => {
			check(await getSha(ref) === sha, 'Tag changed during recovery');
			await git.updateRef({ ...repo, ref, sha: oldSha, force: true });
		});
		if (!matches(current, old)) await attempt(async () => {
			check(matches(await release(tag), target), 'Metadata changed during recovery');
			await setMetadata(old);
		});
		await attempt(() => verify(old, oldSha, original));
		await attempt(() => checkDownloads(original, oldVersion));
		check(!failures.length, failures.join('; '));
		await cleanup(current.assets.filter(a => a.name.startsWith(prefix + 'new-') || staged.get(a.name)?.id === a.id));
	}

	await checkTip();
	try {
		for (const [name, file] of files) {
			const { data } = await repos.uploadReleaseAsset({ ...repo, release_id, name: prefix + 'new-' + name,
				data: file.data, headers: { 'content-type': 'application/octet-stream' } });
			verifyFile(data, file);
			staged.set(name, data);
		}
		const assets = await verify(old, oldSha, original);
		check(assets.length === names.length * 2, 'Unexpected staged asset count');
		for (const [name, asset] of staged) {
			verifyFile(assets.find(a => a.id === asset.id && a.name === prefix + 'new-' + name), files.get(name));
		}
		await checkTip();
		for (const name of names) {
			await rename(original.get(name), prefix + 'old-' + name);
			await rename(staged.get(name), name);
		}
		check(matches(await release(tag), old) && await getSha(ref) === oldSha, 'Concurrent tag or release edit');
		if (sha !== oldSha) {
			movingTag = true;
			await git.updateRef({ ...repo, ref, sha, force: false });
		}
		editingRelease = true;
		await setMetadata(target);
		const published = await verify(target, sha, staged);
		check(published.length === names.length * 2, 'Unexpected published asset count');
		for (const [name, asset] of original) {
			verifyFile(published.find(a => a.id === asset.id && a.name === prefix + 'old-' + name), asset);
		}
		await checkDownloads(staged, version);
	} catch (error) {
		try { await rollback(); } catch (recovery) {
			throw new Error(`ROLLBACK FAILED (${prefix}); stop and inspect ${tag}: ${recovery.message}; original: ${error.message}`);
		}
		throw new Error(`Previous ${tag} release restored: ${error.message}`);
	}
	// Commit point. Never roll back to a partially deleted backup set.
	await buildTags();
	try { await cleanup(original.values()); } catch (error) {
		throw new Error(`Published ${tag}, backup cleanup failed (${prefix}); inspect before retry: ${error.message}`);
	}
	core.notice(`Published ${url}/releases/tag/${tag}`);
};
