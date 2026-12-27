<script lang="ts">
	import { mount, onDestroy, unmount, untrack } from "svelte";
	import SessionMentionLogo from "./SessionMentionLogo.svelte";
	import ModelLogo from "../models/ModelLogo.svelte";
	import { modelIcon, splitModelRef } from "../../lib/model-name";
	import { caretOnFirstVisualLine, caretOnLastVisualLine } from "../../lib/caret-line";
	import type { ComposerPart } from "../../lib/composer-text";
	import {
		type DeleteDirection,
		deleteRange,
		domMatchesParts,
		getEditorSelection,
		moveEditorEdge,
		needsManagedDelete,
		readEditorText,
		renderEditorDom,
		scrollCaretIntoView,
		setEditorSelection,
		stripDeleteFiller,
		tokenBoundaryOffset,
		type WrapAffinity,
	} from "../../lib/composer/editor-dom";
	import { typingOnTouch } from "../../lib/focus";
	import { followUps } from "../../lib/composer/follow-ups.svelte";
	import { edgeNavKey } from "../../lib/composer/input-keys";
	import { isMac } from "../../lib/keys";
	import { navChain, shouldEdgeNavYield } from "../../lib/nav-focus";
	import { app } from "../../lib/store.svelte";

	const MODIFIER_KEYS = new Set(["Shift", "Control", "Meta", "Alt"]);

	let {
		text = $bindable(""),
		parts,
		readonly = false,
		placeholder = "",
		ariaLabel = "",
		ariaAttrs = {},
		oninput,
		onkeydown,
		onkeyup,
		onclick,
		onfocus,
		onpaste,
		oncompositionstart,
		oncompositionupdate,
		oncompositionend,
	}: {
		text: string;
		parts: ComposerPart[];
		readonly?: boolean;
		placeholder?: string;
		ariaLabel?: string;
		ariaAttrs?: Record<string, string>;
		oninput?: () => void;
		onkeydown?: (e: KeyboardEvent) => "shortcut" | void;
		onkeyup?: (e: KeyboardEvent) => void;
		onclick?: () => void;
		onfocus?: () => void;
		onpaste?: (e: ClipboardEvent) => void;
		oncompositionstart?: () => void;
		oncompositionupdate?: (e: CompositionEvent) => void;
		oncompositionend?: (e: CompositionEvent) => void;
	} = $props();

	let el: HTMLDivElement | undefined = $state();
	let composing = $state(false);
	/**
	 * Locked while the on-screen keyboard is up (recording, transcribing, uploading): the field stays `contenteditable`,
	 * because turning that off closes the keyboard, and every edit is refused or undone instead. Decided once, when
	 * `readonly` turns on; losing the focus ends it.
	 */
	let held = $derived(readonly && !!el && document.activeElement === el && typingOnTouch());
	/** `settleComposition` blurs and refocuses: that blur does not end the lock. */
	let settling = false;
	/** An IME composition that began while locked: all of it is refused, also when it ends after the lock. */
	let refusing = false;
	/** The selection before a refused edit. */
	let heldSelection: { start: number; end: number } | null = null;
	// A composition still open when the lock starts is committed first, or it would type through the lock and overwrite dictation.
	$effect.pre(() => {
		if (held && untrack(() => composing)) untrack(settleComposition);
	});
	let reconcileSeq = $state(0);
	let pendingSelection: { start: number; end: number } | null = null;
	let pendingScrollOffset: number | null = null;
	let lastText = "";
	let wrapAffinity: WrapAffinity | null = null;

	// The editable DOM owns the chip nodes. Keep Svelte logos alive across ordinary keystrokes,
	// and release them when a chip is removed or the editor replaces its children.
	const logos = new Map<HTMLElement, { sessionId?: string; icon?: string; server: typeof app.serverId; destroy: () => void }>();
	onDestroy(() => { for (const logo of logos.values()) logo.destroy(); });
	function syncLogos(root: HTMLElement) {
		for (const [slot, logo] of logos) {
			if (root.contains(slot)) continue;
			logo.destroy();
			logos.delete(slot);
		}
		for (const slot of root.querySelectorAll<HTMLElement>(".tok > .model-logo")) {
			const chip = slot.parentElement!;
			const token = chip.dataset.token!;
			const old = logos.get(slot);
			if (chip.dataset.kind === "mention") {
				const target = app.mentionIndex.resolve(token.slice(1));
				const sessionId = target?.kind === "session" ? target.id : undefined;
				const server = target?.kind === "session" ? target.server ?? app.serverId : null;
				if (old && old.sessionId === sessionId && old.server === server) continue;
				old?.destroy();
				logos.delete(slot);
				if (sessionId) {
					const component = untrack(() => mount(SessionMentionLogo, { target: slot, props: { id: sessionId, server: server ?? undefined } }));
					logos.set(slot, { sessionId, server, destroy: () => { void unmount(component); } });
				}
				continue;
			}
			const { provider, id } = splitModelRef(token.slice(2, -1));
			const icon = modelIcon(app.models, provider, id);
			const server = app.serverId;
			if (old && old.icon === icon && old.server === server) continue;
			old?.destroy();
			const component = untrack(() => mount(ModelLogo, { target: slot, props: { provider, model: id, icon, size: 12, colored: true } }));
			logos.set(slot, { icon, server, destroy: () => { void unmount(component); } });
		}
	}

	/** Reconcile token chips into the DOM whenever `parts` changes outside an active IME composition. */
	$effect(() => {
		const target = el;
		const nextParts = parts;
		const currentText = text;
		void reconcileSeq;
		if (!target || composing) return;
		const textChanged = currentText !== lastText;
		const hadFocus = document.activeElement === target;
		const explicitSelection = pendingSelection;
		const explicitScroll = pendingScrollOffset;
		const saved = explicitSelection ?? (hadFocus ? getEditorSelection(target) : null);
		if (!domMatchesParts(target, nextParts)) {
			const prevScrollTop = target.scrollTop;
			renderEditorDom(target, nextParts);
			wrapAffinity = null;
			if (hadFocus && saved) setEditorSelection(target, saved.start, saved.end);
			if (explicitScroll !== null) {
				scrollCaretIntoView(target, explicitScroll);
			} else if (hadFocus && saved && (textChanged || explicitSelection)) {
				scrollCaretIntoView(target, saved.end);
			} else if (explicitSelection) {
				scrollCaretIntoView(target, explicitSelection.end);
			} else {
				// Background re-tokenisation (e.g. skill/mention lists loading) must not yank a user who scrolled up to read.
				target.scrollTop = prevScrollTop;
			}
		} else if (hadFocus && explicitSelection) {
			wrapAffinity = null;
			setEditorSelection(target, explicitSelection.start, explicitSelection.end);
			scrollCaretIntoView(target, explicitScroll ?? explicitSelection.end);
		} else if (explicitScroll !== null) {
			scrollCaretIntoView(target, explicitScroll);
		} else if (explicitSelection) {
			scrollCaretIntoView(target, explicitSelection.end);
		} else if (hadFocus && textChanged) {
			scrollCaretIntoView(target);
		}
		if (logos.size || currentText.includes("@") || currentText.includes("$[")) syncLogos(target);
		lastText = currentText;
		pendingSelection = null;
		pendingScrollOffset = null;
	});

	/** Keep the caret visible when the editor shrinks or re-wraps (mobile soft keyboard, rotation, split resize). */
	$effect(() => {
		const target = el;
		if (!target) return;
		let prevW = target.clientWidth;
		let prevH = target.clientHeight;
		const syncIfFocused = () => {
			if (document.activeElement === target) scrollCaretIntoView(target);
		};
		let ro: ResizeObserver | undefined;
		if (typeof ResizeObserver === "function") {
			ro = new ResizeObserver(() => {
				const w = target.clientWidth;
				const h = target.clientHeight;
				const shrankOrReflowed = (prevH > 0 && h < prevH) || (prevW > 0 && w !== prevW);
				prevW = w;
				prevH = h;
				if (shrankOrReflowed) syncIfFocused();
			});
			ro.observe(target);
		}
		const vv = window.visualViewport;
		let prevVvH = vv?.height ?? 0;
		let vvShrunk = false;
		const syncVvCap = () => {
			if (!vv) return false;
			const scale = vv.scale ?? 1;
			const shrunk = scale <= 1.01 && vv.height > 0 && vv.height < window.innerHeight - 1;
			if (shrunk) {
				const zoom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom")) || 1;
				target.style.setProperty("--editor-vh", `${Math.round(vv.height / zoom)}px`);
			} else {
				target.style.removeProperty("--editor-vh");
				// iOS Safari can leave window.scrollY panned after scrollIntoView once the soft keyboard dismisses.
				if (vvShrunk && scale <= 1.01 && window.scrollY > 0) window.scrollTo(0, 0);
			}
			vvShrunk = shrunk;
			return shrunk;
		};
		syncVvCap();
		const onVvResize = () => {
			syncVvCap();
			const h = vv?.height ?? 0;
			const shrank = prevVvH > 0 && h < prevVvH;
			prevVvH = h;
			if (shrank) syncIfFocused();
		};
		vv?.addEventListener("resize", onVvResize);
		return () => {
			ro?.disconnect();
			vv?.removeEventListener("resize", onVvResize);
			target.style.removeProperty("--editor-vh");
		};
	});

	export function focus() {
		el?.focus();
	}

	export function isFocused(): boolean {
		return !!el && document.activeElement === el;
	}

	/**
	 * The text the editor shows right now, read from the DOM rather than from `text`: a send takes the DOM text, so what
	 * was typed during the send (or a syllable the IME commits into it) can be told apart afterwards (see `draftAfterSent`).
	 */
	export function currentText(): string {
		return el ? readEditorText(el) : text;
	}

	/**
	 * Drop the newline the browser inserts for an Enter pressed mid-IME composition (the keydown could not stop it): a
	 * deferred Enter sends after committing the syllable, and that newline would ride along at its end.
	 */
	export function dropLastNewline() {
		if (!el) return;
		const cur = readEditorText(el);
		if (!cur.endsWith("\n")) return;
		const next = cur.slice(0, -1);
		if (next === text) return;
		const atEnd = document.activeElement === el && getEditorSelection(el)?.end === cur.length;
		text = next;
		if (atEnd) {
			pendingSelection = { start: next.length, end: next.length };
			reconcileSeq += 1;
		}
	}

	export function getSelection(): { start: number; end: number } {
		if (!el) return { start: text.length, end: text.length };
		if (pendingSelection) return { ...pendingSelection };
		return getEditorSelection(el) ?? { start: text.length, end: text.length };
	}

	export function setSelection(start: number, end = start) {
		const clampedStart = Math.max(0, Math.min(start, text.length));
		const clampedEnd = Math.max(0, Math.min(end, text.length));
		wrapAffinity = null;
		pendingSelection = { start: clampedStart, end: clampedEnd };
		pendingScrollOffset = null;
		if (el && !composing && domMatchesParts(el, parts)) {
			setEditorSelection(el, clampedStart, clampedEnd);
			scrollCaretIntoView(el, clampedEnd);
			pendingSelection = null;
		} else if (el && !composing) {
			reconcileSeq += 1;
		}
	}

	/** Scroll a plain-text offset into view without taking focus or altering Selection (e.g. live dictation). */
	export function scrollToOffset(offset: number) {
		const clamped = Math.max(0, Math.min(offset, text.length));
		pendingScrollOffset = clamped;
		if (el && !composing && domMatchesParts(el, parts)) {
			scrollCaretIntoView(el, clamped);
			pendingScrollOffset = null;
		} else if (el && !composing) {
			reconcileSeq += 1;
		}
	}

	/** Replace the active selection (or append at the end) with plain text and place the caret after it. */
	export function insertTextAtSelection(str: string): { text: string; caret: number } {
		const sel = isFocused() ? getSelection() : { start: text.length, end: text.length };
		const nextText = text.slice(0, sel.start) + str + text.slice(sel.end);
		const nextCaret = sel.start + str.length;
		wrapAffinity = null;
		pendingSelection = { start: nextCaret, end: nextCaret };
		pendingScrollOffset = null;
		if (nextText === text) {
			if (el && !composing && domMatchesParts(el, parts)) {
				if (isFocused()) setEditorSelection(el, nextCaret, nextCaret);
				scrollCaretIntoView(el, nextCaret);
				pendingSelection = null;
			} else {
				reconcileSeq += 1;
			}
		} else {
			text = nextText;
		}
		oninput?.();
		return { text: nextText, caret: nextCaret };
	}

	/**
	 * End an IME composition in progress (e.g. a tapped `@잔` suggestion while the keyboard still holds "잔"), so a
	 * programmatic text change is drawn instead of being skipped and then overwritten by the late `compositionend`.
	 * Blurring makes the browser commit the syllable; the caller refocuses.
	 */
	export function commitComposition() {
		if (!el || !composing) return;
		el.blur();
		if (composing) handleCompositionEnd(new CompositionEvent("compositionend", { data: "" }));
	}

	/** Commit a composition in progress and keep the focus (and the on-screen keyboard) and the caret. */
	export function settleComposition() {
		if (!el || !composing) return;
		const { start, end } = getSelection();
		settling = true;
		try {
			commitComposition();
			el.focus({ preventScroll: true });
		} finally {
			settling = false;
		}
		setSelection(start, end);
	}

	/** Locked with the focus (and the on-screen keyboard) kept. */
	export function isHeld(): boolean {
		return held;
	}

	export function isOnFirstVisualLine(): boolean {
		return el ? caretOnFirstVisualLine(el) : true;
	}

	export function isOnLastVisualLine(): boolean {
		return el ? caretOnLastVisualLine(el) : true;
	}

	export function getElement(): HTMLDivElement | undefined {
		return el;
	}

	/**
	 * Backspace / Delete: the browser cannot step over a `contenteditable=false` chip, and it answers an empty draft with a
	 * filler `<br>` (which reads back as a stray newline and hides the placeholder). Remove the chip, grapheme or selection
	 * ourselves where that would happen; ordinary typing keeps the browser's own edit and undo. Android keyboards report
	 * keyCode 229, so this hooks `beforeinput` rather than a key.
	 */
	function handleBeforeInput(event: Event) {
		const e = event as InputEvent;
		// Redrawing the draft can end a refused composition without a `compositionend`: plain typing after the lock is let in.
		if (refusing && !held && !e.isComposing) refusing = false;
		if ((held || refusing) && !composing) {
			if (e.cancelable) e.preventDefault();
			else if (el) heldSelection = getEditorSelection(el);
			return;
		}
		if (readonly || composing || e.isComposing || !e.cancelable) return;
		const dir: DeleteDirection | null = e.inputType === "deleteContentBackward" ? "backward" : e.inputType === "deleteContentForward" ? "forward" : null;
		if (!dir || !el) return;
		const sel = getEditorSelection(el);
		if (!sel || !needsManagedDelete(parts, sel.start, sel.end, dir)) return;
		const next = deleteRange(parts, sel.start, sel.end, dir);
		if (!next) return;
		e.preventDefault();
		wrapAffinity = null;
		pendingSelection = { start: next.caret, end: next.caret };
		pendingScrollOffset = next.caret;
		if (next.text === text) {
			// An unchanged draft still reconciles once, which wipes whatever the browser already left in the DOM.
			reconcileSeq += 1;
		} else {
			text = next.text;
		}
		oninput?.();
	}

	function handleInput(event: Event) {
		const e = event as InputEvent;
		if (!el) return;
		if ((held || refusing) && !composing) {
			// An IME edit cannot be cancelled: put the draft back.
			const at = heldSelection ?? getEditorSelection(el) ?? { start: text.length, end: text.length };
			heldSelection = null;
			renderEditorDom(el, parts);
			setEditorSelection(el, Math.min(at.start, text.length), Math.min(at.end, text.length));
			return;
		}
		wrapAffinity = null;
		pendingScrollOffset = null;
		const raw = readEditorText(el);
		// A deletion never adds text: a filler <br> left behind would read back as a newline and keep the empty last line.
		const clean = e.inputType?.startsWith("delete") ? stripDeleteFiller(text, raw) : raw;
		text = clean;
		// A dropped filler line leaves the DOM one <br> longer than the draft, so the chip nodes are redrawn to match it.
		// Never during a composition (Hangul): the reconcile effect does it when `text` differs and the IME is done.
		if (clean !== raw && !composing) {
			// Redrawing drops the caret to the start, where the next Backspace has nothing to delete: put it back.
			const caret = Math.min(getEditorSelection(el)?.start ?? clean.length, clean.length);
			pendingSelection = { start: caret, end: caret };
			reconcileSeq += 1;
			renderEditorDom(el, parts);
			setEditorSelection(el, caret);
		}
		scrollCaretIntoView(el);
		oninput?.();
	}

	function handleKeyDown(e: KeyboardEvent) {
		if (held) return; // no history, menu or send keys while locked
		if (onkeydown?.(e) === "shortcut" || e.defaultPrevented) return;
		if (!readonly && el) {
			const edge = edgeNavKey(e, composing, isMac);
			if (
				edge &&
				!shouldEdgeNavYield(e, {
					bindings: followUps.forEvent(e),
					target: el,
					nativeInputKeys: app.prefs.nativeInputKeys,
					navChaining: navChain.active,
				})
			) {
				const res = moveEditorEdge(el, edge.target, edge.extend, wrapAffinity);
				if (res.handled) {
					wrapAffinity = res.affinity;
					e.preventDefault();
					return;
				}
			}
		}
		if (!MODIFIER_KEYS.has(e.key)) wrapAffinity = null;
		// Normalise newline Enter (Shift+Enter on desktop, Enter on touch) to a clean "\n" instead of browser <div>/<br> quirks.
		if (e.key === "Enter" && !composing && !e.isComposing && !readonly) {
			e.preventDefault();
			insertTextAtSelection("\n");
		}
	}

	function handleCompositionStart() {
		refusing = held;
		if (held) return; // refused in handleInput; live dictation keeps drawing
		composing = true;
		wrapAffinity = null;
		pendingScrollOffset = null;
		oncompositionstart?.();
	}

	function handleCompositionEnd(e: CompositionEvent) {
		if (refusing) {
			refusing = false;
			return;
		}
		composing = false;
		if (el) {
			// `input` already stored the composed text, so a newline that only shows up now is the filler of a syllable deleted mid-composition.
			text = stripDeleteFiller(text, readEditorText(el));
			scrollCaretIntoView(el);
		}
		oncompositionend?.(e);
	}

	function handlePaste(e: ClipboardEvent) {
		if (held) return e.preventDefault();
		onpaste?.(e);
		if (e.defaultPrevented || readonly) return;
		e.preventDefault();
		const plain = (e.clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n");
		if (plain) insertTextAtSelection(plain);
	}

	function handleCopy(e: ClipboardEvent) {
		if (!el) return;
		const sel = getEditorSelection(el);
		if (!sel || sel.start === sel.end) return;
		e.preventDefault();
		e.clipboardData?.setData("text/plain", text.slice(sel.start, sel.end));
	}

	function handleCut(e: ClipboardEvent) {
		if (!el || readonly) return;
		const sel = getEditorSelection(el);
		if (!sel || sel.start === sel.end) return;
		e.preventDefault();
		e.clipboardData?.setData("text/plain", text.slice(sel.start, sel.end));
		pendingSelection = { start: sel.start, end: sel.start };
		text = text.slice(0, sel.start) + text.slice(sel.end);
		oninput?.();
	}

	function handleMouseDown(e: MouseEvent) {
		if (!el || readonly) return;
		const chip = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-token]");
		if (!chip || !el.contains(chip)) {
			wrapAffinity = null;
			return;
		}
		e.preventDefault();
		el.focus();
		const rect = chip.getBoundingClientRect();
		const side = e.clientX < rect.left + rect.width / 2 ? "before" : "after";
		const pos = tokenBoundaryOffset(el, chip, side);
		setEditorSelection(el, pos, pos);
		scrollCaretIntoView(el, pos);
		wrapAffinity = { pos, side: side === "before" ? "start" : "end" };
		onclick?.();
	}
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
<div
	bind:this={el}
	class="editor"
	data-composer
	data-value={text}
	data-empty={text === "" ? "" : undefined}
	data-placeholder={placeholder}
	contenteditable={readonly && !held ? "false" : "true"}
	role={ariaAttrs.role ?? "textbox"}
	aria-multiline="true"
	aria-readonly={readonly ? "true" : undefined}
	aria-label={ariaLabel}
	{...ariaAttrs}
	tabindex={readonly ? -1 : 0}
	onkeydown={handleKeyDown}
	onbeforeinput={handleBeforeInput}
	oninput={handleInput}
	onkeyup={onkeyup}
	onclick={onclick}
	onmousedown={handleMouseDown}
	onfocus={onfocus}
	onblur={() => { if (held && !settling && document.activeElement !== el) held = false; }}
	onpaste={handlePaste}
	oncopy={handleCopy}
	oncut={handleCut}
	oncompositionstart={handleCompositionStart}
	{oncompositionupdate}
	oncompositionend={handleCompositionEnd}
	enterkeyhint="enter"
	autocapitalize="sentences"
	spellcheck="false"
></div>

<style>
	.editor {
		position: relative;
		display: block;
		width: 100%;
		min-width: 0;
		border: 0;
		outline: 0;
		background: transparent;
		padding: 12px 16px 4px;
		font-family: var(--font-input); /* Manrope with a shorter caret (app.css) */
		font-size: var(--fs-lg);
		line-height: 24px; /* whole-pixel line box matching UserMessage .txt so 20px .tok chips sit identically */
		min-height: 40px; /* 12px top + 24px line + 4px bottom */
		/* Phone keyboard-open cap: 36% of viewport leaves room for the message list; 96px floor (~3⅓ lines: 12 + 80 + 4) hints scrollability. */
		max-height: min(220px, max(96px, calc(var(--editor-vh, var(--dvh)) * 0.36)));
		overflow-x: hidden;
		overflow-y: auto;
		overscroll-behavior: contain;
		scroll-padding-top: 12px;
		scroll-padding-bottom: 4px;
		white-space: pre-wrap;
		overflow-wrap: break-word;
		word-break: break-word;
	}
	.editor[data-empty]::before {
		content: attr(data-placeholder);
		position: absolute;
		top: 12px;
		left: 16px;
		right: 16px;
		color: var(--text-faint);
		pointer-events: none;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	/* Inline token chips: identical geometry, hues, icons, and 20px box height as TokenText.svelte */
	.editor :global(.tok) {
		--hue: var(--mark-file);
		display: inline-flex;
		align-items: center;
		gap: 4px;
		max-width: 100%;
		padding: 1px 0.4em; /* em sides scale with the text, like inline code */
		border-radius: var(--radius-xs);
		background: color-mix(in srgb, var(--hue) 12%, transparent);
		box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--hue) 22%, transparent);
		color: inherit;
		font: inherit;
		font-size: 0.88em; /* matches TokenText: 20px chip sits inside the 24px line box */
		line-height: 18px; /* whole-pixel 20px box (18 + 2 padding) */
		vertical-align: middle;
		position: relative;
		top: -1px; /* measured: lifts middle onto the 24px line and Hangul ink centre */
		user-select: all;
		cursor: default;
	}
	.editor :global(.tok .tlabel) {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.editor :global(.tok .path) {
		display: inline-flex;
		min-width: 0;
	}
	.editor :global(.tok .dir) {
		flex: 0 999999 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		opacity: 0.68;
	}
	.editor :global(.tok .base) {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.editor :global(.tok.mention) {
		--hue: var(--mark-mention);
		color: var(--hue);
		font-weight: 600;
	}
	.editor :global(.tok.image),
	.editor :global(.tok.attachment) {
		--hue: var(--mark-img);
	}
	.editor :global(.tok.skill),
	.editor :global(.tok.command) {
		--hue: var(--accent);
		font-weight: 600;
	}
	.editor :global(.tok .model-logo:empty) { display: none; }
	.editor :global(.tok .model-logo) {
		flex: none;
		width: 12px;
		height: 12px;
	}
	.editor :global(.tok svg.ic) {
		display: block;
		flex: none;
		width: 12px;
		height: 12px;
		opacity: 0.7;
		stroke: currentColor;
		fill: none;
		stroke-width: 1.9;
		stroke-linecap: round;
		stroke-linejoin: round;
	}

	@container (max-width: 420px) {
		.editor {
			padding: 8px 12px 4px;
			min-height: 36px; /* 8px top + 24px line + 4px bottom */
			scroll-padding-top: 8px;
		}
		.editor[data-empty]::before {
			top: 8px;
			left: 12px;
			right: 12px;
		}
	}
	@container (max-width: 420px) {
		@media (pointer: fine) {
			.editor {
				font-size: var(--fs-md);
				line-height: 20px;
				min-height: 32px; /* 8px top + 20px line + 4px bottom */
			}
		}
	}
</style>
