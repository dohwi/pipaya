import { deflateSync } from "node:zlib";
import { ICON_SHAPES, type IconShape } from "./shared/icon-shapes.ts";
import { autoTone, ICON_COLORS, type IconColor } from "./shared/sidebar-icons.ts";

/**
 * Draws a ready-made shape on its colour as a PNG, the same tile the app's icon picker saves (`client/src/lib/icon-tile.ts`),
 * so an agent can choose one without a browser. Shapes only: the server has no fonts for letters or emoji.
 */
const PX = 128;
const SCALE = (PX * 0.56) / 24;
const OFFSET = (PX - 24 * SCALE) / 2;
type Point = [number, number];

/** An SVG path as straight pieces, in path units. Covers the commands the shapes use: M L H V C S A Z in both cases, and Q. */
export function flattenPath(d: string): [Point, Point][] {
	const out: [Point, Point][] = [];
	let at = 0, x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, cmd = "", last = "";
	const skip = () => { while (at < d.length && /[\s,]/.test(d[at]!)) at++; };
	const num = (): number => {
		skip();
		const m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i.exec(d.slice(at, at + 32));
		if (!m) throw new Error(`bad number in path at ${at}`);
		at += m[0].length;
		return Number(m[0]);
	};
	// arc flags may be written without a separator after them
	const flag = (): boolean => { skip(); return d[at++] === "1"; };
	const line = (nx: number, ny: number) => { out.push([[x, y], [nx, ny]]); x = nx; y = ny; };
	const curve = (steps: number, point: (t: number) => Point) => { for (let i = 1; i <= steps; i++) line(...point(i / steps)); };
	for (skip(); at < d.length; skip()) {
		if (/[a-z]/i.test(d[at]!)) cmd = d[at++]!;
		const up = cmd.toUpperCase();
		const ox = cmd === up ? 0 : x, oy = cmd === up ? 0 : y;
		if (up === "Z") line(sx, sy);
		else if (up === "M") {
			x = sx = ox + num(); y = sy = oy + num();
			cmd = cmd === "M" ? "L" : "l"; // further pairs are lines
		} else if (up === "L") { const nx = ox + num(); line(nx, oy + num()); }
		else if (up === "H") line(ox + num(), y);
		else if (up === "V") line(x, oy + num());
		else if (up === "C" || up === "S") {
			const px = x, py = y;
			const [ax, ay] = up === "C" ? [ox + num(), oy + num()] : /[CS]/.test(last) ? [2 * x - cx, 2 * y - cy] : [x, y];
			const bx = ox + num(), by = oy + num(), ex = ox + num(), ey = oy + num();
			curve(16, (t) => { const u = 1 - t; const f = (p: number, a: number, b: number, e: number) => u * u * u * p + 3 * u * u * t * a + 3 * u * t * t * b + t * t * t * e; return [f(px, ax!, bx, ex), f(py, ay!, by, ey)]; });
			cx = bx; cy = by;
		} else if (up === "Q") {
			const px = x, py = y, ax = ox + num(), ay = oy + num(), ex = ox + num(), ey = oy + num();
			curve(16, (t) => { const u = 1 - t; return [u * u * px + 2 * u * t * ax + t * t * ex, u * u * py + 2 * u * t * ay + t * t * ey]; });
		} else if (up === "A") {
			let rx = Math.abs(num()), ry = Math.abs(num());
			const phi = (num() * Math.PI) / 180, large = flag(), sweep = flag(), ex = ox + num(), ey = oy + num();
			if (!rx || !ry || (ex === x && ey === y)) line(ex, ey);
			else {
				// endpoint to centre form, SVG 1.1 appendix F.6
				const cos = Math.cos(phi), sin = Math.sin(phi), hx = (x - ex) / 2, hy = (y - ey) / 2;
				const x1 = cos * hx + sin * hy, y1 = cos * hy - sin * hx;
				const grow = Math.sqrt((x1 / rx) ** 2 + (y1 / ry) ** 2);
				if (grow > 1) { rx *= grow; ry *= grow; }
				const below = (rx * y1) ** 2 + (ry * x1) ** 2;
				const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * ry) ** 2 - below) / below);
				const ux = (k * rx * y1) / ry, uy = (-k * ry * x1) / rx;
				const mx = cos * ux - sin * uy + (x + ex) / 2, my = sin * ux + cos * uy + (y + ey) / 2;
				const from = Math.atan2((y1 - uy) / ry, (x1 - ux) / rx);
				let turn = Math.atan2((-y1 - uy) / ry, (-x1 - ux) / rx) - from;
				if (sweep && turn < 0) turn += 2 * Math.PI;
				if (!sweep && turn > 0) turn -= 2 * Math.PI;
				curve(Math.max(4, Math.ceil(Math.abs(turn) * 8)), (t) => {
					const a = from + turn * t, px = rx * Math.cos(a), py = ry * Math.sin(a);
					return t === 1 ? [ex, ey] : [mx + cos * px - sin * py, my + sin * px + cos * py];
				});
			}
		} else throw new Error(`unsupported path command ${cmd}`);
		last = up;
	}
	return out;
}

/** `oklch(0.52 chroma hue)` as sRGB bytes. */
function toneRgb({ hue, chroma }: { hue: number; chroma: number }): [number, number, number] {
	const a = chroma * Math.cos((hue * Math.PI) / 180), b = chroma * Math.sin((hue * Math.PI) / 180), L = 0.52;
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const byte = (v: number) => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)));
	return [byte(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), byte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), byte(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)];
}

function chunk(type: string, data: Buffer): Buffer {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const out = Buffer.alloc(body.length + 8);
	out.writeUInt32BE(data.length, 0);
	body.copy(out, 4);
	out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
	return out;
}

/** The tile as a 128px PNG. Without a colour it gets the one `seed` (the item's name) has automatically. */
export function shapeTile(shape: IconShape, seed: string, color?: IconColor): Buffer<ArrayBuffer> {
	const back = toneRgb(color ? ICON_COLORS[color] : autoTone(seed));
	const lines = flattenPath(ICON_SHAPES[shape].path).map(([p, q]) => [p[0], p[1], q[0], q[1]].map((v) => v * SCALE + OFFSET) as [number, number, number, number]);
	const rows = Buffer.alloc(PX * (1 + PX * 3)); // each row starts with filter type 0
	for (let y = 0; y < PX; y++) {
		for (let x = 0; x < PX; x++) {
			let near = Number.POSITIVE_INFINITY;
			const px = x + 0.5, py = y + 0.5;
			for (const [ax, ay, bx, by] of lines) {
				const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
				const t = len ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
				near = Math.min(near, (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2);
			}
			// a 2-unit stroke with round caps and joins: everything within one unit of the path
			const ink = Math.min(1, Math.max(0, SCALE - Math.sqrt(near) + 0.5));
			for (let c = 0; c < 3; c++) rows[y * (1 + PX * 3) + 1 + x * 3 + c] = Math.round(back[c]! + (255 - back[c]!) * ink);
		}
	}
	const head = Buffer.alloc(13);
	head.writeUInt32BE(PX, 0);
	head.writeUInt32BE(PX, 4);
	head.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
	return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
