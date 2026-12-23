import Type from "typebox";

/** A string that must be one of `values`: accepts the same input as a union of literals, in far fewer schema bytes on every request. */
export const stringEnum = <T extends string>(values: readonly T[], opts: { description?: string } = {}) =>
	Type.Unsafe<T>({ type: "string", enum: [...values], ...opts });
