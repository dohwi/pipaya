import { createAssistantMessageEventStream, type Api, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { accumulateUsage } from "./compaction.ts";
import { currentMedia, isCliProxy, mediaBytes, mediaCapabilities, type LocatedMedia, type MediaDirs, type MediaRef, usesResponsesForMedia } from "./media-input.ts";
import { videoMetadata, videoSegment } from "./video-decoder.ts";

type Item = Record<string, unknown>;
const object = (value: unknown): value is Item => !!value && typeof value === "object" && !Array.isArray(value);
// CLIProxy's Codex upstream rejects the native video_read tool (CLIProxyAPI#9161).
// Keep the same local decoder and per-run limits, but negotiate intervals via a private function.
const readTool = {
	type: "function", name: "pipaya_read_video", strict: false,
	description: "Inspect an attached video. Request up to 120 seconds, at most 180 frames. Samples follow the function result. Use audio only if has_audio is true.",
	parameters: {
		type: "object", additionalProperties: false, required: ["video_id", "start_seconds", "end_seconds", "modalities"],
		properties: {
			video_id: { type: "string" }, start_seconds: { type: "number" }, end_seconds: { type: "number" },
			modalities: { type: "array", items: { type: "string", enum: ["frames", "audio"] } },
			fps: { type: "number", description: "Frames per second, default 1" },
		},
	},
};
const MAX_CALLS = 16;
const MAX_REPLAY_BYTES = 32 * 1024 * 1024;

/** Run-scoped. Keep only charged excerpts, never the source video or provider call history. */
export class VideoBudget {
	constructor(readonly dataDir?: string) {}
	private calls = MAX_CALLS;
	private remaining = MAX_REPLAY_BYTES;
	private readonly metadata = new Map<string, Awaited<ReturnType<typeof videoMetadata>>>();
	private readonly excerpts = new Map<string, Item[]>();
	get available() { return this.calls > 0 && this.remaining > 0; }

	samples(ref: MediaRef) { return this.excerpts.get(ref.id) ?? []; }
	remember(ref: MediaRef, segment: Awaited<ReturnType<typeof videoSegment>>) {
		const parts: Item[] = [{ type: "input_text", text: `Video #file${ref.n} samples:` }];
		for (const frame of segment.frames ?? []) {
			parts.push({ type: "input_text", text: `${frame.timestamp_seconds}s:` }, { type: "input_image", image_url: frame.image_url });
		}
		if (segment.audio) parts.push({ type: "input_text", text: `Audio from ${segment.audio.start_seconds}s:` }, { type: "input_audio", audio_url: segment.audio.audio_url });
		this.excerpts.set(ref.id, [...this.samples(ref), ...parts]);
		return parts;
	}

	// Metadata replies cannot carry diagnostics. Probe before sending a reference, not after
	// the first billed model turn. Cache only the result for these exact verified bytes.
	async inspect(ref: MediaRef, bytes: Buffer, signal?: AbortSignal) {
		let result = this.metadata.get(ref.digest);
		if (!result) {
			try {
				result = await videoMetadata(bytes, signal, this.dataDir);
			} catch (error) {
				if (signal?.aborted) throw error;
				// Permanent input failure: retrying the same Responses payload cannot fix it.
				throw new Error(`Invalid request: cannot read video #file${ref.n}. Check the file or attach it as a regular file.`);
			}
			this.metadata.set(ref.digest, result);
		}
		return result;
	}

	reserve() {
		if (--this.calls < 0) throw new Error("Too many video calls. Try a shorter clip.");
	}
	charge(bytes: number) {
		this.remaining -= bytes;
		if (this.remaining < 0) throw new Error("Video input too large. Try a shorter clip or fewer frames.");
	}
}

/** Stateless Responses: replay native video calls only within this exchange. The actual frames/audio
 * never become agent tool results, SQLite messages, cached SDK conversation state or WS events. */
class MediaRequest {
	private replay: Item[] = [];
	private seen = new Set<string>();
	private readonly videos = new Map<string, LocatedMedia>();
	private output: Item[] = [];
	private readonly videoParts = new Map<string, { reference: Item; prior: Item[] }>();
	private readonly audio = new Map<string, string>();

	constructor(private budget: VideoBudget, private groups: LocatedMedia[][], private bridge: boolean, private signal?: AbortSignal) {
		for (const ref of groups.flat()) if (ref.kind === "video") this.videos.set(ref.id, ref);
	}

	async inject(payload: unknown) {
		if (!object(payload) || !Array.isArray(payload.input)) throw new Error("Invalid Responses payload for media");
		this.output = [];
		const input: Item[] = [...payload.input];
		const users = input.filter(item => item.role === "user").slice(-this.groups.length);
		for (const [i, group] of this.groups.entries()) {
			if (!group.length) continue;
			const user = users[i];
			if (!user || !Array.isArray(user.content)) throw new Error("Invalid media message position");
			const content = [...user.content];
			for (const ref of group) {
				if (!content.some(part => part.type === "input_text" && part.text.includes(ref.path))) throw new Error("Invalid media attachment position");
				content.push({ type: "input_text", text: `#file${ref.n} (${ref.kind}):` });
				if (ref.kind === "audio") {
					if (!this.audio.has(ref.id)) {
						const bytes = await mediaBytes(ref.cwd, ref, this.signal);
						this.audio.set(ref.id, `data:${ref.mime};base64,${bytes.toString("base64")}`);
					}
					content.push({ type: "input_audio", audio_url: this.audio.get(ref.id) });
				} else {
					let video = this.videoParts.get(ref.id);
					if (!video) {
						const meta = await this.budget.inspect(ref, await mediaBytes(ref.cwd, ref, this.signal), this.signal);
						// Snapshot prior tool turns once. Reads in this request are already in replay.
						const prior = this.budget.samples(ref);
						const hint = prior.length ? "only for additional samples of" : "to inspect";
						const reference = this.bridge
							? { type: "input_text", text: `Use ${readTool.name} ${hint} ${JSON.stringify({ video_id: ref.id, ...meta })}` }
							: { type: "input_video_reference", execution: "client", video_id: ref.id };
						video = { reference, prior };
						this.videoParts.set(ref.id, video);
					}
					if (this.budget.available) content.push(video.reference, ...video.prior);
					else content.push({ type: "input_text", text: "Video read limit reached. Continue with available samples." }, ...this.budget.samples(ref));
				}
			}
			input[input.indexOf(user)] = { ...user, content };
		}
		// Once the tool is withdrawn, send samples directly, not calls referring to a missing video/tool.
		if (!this.videos.size || !this.budget.available) return { ...payload, input, store: false };
		const body = { ...payload, input: input.concat(this.replay), store: false };
		const tools = Array.isArray(payload.tools) ? payload.tools : [];
		if (this.bridge && tools.some(t => t.name === readTool.name)) throw new Error("Video tool name conflict");
		return { ...body, parallel_tool_calls: false, tools: [...tools, this.bridge ? readTool : { type: "video_read", execution: "client" }] };
	}

	observe(event: unknown) {
		if (!object(event)) return;
		if (event.type === "response.output_item.done" && object(event.item)) this.output.push(event.item);
		if (event.type === "response.completed" && object(event.response) && Array.isArray(event.response.output) && event.response.output.length) {
			// The terminal event can also fill in encrypted reasoning omitted by item.done.
			this.output = event.response.output.filter(object);
		}
	}
	private isRead = (item: Item) => this.bridge ? item.type === "function_call" && item.name === readTool.name
		: item.type === "video_read_call" || item.type === "video_metadata_call";
	get needsRead() { return this.output.some(this.isRead); }

	async answer() {
		if (!this.budget.available) throw new Error("Unexpected video call after the video tool was withdrawn.");
		if (this.output.some(item => (item.type === "function_call" && !this.isRead(item)) || item.type === "custom_tool_call")) throw new Error("Unsupported mixed video and function calls");
		this.replay.push(...this.output);
		const samples: Item[] = [];
		for (const item of this.output.filter(this.isRead)) {
			this.signal?.throwIfAborted();
			if (!this.budget.available) break; // A single response can request several excerpts.
			const { call_id } = item;
			if (typeof call_id !== "string" || !call_id || this.seen.has(call_id) || (!this.bridge && item.execution !== "client") || item.file_id != null) {
				throw new Error("Invalid or excessive video calls. Try a shorter clip.");
			}
			this.budget.reserve();
			this.seen.add(call_id);
			let args: unknown = item;
			if (this.bridge) {
				try { args = JSON.parse(String(item.arguments)); }
				catch { throw new Error("Invalid video arguments"); }
			}
			if (!object(args)) throw new Error("Invalid video arguments");
			const { video_id } = args;
			const ref = typeof video_id === "string" ? this.videos.get(video_id) : undefined;
			const read = this.bridge || item.type === "video_read_call";
			let output: string | Awaited<ReturnType<typeof videoMetadata | typeof videoSegment>> = "Unknown video_id. Use an attached video reference.";
			if (ref) {
				const bytes = await mediaBytes(ref.cwd, ref, this.signal);
				try {
					if (this.bridge) {
						const meta = await this.budget.inspect(ref, bytes, this.signal);
						const scale = Math.min(1, 1024 / Math.max(meta.width, meta.height));
						const size = { width: Math.max(1, Math.round(meta.width * scale)), height: Math.max(1, Math.round(meta.height * scale)) };
						output = await videoSegment(bytes, { ...args, frames: { fps: args.fps ?? 1, size } }, this.signal, this.budget.dataDir);
					} else output = read ? await videoSegment(bytes, item, this.signal, this.budget.dataDir) : await this.budget.inspect(ref, bytes, this.signal);
				} catch (error) {
					this.signal?.throwIfAborted();
					output = error instanceof Error ? error.message : "Unable to read video.";
				}
				this.budget.charge(Buffer.byteLength(JSON.stringify(output)));
				if (typeof output !== "string" && !("duration_seconds" in output)) {
					const parts = this.budget.remember(ref, output);
					if (this.bridge) samples.push(...parts);
				}
			}
			if (this.bridge) {
				this.replay.push({ type: "function_call_output", call_id, output: typeof output === "string" ? output : "Requested video samples follow." });
				continue;
			}
			// Unlike video_read_call_output, client metadata replies cannot carry a diagnostic string.
			if (!read && typeof output === "string") throw new Error(`Invalid video metadata: ${output}`);
			this.replay.push({ type: `${item.type}_output`, call_id, execution: "client", ...(read ? { status: "completed" } : {}), output });
		}
		if (samples.length) this.replay.push({ role: "user", content: samples });
	}
}

type Stream = AssistantMessageEventStream;
type Dispatch<T> = (model: Model<Api>, options: SimpleStreamOptions, followUp: boolean) => Promise<T>;
export function streamWithMedia(budget: VideoBudget | undefined, model: Model<Api>, ctx: Context, opts: SimpleStreamOptions, dirs: MediaDirs, dispatch: Dispatch<Stream>): Promise<Stream>;
export function streamWithMedia(budget: VideoBudget | undefined, model: Model<Api>, ctx: Context, opts: SimpleStreamOptions, dirs: MediaDirs, dispatch: Dispatch<Stream | undefined>): Promise<Stream | undefined>;
export async function streamWithMedia(budget: VideoBudget | undefined, model: Model<Api>, ctx: Context, opts: SimpleStreamOptions, dirs: MediaDirs, dispatch: Dispatch<Stream | undefined>): Promise<Stream | undefined> {
	const groups = mediaCapabilities(model).audioInput ? currentMedia(ctx, model, dirs) : [];
	if (!groups.length) return dispatch(model, opts, false);
	// Responses may otherwise normalize omitted strict flags and require optional tool fields (e.g. peer.server).
	const target = usesResponsesForMedia(model) ? { ...model, api: "openai-responses", compat: { supportsStrictMode: true } } : model;
	const request = new MediaRequest(budget ?? new VideoBudget(), groups, isCliProxy(model.provider), opts.signal);
	const options: SimpleStreamOptions = {
		...opts, transport: "sse",
		onPayload: async (payload, m) => request.inject((await opts.onPayload?.(payload, m)) ?? payload),
		onProviderStreamEvent: (event, m) => { request.observe(event); return opts.onProviderStreamEvent?.(event, m); },
	};
	const first = await dispatch(target, options, false);
	if (!first || !groups.some(group => group.some(ref => ref.kind === "video"))) return first;
	const out = createAssistantMessageEventStream();
	let usage: AssistantMessage["usage"] | null = null;
	let last: AssistantMessage | undefined;
	void (async () => {
		let source: Stream | undefined = first;
		let followUp = false;
		while (source) {
			// Do not expose interim responses as assistant text or tool invocations. A native read can
			// follow a preamble or reasoning, and only the final response belongs to the transcript.
			const pending: AssistantMessageEvent[] = [];
			for await (const event of source) {
				if (event.type === "done" || event.type === "error") {
					last = event.type === "done" ? event.message : event.error;
					const latest = last.usage?.totalTokens;
					usage = accumulateUsage(usage, last.usage);
					if (event.type === "done" && request.needsRead) break;
					if (followUp && usage) Object.assign(last, { usage, mediaContextTokens: latest });
					for (const part of pending) out.push(part);
					out.push(event);
					out.end(last);
					return;
				}
				if (event.type !== "start") pending.push(event);
				else if (!followUp) out.push({ ...event, partial: { ...event.partial, content: [] } });
			}
			if (!last || !request.needsRead) break;
			await request.answer();
			opts.signal?.throwIfAborted();
			followUp = true;
			source = await dispatch(target, options, true);
		}
		throw new Error("Incomplete video response");
	})().catch(e => {
		const reason = opts.signal?.aborted ? "aborted" : "error";
		const error = { ...last, role: "assistant", provider: model.provider, model: model.id, api: target.api, content: [], usage: usage ?? last?.usage,
			stopReason: reason, timestamp: Date.now(), errorMessage: reason === "aborted" ? "Aborted" : e instanceof Error ? e.message : "Video input failed" } as AssistantMessage;
		out.push({ type: "error", reason, error });
		out.end(error);
	});
	return out;
}
