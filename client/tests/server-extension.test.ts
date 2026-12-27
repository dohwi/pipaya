import { describe, expect, test } from "bun:test";
import { removalHint, flagVariable, serverFields, serverProvides, srvKey } from "../src/lib/server-extension";

describe("server extension helpers", () => {
	test("only admins with a confirmed managed installation may remove a server extension", () => {
		expect(removalHint({ removal: "managed" }, true)).toBe("");
		expect(removalHint({ removal: "managed" }, false)).not.toBe("");
		const reasons = [{}, { removal: "external" }, { removal: "missing" }] as const;
		const hints = reasons.map(ext => removalHint(ext, true));
		expect(hints.every(Boolean)).toBe(true);
		expect(new Set(hints).size).toBe(3);
	});
	test("the selection key is the name behind a prefix the sidebar tells apart from client ids", () => {
		expect(srvKey("demo-srv/index")).toBe("srv:demo-srv/index");
	});
	test("commands come as /name, then the tools", () => {
		expect(serverProvides({ commands: [{ name: "demo" }, { name: "x" }], tools: ["t1"] })).toEqual(["/demo", "/x", "t1"]);
		expect(serverProvides({ commands: [], tools: [] })).toEqual([]);
	});
	test("a flag becomes an upper-case variable with every other character an underscore", () => {
		expect(flagVariable("fast-mode")).toBe("PIPAYA_FLAG_FAST_MODE");
		expect(flagVariable("a.b c")).toBe("PIPAYA_FLAG_A_B_C");
	});
	test("no declared settings: nothing to show and nothing wrong", () => {
		expect(serverFields({})).toEqual({});
	});
	test("a valid form is parsed into its fields", () => {
		const r = serverFields({ settings: [{ key: "greeting", type: "string", label: "Greeting", default: "hi" }] });
		expect(r.problem).toBeUndefined();
		expect(r.fields).toHaveLength(1);
		expect(r.fields![0]!.key).toBe("greeting");
	});
	test("a key this client does not know is dropped and the rest of the form survives", () => {
		// A server extension can be newer than the app reading it: one unknown key must not hide every setting.
		const r = serverFields({
			settings: [
				{ key: "statusText", type: "string", label: "연결 상태", readonly: true, futureThing: 1 },
				{ key: "role", type: "string", label: "역할", default: "primary" },
			],
		} as never);
		expect(r.problem).toBeUndefined();
		expect(r.fields!.map((f) => f.key)).toEqual(["statusText", "role"]);
	});
	test("`when` can name an earlier field of a server form", () => {
		const role = { key: "role", type: "select", label: "역할", default: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] };
		const r = serverFields({ settings: [role, { key: "url", type: "string", label: "주소", when: { key: "role", equals: "b" } }] } as never);
		expect(r.problem).toBeUndefined();
		expect(r.fields![1]!.when).toEqual({ key: "role", equals: "b" });
		const later = serverFields({ settings: [{ key: "url", type: "string", label: "주소", when: { key: "role", equals: "b" } }, role] } as never);
		expect(later.problem).toMatch(/^settings\[0\]\.when\.key/);
	});
	test("a broken form is reported as text instead of throwing", () => {
		const r = serverFields({ settings: [{ key: "x", type: "nope", label: "X" }] });
		expect(r.fields).toBeUndefined();
		expect(typeof r.problem).toBe("string");
		expect(r.problem!.length).toBeGreaterThan(0);
	});
});

describe("server-only picker hint", () => {
	/** The one parsed field of a raw server form; `picker` is read whether or not this client knows the hint. */
	function parsed(raw: Record<string, unknown>): Record<string, unknown> {
		const r = serverFields({ settings: [raw] });
		expect(r.problem).toBeUndefined();
		expect(r.fields).toHaveLength(1);
		return r.fields![0] as unknown as Record<string, unknown>;
	}

	test("a field naming a built-in picker keeps the hint", () => {
		const field = parsed({ key: "targets", label: "Targets", type: "string", picker: "paired-devices" });
		expect(field.picker).toBe("paired-devices");
		expect(field).toMatchObject({ key: "targets", label: "Targets", type: "string" });
	});

	test("the hint belongs to no extension: any key or label may name the same picker", () => {
		// The client knows a picker by its name, never by an extension id or a field key, so two unrelated forms share one.
		const other = parsed({ key: "peers", label: "Peers", type: "string", picker: "paired-devices" });
		expect(other.picker).toBe("paired-devices");
		expect(other.key).toBe("peers");
	});

	test("the hint is ignored where another control owns the field", () => {
		// A secret is never listed, a read-only field is written by the extension, a boolean has no list to pick from,
		// and a component draws the field itself: the picker changes nothing there.
		const cases = [
			{ key: "token", label: "Token", type: "string", secret: true, picker: "paired-devices" },
			{ key: "status", label: "Status", type: "string", readonly: true, picker: "paired-devices" },
			{ key: "on", label: "On", type: "boolean", picker: "paired-devices" },
			{ key: "sliderValue", label: "Slider", type: "string", component: "Thing", picker: "paired-devices" },
		];
		for (const raw of cases) {
			const field = parsed(raw);
			expect(field.picker).toBeUndefined();
			expect(field.key).toBe(raw.key);
		}
	});

	test("a picker this client does not know is dropped and the field still shows", () => {
		const field = parsed({ key: "targets", label: "Targets", type: "string", picker: "no-such-picker" });
		expect(field.picker).toBeUndefined();
		expect(field).toMatchObject({ key: "targets", label: "Targets", type: "string" });
	});
});

test("server sections are presentation hints; invalid labels leave a plain field", () => {
	const fields = serverFields({ settings: [" Access ", "Access", " ", 42, "x".repeat(61)].map((section, i) => ({
		key: `f${i}`, type: "boolean", label: "Demo", section,
	})) }).fields;
	expect(fields?.map(field => field.section)).toEqual(["Access", "Access", undefined, undefined, undefined]);
});
