import type { ModelAccessWire, ModelProviderGroup, ModelProviderWire, ModelSummaryWire } from "@z9t/workflow-ui-protocol";
import {
	MODEL_PROVIDER_GROUP_LABELS,
	MODEL_PROVIDER_GROUP_ORDER,
	modelProviderGroupLabel,
} from "@z9t/workflow-ui-protocol";
import { escapeHtml } from "./markdown";

export interface ProviderGroupView {
	group: ModelProviderGroup;
	label: string;
	providers: ModelProviderWire[];
}

export const PROVIDER_GROUP_ORDER = MODEL_PROVIDER_GROUP_ORDER;

export function providerMatches(provider: ModelProviderWire, query: string): boolean {
	const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
	if (!terms.length) return true;
	const haystack =
		`${provider.name} ${provider.id} ${provider.description} ${provider.credential} ${provider.enables} ${provider.account ?? ""} ${modelProviderGroupLabel(provider.group)}`.toLocaleLowerCase();
	return terms.every(term => haystack.includes(term));
}

/**
 * Group the server-provided provider catalog for display. Groups keep the
 * fixed purpose order (subscription, API key, local, search), and empty groups
 * disappear while searching instead of leaving a heading with no rows.
 */
export function groupProviderChoices(
	providers: readonly ModelProviderWire[],
	query = "",
): ProviderGroupView[] {
	const groups: ProviderGroupView[] = [];
	for (const group of PROVIDER_GROUP_ORDER) {
		const matches = providers.filter(provider => provider.group === group && providerMatches(provider, query));
		if (matches.length) groups.push({ group, label: MODEL_PROVIDER_GROUP_LABELS[group], providers: matches });
	}
	return groups;
}

/** The provider a freshly rendered picker should highlight. */
export function pickProvider(
	providers: readonly ModelProviderWire[],
	preferredId: string | undefined,
): ModelProviderWire | undefined {
	return providers.find(provider => provider.id === preferredId) ?? providers[0];
}

/**
 * Models that remain after logging out `access.provider`: removing a provider
 * deletes every model under it, so confirmation must not promise a switch to
 * another model of the same provider.
 */
export function modelsSurvivingProviderLogout(
	models: readonly ModelSummaryWire[],
	access: Pick<ModelAccessWire, "key" | "provider"> | undefined,
): ModelSummaryWire[] {
	return models.filter(
		model => model.configured && model.key !== access?.key && model.provider !== access?.provider,
	);
}

/**
 * Human-readable sign-out scope. Account labels come from OAuth metadata
 * (email/org/project) and must be escaped before they reach innerHTML.
 */
export function accountScopeText(
	credentialCount: number,
	accounts: readonly string[] | undefined,
): string {
	const scope = credentialCount > 1 ? `全部 ${credentialCount} 个凭据` : "当前账号";
	if (!accounts?.length) return scope;
	const labels = accounts.map(escapeHtml).join("、");
	if (credentialCount > 1 && accounts.length < credentialCount) return `${scope}（已识别：${labels}）`;
	return `${scope}（${labels}）`;
}
