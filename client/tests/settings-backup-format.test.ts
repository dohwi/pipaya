import { expect, test } from "bun:test";
import { parseSettingsBackup, readSettingsBackup } from "../src/components/settings/backup-format";
import { buildClientTransfer, TRANSFER_MAX_BYTES } from "../src/lib/client-transfer";
import { CONFIGURATION_MAX_BYTES } from "../src/lib/extensions/configuration";

const base = { schemaVersion: 1, servers: [], preferences: { theme: "dark" }, keybindings: {} };
const transfer = buildClientTransfer({ ...base, language: "en", includeTokens: false });
const selective = { ...base, extensions: [] };

test("two v1 formats are routed to their own reviews regardless of name", async () => {
	const filename = "pipaya-settings-2026.json";
	expect(parseSettingsBackup(JSON.stringify(base), filename).kind).toBe("transfer");
	for (const [kind, data] of [["backup", selective], ["transfer", transfer]] as const) {
		const text = JSON.stringify(data);
		expect(parseSettingsBackup(text, filename).kind).toBe(kind);
		expect((await readSettingsBackup(new File([text], filename))).kind).toBe(kind);
	}
});

test("malformed or ambiguous documents never fall through to the other importer", () => {
	for (const data of [{ ...transfer, extensions: [] }, { ...selective, extensions: false }, { ...transfer, schemaVersion: 8 }, { ...selective, schemaVersion: 8 }, null, []]) {
		expect(() => parseSettingsBackup(JSON.stringify(data), "settings.json")).toThrow();
	}
	expect(() => parseSettingsBackup("bad json", "invalid")).toThrow();
});

test("each format keeps its own byte limit", async () => {
	const padding = " ".repeat(TRANSFER_MAX_BYTES);
	expect(() => parseSettingsBackup(JSON.stringify(transfer) + padding, "transfer")).toThrow();
	expect(parseSettingsBackup(JSON.stringify(selective) + padding, "backup").kind).toBe("backup");
	await expect(readSettingsBackup(new File([new Uint8Array(CONFIGURATION_MAX_BYTES + 1)], "oversize"))).rejects.toThrow();
});
