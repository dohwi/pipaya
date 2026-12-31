import { expect, test } from "bun:test";
import { ApiError, type Api } from "../src/lib/api";
import { transferFile } from "../src/lib/file-download";

function fixture() {
	const ctl = new AbortController();
	const offsets: number[] = [], progress: number[] = [], writes: string[] = [], commits: boolean[] = [];
	const api = {
		async downloadPart(_sid: string, _path: string, start: number) {
			offsets.push(start);
			return { size: 5, etag: '"v1"', blob: new Blob(["abcde".slice(start, start + 2)]) };
		},
	};
	const sink = {
		async write(blob: Blob) { writes.push(await blob.text()); },
		async end(commit: boolean) { commits.push(commit); },
	};
	const run = (source: Pick<Api, "downloadPart"> = api, cancelDialog = false) => transferFile(source, "s", "f", "f", ctl.signal,
		n => progress.push(n), async () => cancelDialog ? null : sink);
	return { run, ctl, api, sink, offsets, writes, commits, progress };
}

test("retries the interrupted range only and commits the short final chunk once", async () => {
	const f = fixture();
	await f.run({ async downloadPart(sid, path, offset) {
		const part = await f.api.downloadPart(sid, path, offset);
		if (f.offsets.length === 2) throw new ApiError(0, "network", "offline");
		return part;
	} });
	expect(f.offsets).toEqual([0, 2, 2, 4]);
	expect(f.writes).toEqual(["ab", "cd", "e"]);
	expect(f.progress).toEqual([40, 80]);
	expect(f.commits).toEqual([true]);
});

test("changed version, size, permission or failed write discards the download without retrying a write", async () => {
	for (const kind of ["version", "size", "permission", "disk"]) {
		const f = fixture();
		await expect(f.run({ async downloadPart(sid, path, offset) {
			const part = await f.api.downloadPart(sid, path, offset);
			if (offset) {
				if (kind === "version") part.etag = '"v2"';
				if (kind === "size") part.size++;
				if (kind === "permission") throw new ApiError(403, "denied", "denied");
				if (kind === "disk") f.sink.write = async () => { throw new TypeError("disk full"); };
			}
			return part;
		} })).rejects.toThrow();
		expect(f.writes).toEqual(["ab"]);
		expect(f.offsets).toEqual([0, 2]);
		expect(f.commits).toEqual([false]);
	}
});

test("dialog cancellation, cancellation during write and zero-length file", async () => {
	const f = fixture();
	expect(await f.run(f.api, true)).toBe(false);
	expect(f.offsets).toEqual([0]);
	expect(f.commits).toEqual([]);
	f.sink.write = async () => { f.ctl.abort(); };
	await expect(f.run()).rejects.toThrow();
	expect(f.commits).toEqual([false]);
	const empty = fixture();
	await empty.run({ async downloadPart() { return { size: 0, etag: null, blob: new Blob() }; } });
	expect(empty.writes).toEqual([""]);
	expect(empty.commits).toEqual([true]);
});
