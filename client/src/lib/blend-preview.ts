/** Read only the embedded TEST thumbnail. Never load the project or execute scripts. */
export function blendThumbnail(data: ArrayBuffer) {
	const bytes = new Uint8Array(data);
	const tag = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length));
	if (tag(0, 7) !== "BLENDER" || !/^[_-][vV]\d{3}$/.test(tag(7, 5))) return null;
	const little = tag(8, 1) === "v";
	const header = tag(7, 1) === "-" ? 24 : 20;
	const view = new DataView(data);
	const uint = (offset: number) => view.getUint32(offset, little);
	let offset = 12;
	while (offset + header <= bytes.length) {
		const code = tag(offset, 4);
		const length = uint(offset + 4);
		offset += header;
		if (offset + length > bytes.length) return null;
		if (code !== "TEST") {
			if (code !== "REND") return null;
			offset += length;
			continue;
		}
		if (length < 8) return null;
		const width = uint(offset), height = uint(offset + 4);
		if (!width || !height || width > 2048 || height > 2048 || length !== width * height * 4 + 8) return null;
		const pixels = new Uint8ClampedArray(length - 8);
		const stride = width * 4;
		for (let y = 0; y < height; y++) {
			const start = offset + 8 + y * stride;
			pixels.set(bytes.subarray(start, start + stride), (height - 1 - y) * stride);
		}
		return { width, height, pixels };
	}
	return null;
}
