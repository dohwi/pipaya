import { thinkingLabel } from "../../lib/thinking";
import { isAcpProvider } from "../../lib/agent-family";
import { isAutoModelId } from "../../lib/acp-auto";
import { t } from "../../lib/i18n";
import { modelDisplayName } from "../../lib/model-name";
import { launchConnectionOf, launchKey, type LaunchChoice } from "../../lib/session-launch";
import { tierLabel } from "../../lib/service-tier";
import type { DefaultModelSelection, ModelInfo } from "../../lib/types";

/** Show what the launcher resolved, not the requested endpoint/default, which may be unavailable. */
export function launchPreview(result: DefaultModelSelection, models: readonly ModelInfo[], choices: readonly LaunchChoice[]): string {
	const ref = launchConnectionOf(result);
	const choice = ref && choices.find(c => launchKey(c.ref) === launchKey(ref));
	const m = models.find(m => m.provider === result.provider && m.id === result.model);
	const automaticCli = isAcpProvider(result.provider) && ref?.profile === result.model;
	const model = automaticCli ? m?.cliDefaultModel?.name ?? t("CLI 기본 모델") : modelDisplayName(models, result.provider, result.model);
	return [
		choice ? (choice.cli ? `${choice.group.label} · ${choice.label}` : choice.label) : !ref && isAutoModelId(result.model) ? t("계정 자동 선택") : undefined,
		model,
		result.thinkingLevel ? t("추론 {level}", { level: thinkingLabel(result.thinkingLevel) }) : undefined,
		result.serviceTier ? tierLabel(result.serviceTier) : undefined,
	].filter(Boolean).join(" · ");
}
