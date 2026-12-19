/** New catalog IDs only. Never normalize stored keys, protocol names or display labels. */
export const CATALOG_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CATALOG_ID_MAX = { mcp: 32, subagent: 40, skill: 64, template: 64, extension: 80 } as const;
export type CatalogKind = keyof typeof CATALOG_ID_MAX;

export const isCatalogId = (kind: CatalogKind, id: string): boolean =>
	id.length <= CATALOG_ID_MAX[kind] && CATALOG_ID_PATTERN.test(id);

export const CATALOG_ID_FORMAT = "use lowercase ASCII letters and digits with single hyphens between groups";
export const catalogIdRule = (kind: CatalogKind): string =>
	`${CATALOG_ID_FORMAT} (e.g. team-tools, max ${CATALOG_ID_MAX[kind]} characters)`;
