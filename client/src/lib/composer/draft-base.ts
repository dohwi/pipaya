/**
 * What is in the input now that was not there when the message went out.
 *
 * A send is not instant (a new chat is created first, a slow link takes a second), so the input keeps changing while it is
 * in flight: the person starts the next message. Clearing the input blindly on success wiped that typing; keeping it
 * whenever it merely differed left the sent text behind with the new typing stuck to it (the "sent, but still in the
 * input" bug). So the input at the moment of the send is the baseline, and only what follows it is the next draft.
 *
 * Anything else (the input was replaced, or the person deleted into the sent text) leaves nothing: the message took the
 * whole input.
 */
export function typedAfter(now: string, atSend: string): string {
	if (atSend !== "" && now.startsWith(atSend)) return now.slice(atSend.length);
	return "";
}
