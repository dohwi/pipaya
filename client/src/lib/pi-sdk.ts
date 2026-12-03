import { localeTag } from "./i18n";
import type { ProviderInfo } from "./types";

/**
 * The "PI SDK" tab's two lists: built-in providers signed in with a subscription (OAuth), and the ones that offer such a
 * sign-in but have none yet (an API key there does not count: that connection lives on the "API" tab).
 */
export function oauthAccounts(providers: readonly ProviderInfo[]): { signedIn: ProviderInfo[]; available: ProviderInfo[] } {
	const byName = (a: ProviderInfo, b: ProviderInfo) => a.name.localeCompare(b.name, localeTag());
	const oauth = providers.filter((p) => p.builtin && p.loginMethods?.includes("oauth"));
	return {
		signedIn: oauth.filter((p) => p.storedCredential === "oauth").sort(byName),
		available: oauth.filter((p) => p.storedCredential !== "oauth").sort(byName),
	};
}

/** The "API" tab's signed-in list: built-in providers with a stored API key (OAuth sign-ins are the "PI SDK" tab's). */
export const keyAccounts = (providers: readonly ProviderInfo[]) =>
	providers.filter((p) => p.builtin && p.storedCredential && p.storedCredential !== "oauth");
