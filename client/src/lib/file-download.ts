import { ApiError, type Api } from "./api";
import { t } from "./i18n";
import { saveFile } from "./save-file";
import { isTauri } from "./tauri";

interface Destination {
	write: (blob: Blob) => Promise<void>;
	end: (commit: boolean) => Promise<void>;
}

async function destination(name: string, size: number): Promise<Destination | null> {
	if (isTauri()) {
		const { invoke } = await import("@tauri-apps/api/core");
		const id = await invoke<number | null>("begin_download", { name, size });
		if (id === null) return null;
		return {
			async write(blob) {
				if (blob.size) await invoke("write_download", new Uint8Array(await blob.arrayBuffer()), { headers: { "x-download-id": String(id) } });
			},
			end: (commit) => invoke("end_download", { id, commit }),
		};
	}
	// Blob parts stay in browser-managed storage. Never concatenate the bytes on the JS heap.
	const parts: Blob[] = [];
	return {
		async write(blob) { parts.push(blob); },
		async end(commit) { if (commit) await saveFile(new Blob(parts), name); },
	};
}

/** Retry only the unread part on a dropped connection, never an ambiguous disk write. */
export async function transferFile(api: Pick<Api, "downloadPart">, sid: string, path: string, name: string,
	signal: AbortSignal, progress: (percent: number) => void, open = destination) {
	async function read(offset: number) {
		for (let attempt = 0; ; attempt++) {
			signal.throwIfAborted();
			try {
				return await api.downloadPart(sid, path, offset, signal);
			} catch (e) {
				if (e instanceof ApiError && e.status === 413) throw new Error(t("대용량 파일을 다운로드하려면 서버를 업데이트하세요."));
				const transient = e instanceof ApiError ? e.status === 0 || e.status >= 500 : e instanceof TypeError || (e as Error).name === "TimeoutError";
				if (signal.aborted || !transient || attempt >= 2) throw e;
				await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
			}
		}
	}
	let part = await read(0);
	const { size, etag } = part;
	signal.throwIfAborted();
	const sink = await open(name, size);
	if (!sink) return false;
	let offset = 0;
	try {
		while (true) {
			signal.throwIfAborted();
			if (part.size !== size || part.etag !== etag) throw new Error(t("파일이 변경되었습니다. 새로고침 후 다시 시도하세요."));
			await sink.write(part.blob);
			offset += part.blob.size;
			if (offset === size) break;
			progress(Math.floor(offset * 100 / size));
			part = await read(offset);
		}
		signal.throwIfAborted();
	} catch (e) {
		await sink.end(false);
		throw e;
	}
	await sink.end(true);
	return true;
}
