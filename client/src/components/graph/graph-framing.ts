import { FIT_MIN, fitView, focusCards, isLive, type Card, type Graph } from "../../lib/graph";

/** Keep the overview on large displays. A narrow phone should open on a readable chat, not just its ancestors. */
export function frameGraph(graph: Graph, width: number, height: number, phone: boolean, overview = false) {
	// F is an explicit request for every card, even when that means going below the automatic zoom floor.
	if (overview && width > 32 && height > 32) return fitView(graph, width, height, { x: 16, y: 16 }, [], 0);
	const live = focusCards(graph);
	if (!phone || !graph.cards.size) return fitView(graph, width, height, undefined, live);

	let first: Card | undefined;
	for (const card of graph.cards.values()) {
		if (card.kind !== "session" || (live.length && !isLive(card.activity))) continue;
		if (!first || card.y < first.y || (card.y === first.y && card.x < first.x)) first = card;
	}
	if (!first) return fitView(graph, width, height);
	// Keep related live columns together when possible. With one column, fit a card between 16px gutters.
	const x = first.x;
	const focus = live.length ? live : [first.id];
	if (live.some((id) => graph.cards.get(id)?.x !== x)) return fitView(graph, width, height, { x: 8, y: 16 }, focus);
	const k = Math.min(1, Math.max(FIT_MIN, (width - 32) / first.w));
	// Scale the fitting viewport so fitView still anchors the active rows and clamps to the ends of the graph.
	const scale = k / FIT_MIN;
	const to = fitView(graph, width / scale, height / scale, { x: 16 / scale, y: 16 / scale }, focus);
	if (to.k > FIT_MIN) return fitView(graph, width, height, { x: 16, y: 16 }, focus);
	// With a single chat column in focus, the graph-edge clamp would leave a sliver of the previous column
	// and push short cards to the right. Keep the chat centred, without changing the vertical anchoring.
	return { k, x: width / 2 - x * k, y: to.y * scale };
}
