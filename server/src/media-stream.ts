import { createAssistantMessageEventStream, type Api, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { accumulateUsage } from "./compaction.ts";
import { currentMedia, mediaBytes, mediaCapabilities, type MediaRef, usesResponsesForMedia } from "./media-input.ts";
import { videoMetadata, videoSegment } from "./video-decoder.ts";

type Item = Record<string, unknown>;
const object = (value: unknown): value is Item => !!value && typeof value === "object" && !Array.isArray(value);
const isCall = (item: Item) => item.type === "video_read_call" || item.type === "video_metadata_call";
const MAX_CALLS = 16;
const MAX_REPLAY_BYTES = 32 * 1024 * 1024;

/** Shared by retries and ordinary agent tool turns. Never retain any media bytes on the live session. */
export class VideoBudget {
	constructor(readonly dataDir?: string) {}
	private calls = MAX_CALLS;
	private remaining = MAX_REPLAY_BYTES;
	private readonly metadata = new Map<string, Awaited<ReturnType<typeof videoMetadata>>>();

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
	private readonly videos = new Map<string, MediaRef>();
	private output: Item[] = [];
	private readonly audio = new Map<string, string>();

	constructor(private budget: VideoBudget, private groups: MediaRef[][], private cwd: string, private signal?: AbortSignal) {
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
						const bytes = await mediaBytes(this.cwd, ref, this.signal);
						this.audio.set(ref.id, `data:${ref.mime};base64,${bytes.toString("base64")}`);
					}
					content.push({ type: "input_audio", audio_url: this.audio.get(ref.id) });
				} else {
					if (!this.replay.length) await this.budget.inspect(ref, await mediaBytes(this.cwd, ref, this.signal), this.signal);
					content.push({ type: "input_video_reference", execution: "client", video_id: ref.id });
				}
			}
			input[input.indexOf(user)] = { ...user, content };
		}
		const body = { ...payload, input: input.concat(this.replay), store: false };
		if (!this.videos.size) return body;
		return { ...body, parallel_tool_calls: false, tools: [...(Array.isArray(payload.tools) ? payload.tools : []), { type: "video_read", execution: "client" }] };
	}

	observe(event: unknown) {
		if (!object(event)) return;
		if (event.type === "response.output_item.done" && object(event.item)) this.output.push(event.item);
		if (event.type === "response.completed" && object(event.response) && Array.isArray(event.response.output) && event.response.output.length) {
			// The terminal event can also fill in encrypted reasoning omitted by item.done.
			this.output = event.response.output.filter(object);
		}
	}
	get needsRead() { return this.output.some(isCall); }

	async answer() {
		if (this.output.some(item => item.type === "function_call" || item.type === "custom_tool_call")) throw new Error("Unsupported mixed video and function calls");
		this.replay.push(...this.output);
		for (const item of this.output.filter(isCall)) {
			this.signal?.throwIfAborted();
			const { call_id, video_id } = item;
			if (typeof call_id !== "string" || !call_id || this.seen.has(call_id) || item.execution !== "client" || item.file_id != null) {
				throw new Error("Invalid or excessive video calls. Try a shorter clip.");
			}
			this.budget.reserve();
			this.seen.add(call_id);
			const ref = typeof video_id === "string" ? this.videos.get(video_id) : undefined;
			const read = item.type === "video_read_call";
			let output: unknown = "Unknown video_id. Use an attached video reference.";
			if (ref) {
				const bytes = await mediaBytes(this.cwd, ref, this.signal);
				try {
					output = read ? await videoSegment(bytes, item, this.signal, this.budget.dataDir) : await this.budget.inspect(ref, bytes, this.signal);
				} catch (error) {
					this.signal?.throwIfAborted();
					output = error instanceof Error ? error.message : "Unable to read video.";
				}
				this.budget.charge(Buffer.byteLength(JSON.stringify(output)));
			}
			// Unlike video_read_call_output, client metadata replies cannot carry a diagnostic string.
			if (!read && typeof output === "string") throw new Error(`Invalid video metadata: ${output}`);
			this.replay.push({ type: `${item.type}_output`, call_id, execution: "client", ...(read ? { status: "completed" } : {}), output });
		}
	}
}

type Stream = AssistantMessageEventStream;
type Dispatch<T> = (model: Model<Api>, options: SimpleStreamOptions, followUp: boolean) => Promise<T>;
export function streamWithMedia(budget: VideoBudget | undefined, model: Model<Api>, ctx: Context, opts: SimpleStreamOptions, cwd: string, dispatch: Dispatch<Stream>): Promise<Stream>;
export function streamWithMedia(budget: VideoBudget | undefined, model: Model<Api>, ctx: Context, opts: SimpleStreamOptions, cwd: string, dispatch: Dispatch<Stream | undefined>): Promise<Stream | undefined>;
export async function streamWithMedia(budget: VideoBudget | undefined, model: Model<Api>, ctx: Context, opts: SimpleStreamOptions, cwd: string, dispatch: Dispatch<Stream | undefined>): Promise<Stream | undefined> {
	const groups = mediaCapabilities(model).audioInput ? currentMedia(ctx, model, cwd) : [];
	if (!groups.length) return dispatch(model, opts, false);
	const target = usesResponsesForMedia(model) ? { ...model, api: "openai-responses", compat: undefined } : model;
	const request = new MediaRequest(budget ?? new VideoBudget(), groups, cwd, opts.signal);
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
