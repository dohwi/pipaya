import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { modelInstruction, matchesId } from "../src/model-instructions.ts";
import { discoverInstructions } from "../src/context.ts";

/**
 * Model instructions: `<home>/.agents/models/*.md` and `.agents/models/*.md` from the root down to cwd, each folder's
 * files read right after that folder's AGENTS.md, but only for the session's target model. Each file is strict YAML
 * frontmatter (`models` required, `providers`/`excludeModels`/`excludeProviders` optional nonempty string arrays) plus
 * the body the model sees.
 */

type Target = { provider: string; id: string };

const DS: Target = { provider: "deepseek", id: "deepseek-4.1-flash" };
const GPT: Target = { provider: "openai", id: "gpt-5.6" };
const CLAUDE: Target = { provider: "anthropic", id: "claude-opus-5" };
const OTHER: Target = { provider: "mistral", id: "mistral-large" };

/** Real path: on macOS `tmpdir()` itself is a symlink, and every discovered path is canonical. */
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-model-instructions-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const MODELS = join(".agents", "models");
const posix = (path: string) => path.split(sep).join("/");
const textFile = (path: string, text: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};

/** A model instruction file; returns the exact text written so a test can size the file itself. */
function modelFile(path: string, frontmatter: string, body: string): string {
	const text = `---\n${frontmatter.trim()}\n---\n${body}`;
	textFile(path, text);
	return text;
}

const yamlList = (items: string[]) => `[${items.map((item) => `'${item}'`).join(", ")}]`;

function fixture(name: string) {
	const base = join(ROOT, name);
	const home = join(base, "home");
	const models = join(home, MODELS);
	mkdirSync(models, { recursive: true });
	return { base, home, models };
}

const discover = (cwd: string, home: string, target?: Target, limits: { maxFileBytes?: number; maxTotalBytes?: number } = {}) =>
	discoverInstructions(cwd, { home, target, ...limits });

type Discovery = ReturnType<typeof discoverInstructions>;

/** Instructions and warnings below the fixture only: an unrelated AGENTS.md above `tmpdir()` must not colour a test. */
function under(result: Discovery, base: string): Discovery {
	const root = `${posix(realpathSync(base))}/`;
	return {
		instructions: result.instructions.filter((i) => posix(i.path).startsWith(root)),
		warnings: result.warnings.filter((w) => posix(w.path).startsWith(root)),
	};
}

const modelsIn = (result: Discovery) => result.instructions.filter((i) => posix(i.path).includes(`/${posix(MODELS)}/`));
const modelNames = (result: Discovery) => modelsIn(result).map((i) => basename(i.path));
const warned = (result: Discovery, file: string) => result.warnings.filter((w) => basename(w.path) === file);

describe("model instructions", () => {
	test("without a target only AGENTS.md files load, even when model files are present", () => {
		const f = fixture("no-target");
		textFile(join(f.base, "AGENTS.md"), "root rules");
		modelFile(join(f.base, MODELS, "local.md"), `models: ${yamlList(["*"])}`, "project every-model rules");
		modelFile(join(f.base, MODELS, "broken.md"), "models: [unclosed", "would warn if it were read");
		const result = under(discover(f.base, f.home), f.base);
		expect(result.instructions.map((i) => [basename(i.path), i.content])).toEqual([["AGENTS.md", "root rules"]]);
		expect(result.warnings).toEqual([]);
	});

	test("without a target the existing global/ancestor/cwd AGENTS.md order is unchanged", () => {
		const f = fixture("agents-only");
		textFile(join(f.home, ".agents", "AGENTS.md"), "global rules");
		textFile(join(f.base, "AGENTS.md"), "root rules");
		textFile(join(f.base, "proj", "AGENTS.md"), "project rules");
		modelFile(join(f.base, "proj", MODELS, "leak.md"), `models: ${yamlList(["*"])}`, "never loaded");
		const result = under(discover(join(f.base, "proj"), f.home), f.base);
		expect(result.instructions.map((i) => [posix(relative(f.base, i.path)), i.scope, i.content])).toEqual([
			["home/.agents/AGENTS.md", "global", "global rules"],
			["AGENTS.md", "ancestor", "root rules"],
			["proj/AGENTS.md", "cwd", "project rules"],
		]);
		expect(result.warnings).toEqual([]);
	});

	describe("one fixture with global, A and B model files", () => {
		const f = fixture("matrix");
		beforeAll(() => {
			textFile(join(f.home, ".agents", "AGENTS.md"), "global rules");
			// Same model filenames at different scopes accumulate.
			modelFile(join(f.models, "deepseek.md"), `models: ${yamlList(["deepseek-4.1-flash"])}`, "global deepseek");
			modelFile(join(f.models, "gpt.md"), `models: ${yamlList(["gpt-5.6"])}`, "global gpt");

			textFile(join(f.base, "a", "AGENTS.md"), "a rules");
			modelFile(join(f.base, "a", MODELS, "deepseek.md"), `models: ${yamlList(["deepseek-4.1-flash"])}`, "a deepseek");

			textFile(join(f.base, "b", "AGENTS.md"), "b rules");
			modelFile(join(f.base, "b", MODELS, "claude.md"), `models: ${yamlList(["claude-opus-5"])}`, "b claude");
		});

		const CASES: { project: string; label: string; target: Target; files: string[]; bodies: string[] }[] = [
			{
				project: "a", label: "DeepSeek", target: DS, bodies: ["global deepseek", "a deepseek"],
				files: [
					"home/.agents/AGENTS.md", "home/.agents/models/deepseek.md",
					"a/AGENTS.md", "a/.agents/models/deepseek.md",
				],
			},
			{
				project: "a", label: "GPT", target: GPT, bodies: ["global gpt"],
				files: ["home/.agents/AGENTS.md", "home/.agents/models/gpt.md", "a/AGENTS.md"],
			},
			{
				project: "a", label: "Claude", target: CLAUDE, bodies: [],
				files: ["home/.agents/AGENTS.md", "a/AGENTS.md"],
			},
			{
				project: "a", label: "other provider", target: OTHER, bodies: [],
				files: ["home/.agents/AGENTS.md", "a/AGENTS.md"],
			},
			{
				project: "b", label: "DeepSeek", target: DS, bodies: ["global deepseek"],
				files: [
					"home/.agents/AGENTS.md", "home/.agents/models/deepseek.md",
					"b/AGENTS.md",
				],
			},
			{
				project: "b", label: "GPT", target: GPT, bodies: ["global gpt"],
				files: ["home/.agents/AGENTS.md", "home/.agents/models/gpt.md", "b/AGENTS.md"],
			},
			{
				project: "b", label: "Claude", target: CLAUDE, bodies: ["b claude"],
				files: ["home/.agents/AGENTS.md", "b/AGENTS.md", "b/.agents/models/claude.md"],
			},
			{
				project: "b", label: "other provider", target: OTHER, bodies: [],
				files: ["home/.agents/AGENTS.md", "b/AGENTS.md"],
			},
		];

		for (const c of CASES) {
			test(`${c.label} in ${c.project}: only the matching files load, each right after its folder's AGENTS.md`, () => {
				const result = under(discover(join(f.base, c.project), f.home, c.target), f.base);
				expect(result.instructions.map((i) => posix(relative(f.base, i.path)))).toEqual(c.files);
				expect(modelsIn(result).map((i) => i.content)).toEqual(c.bodies);
				expect(result.warnings).toEqual([]);
			});
		}

		test("model files carry their body only: frontmatter never reaches the prompt", () => {
			const result = under(discover(join(f.base, "a"), f.home, DS), f.base);
			for (const entry of modelsIn(result)) {
				expect(entry.content).not.toContain("---");
				expect(entry.content).not.toContain("models:");
				expect(entry.content).not.toContain("providers:");
			}
		});
	});

	test("global and per-folder model files interleave after each AGENTS.md, in filename order", () => {
		const f = fixture("order");
		textFile(join(f.home, ".agents", "AGENTS.md"), "global rules");
		modelFile(join(f.models, "m2.md"), `models: ${yamlList(["*"])}`, "global m2");
		modelFile(join(f.models, "m1.md"), `models: ${yamlList(["*"])}`, "global m1");
		for (const [i, dir] of [f.base, join(f.base, "proj"), join(f.base, "proj", "nested")].entries()) {
			textFile(join(dir, "AGENTS.md"), `agents ${i}`);
			// Written out of order on purpose: discovery must sort by filename, not by readdir order.
			modelFile(join(dir, MODELS, "z.md"), `models: ${yamlList(["*"])}`, `z ${i}`);
			modelFile(join(dir, MODELS, "a.md"), `models: ${yamlList(["*"])}`, `a ${i}`);
		}
		const result = under(discover(join(f.base, "proj", "nested"), f.home, DS), f.base);
		expect(result.instructions.map((i) => posix(relative(f.base, i.path)))).toEqual([
			"home/.agents/AGENTS.md", "home/.agents/models/m1.md", "home/.agents/models/m2.md",
			"AGENTS.md", ".agents/models/a.md", ".agents/models/z.md",
			"proj/AGENTS.md", "proj/.agents/models/a.md", "proj/.agents/models/z.md",
			"proj/nested/AGENTS.md", "proj/nested/.agents/models/a.md", "proj/nested/.agents/models/z.md",
		]);
		expect(result.instructions.map((i) => i.content)).toEqual([
			"global rules", "global m1", "global m2",
			"agents 0", "a 0", "z 0",
			"agents 1", "a 1", "z 1",
			"agents 2", "a 2", "z 2",
		]);
		expect(result.warnings).toEqual([]);
	});

	test("a worktree whose `.agents` are links to the main checkout loads each file once; siblings never load", () => {
		const f = fixture("tree");
		const app = join(f.base, "app");
		const appModels = join(app, MODELS);
		modelFile(join(appModels, "deepseek.md"), `models: ${yamlList(["*"])}`, "app deepseek");
		textFile(join(app, "AGENTS.md"), "app rules");
		// A second name for the same file, a sibling folder, other extensions and a nested folder: one load, no leaks.
		symlinkSync(join(appModels, "deepseek.md"), join(appModels, "zz-link.md"));
		modelFile(join(f.base, "other", MODELS, "other.md"), `models: ${yamlList(["*"])}`, "sibling project rules");
		modelFile(join(appModels, "deep", "nested.md"), `models: ${yamlList(["*"])}`, "nested rules");
		textFile(join(appModels, "notes.txt"), "not a model file");
		textFile(join(appModels, "deepseek.md.bak"), "not a model file either");
		// The main checkout's `.agents` is also visible one level up, and a worktree links both its AGENTS.md and `.agents`.
		symlinkSync(join(app, ".agents"), join(f.base, ".agents"));
		const worktree = join(f.base, "app-x");
		mkdirSync(join(worktree, "server", "src"), { recursive: true });
		symlinkSync(join(app, ".agents"), join(worktree, ".agents"));
		symlinkSync(join(app, "AGENTS.md"), join(worktree, "AGENTS.md"));

		const direct = under(discover(app, f.home, DS), f.base);
		expect(direct.instructions.map((i) => posix(relative(f.base, realpathSync(i.path))))).toEqual([
			"app/.agents/models/deepseek.md",
			"app/AGENTS.md",
		]);
		expect(direct.instructions.map((i) => i.content)).toEqual(["app deepseek", "app rules"]);
		expect(direct.warnings).toEqual([]);

		const linked = under(discover(join(worktree, "server", "src"), f.home, DS), f.base);
		const paths = linked.instructions.map((i) => posix(relative(f.base, realpathSync(i.path))));
		expect(paths).toEqual(["app/.agents/models/deepseek.md", "app/AGENTS.md"]);
		expect(new Set(paths).size).toBe(paths.length);
		expect(linked.instructions.map((i) => i.content)).toEqual(["app deepseek", "app rules"]);
		expect(linked.warnings).toEqual([]);
	});

	test("files that are not regular files warn and are skipped; nested folders are not searched", () => {
		const f = fixture("special");
		const models = join(f.base, MODELS);
		modelFile(join(models, "deepseek.md"), `models: ${yamlList(["*"])}`, "ok");
		mkdirSync(join(models, "folder.md"));
		mkdirSync(join(models, "linked-dir"));
		symlinkSync(join(models, "linked-dir"), join(models, "linkdir.md"));
		modelFile(join(models, "sub", "inside.md"), `models: ${yamlList(["*"])}`, "not searched");
		textFile(join(models, "notes.txt"), "ignored");

		const result = under(discover(f.base, f.home, DS), f.base);
		expect(modelNames(result)).toEqual(["deepseek.md"]);
		expect(modelsIn(result)[0]?.content).toBe("ok");
		for (const file of ["folder.md", "linkdir.md"]) {
			expect(warned(result, file).map((w) => w.message)).toEqual(["Skipped: instruction path is not a regular file"]);
		}
		expect(warned(result, "notes.txt")).toEqual([]);
		expect(warned(result, "inside.md")).toEqual([]);
		expect(result.warnings).toHaveLength(2);
	});

	test("invalid frontmatter is skipped with a warning naming the offending key", () => {
		const f = fixture("invalid");
		const models = join(f.base, MODELS);
		const invalid: { file: string; text: string; message: RegExp }[] = [
			{ file: "no-frontmatter.md", text: "models are described in prose\n", message: /frontmatter|yaml|models/i },
			{ file: "empty-file.md", text: "", message: /frontmatter|yaml|models/i },
			{ file: "malformed.md", text: "---\nmodels: [unclosed\n---\nbody\n", message: /frontmatter|yaml|models/i },
			{ file: "list-frontmatter.md", text: "---\n- a\n- b\n---\nbody\n", message: /frontmatter|yaml|models/i },
			{ file: "no-models.md", text: "---\nproviders: ['*']\n---\nbody\n", message: /models/ },
			{ file: "empty-models.md", text: "---\nmodels: []\n---\nbody\n", message: /models/ },
			{ file: "scalar-models.md", text: "---\nmodels: deepseek-4.1-flash\n---\nbody\n", message: /models/ },
			{ file: "mixed-models.md", text: "---\nmodels: ['deepseek-4.1-flash', 7]\n---\nbody\n", message: /models/ },
			{ file: "blank-model.md", text: "---\nmodels: ['   ']\n---\nbody\n", message: /models/ },
			{ file: "empty-providers.md", text: "---\nmodels: ['*']\nproviders: []\n---\nbody\n", message: /providers/i },
			{ file: "scalar-exclude-models.md", text: "---\nmodels: ['*']\nexcludeModels: deepseek-4.1-flash\n---\nbody\n", message: /exclude/i },
			{ file: "mixed-exclude-providers.md", text: "---\nmodels: ['*']\nexcludeProviders: [1]\n---\nbody\n", message: /exclude/i },
		];
		for (const item of invalid) textFile(join(models, item.file), item.text);
		modelFile(join(models, "unknown.md"), `models: ["*"]\npriority: 1`, "never");
		modelFile(join(models, "blank-body.md"), `models: ${yamlList(["*"])}`, "   \n");
		modelFile(join(models, "ok.md"), `models: ${yamlList(["deepseek-4.1-flash"])}`, "ok body");

		const result = under(discover(f.base, f.home, DS), f.base);
		expect(modelNames(result)).toEqual(["ok.md"]);
		expect(modelsIn(result)[0]?.content).toBe("ok body");
		for (const item of invalid) {
			const warnings = warned(result, item.file);
			expect(warnings.length).toBe(1);
			expect(warnings[0]?.message).toMatch(item.message);
		}
		expect(warned(result, "ok.md")).toEqual([]);
		expect(warned(result, "blank-body.md")).toHaveLength(1);
		expect(warned(result, "unknown.md")).toHaveLength(1);
	});

	test("strict YAML, CRLF and unreadable links never fall through to apply-all", () => {
		for (const header of ["models: [a]\nmodels: [b]", "models: &a ['*']\nproviders: *a", "models: [!custom '*']", "models: ['']", "models: [true]"]) {
			const result = modelInstruction(`---\n${header}\n---\nprivate body`, DS);
			expect(result.body).toBeUndefined();
			expect(result.warning).toBeTruthy();
			expect(result.warning).not.toContain("private body");
		}
		expect(modelInstruction("\uFEFF---\r\nmodels:\r\n  - 'deepseek-*'\r\n---\r\ntext\r\n", DS)).toEqual({ body: "text\r\n" });
		const f = fixture("broken-link");
		symlinkSync(join(f.base, "missing"), join(f.models, "link.md"));
		expect(warned(discover(f.base, f.home, DS), "link.md")).toHaveLength(1);
	});

	test("patterns match a whole provider or model id: `*` only, slashes and regex specials literal", () => {
		const f = fixture("matching");
		const models = join(f.base, MODELS);
		modelFile(join(models, "one.md"), `models: ["qwen*-coder*", "*/deepseek-*", "*deepseek*"]\nproviders: ["open*", "other"]`, "once");
		const names = (id: string, provider = "openrouter") => modelNames(under(discover(f.base, f.home, { id, provider }), f.base));
		expect(names("deepseek/deepseek-chat")).toEqual(["one.md"]);
		expect(names("qwen-coder", "other")).toEqual(["one.md"]);
		expect(names("qwen3-coder-plus", "invalid")).toEqual([]);
		expect(names("QWEN3-coder")).toEqual([]);
		expect(matchesId("deepseek-*", "deepseek/deepseek-chat")).toBe(false);
		expect(matchesId("gpt-5.5", "gpt-5.5-mini")).toBe(false);
		expect(matchesId("a.b+c(d)?", "a.b+c(d)?")).toBe(true);
		expect(matchesId("a.b+c(d)?", "axbcd")).toBe(false);
		expect(matchesId("abc*bc", "abc")).toBe(false);
		expect(matchesId("*a".repeat(500) + "b", "a".repeat(5000))).toBe(false);
	});

	test("excludeModels and excludeProviders win over models and providers", () => {
		const f = fixture("exclude");
		const models = join(f.base, MODELS);
		modelFile(join(models, "exclude-model.md"), `models: ${yamlList(["*"])}\nexcludeModels: ${yamlList(["deepseek-4.1-flash"])}`, "not deepseek");
		modelFile(join(models, "exclude-provider.md"), `models: ${yamlList(["*"])}\nexcludeProviders: ${yamlList(["anthropic"])}`, "not claude");
		modelFile(join(models, "exclude-all.md"), `models: ${yamlList(["*"])}\nexcludeModels: ${yamlList(["*"])}`, "never");
		modelFile(join(models, "narrowed.md"), `models: ${yamlList(["*"])}\nproviders: ${yamlList(["deepseek"])}\nexcludeModels: ${yamlList(["deepseek-4.1-flash"])}`, "never deepseek");
		const names = (target: Target) => modelNames(under(discover(f.base, f.home, target), f.base));
		expect(names(DS)).toEqual(["exclude-provider.md"]);
		expect(names(GPT)).toEqual(["exclude-model.md", "exclude-provider.md"]);
		expect(names(CLAUDE)).toEqual(["exclude-model.md"]);
		expect(names(OTHER)).toEqual(["exclude-model.md", "exclude-provider.md"]);
		const result = under(discover(f.base, f.home, GPT), f.base);
		expect(result.warnings).toEqual([]);
	});

	test("at most 64 patterns per file: more is skipped with a warning", () => {
		const f = fixture("pattern-limit");
		const patterns = (count: number) => yamlList(["*", ...Array.from({ length: count - 1 }, (_, i) => `m${i}`)]);
		modelFile(join(f.models, "patterns64.md"), `models: ${patterns(64)}`, "64 patterns");
		modelFile(join(f.models, "patterns65.md"), `models: ${patterns(65)}`, "65 patterns");
		modelFile(join(f.models, "ok.md"), `models: ${yamlList(["*"])}`, "ok");
		const result = under(discover(f.base, f.home, DS), f.base);
		expect(modelNames(result)).toEqual(["ok.md", "patterns64.md"]);
		expect(warned(result, "patterns65.md")).toHaveLength(1);
		expect(warned(result, "patterns65.md")[0]?.message).toMatch(/64/);
		expect(result.warnings).toHaveLength(1);
	});

	test("at most 256 model files: the rest is skipped", () => {
		const f = fixture("file-limit");
		for (let i = 1; i <= 257; i++) {
			const id = String(i).padStart(3, "0");
			modelFile(join(f.models, `m${id}.md`), `models: ${yamlList(["*"])}`, `many ${id}`);
		}
		const result = under(discover(f.base, f.home, DS), f.base);
		const names = modelNames(result);
		expect(names).toHaveLength(256);
		expect(names[0]).toBe("m001.md");
		expect(names.at(-1)).toBe("m256.md");
		expect(names).not.toContain("m257.md");
		expect(modelsIn(result).at(-1)?.content).toBe("many 256");
		expect(result.warnings.some((w) => /256/.test(w.message))).toBe(true);
	});

	test("a model file within the per-file limit loads; one well beyond it is skipped", () => {
		const f = fixture("file-bytes");
		const maxFileBytes = 120;
		const front = "---\nmodels: ['*']\n---\n";
		const fill = (bytes: number, char: string) => char.repeat(bytes - Buffer.byteLength(front));
		writeFileSync(join(f.models, "exact.md"), front + fill(maxFileBytes, "x"));
		writeFileSync(join(f.models, "over.md"), front + fill(200, "y"));

		const result = under(discover(f.base, f.home, DS, { maxFileBytes, maxTotalBytes: 1_000_000 }), f.base);
		expect(modelNames(result)).toEqual(["exact.md"]);
		expect(modelsIn(result)[0]?.content).toBe(fill(maxFileBytes, "x"));
		expect(warned(result, "over.md")[0]?.message).toMatch(/per-file/i);
	});

	test("model files draw on the same byte budget as AGENTS.md; per-file and total limits are reported apart", () => {
		const f = fixture("budget");
		const front = "---\nmodels: ['*']\n---\n";
		const fileOf = (file: string, bytes: number, char: string) =>
			writeFileSync(file, front + char.repeat(bytes - Buffer.byteLength(front)));
		textFile(join(f.home, ".agents", "AGENTS.md"), "g".repeat(40));
		fileOf(join(f.models, "a.md"), 200, "a");
		fileOf(join(f.models, "big.md"), 400, "b"); // past the per-file limit, so it costs no budget
		fileOf(join(f.models, "e.md"), 110, "e");
		textFile(join(f.base, "AGENTS.md"), "r".repeat(10));

		// Whatever sits above the fixture (a developer's own AGENTS.md) spends the same budget: measure it first.
		const unlimited = discover(f.base, f.home, DS, { maxFileBytes: 300, maxTotalBytes: 1_000_000 });
		const prefix = `${posix(realpathSync(f.base))}/`;
		const above = unlimited.instructions.filter((i) => !posix(i.path).startsWith(prefix)).reduce((n, i) => n + i.bytes, 0);
		const maxFileBytes = 300, maxTotalBytes = above + 300;

		const result = under(discover(f.base, f.home, DS, { maxFileBytes, maxTotalBytes }), f.base);
		// global AGENTS.md + a.md, then e.md no longer fits, then the project AGENTS.md still does.
		expect(result.instructions.map((i) => basename(i.path))).toEqual(["AGENTS.md", "a.md", "AGENTS.md"]);
		expect(result.instructions.map((i) => i.content)).toEqual(["g".repeat(40), "a".repeat(178), "r".repeat(10)]);
		expect(warned(result, "big.md")[0]?.message).toMatch(/per-file limit/);
		expect(warned(result, "e.md")[0]?.message).toMatch(/total limit/);
		expect(warned(result, "a.md")).toEqual([]);
		expect(result.warnings).toHaveLength(2);
	});

	test("repeated calls stay identical, including after non-matching edits and an identical rewrite", () => {
		const f = fixture("cache");
		const models = join(f.base, MODELS);
		modelFile(join(models, "matching.md"), `models: ${yamlList(["deepseek-4.1-flash"])}`, "deepseek rules");
		modelFile(join(models, "gpt.md"), `models: ${yamlList(["gpt-5.6"])}`, "gpt rules");

		const first = under(discover(f.base, f.home, DS), f.base);
		expect(modelNames(first)).toEqual(["matching.md"]);
		const second = under(discover(f.base, f.home, DS), f.base);
		expect(second).toEqual(first);

		// A second file edited in a way that still does not match the target: the DeepSeek answer is unchanged.
		modelFile(join(models, "gpt.md"), `models: ${yamlList(["gpt-5.6", "o3"])}`, "gpt rules, edited");
		expect(under(discover(f.base, f.home, DS), f.base)).toEqual(first);

		// The matching file rewritten with its own text: the same instructions come back.
		modelFile(join(models, "matching.md"), `models: ${yamlList(["deepseek-4.1-flash"])}`, "deepseek rules");
		expect(under(discover(f.base, f.home, DS), f.base)).toEqual(first);

		// The cache is per target, not a remembered answer: another model sees its own file with its current body.
		const gpt = under(discover(f.base, f.home, GPT), f.base);
		expect(modelNames(gpt)).toEqual(["gpt.md"]);
		expect(modelsIn(gpt)[0]?.content).toContain("gpt rules");
		expect(gpt.warnings).toEqual([]);

		// An edit that does match is never hidden by the earlier answer.
		modelFile(join(models, "matching.md"), `models: ${yamlList(["deepseek-4.1-flash"])}`, "deepseek rules, edited");
		const edited = under(discover(f.base, f.home, DS), f.base);
		expect(modelsIn(edited)[0]?.content).toBe("deepseek rules, edited");
		expect(edited).not.toEqual(first);
	});
});
