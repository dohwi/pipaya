/** Inspect only the WebM initialization data, not arbitrary codec strings or bytes in clusters. */
export const WEBM_PREFIX_BYTES = 96 * 1024;

interface Element {
	id: number;
	start: number;
	end: number;
}

/** A browser recording may have an unknown Segment size. All other elements we read must fit
 * completely inside their parent and the bounded prefix. Never guess audio from a partial Tracks. */
export function webmKind(bytes: Uint8Array): "audio" | "video" | null {
	const limit = Math.min(bytes.length, WEBM_PREFIX_BYTES);
	let remaining = 2048;
	function element(offset: number, end: number, allowSegment = false): Element | null {
		if (--remaining < 0 || offset >= end) return null;
		const width = Math.clz32(bytes[offset]!) - 23;
		if (width > 4 || offset + width >= end) return null;
		let id = 0;
		for (let i = 0; i < width; i++) id = id * 256 + bytes[offset++]!;
		const first = bytes[offset++]!;
		const length = Math.clz32(first) - 23;
		if (length > 8 || offset + length - 1 > end) return null;
		const mask = 0xff >> length;
		let size = first & mask;
		let unknown = size === mask;
		for (let i = 1; i < length; i++) {
			const byte = bytes[offset++]!;
			size = size * 256 + byte;
			unknown &&= byte === 0xff;
		}
		if (allowSegment && id === 0x18538067) return { id, start: offset, end: unknown ? end : Math.min(end, offset + size) };
		if (unknown || size > end - offset) return null;
		return { id, start: offset, end: offset + size };
	}

	const header = element(0, Math.min(4096, limit));
	if (header?.id !== 0x1a45dfa3) return null;
	let webm = false;
	for (let pos = header.start; pos < header.end;) {
		const field = element(pos, header.end);
		if (!field) return null;
		if (field.id === 0x4282) {
			if (webm || field.end - field.start !== 4 || String.fromCharCode(...bytes.subarray(field.start, field.end)) !== "webm") return null;
			webm = true;
		}
		pos = field.end;
	}
	if (!webm) return null;
	let segment = element(header.end, limit, true);
	while (segment?.id === 0xec) segment = element(segment.end, limit, true); // Void padding
	if (segment?.id !== 0x18538067) return null;
	let tracks = element(segment.start, segment.end);
	while (tracks && tracks.id !== 0x1654ae6b) tracks = element(tracks.end, segment.end);
	if (!tracks) return null;
	let audio = false, video = false;
	for (let pos = tracks.start; pos < tracks.end;) {
		const entry = element(pos, tracks.end);
		if (!entry) return null;
		pos = entry.end;
		if (entry.id !== 0xae) continue;
		let type: number | undefined;
		for (let at = entry.start; at < entry.end;) {
			const field = element(at, entry.end);
			if (!field) return null;
			at = field.end;
			if (field.id !== 0x83) continue;
			if (type !== undefined || field.end === field.start || field.end - field.start > 8) return null;
			type = 0;
			for (let i = field.start; i < field.end; i++) type = type * 256 + bytes[i]!;
		}
		if (!type) return null;
		if (type === 1) video = true;
		if (type === 2) audio = true;
	}
	return video ? "video" : audio ? "audio" : null;
}
