import { sniffImage } from "@shared/image-header";
import { uid } from "../format";

/** AndroidX injects this object only into the app page. Nothing reads the system clipboard. */
interface KeyboardBridge extends EventTarget {
	postMessage(id: string): void;
}

/** One registration per editable draft. A late reply must not follow focus to another chat. */
export function keyboardImages(field: HTMLElement, receive: (file: File | null) => void) {
	const bridge = (window as Window & { pipayaKeyboard?: KeyboardBridge }).pipayaKeyboard;
	if (!bridge) return;
	let id = "";
	const focus = () => {
		if (id) return;
		id = uid();
		bridge.postMessage(id);
	};
	const blur = () => {
		if (!id) return;
		id = "";
		bridge.postMessage(id);
	};
	function message(event: Event) {
		if (!id || document.activeElement !== field) return;
		const data: unknown = (event as MessageEvent).data;
		if (data === id) return receive(null); // native read failed
		if (!(data instanceof ArrayBuffer)) return;
		const frame = new Uint8Array(data);
		if (frame[id.length] !== 10 || new TextDecoder().decode(frame.subarray(0, id.length)) !== id) return;
		const bytes = frame.subarray(id.length + 1);
		const type = sniffImage(bytes)?.mimeType;
		receive(type ? new File([bytes], `pasted.${type.slice(6)}`, { type }) : null);
	}
	field.addEventListener("focus", focus);
	field.addEventListener("blur", blur);
	bridge.addEventListener("message", message);
	if (document.activeElement === field) focus();
	return () => {
		blur();
		bridge.removeEventListener("message", message);
		field.removeEventListener("focus", focus);
		field.removeEventListener("blur", blur);
	};
}
