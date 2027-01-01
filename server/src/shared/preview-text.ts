/** UTF-16 is preview-only. Undefined means no BOM; null means malformed data or binary. */
export function decodeUtf16Preview(bytes: Uint8Array, truncated: boolean): string | null | undefined {
	const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
		: bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
	if (!encoding) return undefined;
	try {
		// Streaming omits a partial code point when the bounded read ends inside a surrogate pair.
		const text = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: truncated });
		return text && !text.includes("\0") ? text : null;
	} catch {
		return null;
	}
}
