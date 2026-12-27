const validId = (id: string) => /^[a-f0-9]{16}$/.test(id);

/** Never turn a malformed, denied list into a partial grant. */
export function pairedSelection(value: unknown): string[] | null {
	if (value === undefined || value === "") return [];
	if (typeof value !== "string" || value.length > 1400) return null;
	const ids = value.split(",").map(id => id.trim());
	return ids.length <= 64 && ids.every(validId) ? [...new Set(ids)] : null;
}

export function pairedRows(devices: readonly { id: string; name: string }[], selected: readonly string[]) {
	const rows = new Map<string, string>();
	for (const { id, name } of devices) {
		if (typeof id !== "string" || !validId(id) || rows.has(id) || typeof name !== "string") throw new Error("Invalid device list");
		rows.set(id, name);
	}
	return [...rows.keys(), ...selected.filter(id => !rows.has(id))].map(id => ({ id, name: rows.get(id), checked: selected.includes(id) }));
}
