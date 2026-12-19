import { MAX_AUDIO_INPUT_BYTES } from "./media-attachments";

const FORMATS = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus", "audio/ogg"];

export function recordingFormat(supports: (type: string) => boolean): string | undefined {
	return FORMATS.find(supports);
}

export function recordingExtension(type: string): string | undefined {
	switch (type.split(";")[0]?.toLowerCase()) {
		case "audio/webm": return "webm";
		case "audio/mp4": return "m4a";
		case "audio/ogg": return "ogg";
		default: return undefined;
	}
}

export type CaptureFailure = "device" | "tooShort" | "tooBig";

/** Local capture only: nothing leaves the app until the resulting File is attached and the user sends it. */
export class AudioCapture {
	private stream?: MediaStream;
	private recorder?: MediaRecorder;
	private chunks: Blob[] = [];
	private size = 0;
	private closed = false;
	private finishing = false;
	private timer?: ReturnType<typeof setTimeout>;

	constructor(private options: {
		mimeType: string;
		open: () => Promise<MediaStream>;
		create: (stream: MediaStream, type: string) => MediaRecorder;
		current: () => boolean;
		onstart: () => void;
		onfile: (file: File) => void;
		onfailure: (reason: CaptureFailure, error?: unknown) => void;
	}) {}

	async start(): Promise<void> {
		try {
			const stream = await this.options.open();
			if (this.closed || !this.options.current()) {
				for (const track of stream.getTracks()) track.stop();
				return;
			}
			this.stream = stream;
			const recorder = this.options.create(stream, this.options.mimeType);
			this.recorder = recorder;
			recorder.ondataavailable = ({ data }) => {
				if (this.closed || !data.size) return;
				this.size += data.size;
				if (this.size > MAX_AUDIO_INPUT_BYTES) return this.fail("tooBig");
				this.chunks.push(data);
			};
			recorder.onerror = (event) => this.fail("device", event);
			recorder.onstop = () => {
				if (!this.finishing) return this.fail("device");
				if (!this.size) return this.fail("tooShort");
				const type = recorder.mimeType || this.chunks[0]?.type || this.options.mimeType;
				const ext = recordingExtension(type);
				if (!ext) return this.fail("device");
				const file = new File(this.chunks, `recording-${Date.now()}.${ext}`, { type });
				const current = this.options.current();
				this.cancel();
				if (current) this.options.onfile(file);
			};
			recorder.start(1000); // bound retained chunks during a long capture, not just at stop
			// Leave headroom for the recorder's last chunk under the provider's 20-minute limit.
			this.timer = setTimeout(() => this.finish(), 1190_000);
			this.options.onstart();
		} catch (error) {
			this.fail("device", error);
		}
	}

	finish(): void {
		if (!this.recorder || this.closed || this.finishing) return;
		this.finishing = true;
		try {
			this.recorder.stop();
			this.stopTracks();
		} catch (error) {
			this.fail("device", error);
		}
	}

	cancel(): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.timer);
		const recorder = this.recorder;
		this.recorder = undefined;
		if (recorder) {
			recorder.ondataavailable = null;
			recorder.onerror = null;
			recorder.onstop = null;
			try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* still release tracks */ }
		}
		this.stopTracks();
		this.chunks = [];
	}

	private stopTracks(): void {
		for (const track of this.stream?.getTracks() ?? []) track.stop();
		this.stream = undefined;
	}

	private fail(reason: CaptureFailure, error?: unknown): void {
		const current = !this.closed && this.options.current();
		this.cancel();
		if (current) this.options.onfailure(reason, error);
	}
}
