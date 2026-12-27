import type { Recording } from "./keys";

/** A shortcut that has been started but not finished (Ctrl+B pressed, waiting for the next key). null = nothing pending. */
class Chord {
	prefix = $state<Recording | null>(null);
	/** The wait began with Ctrl+W on a Mac, which never closes the window (`macCloseWindowKey`). */
	noClose = $state(false);
}
export const chord = new Chord();
