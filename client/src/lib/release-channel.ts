const canary = import.meta.env.VITE_PIPAYA_CHANNEL === "canary";
export const IS_CANARY = canary;
export const BRAND_ASSETS = `/brand/${canary ? "canary" : "stable"}`;
export const RELEASE_TAG = canary ? "canary" : "latest";
export const PRODUCT_NAME = canary ? "pipaya-canary" : "pipaya";
/** Default port of the bundled server: canary installs next to stable, so it takes the next one. */
export const DEFAULT_LOCAL_PORT = canary ? 8789 : 8788;
