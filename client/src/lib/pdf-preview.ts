import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import worker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?raw";

// One bundled module URL for the lifetime of this lazy chunk. Tauri only allows blob workers.
GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([worker], { type: "text/javascript" }));
const assets = new URL(import.meta.env.DEV ? "/node_modules/pdfjs-dist/" : "/pdfjs/", document.baseURI).href;

export function openPdf(data: ArrayBuffer) {
	return getDocument({
		data,
		cMapUrl: assets + "cmaps/",
		standardFontDataUrl: assets + "standard_fonts/",
		wasmUrl: assets + "wasm/",
		iccUrl: assets + "iccs/",
		canvasMaxAreaInBytes: 32 * 1024 * 1024,
		stopAtErrors: true,
	});
}
