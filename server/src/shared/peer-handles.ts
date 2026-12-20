/** Preserve stored group names. A slash tag needs an explicit local namespace: ':' is not a server alias character. */
export const groupHandle = (name: string): string => name.trim().replace(/\s+/g, "-");
export const groupTag = (name: string): string => {
	const handle = groupHandle(name);
	return handle.includes("/") ? `group:${handle}` : handle;
};

/** Only slash tags are reserved, so existing ordinary names like `group:docs` still work. */
export const isLocalGroupTag = (handle: string): boolean => handle.includes("/") && /^group:/i.test(handle);
export const untagGroup = (handle: string): string => isLocalGroupTag(handle) ? handle.slice("group:".length) : handle;
