import { describe, expect, test } from "bun:test";
import collect from "../../.github/scripts/release-notes.cjs";
import highlights from "../release-notes.json";
import { readReleaseNotes, releaseNotesAction } from "../src/lib/release-notes";

describe("release notes decision", () => {
	test("a current version the install cannot be running is skipped", () => {
		for (const bad of ["", "1.2", "1.2.3.4", "v1.2.3", "garbage", "1.2.3-rc.1", "1.2.3-canary", "1.2.3-canary.01"]) {
			expect(releaseNotesAction(bad, "1.2.2", true, false)).toBe("skip");
			expect(releaseNotesAction(bad, "1.2.2-canary.1", true, true)).toBe("skip");
		}
	});

	test("each channel runs only its own releases, and a beta belongs to neither", () => {
		expect(releaseNotesAction("1.2.3-canary.9", "1.2.2-canary.1", true, false)).toBe("skip");
		expect(releaseNotesAction("1.2.3", "1.2.2", true, true)).toBe("skip");
		for (const canary of [false, true]) expect(releaseNotesAction("1.2.3-beta.4", "1.2.2-beta.1", true, canary)).toBe("skip");
	});

	test("a newer stable release shows, the same one does not", () => {
		expect(releaseNotesAction("1.2.3", "1.2.2", true, false)).toBe("show");
		expect(releaseNotesAction("1.3.0", "1.2.9", true, false)).toBe("show");
		expect(releaseNotesAction("1.2.3", "1.2.3", true, false)).toBe("skip");
		expect(releaseNotesAction("1.2.3", " 1.2.3 ", true, false)).toBe("skip");
	});

	test("canary runs compare numerically, including 9 -> 10 and a base bump", () => {
		expect(releaseNotesAction("1.2.3-canary.10", "1.2.3-canary.9", true, true)).toBe("show");
		expect(releaseNotesAction("1.2.4-canary.1", "1.2.3-canary.9", true, true)).toBe("show");
		expect(releaseNotesAction("1.2.3-canary.9", "1.2.3-canary.9", true, true)).toBe("skip");
	});

	test("an install from before the feature shows the notes for what it now runs", () => {
		expect(releaseNotesAction("1.2.3", null, true, false)).toBe("show");
		expect(releaseNotesAction("1.2.3-canary.4", null, true, true)).toBe("show");
		// A missing mark can reach the caller as undefined too, and means the same thing.
		expect(releaseNotesAction("1.2.3", undefined, true, false)).toBe("show");
	});

	test("a fresh install only records a baseline", () => {
		expect(releaseNotesAction("1.2.3", null, false, false)).toBe("baseline");
		expect(releaseNotesAction("1.2.3-canary.4", undefined, false, true)).toBe("baseline");
	});

	test("an unreadable previous version starts a new baseline", () => {
		for (const previous of ["", "garbage", "1.2", "v1.2.3", "1.2.3.4", "1.2.3-canary", 42, 0, true, {}, [], ["1.2.2"]]) {
			expect(releaseNotesAction("1.2.3", previous, true, false)).toBe("baseline");
			expect(releaseNotesAction("1.2.3-canary.4", previous, true, true)).toBe("baseline");
		}
	});

	test("a previous version of another channel or a beta starts a new baseline", () => {
		expect(releaseNotesAction("1.2.3", "1.2.2-canary.3", true, false)).toBe("baseline");
		expect(releaseNotesAction("1.2.3-canary.3", "1.2.2", true, true)).toBe("baseline");
		expect(releaseNotesAction("1.2.3", "1.2.2-beta.3", true, false)).toBe("baseline");
		expect(releaseNotesAction("1.2.3-canary.3", "1.2.2-beta.3", true, true)).toBe("baseline");
	});

	test("a rollback or a retried run keeps the high-water mark", () => {
		expect(releaseNotesAction("1.2.2", "1.2.3", true, false)).toBe("skip");
		expect(releaseNotesAction("1.2.2-canary.9", "1.2.3-canary.1", true, true)).toBe("skip");
		expect(releaseNotesAction("1.2.3-canary.1", "1.2.3-canary.10", true, true)).toBe("skip");
	});
});

const base = "1".repeat(40), sha = "2".repeat(40);
function snapshot(tag: string, previous?: typeof highlights, head = sha, messages: string[] = []) {
	const git = { getRef({ ref }: { ref: string }) {
		expect(ref).toBe(`tags/${tag}`);
		return { data: { object: { sha: base } } };
	} };
	const repos = {
		getContent({ ref }: { ref: string }) {
			expect(ref).toBe(base);
			if (!previous) throw Object.assign(new Error(), { status: 404 });
			return { data: { content: Buffer.from(JSON.stringify(previous)).toString("base64") } };
		},
		compareCommitsWithBasehead({ basehead }: { basehead: string }) {
			expect(basehead).toBe(`${base}...${sha}`);
			const commits = messages.map(message => ({ commit: { message } }));
			return { data: { commits } };
		},
	};
	return collect({ github: { rest: { git, repos } }, context: { repo: {}, sha: head }, tag });
}

test("each authored change has a unique ID and both languages", () => {
	expect(new Set(highlights.map(note => note.id)).size).toBe(highlights.length);
	for (const note of highlights) for (const field of [note.id, note.en, note.ko]) expect(field.trim()).not.toBe("");
});

test("each channel compares against its own previous build, including before notes existed", async () => {
	const stable = await snapshot("latest");
	expect(readReleaseNotes(JSON.stringify(stable))).toEqual({ base, sha, highlights: highlights.slice(0, 8) });
	const canary = await snapshot("canary", highlights.slice(1));
	expect(canary.highlights).toEqual([highlights[0]]);
});

test("both channels generate paired summaries without leaking commit text", async () => {
	const messages = ["docs: internal", "fix(chat): wrap text (#92)\n\nbody", "feat: offline notes", "fix(chat): other fix", "perf(notifications): faster"];
	for (const channel of ["canary", "latest"]) {
		const notes = await snapshot(channel, highlights, sha, messages);
		expect(notes).toEqual({ base, sha, highlights: [
			{ ko: "알림 성능을 개선했습니다.", en: "Improved performance in notifications." },
			{ ko: "대화 화면에서 발생하던 오류를 수정했습니다.", en: "Fixed issues in chat." },
			{ ko: "앱에 새 기능을 추가했습니다.", en: "Added new features to the app." },
		] });
		expect(readReleaseNotes(JSON.stringify(notes))).toEqual(notes);
	}
});

test("unknown areas stay generic, duplicate changes collapse and the list is capped", async () => {
	const messages = ["revert(private): detail", "revert(constructor): detail"];
	const notes = await snapshot("canary", highlights, sha, messages);
	expect(notes.highlights).toEqual([{ ko: "앱의 최근 변경을 되돌렸습니다.", en: "Reverted a recent change to the app." }]);
	const many = ["chat", "files", "mobile", "settings", "sidebar", "preview", "server", "composer", "notifications"];
	expect((await snapshot("canary", highlights, sha, many.map(area => `fix(${area}): detail`))).highlights).toHaveLength(8);
});

test("docs-only builds and rebuilds use the dialog’s localized messages", async () => {
	expect(await snapshot("latest", highlights, sha, ["docs: example"])).toEqual({ base, sha, highlights: [] });
	expect(await snapshot("canary", highlights, base)).toEqual({ base, sha: base, highlights: [] });
});

test("ignore absent, malformed and single-language snapshots", () => {
	for (const value of [undefined, "{", "null", JSON.stringify({ base, sha: "../other", highlights }), JSON.stringify({ base, sha, subjects: ["English"] })]) {
		expect(readReleaseNotes(value)).toBeNull();
	}
	for (const item of [null, { ko: "한글" }, { en: "Only English" }, { ko: " ", en: "English" }, { ko: "한글", en: 1 }]) {
		expect(readReleaseNotes(JSON.stringify({ base, sha, highlights: [item] }))).toBeNull();
	}
});
