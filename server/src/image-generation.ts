import type { Database } from "bun:sqlite";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, ImageContent, ImageModel, ImagesInputContent, Model } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import Type, { type Static } from "typebox";
import Value from "typebox/value";
import { badRequest } from "./errors.ts";
import { formatBytes, isUnsupportedPicture, MAX_IMAGE_BYTES, sniffImage } from "./image-file.ts";
import { DEFAULT_LIMITS, exifOrientation } from "./image-resize-core.ts";
import { previewImage, resizeImage } from "./image-resize.ts";
import type { ModelRegistry } from "./models.ts";
import { selectableModel } from "./model-choice.ts";
import { safePath, type ToolContext, type ToolDef } from "./tools.ts";

/**
 * Image generation. An image model (a connection's model marked `imageGeneration`) never runs a chat. The server's
 * "image model" setting picks one, and while it is set the agent gets the `generate_image` tool: it describes a picture
 * (and may pass pictures in the folder to edit), the picture is saved in the working directory and the tool answers
 * with its path and an inline preview.
 */

/** Where generated pictures land, relative to the session's working directory. */
export const GENERATED_DIR = ".pipaya/generated";
export const ImageApiSchema = Type.Union([Type.Literal("openrouter-images"), Type.Literal("openai-images")]);
export type ImageApi = Static<typeof ImageApiSchema>;

/** Prefer an explicit setting, then the endpoint. A CLIProxyAPI connection can serve multiple image protocols. */
export function resolveImageApi(baseUrl: string, provider: string, id: string, override?: ImageApi): ImageApi {
	if (override) return override;
	const host = new URL(baseUrl).hostname.toLowerCase();
	if (host === "api.openai.com") return "openai-images";
	if (host === "openrouter.ai") return "openrouter-images";
	if (/^cli-?proxy(?:-?api)?$/.test(provider) && /^gpt-image(?:-|$)/i.test(id.split("/").at(-1) ?? "")) return "openai-images";
	return "openrouter-images"; // preserve existing connections of unknown type
}
export const IMAGE_TOOL = "generate_image";
const MAX_INPUT_IMAGES = 4;
const MAX_REF_IMAGE_BYTES = 20 * 1024 * 1024;
export const IMAGE_TIMEOUT_MS = 180_000;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

export const ImageModelSchema = Type.Object(
	{
		model: Type.Union([Type.Object({ provider: Type.String({ minLength: 1 }), model: Type.String({ minLength: 1 }) }, { additionalProperties: false }), Type.Null()], {
			description: "The image model agents draw with (the generate_image tool). null = off: no agent gets the tool",
		}),
	},
	{ additionalProperties: false },
);
export type ImageModelValue = Static<typeof ImageModelSchema>;
export const ImageModelResult = Type.Object({ settings: ImageModelSchema, defaults: ImageModelSchema });
export const DEFAULT_IMAGE_MODEL = (): ImageModelValue => ({ model: null });
const KEY = "image_model";

export class ImageModelSettings {
	constructor(private db: Database, private registry: ModelRegistry) {}

	get(): ImageModelValue {
		const row = this.db.query("SELECT data FROM settings WHERE key = $key").get({ key: KEY }) as { data: string } | null;
		if (!row) return DEFAULT_IMAGE_MODEL();
		try {
			const parsed = JSON.parse(row.data);
			return Value.Check(ImageModelSchema, parsed) ? parsed : DEFAULT_IMAGE_MODEL();
		} catch {
			return DEFAULT_IMAGE_MODEL();
		}
	}

	set(next: ImageModelValue): ImageModelValue {
		if (next.model) {
			if (!selectableModel(this.registry, next.model, this.get().model)) throw badRequest(`unknown model ${next.model.provider}/${next.model.model}`);
			if (!this.registry.isImageModel?.(next.model.provider, next.model.model)) throw badRequest(`${next.model.provider}/${next.model.model} is not an image model`);
		}
		this.db.query("INSERT INTO settings (key, data) VALUES ($key, $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ key: KEY, data: JSON.stringify(next) });
		return this.get();
	}

	/** The chosen model while it still exists and is still an image model; anything else turns the tool off. */
	resolve(): Model<Api> | undefined {
		const chosen = this.get().model;
		if (!chosen || !this.registry.isImageModel?.(chosen.provider, chosen.model)) return undefined;
		return this.registry.models.getModel(chosen.provider, chosen.model);
	}
}

/** The image-model view of a connection's model entry: same endpoint and key, called through the image API. */
export function asImageModel(m: Model<Api> & { imageApi?: ImageApi }): ImageModel<string> {
	return { type: "image", id: m.id, name: m.name, api: m.imageApi ?? resolveImageApi(m.baseUrl, m.provider, m.id), provider: m.provider, baseUrl: m.baseUrl, input: m.input, cost: m.cost, output: ["image", "text"], ...(m.headers ? { headers: m.headers } : {}) };
}

export interface GeneratedImage {
	/** Relative to the working directory, under GENERATED_DIR. */
	path: string;
	mimeType: string;
	data: string;
}

/** Shared by the tool and the settings test; probing never writes to the working directory. */
export async function requestImages(registry: ModelRegistry, model: Model<Api>, prompt: string, inputs: ImageContent[], signal?: AbortSignal) {
	const input: ImagesInputContent[] = [{ type: "text", text: prompt }, ...inputs];
	const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	requestSignal.throwIfAborted();
	const result = await registry.models.generateImages(asImageModel(model), { input }, { signal: requestSignal, maxRetries: 0 });
	requestSignal.throwIfAborted();
	if (result.stopReason === "aborted") throw new Error("aborted");
	if (result.stopReason === "error") throw new Error(result.errorMessage ?? "image generation failed");
	if (!result.output.some((c) => c.type === "image")) {
		const note = result.output.flatMap((c) => c.type === "text" ? [c.text.trim()] : []).join(" ").trim();
		throw new Error(note ? `the model returned no picture: ${note.slice(0, 300)}` : "the model returned no picture");
	}
	return result;
}

/** Keep the full output on disk, not a second multi-MiB copy in each tool result and fork.
 * Only decode bounded PNGs. Leave GIF/WebP and small or unrecognized outputs alone. */
async function inlinePreview(bytes: Buffer, signal?: AbortSignal) {
	if (bytes.length <= 256 * 1024 || bytes.length > MAX_REF_IMAGE_BYTES) return null;
	const info = sniffImage(bytes);
	if (info?.mimeType !== "image/png" || !info.width || !info.height || info.width * info.height > 16_000_000) return null;
	return previewImage(bytes, 1024, 82, signal);
}

/** One request to the image model; write originals under GENERATED_DIR and return previews for chat. */
export async function generateImages(
	registry: ModelRegistry,
	model: Model<Api>,
	cwd: string,
	prompt: string,
	inputs: ImageContent[],
	signal?: AbortSignal,
): Promise<{ text: string; images: GeneratedImage[] }> {
	const result = await requestImages(registry, model, prompt, inputs, signal);
	const texts: string[] = [];
	const images: GeneratedImage[] = [];
	for (const c of result.output) {
		if (c.type === "text") {
			if (c.text.trim()) texts.push(c.text.trim());
			continue;
		}
		const bytes = Buffer.from(c.data, "base64");
		const mimeType = sniffImage(bytes)?.mimeType ?? c.mimeType;
		const path = `${GENERATED_DIR}/${Date.now().toString(36)}-${randomUUID().slice(0, 6)}.${EXT[mimeType] ?? "png"}`;
		const abs = safePath(cwd, path);
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, bytes);
		const preview = await inlinePreview(bytes, signal);
		images.push(preview
			? { path, mimeType: preview.mimeType, data: Buffer.from(preview.bytes).toString("base64") }
			: { path, mimeType, data: c.data });
	}
	return { text: texts.join("\n"), images };
}

// Base64 is stored verbatim in history and copied into forks. Share one budget across all outputs.
const MAX_INLINE_CHARS = 512 * 1024;

const DESCRIPTION =
	"Draw a picture with the image model and save it in the working directory (under .pipaya/generated). Describe the whole picture in `prompt`. " +
	"To edit or build on existing pictures, pass their paths in `images` (files in the working directory, e.g. one this tool made). " +
	"The user does not see the picture once you finish: to show it, embed the saved path in your reply as `![description](path)`.";

/** The `generate_image` tool, given while an image model is set. */
export function imageTool(registry: ModelRegistry, settings: ImageModelSettings): ToolDef {
	return {
		name: IMAGE_TOOL,
		description: DESCRIPTION,
		create(cwd, _roots, ctx?: ToolContext): AgentTool<any> {
			const curCwd = () => ctx?.getCwd?.() ?? cwd;
			return {
				name: IMAGE_TOOL,
				label: "Generate image",
				description: DESCRIPTION,
				parameters: Type.Object({
					prompt: Type.String({ minLength: 1, maxLength: 4000, description: "What the picture shows, in full" }),
					images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_INPUT_IMAGES, description: "Paths of pictures to edit or use as reference" })),
				}),
				executionMode: "sequential",
				async execute(_id, raw, signal) {
					const params = raw as { prompt: string; images?: string[] };
					const model = settings.resolve();
					if (!model) throw new Error("no image model is set (Settings → agent → image model)");
					const base = curCwd();
					const inputs: ImageContent[] = [];
					for (const p of params.images ?? []) {
						const abs = safePath(base, p);
						const info = await stat(abs);
						if (!info.isFile()) throw new Error(`${p} is not a file`);
						if (info.size > MAX_REF_IMAGE_BYTES) {
							throw new Error(`${p} is too large (${formatBytes(info.size)}); reference images must be at most 20 MB`);
						}
						const bytes = await readFile(abs);
						const sniffed = sniffImage(bytes);
						if (!sniffed) {
							const unsupported = isUnsupportedPicture(bytes);
							throw new Error(
								unsupported
									? `${p} is a ${unsupported} image; only PNG, JPEG, GIF and WebP are supported`
									: `${p} is not a valid PNG, JPEG, GIF or WebP image`,
							);
						}
						const fits =
							(sniffed.width ?? 0) <= DEFAULT_LIMITS.maxWidth &&
							(sniffed.height ?? 0) <= DEFAULT_LIMITS.maxHeight &&
							Math.ceil(bytes.length / 3) * 4 < DEFAULT_LIMITS.maxBytes;
						if (fits && sniffed.width && sniffed.height && exifOrientation(bytes) === 1) {
							inputs.push({ type: "image", data: bytes.toString("base64"), mimeType: sniffed.mimeType });
						} else {
							const resized = await resizeImage(bytes, DEFAULT_LIMITS, signal);
							if (resized) {
								inputs.push({ type: "image", data: resized.data, mimeType: resized.mimeType });
							} else if (bytes.length <= MAX_IMAGE_BYTES) {
								inputs.push({ type: "image", data: bytes.toString("base64"), mimeType: sniffed.mimeType });
							} else {
								throw new Error(`${p} could not be resized to fit the image size limit (${formatBytes(MAX_IMAGE_BYTES)})`);
							}
						}
					}
					const out = await generateImages(registry, model, base, params.prompt, inputs, signal);
					let remaining = MAX_INLINE_CHARS;
					const previews: ImageContent[] = [];
					const lines = out.images.map(({ path, data, mimeType }) => {
						if (data.length > remaining) return `Saved ${path} (preview omitted)`;
						remaining -= data.length;
						previews.push({ type: "image", data, mimeType });
						return `Saved ${path}`;
					});
					if (out.text) lines.push(`Model note: ${out.text}`);
					return {
						content: [{ type: "text", text: lines.join("\n") }, ...previews],
						details: { model: `${model.provider}/${model.id}`, paths: out.images.map((i) => i.path) },
					};
				},
			};
		},
	};
}
