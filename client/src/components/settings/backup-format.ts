import { parseClientTransfer, TRANSFER_MAX_BYTES, type ClientTransferBundle } from "../../lib/client-transfer";
import { CONFIGURATION_MAX_BYTES, parseConfiguration, type ConfigurationDocument } from "../../lib/extensions/configuration";
import { LocalizedError, t } from "../../lib/i18n";

export type BackupImport = { filename: string } & (
	| { kind: "backup"; document: ConfigurationDocument }
	| { kind: "transfer"; bundle: ClientTransferBundle }
);

/** Both legacy formats use schemaVersion 1 and .json. Identify by shape, not by filename or by trial imports. */
export function parseSettingsBackup(text: string, filename: string): BackupImport {
	const size = new TextEncoder().encode(text).length;
	if (size > CONFIGURATION_MAX_BYTES) throw new LocalizedError(t("설정 파일은 최대 4MiB입니다"));
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new LocalizedError(t("JSON 파일이 아닙니다"));
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new LocalizedError(t("지원하지 않는 설정 형식"));
	if ("extensions" in raw) {
		// Do not silently drop fields from a hybrid (or reroute a malformed selective backup).
		if ("includesTokens" in raw || "language" in raw || "exportedAt" in raw) throw new LocalizedError(t("지원하지 않는 설정 형식"));
		return { kind: "backup", document: parseConfiguration(raw), filename };
	}
	// Earlier transfers may omit the export date and token flag; the transfer parser validates these v1 files.
	if (!("servers" in raw) || !("schemaVersion" in raw)) {
		throw new LocalizedError(t("지원하지 않는 설정 형식"));
	}
	if (size > TRANSFER_MAX_BYTES) throw new LocalizedError(t("설정 데이터는 최대 2MiB입니다"));
	return { kind: "transfer", bundle: parseClientTransfer(raw), filename };
}

export async function readSettingsBackup(file: File): Promise<BackupImport> {
	if (file.size > CONFIGURATION_MAX_BYTES) throw new LocalizedError(t("설정 파일은 최대 4MiB입니다"));
	return parseSettingsBackup(await file.text(), file.name);
}
