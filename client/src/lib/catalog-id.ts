import { CATALOG_ID_MAX, isCatalogId, type CatalogKind } from "@shared/catalog-id";
import { t } from "./i18n";

export const catalogIdHint = (kind: CatalogKind) =>
	t("영문 소문자(a-z)와 숫자를 사용하고, 필요하면 하이픈(-) 하나로 구분하세요. (예: team-tools, 최대 {max}자)", { max: CATALOG_ID_MAX[kind] });

export const catalogIdError = (kind: CatalogKind, id: string) => isCatalogId(kind, id) ? "" : catalogIdHint(kind);
