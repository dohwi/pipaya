/** OGV.js draws Theora to canvas and implements the media controls used by video-view. */
export type PlayerMedia = HTMLElement & Pick<HTMLVideoElement,
	"src" | "readyState" | "currentTime" | "duration" | "volume" | "muted" | "paused" | "ended" |
	"playbackRate" | "videoWidth" | "videoHeight" | "pause"> & { play(): Promise<void> | void; stop?(): void };

type Ogv = {
	OGVLoader: { base: string };
	OGVPlayer: new (options: { worker: boolean }) => PlayerMedia;
};

// Only the bundled, same-origin Ogg modules are loaded. No remote worker or media URL is accepted here.
let runtime: Promise<Ogv> | undefined;
function loadRuntime(): Promise<Ogv> {
	const base = import.meta.env.DEV ? "/node_modules/ogv/dist" : "/ogv";
	return runtime ??= new Promise<Ogv>((resolve, reject) => {
		const script = document.createElement("script");
		script.src = `${base}/ogv.js`;
		script.onload = () => {
			script.remove();
			const ogv = window as Window & Partial<Ogv>;
			if (!ogv.OGVLoader || !ogv.OGVPlayer) return reject(new Error("Missing Ogg player"));
			ogv.OGVLoader.base = base;
			resolve({ OGVPlayer: ogv.OGVPlayer, OGVLoader: ogv.OGVLoader });
		};
		script.onerror = () => {
			script.remove();
			reject(new Error("Cannot load Ogg player"));
		};
		document.head.append(script);
	}).catch((e) => {
		runtime = undefined;
		throw e;
	});
}

export async function createOgvPlayer(): Promise<PlayerMedia> {
	const { OGVPlayer } = await loadRuntime();
	// WebViews only allow blob workers. Single-threaded WASM works there without changing CSP.
	const video = new OGVPlayer({ worker: false });
	video.setAttribute("preload", "auto");
	return video;
}
