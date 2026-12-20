import { WEBM_PREFIX_BYTES, webmKind } from "@shared/webm";
import { MAX_FILE_BYTES, previewKind } from "../files";
import type { ModelInfo, UploadFile } from "../types";

export const MAX_AUDIO_INPUT_BYTES = 32 * 1024 * 1024;
export type MediaInputKind = NonNullable<UploadFile["media"]>;
type MediaModel = Pick<ModelInfo, "audioInput" | "videoInput" | "mediaTarget">;
type MediaFile = Pick<UploadFile, "name" | "mimeType" | "size" | "data">;
export type MediaAttachment = { kind: MediaInputKind } | { fallback: "model" | "size" | "format" } | null;

/** Match the upload route, not the wider set of formats the client can play in a preview. */
function inputKind(file: MediaFile): MediaInputKind | null {
	if (/\.webm$/i.test(file.name)) {
		// Browsers often label even audio-only WebM as video/webm. Decide before showing
		// the original-audio vs requested-segments notice; never switch on the server.
		try {
			const prefix = atob(file.data.slice(0, WEBM_PREFIX_BYTES / 3 * 4));
			return webmKind(Uint8Array.from(prefix, c => c.charCodeAt(0)));
		} catch { return null; }
	}
	if (/\.(wav|mp3|m4a|ogg|oga|opus)$/i.test(file.name)) return "audio";
	if (/\.(mp4|m4v|mov)$/i.test(file.name)) return "video";
	return null;
}

/** In attachment order, allocate the server's audio budget to files that fit; other media stays as plain files. */
export function mediaAttachments(files: readonly MediaFile[], model: MediaModel | undefined): MediaAttachment[] {
	let audioLeft = MAX_AUDIO_INPUT_BYTES;
	return files.map((file) => {
		const kind = inputKind(file);
		if (!kind) {
			const preview = previewKind(file.name, file.mimeType);
			return preview === "audio" || preview === "video" || /^video\//i.test(file.mimeType) ? { fallback: "format" } : null;
		}
		if (!model?.mediaTarget || (kind === "audio" ? model?.audioInput : model?.videoInput) !== true) return { fallback: "model" };
		if (file.size <= 0) return { fallback: "format" };
		if (file.size > (kind === "audio" ? audioLeft : MAX_FILE_BYTES)) return { fallback: "size" };
		if (kind === "audio") audioLeft -= file.size;
		return { kind };
	});
}

/** Recheck marked inputs after a delayed send resolves its destination. Never promote a plain file on retry. */
export function supportsMarkedMedia(files: readonly UploadFile[], model: MediaModel | undefined): boolean {
	const marked = files.filter((file) => file.media);
	return mediaAttachments(marked, model).every((plan, i) => plan && "kind" in plan && plan.kind === marked[i]?.media && model?.mediaTarget === marked[i]?.mediaTarget);
}
