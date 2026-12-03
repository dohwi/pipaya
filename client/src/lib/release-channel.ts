const canary = import.meta.env.VITE_PIPAYA_CHANNEL === "canary";
export const RELEASE_TAG = canary ? "canary" : "latest";
export const PRODUCT_NAME = canary ? "pipaya-canary" : "pipaya";
