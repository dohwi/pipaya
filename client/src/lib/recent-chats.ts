export interface RecentChat { server: string; id: string; at: number }

/** Keep the newest visit to each chat, including after an older or corrupt local mirror is imported. */
export function readRecentChats(input: unknown): RecentChat[] {
	if (!Array.isArray(input)) return [];
	const out: RecentChat[] = [];
	for (const item of input) {
		if (!item || typeof item !== "object") continue;
		const { server, id, at } = item as Partial<RecentChat>;
		if (typeof server !== "string" || !server || typeof id !== "string" || !id || typeof at !== "number" || !Number.isFinite(new Date(at).getTime())) continue;
		if (out.some((x) => x.server === server && x.id === id)) continue;
		out.push({ server, id, at });
		if (out.length === 50) break;
	}
	return out;
}
