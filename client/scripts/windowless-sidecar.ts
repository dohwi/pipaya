import { closeSync, openSync, readSync, writeSync } from "node:fs";

/** Link our freshly compiled sidecar as /SUBSYSTEM:WINDOWS, before packaging/signing it.
 * Bun 1.3's hide-console flag still produces a console PE: hiding it at startup is too late
 * to prevent Windows allocating a terminal when a third-party MCP host starts the image.
 * Change only the standard subsystem field, leaving Bun's appended JS payload in place.
 */
export function windowlessSidecar(file: string): void {
	const fd = openSync(file, "r+");
	const read = (offset: number, length: number) => {
		const buf = Buffer.alloc(length);
		if (readSync(fd, buf, 0, length, offset) !== length) throw new Error("truncated Windows sidecar");
		return buf;
	};
	try {
		const dos = read(0, 64);
		if (dos.toString("ascii", 0, 2) !== "MZ") throw new Error("not a Windows sidecar");
		const pe = dos.readUInt32LE(60);
		const header = read(pe, 24 + 70);
		if (header.readUInt32LE(0) !== 0x4550 || header.readUInt16LE(20) < 70 || header.readUInt16LE(24) !== 0x20b) throw new Error("invalid Windows sidecar PE32+ header");
		const field = 24 + 68;
		const subsystem = header.readUInt16LE(field);
		if (subsystem === 2) return;
		if (subsystem !== 3) throw new Error(`unexpected Windows sidecar subsystem: ${subsystem}`);
		if (writeSync(fd, Buffer.from([2, 0]), 0, 2, pe + field) !== 2) throw new Error("could not set Windows sidecar subsystem");
	} finally { closeSync(fd); }
}
