import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { letterMark, markOf, projectIcons, rankIcons, tileOf } from "../src/lib/project-icons.svelte";

test("picks a plain favicon over variants, tiny sizes and unrelated files", () => {
	expect(rankIcons(["client/public/brand/canary/favicon-64.png", "client/public/brand/stable/favicon-16.png", "client/public/brand/stable/favicon-64.png"])[0]).toBe("client/public/brand/stable/favicon-64.png");
	expect(rankIcons(["public/projects/x/icon.png", "public/favicon.ico", "public/favicon.svg"])[0]).toBe("public/favicon.svg");
	expect(rankIcons(["src/icons.ts", "src/IconButton.svelte", "docs/logo-guide.md"])).toEqual([]);
});

test("a logo at the top beats a favicon deep in an example; a favicon wins a tie; the rest follow in order", () => {
	expect(rankIcons(["examples/demo/favicon.ico", "logo.svg"])).toEqual(["logo.svg", "examples/demo/favicon.ico"]);
	expect(rankIcons(["apps/web/public/favicon.svg", "logo.svg"])[0]).toBe("apps/web/public/favicon.svg");
	expect(rankIcons(["favicon.svg", "favicon.svg"])).toEqual(["favicon.svg"]); // found by "favicon" and by "icon"
});

test("letter tile: the name's first letter, the same hue for the same name", () => {
	expect(letterMark("pipaya/app").letter).toBe("P");
	expect(letterMark("홈서버").letter).toBe("홈");
	expect(letterMark("...").letter).toBe("·");
	expect(letterMark("notes")).toEqual(letterMark("notes"));
});

test("a folder keeps its mark when its repository becomes a project", () => {
	const none = () => undefined;
	const alone = markOf("/w/shop", "/w/shop", "/h", none);
	expect(alone).toEqual({ id: "/w/shop", name: "shop", seed: "shop" });
	expect(markOf("/w/shop-fix", "/w/shop", "/h", none)).toEqual(alone); // a worktree listed alone
	expect(markOf("/w/shop", "/w/shop", "/h", () => "가게").name).toBe("가게");
	expect(markOf("/w/notes", undefined, "/h", none)).toEqual({ id: "/w/notes", name: "notes", seed: "notes" });
});

test("a renamed folder: its own name wins, the hue stays", () => {
	const names: Record<string, string> = { "/w/shop-fix": "장바구니", "/w/shop": "가게" };
	const face = markOf("/w/shop-fix", "/w/shop", "/h", (p) => names[p]);
	expect(face.name).toBe("장바구니");
	expect(letterMark(face.name, face.seed)).toEqual({ letter: "장", hue: letterMark("shop").hue });
	expect(markOf("/w/shop", "/w/shop", "/h", (p) => names[p]).name).toBe("가게");
	expect(letterMark("홈서버".normalize("NFD")).letter).toBe("홈");
});

test("a chosen letter or colour replaces only that part of the tile", () => {
	const auto = letterMark("shop");
	expect(tileOf("shop", "shop")).toEqual({ text: "S", hue: auto.hue, chroma: 0.1, plain: false });
	expect(tileOf("shop", "shop", { color: "red" })).toMatchObject({ text: "S", hue: 22 });
	expect(tileOf("shop", "shop", { text: "가" })).toMatchObject({ text: "가", hue: auto.hue, plain: false });
	expect(tileOf("shop", "shop", { text: "🛒" }).plain).toBe(true);
	expect(tileOf("shop", "shop", { text: "🛒", color: "blue" }).plain).toBe(false);
	expect(tileOf("shop", "shop", { text: "1" }).plain).toBe(false);
});

describe("a folder's own icon file", () => {
	const real = { Image: globalThis.Image, document: globalThis.document, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
	let made = 0;
	const revoked: string[] = [];
	beforeAll(() => {
		Object.assign(globalThis, {
			Image: class { src = ""; decode = async () => {}; },
			document: { createElement: () => ({ getContext: () => null }) },
		});
		URL.createObjectURL = () => `blob:${++made}`;
		URL.revokeObjectURL = (u) => void revoked.push(u);
	});
	afterAll(() => {
		Object.assign(globalThis, { Image: real.Image, document: real.document });
		URL.createObjectURL = real.create;
		URL.revokeObjectURL = real.revoke;
	});
	const api = (read: (dir: string) => string | null) => ({ folderIconFile: async (dir: string) => { const s = read(dir); return s === null ? null : new Blob([s]); } });

	test("shown when present, replaced only when its bytes change, gone when deleted", async () => {
		await projectIcons.loadFile("k", api(() => "one"), ["/w"], 0);
		const first = projectIcons.of("k")!.url;
		await projectIcons.loadFile("k", api(() => "one"), ["/w"], 1);
		expect(projectIcons.of("k")!.url).toBe(first);
		await projectIcons.loadFile("k", api(() => "two"), ["/w"], 2);
		expect(projectIcons.of("k")!.url).not.toBe(first);
		expect(revoked).toContain(first);
		await projectIcons.loadFile("k", api(() => null), ["/w"], 3);
		expect(projectIcons.of("k")).toBeUndefined();
		expect(projectIcons.noFile("k")).toBe(true);
	});

	test("asks once per revision, takes the first folder that has one", async () => {
		const asked: string[] = [];
		const a = api((d) => { asked.push(d); return d === "/b" ? "x" : null; });
		await projectIcons.loadFile("m", a, ["/a", "/b", "/c"], 0);
		await projectIcons.loadFile("m", a, ["/a", "/b", "/c"], 0);
		expect(asked).toEqual(["/a", "/b"]);
		expect(projectIcons.of("m")).toBeDefined();
	});

	test("a failed read keeps the icon; an older server falls back to the logo search", async () => {
		const fail = { folderIconFile: async () => { throw new Error("404"); } };
		await projectIcons.loadFile("m", fail, ["/b"], 1);
		expect(projectIcons.of("m")).toBeDefined();
		expect(projectIcons.noFile("old")).toBe(false);
		await projectIcons.loadFile("old", fail, ["/b"], 0);
		expect(projectIcons.noFile("old")).toBe(true);
	});

	/** Folders of files by path; a search returns the paths holding the word, like the server. A null file cannot be read. */
	const repo = (folders: Record<string, Record<string, Blob | null>>) => {
		const read: string[] = [];
		const api = {
			listFiles: async (dir: string, q: string) => {
				if (!folders[dir]) throw new Error("400");
				return { entries: Object.keys(folders[dir]).filter((p) => p.includes(q)).map((path) => ({ path, dir: false })) };
			},
			fetchFile: async (session: string, path: string) => {
				read.push(path);
				const file = folders[session]?.[path];
				if (!file) throw new Error("404");
				return file;
			},
		};
		const look = async (key: string, dirs: string[], inRepo = true) => {
			projectIcons.load(key, api, dirs.map((dir) => ({ session: dir, dir, repo: inRepo })));
			await projectIcons["queue"];
			return projectIcons.of(key);
		};
		return { look, read };
	};
	const pic = new Blob(["x"]);

	test("logo search: compares all names before choosing", async () => {
		const { look, read } = repo({ "/r": { "examples/demo/favicon.ico": pic, "logo.svg": pic } });
		expect(await look("s1", ["/r"])).toBeDefined();
		expect(read).toEqual(["logo.svg"]);
	});

	test("logo search: past a file too big or unreadable, at most three per folder", async () => {
		const big = new Blob([new Uint8Array(512 * 1024 + 1)]);
		const a = repo({ "/r": { "favicon.svg": big, "favicon.png": null, "logo.svg": pic } });
		expect(await a.look("s2", ["/r"])).toBeDefined();
		expect(a.read).toEqual(["favicon.svg", "favicon.png", "logo.svg"]);
		const b = repo({ "/r": { "favicon.svg": null, "a/favicon.svg": null, "a/b/favicon.svg": null, "a/b/c/favicon.svg": pic } });
		expect(await b.look("s3", ["/r"])).toBeUndefined();
		expect(b.read).toHaveLength(3);
	});

	test("logo search: a file that is no picture is let go, and the next one shown", async () => {
		const image = globalThis.Image;
		let n = 0;
		Object.assign(globalThis, { Image: class { src = ""; decode = async () => { if (!n++) throw new Error("not a picture"); }; } });
		try {
			const { look, read } = repo({ "/r": { "favicon.svg": pic, "logo.svg": pic } });
			const before = revoked.length;
			expect(await look("s4", ["/r"])).toBeDefined();
			expect(read).toEqual(["favicon.svg", "logo.svg"]);
			expect(revoked).toHaveLength(before + 1);
		} finally {
			Object.assign(globalThis, { Image: image });
		}
	});

	test("logo search: past a folder it cannot list; outside a repository only near the top", async () => {
		const { look, read } = repo({ "/r": { "a/b/favicon.svg": pic, "a/logo.svg": pic } });
		expect(await look("s5", ["/gone", "/r"], false)).toBeDefined();
		expect(read).toEqual(["a/logo.svg"]);
	});
});
