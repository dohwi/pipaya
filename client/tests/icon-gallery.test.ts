import { expect, test } from "bun:test";
import { autoTile, ICON_GALLERY } from "../src/lib/icon-gallery";
import { en } from "../src/lib/locales/en";

const shape = (id: string) => Object.entries(ICON_GALLERY).find(([, g]) => g.path === autoTile(id).path)?.[0];

test("a name picks the shape of its first known part, else its first letter", () => {
	expect(shape("search")).toBe("search");
	expect(shape("browser_hub")).toBe("globe");
	expect(shape("droid-hub")).toBe("smartphone");
	expect(shape("myDatabase")).toBe("database");
	expect(autoTile("zzz")).toMatchObject({ text: "Z" });
	expect(autoTile("홈랩")).toMatchObject({ text: "홈" });
	for (const odd of ["constructor", "__proto__", "", "-"]) expect(autoTile(odd).path).toBeUndefined();
	expect(autoTile("search")).toEqual(autoTile("search"));
});

test("every gallery icon has a drawable path and an English name of its own", () => {
	const labels = Object.values(ICON_GALLERY).map((g) => g.label);
	expect(new Set(labels).size).toBe(labels.length);
	for (const g of Object.values(ICON_GALLERY)) {
		expect(g.path).toMatch(/^M[-\d.]+ [-\d.]+[a-zA-Z][-\d.a-zA-Z ,]*$/);
		expect(en[g.label]).toBeTruthy();
	}
});
