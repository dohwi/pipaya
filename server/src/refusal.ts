/** Why an upstream refused a key: rate limit, used-up quota, rejected key. */
export type RefusalKind = "rate" | "quota" | "auth";

/**
 * Whether an upstream error means "this key cannot be used right now" (another key may well work) and for how long.
 * `status` is the HTTP status the response carried, when known; the message is the provider's error text.
 */
export function classifyRefusal(message: string | undefined, status?: number): RefusalKind | undefined {
	const m = message ?? "";
	// A known HTTP status is authoritative: only 401/402/403/429 are refusals of the key, whatever the text says (a 400
	// or a 200 stream that failed may well echo the request, and the request may mention "rate limit"). Its text only
	// tells quota from the rest. The text alone decides only when no response arrived at all.
	if (status !== undefined) {
		const quota = /insufficient[_ ]quota|quota[_ ]?exceeded|exceeded (your|the) (current )?quota|RESOURCE_EXHAUSTED/i.test(m);
		if (status === 402) return "quota";
		if (status === 429) return quota ? "quota" : "rate";
		if (status === 401 || status === 403) return quota ? "quota" : "auth";
		return undefined;
	}
	if (/insufficient[_ ]quota|quota[_ ]?exceeded|exceeded (your|the) (current )?quota|out of (credits|quota)|billing|credit balance|RESOURCE_EXHAUSTED/i.test(m)) return "quota";
	if (status === 429 || /\b429\b|rate[_ -]?limit|too many requests/i.test(m)) return "rate";
	if (status === 401 || status === 403 || /\b40[13]\b|invalid[_ ]?(api[_ ]?)?key|incorrect api key|invalid x-api-key|unauthori[sz]ed|authentication[_ ]error|permission[_ ]denied/i.test(m)) return "auth";
	return undefined;
}
