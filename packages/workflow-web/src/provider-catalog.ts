import type { ModelProviderGroup, ModelProviderWire } from "@z9t/workflow-ui-protocol";
import { modelProviderGroupLabel, MODEL_PROVIDER_GROUP_LABELS } from "@z9t/workflow-ui-protocol";

export interface ProviderGroupView {
	group: ModelProviderGroup;
	label: string;
	providers: ModelProviderWire[];
}

export const PROVIDER_GROUP_ORDER: readonly ModelProviderGroup[] = [
	"subscription",
	"api-key",
	"local",
	"search",
] as const;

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
