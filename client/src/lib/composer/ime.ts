import { hangulCommit } from "./input-keys";

/**
 * IME state of the composer's editor. While a composition runs, Enter only commits the last syllable: it is remembered
 * and acted on once that syllable is in the input, so the user does not have to press Enter twice (Hangul only).
 *
 * `compositionend` is not the same moment as the syllable being in the input: an IME (Windows, macOS) fires it with the
 * last syllable and the `input` that inserts it comes right after, while a browser or OS combination may instead have the
 * text committed before `compositionend`, or have the Enter end the composition with no `compositionend` at all. Acting on
 * `compositionend` sent the text as it was before the syllable, and the syllable landed in the input that was just cleared
 * (and the newline the Enter inserted stayed there). So the pending Enter is released by `inserted()` — called from the
 * `input` event and from a short timer after `compositionend` — and always reports the combo exactly once.
 */
export class Ime {
	/** A composition is in progress (`compositionstart` .. `compositionend`) */
	composing = false;
	/** Enter pressed while composing: the combo to act on once the committed text is in the input. */
	private pending: string | null = null;
	/**
	 * The composition ended with a Hangul syllable: that syllable is inserted right after it, so a timer release waits one
	 * more turn (the caller schedules it after this long) and the `input` that carries the syllable gets it first.
	 */
	private awaitingInsert = false;

	/** What the running composition holds now. */
	private current = "";
	/** A Japanese / Chinese conversion was just confirmed: WebKit reports the Enter that did it only afterwards. */
	private converted = false;

	start() {
		this.composing = true;
		this.current = "";
		this.converted = false;
		this.awaitingInsert = false;
	}

	update(data: string | null | undefined) {
		this.current = data ?? "";
	}

	/** Enter arrived mid-composition (without Shift): act on it after the composition ends. */
	deferEnter(combo: string) {
		const used = this.converted && !this.composing;
		this.converted = false;
		if (used) return;
		this.pending = combo;
	}

	/** Something has been deferred: a release turn has to be scheduled. */
	get waiting(): boolean {
		return this.pending !== null;
	}

	/** A Hangul syllable is on its way in (the `input` event right after `compositionend`). */
	get awaitingInsertion(): boolean {
		return this.awaitingInsert;
	}

	/** Take the deferred combo now, if any: the release turn found nothing inserted to wait for. */
	release(): string | null {
		// A conversion still running: its end decides, not this timer.
		if (this.composing && this.current && !hangulCommit(this.current)) return null;
		// The timer can be the only end signal. A stale timer with no Enter pending must not end a new composition.
		if (this.waiting) this.composing = false;
		return this.releaseNow();
	}

	/**
	 * The composition ended with `data`. Returns the combo to act on now (nothing was committed), or null when a
	 * conversion was confirmed (the Enter is used up) or when a Hangul syllable is still to be inserted: the caller then
	 * releases it from the `input` event, or after a short delay when no such event comes.
	 */
	end(data: string | null | undefined): string | null {
		this.composing = false;
		this.converted = this.pending === null && !!data && !hangulCommit(data);
		if (this.pending === null) return null;
		if (hangulCommit(data)) {
			this.awaitingInsert = true;
			return null;
		}
		// Japanese / Chinese: this Enter confirmed the conversion. Sending takes a second one.
		if (data) {
			this.cancel();
			return null;
		}
		return this.releaseNow();
	}

	/** Text landed in the editor: a Hangul composition committed after a deferred Enter is now in. */
	inserted(): string | null {
		return this.awaitingInsert ? this.releaseNow() : null;
	}

	/** Take the deferred combo, once. */
	private releaseNow(): string | null {
		const combo = this.pending;
		this.pending = null;
		this.awaitingInsert = false;
		return combo;
	}

	/** Drop a deferred Enter (the input was sent or cleared by something else). */
	cancel() {
		this.pending = null;
		this.awaitingInsert = false;
	}
}
