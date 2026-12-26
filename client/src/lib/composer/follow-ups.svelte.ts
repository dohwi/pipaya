import { hasBackLayer, topLayer } from "../dialog";
import { bindingsForSuggestions, FOLLOW_UP_SLOTS, OVERLAY_SELECTOR, type FollowUpId } from "../keys";
import { app } from "../store.svelte";

interface Target {
	suggestions: string[];
	onpick: (text: string, fillOnly: boolean) => void;
}

/** Only the focused, unlocked transcript registers. Use its callback, not the last active chat. */
class FollowUps {
	target = $state.raw<Target | null>(null);
	// An effect teardown can read its old reactive snapshot. Check ownership outside that snapshot.
	private registration = 0;
	globalBindings = $derived(bindingsForSuggestions(app.prefs.bindings, 0));
	bindings = $derived(this.target ? bindingsForSuggestions(app.prefs.bindings, this.target.suggestions.length) : this.globalBindings);

	register(target: Target) {
		const registration = ++this.registration;
		this.target = target;
		return () => { if (registration === this.registration) this.target = null; };
	}

	private available(node: EventTarget | null) {
		if (!this.target || app.prefs.recordingKey || hasBackLayer() || topLayer()) return false;
		if (node instanceof HTMLElement && !node.closest("[data-composer]") &&
			(node.isContentEditable || node.closest("input, textarea, select, [role=textbox], [data-terminal]"))) return false;
		return !document.querySelector(`${OVERLAY_SELECTOR}, [role=listbox]`);
	}

	forEvent(e: KeyboardEvent) {
		return !e.isComposing && e.keyCode !== 229 && this.available(e.target) ? this.bindings : this.globalBindings;
	}

	pick(id: FollowUpId) {
		const index = FOLLOW_UP_SLOTS.findIndex(slot => slot.send === id || slot.fill === id);
		const text = this.target?.suggestions[index];
		if (!this.target || !text || !this.available(document.activeElement)) return false;
		this.target.onpick(text, FOLLOW_UP_SLOTS[index]!.fill === id);
		return true;
	}
}

export const followUps = new FollowUps();
