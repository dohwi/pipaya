import type { ExtensionDialogRequest } from "./extensions/host.svelte";

const refusal = (request: ExtensionDialogRequest) => (request.kind === "confirm" ? false : null);

/**
 * What extensions ask the user, one at a time: a question (`sdk.dialog`: confirm / select / input) and an approval to
 * change app settings. The dialogs (`ExtensionDialog`, `ExtensionApproval`) show whatever is pending here and settle it;
 * a request going away closes its dialog, whoever settled it.
 */
export class ExtensionRequests {
	/** The question on screen. A second one waits its turn behind it. */
	dialog = $state<{ request: ExtensionDialogRequest; resolve(value: unknown): void } | null>(null);
	/** The settings change waiting for approval. A second one while it is open is refused (never queued behind it). */
	approval = $state<{ message: string; owner?: string; resolve(value: boolean): void } | null>(null);
	private queue: Promise<unknown> = Promise.resolve();
	/** Every question not settled yet, on screen or waiting. */
	private open = new Set<{ request: ExtensionDialogRequest; cancelled: boolean }>();

	ask(request: ExtensionDialogRequest): Promise<unknown> {
		const item = { request, cancelled: false };
		this.open.add(item);
		const run = () => item.cancelled
			? Promise.resolve(refusal(request))
			: new Promise<unknown>((resolve) => { this.dialog = { request, resolve }; });
		const next = this.queue.then(run, run).finally(() => this.open.delete(item));
		this.queue = next.catch(() => {});
		return next;
	}
	answer(value: unknown): void {
		const pending = this.dialog;
		this.dialog = null;
		pending?.resolve(value);
	}

	/** The extension stopped: close its question and drop the ones it has waiting. */
	cancelOwner(owner: string): void {
		for (const item of this.open) if (item.request.owner === owner) item.cancelled = true;
		if (this.dialog?.request.owner === owner) this.answer(refusal(this.dialog.request));
		if (this.approval?.owner === owner) this.approve(false);
	}

	confirm(message: string, owner?: string): Promise<boolean> {
		if (this.approval) return Promise.resolve(false);
		return new Promise((resolve) => { this.approval = { message, owner, resolve }; });
	}
	approve(approved: boolean): void {
		const pending = this.approval;
		this.approval = null;
		pending?.resolve(approved);
	}
}
