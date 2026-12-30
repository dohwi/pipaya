import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import publish from '../../.github/scripts/rolling-release.cjs';

const oldSha = '1'.repeat(40);
const newSha = '2'.repeat(40);
const url = 'https://example.test/org/app';
const checksum = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function build(tag: string, version: string) {
	const prefix = tag === 'latest' ? 'pipaya-' : 'pipaya-canary-';
	const [win, dmg, mac, apk] = ['windows-x64-setup.exe', 'macos-arm64.dmg', 'macos-arm64.app.tar.gz', 'android-arm64.apk'].map(s => prefix + s);
	const files = new Map([win, win + '.sig', dmg, mac, mac + '.sig', apk].map(name => [name, Buffer.from(version + ':' + name)]));
	const entry = (name: string) => ({ url: `${url}/releases/download/${tag}/${name}`, signature: String(files.get(name + '.sig')) });
	files.set('SHA256SUMS.txt', Buffer.from([win, dmg, apk].map(name => `${checksum(files.get(name)!)}  ${name}\n`).join('')));
	files.set('latest.json', Buffer.from(JSON.stringify({ version, platforms: { 'windows-x86_64': entry(win), 'darwin-aarch64': entry(mac) } })));
	return files;
}

// In-memory Octokit. Reads always return snapshots, never live mutable objects.
function fake(tag = 'latest', version = tag === 'latest' ? '0.13.0' : '0.12.8-canary.484', runNumber = 484) {
	const canary = tag === 'canary';
	const context = { repo: { owner: 'org', repo: 'app' }, sha: newSha, ref: `refs/heads/${canary ? 'dev' : 'main'}`, runNumber, runId: 42, serverUrl: 'https://example.test' };
	const oldVersion = canary ? '0.12.8-canary.483' : '0.12.8';
	const original = build(tag, oldVersion);
	const candidate = build(tag, version);
	let id = 0;
	const content = new Map<number, Buffer>();
	const link = (name: string) => `${url}/releases/download/${tag}/${name}`;
	function asset(name: string, data: Buffer) {
		content.set(++id, data);
		return { id, name, browser_download_url: link(name), state: 'uploaded', size: data.length, digest: 'sha256:' + checksum(data) };
	}
	const release = {
		id: 77, tag_name: tag, name: 'Old release', draft: false, prerelease: canary,
		body: `Commit: ${oldSha}\nVersion: ${oldVersion}\nBuild: [GitHub Actions](${url}/actions/runs/41)`,
		assets: [...original].map(([name, data]) => asset(name, data)),
	};
	const state = {
		tag: oldSha, tip: newSha, release, stable: '0.12.8', ancestry: 'ahead',
		tags: new Map<string, string>(),
		warnings: [] as string[],
		onCall: (_op: string, _n: number, _after: boolean) => {},
	};
	const log: string[] = [];
	const counts = new Map<string, number>();
	function call<T>(op: string, action: () => T) {
		log.push(op);
		const n = (counts.get(op) ?? 0) + 1;
		counts.set(op, n);
		state.onCall(op, n, false);
		const data = structuredClone(action());
		state.onCall(op, n, true);
		return { data };
	}
	const git = {
		getRef: ({ ref }: any) => call(ref, () => {
			if (!ref.startsWith('tags/server-build/')) {
				return { object: { type: 'commit', sha: ref.startsWith('heads/') ? state.tip : state.tag } };
			}
			const sha = state.tags.get(`refs/${ref}`);
			if (!sha) throw Object.assign(new Error('Not Found'), { status: 404 });
			return { object: { type: 'commit', sha } };
		}),
		updateRef: ({ sha }: any) => call('tag', () => { state.tag = sha; }),
		createRef: ({ ref, sha }: any) => call('buildtag', () => {
			if (state.tags.has(ref)) throw new Error('Reference already exists');
			state.tags.set(ref, sha);
		}),
	};
	const repos = {
		getReleaseByTag: (args: any) => call('read:' + args.tag, () => args.tag === tag ? release : { body: `Version: ${state.stable}` }),
		getReleaseAsset: ({ asset_id }: any) => call('download', () => content.get(asset_id)),
		compareCommitsWithBasehead: () => ({ data: { status: state.ancestry } }),
		uploadReleaseAsset: ({ name, data }: any) => call('upload', () => {
			const file = asset(name, data);
			release.assets.push(file);
			return file;
		}),
		updateReleaseAsset: ({ asset_id, name }: any) => call('rename', () => {
			if (release.assets.some(a => a.name === name)) throw new Error('duplicate name');
			const file = release.assets.find(a => a.id === asset_id)!;
			file.name = name;
			file.browser_download_url = link(name);
		}),
		deleteReleaseAsset: ({ asset_id }: any) => call('delete', () => {
			release.assets = release.assets.filter(a => a.id !== asset_id);
		}),
		updateRelease: ({ body, name, draft, prerelease }: any) => call('metadata', () => {
			Object.assign(release, { body, name, draft, prerelease });
		}),
	};
	const actions = { getWorkflowRun: () => call('workflow', () => ({ head_sha: oldSha, run_number: 483 })) };
	const run = () => publish({ github: { rest: { repos, git, actions } }, tag, version, context,
		core: { notice() {}, warning: (message: string) => { state.warnings.push(message); } },
		read: (path: string) => candidate.get(path.replace(/^release-assets\//, '')) });
	const snapshot = () => structuredClone({ release, tag: state.tag, builds: [...state.tags] });
	return { run, state, snapshot, candidate, context, log, content };
}

const writes = (log: string[]) => log.filter(op => ['upload', 'rename', 'tag', 'metadata', 'delete', 'buildtag'].includes(op));

for (const tag of ['latest', 'canary']) {
	test(`${tag}: preserve all eight public URLs; verify before deleting; retry without writes`, async () => {
		const f = fake(tag);
		const urls = f.state.release.assets.map(a => a.browser_download_url);
		await f.run();
		expect(f.state.tag).toBe(newSha);
		expect(f.state.release.body).toContain(`Commit: ${newSha}`);
		expect(f.state.release.body).toContain('Run: 484');
		expect(f.state.release.prerelease).toBe(tag === 'canary');
		expect(f.state.release.assets.map(a => a.browser_download_url)).toEqual(urls);
		for (const file of f.state.release.assets) expect(f.content.get(file.id)).toEqual(f.candidate.get(file.name));
		expect(f.log.indexOf('delete')).toBeGreaterThan(f.log.lastIndexOf('read:' + tag));
		expect(f.log.lastIndexOf('read:' + tag)).toBeGreaterThan(f.log.indexOf('metadata'));
		f.log.length = 0;
		await f.run();
		expect(writes(f.log)).toEqual([]);
		expect(f.log).not.toContain('workflow');
		f.candidate.set([...f.candidate.keys()][3], Buffer.from('changed updater'));
		await expect(f.run()).rejects.toThrow('Asset mismatch');
		expect(writes(f.log)).toEqual([]);
	});
}

describe('fail closed before writing', () => {
	for (const [tag, version, run] of [
		['latest', '0.12.7', 484], ['latest', '0.12.8', 484], ['latest', '0.13.0', 482],
		['canary', '0.12.8-canary.481', 481], ['canary', '0.13.0-canary.482', 482],
		['canary', '0.12.7-canary.484', 484], ['canary', '0.12.8-canary.483', 483],
		['canary', '0.12.8-canary.485', 484], ['latest', '0.13.0-canary.484', 484],
	] as const) {
		test(`reject ${tag} ${version} / run ${run}`, async () => {
			const f = fake(tag, version, run);
			f.state.stable = '0.12.7';
			await expect(f.run()).rejects.toThrow();
			expect(writes(f.log)).toEqual([]);
		});
	}
	test('stale base, divergent tag, wrong branch, corrupt old checksums, mixed tag/body or unpublished tip', async () => {
		for (const setup of [
			(f: ReturnType<typeof fake>) => { f.state.stable = '0.12.9'; },
			(f: ReturnType<typeof fake>) => { f.state.ancestry = 'diverged'; },
			(f: ReturnType<typeof fake>) => { f.context.ref = 'refs/heads/main'; },
			(f: ReturnType<typeof fake>) => { f.state.release.assets[0].digest = 'sha256:' + '0'.repeat(64); },
			(f: ReturnType<typeof fake>) => { f.state.tag = newSha; },
			(f: ReturnType<typeof fake>) => { f.state.onCall = op => { if (op === 'heads/dev') f.state.tip = oldSha; }; },
		]) {
			const f = fake('canary');
			setup(f);
			await expect(f.run()).rejects.toThrow();
			expect(writes(f.log)).toEqual([]);
		}
	});
});

const builds = (name: string) => `refs/tags/server-build/${name}`;

for (const [tag, version, oldVersion] of [['canary', '0.12.8-canary.484', '0.12.8-canary.483'], ['latest', '0.13.0', '0.12.8']] as const) {
	test(`${tag}: immutable build tags for the previous and new release commit after the commit point`, async () => {
		const f = fake(tag, version);
		await f.run();
		// Stable has no CI build number, so it must never publish one.
		const expected = tag === 'canary' ? [[builds(oldVersion), oldSha], [builds(version), newSha]] : [];
		expect([...f.state.tags]).toEqual(expected);
		expect(f.state.warnings).toEqual([]);
		expect(f.log.filter(op => op === 'buildtag')).toHaveLength(expected.length);
		for (const [ref] of expected) {
			expect(f.log.indexOf(ref.slice(5))).toBeGreaterThan(f.log.lastIndexOf('metadata'));
			expect(f.log.indexOf(ref.slice(5))).toBeGreaterThan(f.log.lastIndexOf('read:' + tag));
		}
		// The release tag itself is still the only ref that ever moves.
		expect(f.log.filter(op => op === 'tag')).toHaveLength(1);
	});
}

test('canary: rerun verifies existing build tags and creates none', async () => {
	const f = fake('canary');
	await f.run();
	f.log.length = 0;
	await f.run();
	expect(f.state.warnings).toEqual([]);
	expect(f.state.tags.size).toBe(2);
	expect(writes(f.log)).toEqual([]);
	expect(f.log).toContain(builds('0.12.8-canary.484').slice(5));
});

test('canary: create only the missing tag and keep an existing one untouched', async () => {
	const f = fake('canary');
	f.state.tags.set(builds('0.12.8-canary.483'), oldSha);
	await f.run();
	expect(f.state.warnings).toEqual([]);
	expect(f.log.filter(op => op === 'buildtag')).toHaveLength(1);
	expect(f.state.tags.get(builds('0.12.8-canary.483'))).toBe(oldSha);
	expect(f.state.tags.get(builds('0.12.8-canary.484'))).toBe(newSha);
});

test('canary: a conflicting build tag warns, is never overwritten, and does not roll back', async () => {
	const f = fake('canary');
	const external = '3'.repeat(40);
	f.state.tags.set(builds('0.12.8-canary.483'), external);
	await f.run();
	expect(f.state.tags.get(builds('0.12.8-canary.483'))).toBe(external);
	expect(f.state.tags.get(builds('0.12.8-canary.484'))).toBe(newSha);
	expect(f.state.warnings.join()).toContain(builds('0.12.8-canary.483'));
	expect(f.state.tag).toBe(newSha);
	expect(f.state.release.assets).toHaveLength(8);
	expect(f.log).toContain('delete');
});

test('canary: a lost createRef response warns but keeps the published release', async () => {
	const f = fake('canary');
	f.state.onCall = (op, _n, after) => { if (op === 'buildtag' && after) throw new Error('injected'); };
	await f.run();
	expect(f.state.warnings.join()).toContain('Could not verify build tags');
	expect(f.state.warnings.join()).toContain(builds('0.12.8-canary.484'));
	expect(f.state.release.body).toContain(`Commit: ${newSha}`);
	expect(f.state.tag).toBe(newSha);
	expect(f.state.release.assets).toHaveLength(8);
	expect(f.state.release.assets.some(a => a.name.startsWith('rolling-'))).toBe(false);
});

test('canary: an unexpected tag read error warns instead of overwriting', async () => {
	const f = fake('canary');
	f.state.onCall = (op, _n, after) => { if (op.startsWith('tags/server-build/') && !after) throw new Error('injected'); };
	await f.run();
	expect(f.state.warnings.join()).toContain('Could not verify build tags');
	expect(f.log.filter(op => op === 'buildtag')).toEqual([]);
	expect(f.state.tags.size).toBe(0);
	expect(f.state.release.assets).toHaveLength(8);
	expect(f.state.tag).toBe(newSha);
});

test('canary: no build tags before the commit point', async () => {
	const f = fake('canary');
	f.state.onCall = (op, n, after) => { if (op === 'metadata' && n === 1 && after) throw new Error('injected'); };
	await expect(f.run()).rejects.toThrow('restored: injected');
	expect(f.state.tags.size).toBe(0);
	expect(f.log.filter(op => op === 'buildtag')).toEqual([]);
	expect(f.state.warnings).toEqual([]);
});

test('tip advances during staging: discard only staged uploads', async () => {
	const f = fake();
	const before = f.snapshot();
	f.state.onCall = (op, n) => { if (op === 'heads/main' && n === 2) f.state.tip = oldSha; };
	await expect(f.run()).rejects.toThrow('advanced');
	expect(f.snapshot()).toEqual(before);
	expect(f.log).not.toContain('rename');
});

for (const [operation, count] of [['upload', 8], ['rename', 16], ['tag', 1], ['metadata', 1]] as const) {
	test(`restore after every ${operation} failure including lost responses`, async () => {
		for (let index = 1; index <= count; index++) {
			for (const lostResponse of [false, true]) {
				const f = fake();
				const before = f.snapshot();
				f.state.onCall = (op, n, after) => {
					if (op === operation && n === index && after === lostResponse) throw new Error('injected failure');
				};
				await expect(f.run()).rejects.toThrow('restored: injected failure');
				expect(f.snapshot()).toEqual(before);
			}
		}
	});
}

test('verify published digests and roll back a mismatch', async () => {
	const f = fake();
	const before = f.snapshot();
	f.state.onCall = (op, _, after) => {
		if (op === 'metadata' && after) f.state.release.assets.at(-1)!.digest = 'corrupt';
	};
	await expect(f.run()).rejects.toThrow('restored: Asset mismatch');
	expect(f.snapshot()).toEqual(before);
});

test('corrupt downloaded manifest after publishing restores the previous canary', async () => {
	const f = fake('canary');
	const before = f.snapshot();
	f.state.onCall = (op, _, after) => {
		if (op === 'metadata' && after && f.state.tag === newSha) {
			const manifest = f.state.release.assets.find(a => a.name === 'latest.json')!;
			f.content.set(manifest.id, Buffer.from('wrong data'));
		}
	};
	await expect(f.run()).rejects.toThrow('restored: Download mismatch: latest.json');
	expect(f.snapshot()).toEqual(before);
});

test('do not force-reset a concurrently changed tag or delete the backups', async () => {
	const f = fake();
	const external = '3'.repeat(40);
	f.state.onCall = (op, _, after) => {
		if (op === 'metadata' && after) f.state.tag = external;
	};
	await expect(f.run()).rejects.toThrow('Concurrent tag edit');
	expect(f.state.tag).toBe(external);
	expect(f.log).not.toContain('delete');
	expect(f.state.release.assets).toHaveLength(16);
});

test('recovery failure keeps backups and blocks retry', async () => {
	const f = fake();
	f.state.onCall = (op, n) => {
		if (op === 'metadata' || (op === 'rename' && n === 17)) throw new Error('injected');
	};
	await expect(f.run()).rejects.toThrow('ROLLBACK FAILED');
	expect(f.log).not.toContain('delete');
	expect(f.state.tag).toBe(oldSha);
	expect(f.state.release.assets.map(a => a.id)).toContain(1);
	f.log.length = 0;
	await expect(f.run()).rejects.toThrow('Unexpected assets');
	expect(writes(f.log)).toEqual([]);
});

test('post-commit cleanup failure never rolls back to half-deleted assets', async () => {
	const f = fake();
	f.state.onCall = (op, n) => { if (op === 'delete' && n === 3) throw new Error('injected'); };
	await expect(f.run()).rejects.toThrow('backup cleanup failed');
	expect(f.state.tag).toBe(newSha);
	expect(f.state.release.body).toContain(`Commit: ${newSha}`);
	for (const [name, data] of f.candidate) expect(f.state.release.assets.find(a => a.name === name)?.digest).toBe('sha256:' + checksum(data));
});
