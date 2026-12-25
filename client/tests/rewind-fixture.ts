/** What the rewind toast says, against the real store. Run as a child process by rewind-toast.test.ts. */
import assert from "node:assert/strict";

const define = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, value });
const data = new Map<string, string>();
const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) };
define("localStorage", storage);
define("sessionStorage", storage);
define("fetch", async () => { throw new Error("Unexpected network access"); });
const { compileModule } = await import("svelte/compiler");
const { default: ts } = await import("typescript");
Bun.plugin({ name: "rewind-runes", setup(builder) {
	builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
		const source = ts.transpileModule(await Bun.file(path).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
		return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
	});
	builder.onResolve({ filter: /^@shared\// }, ({ path }) => ({ path: `${import.meta.dir}/../../server/src/shared/${path.slice(8)}.ts` }));
} });
const { app } = await import("../src/lib/store.svelte");
const { ServerLink } = await import("../src/lib/server-link.svelte");
const { setLang } = await import("../src/lib/i18n");
define("window", new EventTarget());
define("document", { visibilityState: "hidden", hasFocus: () => false, documentElement: {} });
ServerLink.prototype.start = () => {};
ServerLink.prototype.ensureConnected = async () => {};

const ctx = app as any;
ctx.servers = [{ id: "a", baseUrl: "https://a.invalid", name: "a", token: "x" }];
ctx.syncLinks();
const link = ctx.links.a;
link.net = "online";
link.loaded = link.listed = true;
link.data.sessions = [{ id: "s1", name: "s1", title: "s1", cwd: "/f", provider: "p", model: "m", thinkingLevel: "medium" }];
ctx.openServer("a", true);

let answer: Record<string, unknown> = {};
link.api.rewindSession = async () => answer;
const toasts: { text: string; tone: string }[] = [];
ctx.toast = (text: string, tone: string) => toasts.push({ text, tone });

const base = {
	applied: true, partial: false, dryRun: false, mode: "files_and_chat", turnSeq: 0, files: [], conflicts: [],
	restored: [], deleted: [], skipped: [], failed: [], truncatedFromSeq: null, rewindId: null,
};
async function rewind(patch: Record<string, unknown>, lang = "ko") {
	setLang(lang);
	answer = { ...base, ...patch };
	toasts.length = 0;
	await app.executeRewind("a", "s1", 0, (answer.mode as "files_only" | "files_and_chat") ?? "files_and_chat", false, "");
	assert.equal(toasts.length, 1, "one toast");
	return toasts[0]!;
}
const results: Record<string, unknown> = {};
results.skippedFiles = await rewind({ restored: ["a.ts", "b.ts"], skipped: [{ path: "big.bin", reason: "too_large" }] });
results.skippedChatOnly = await rewind({ skipped: [{ path: "big.bin", reason: "too_large" }] });
results.skippedSeveral = await rewind({ deleted: ["b.ts"], skipped: [{ path: "x", reason: "binary" }, { path: "y", reason: "too_large" }] });
results.partialWithSkipped = await rewind({ partial: true, restored: ["a.ts"], failed: [{ path: "c.ts", reason: "conflict" }], skipped: [{ path: "big.bin", reason: "too_large" }] });
results.noneSkippedFiles = await rewind({ restored: ["a.ts"] });
results.noneSkippedChat = await rewind({});
results.english = await rewind({ restored: ["a.ts", "b.ts"], skipped: [{ path: "big.bin", reason: "too_large" }] }, "en");
results.englishOne = await rewind({ mode: "files_only", restored: ["a.ts"], skipped: [{ path: "big.bin", reason: "too_large" }] }, "en");

const ko = "파일 1개는 체크포인트가 없어 그대로 두었습니다.";
assert.equal(results.skippedFiles!.tone, "warn");
assert.equal(results.skippedFiles!.text, `대화와 파일 2개를 되돌렸습니다. ${ko}`);
assert.equal(results.skippedChatOnly!.text, `대화를 되돌렸습니다. ${ko}`);
assert.equal(results.skippedSeveral!.text, "대화와 파일 1개를 되돌렸습니다. 파일 2개는 체크포인트가 없어 그대로 두었습니다.");
assert.equal(results.partialWithSkipped!.tone, "warn");
assert.ok(String(results.partialWithSkipped!.text).includes(ko), "the partial sentence still says what failed");
assert.deepEqual(results.noneSkippedFiles, { text: "대화와 파일 1개를 되돌렸습니다", tone: "ok" });
assert.deepEqual(results.noneSkippedChat, { text: "대화를 되돌렸습니다", tone: "ok" });
assert.equal(results.english!.tone, "warn");
assert.equal(results.english!.text, "Rewound chat and 2 files. 1 file was left as it was: no checkpoint was kept for it.");
assert.equal(results.englishOne!.text, "Rewound 1 file. 1 file was left as it was: no checkpoint was kept for it.");
console.log(JSON.stringify(results));
process.exit(0);
