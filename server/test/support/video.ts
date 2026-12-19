import { expect } from "bun:test";
import { dirname } from "node:path";

export function ffmpeg(args: string[], stdin?: Buffer) {
	const exe = Bun.which("ffmpeg")!;
	const result = Bun.spawnSync([exe, "-v", "error", "-cpucount", "1", ...args, "pipe:1"], {
		windowsHide: true, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "ignore", cwd: dirname(exe),
		env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}, timeout: 10000, killSignal: "SIGKILL",
	});
	expect(result.success).toBe(true);
	return result.stdout;
}

export const mp4 = ["-movflags", "+frag_keyframe+empty_moov", "-f", "mp4"];
export function fixture(sound = false) {
	return ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=96x64:r=10:d=2,drawbox=x=48:y=0:w=48:h=64:color=blue:t=fill",
		...(sound ? ["-f", "lavfi", "-i", "sine=f=440:d=2", "-c:a", "aac"] : []), "-threads", "1", "-c:v", "mpeg4", ...mp4]);
}
