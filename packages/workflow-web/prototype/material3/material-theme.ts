import { Hct, hexFromArgb, MaterialDynamicColors, SchemeTonalSpot } from "@material/material-color-utilities";

const seed = Hct.fromInt(0xff5854b2);
const colorRoles = {
	primary: MaterialDynamicColors.primary,
	"on-primary": MaterialDynamicColors.onPrimary,
	"primary-container": MaterialDynamicColors.primaryContainer,
	"on-primary-container": MaterialDynamicColors.onPrimaryContainer,
	secondary: MaterialDynamicColors.secondary,
	"on-secondary": MaterialDynamicColors.onSecondary,
	"secondary-container": MaterialDynamicColors.secondaryContainer,
	"on-secondary-container": MaterialDynamicColors.onSecondaryContainer,
	tertiary: MaterialDynamicColors.tertiary,
	"on-tertiary": MaterialDynamicColors.onTertiary,
	"tertiary-container": MaterialDynamicColors.tertiaryContainer,
	"on-tertiary-container": MaterialDynamicColors.onTertiaryContainer,
	background: MaterialDynamicColors.background,
	"on-background": MaterialDynamicColors.onBackground,
	surface: MaterialDynamicColors.surface,
	"on-surface": MaterialDynamicColors.onSurface,
	"on-surface-variant": MaterialDynamicColors.onSurfaceVariant,
	"surface-variant": MaterialDynamicColors.surfaceVariant,
	"surface-tint": MaterialDynamicColors.surfaceTint,
	"surface-container-lowest": MaterialDynamicColors.surfaceContainerLowest,
	"surface-container-low": MaterialDynamicColors.surfaceContainerLow,
	"surface-container": MaterialDynamicColors.surfaceContainer,
	"surface-container-high": MaterialDynamicColors.surfaceContainerHigh,
	"surface-container-highest": MaterialDynamicColors.surfaceContainerHighest,
	outline: MaterialDynamicColors.outline,
	"outline-variant": MaterialDynamicColors.outlineVariant,
	"inverse-surface": MaterialDynamicColors.inverseSurface,
	"inverse-on-surface": MaterialDynamicColors.inverseOnSurface,
	"inverse-primary": MaterialDynamicColors.inversePrimary,
	error: MaterialDynamicColors.error,
	"on-error": MaterialDynamicColors.onError,
	"error-container": MaterialDynamicColors.errorContainer,
	"on-error-container": MaterialDynamicColors.onErrorContainer,
	scrim: MaterialDynamicColors.scrim,
};

function colorScheme(dark: boolean): string {
	const scheme = new SchemeTonalSpot(seed, dark, 0);
	const success = new SchemeTonalSpot(Hct.fromInt(0xff227353), dark, 0);
	return (
		Object.entries(colorRoles)
			.map(([role, color]) => `--md-sys-color-${role}:${hexFromArgb(color.getArgb(scheme))};`)
			.join("") + `--md-sys-color-success:${hexFromArgb(MaterialDynamicColors.primary.getArgb(success))};`
	);
}

const stylesheet = document.createElement("style");
stylesheet.textContent = `:root{${colorScheme(false)}}:root[data-theme=dark]{${colorScheme(true)}}`;
document.head.append(stylesheet);

export const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

/** MaterialTheme at the document root. Workbench CSS defines the shared type scale and shapes. */
export function applyMaterialTheme(dark: boolean): void {
	document.documentElement.dataset.theme = dark ? "dark" : "light";
	document.documentElement.style.colorScheme = dark ? "dark" : "light";
}
