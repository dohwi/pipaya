/** Let the browser encode the blob without a full-size JS byte array and binary string. */
export function dataUrl(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(reader.error);
		reader.onabort = () => reject(new DOMException("Aborted", "AbortError"));
		reader.onload = () => resolve(reader.result as string);
		reader.readAsDataURL(blob);
	});
}

export async function blobBase64(blob: Blob): Promise<string> {
	if (blob.size === 0) return "";
	// Older non-browser hosts (including test runners) may lack FileReader.
	if (typeof FileReader === "undefined") {
		const bytes = new Uint8Array(await blob.arrayBuffer());
		let out = "";
		for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		return btoa(out);
	}
	const url = await dataUrl(blob);
	return url.slice(url.lastIndexOf(",") + 1);
}
