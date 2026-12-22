// SPDX-License-Identifier: AGPL-3.0-only
import type { Action } from "./ui.js";

// A browser preference, independent of the account or its credentials. Change only
// the root attribute so switching an open tab preserves its editor and selection.
const key = "courier.webmail.theme";
const appearanceKey = "courier.webmail.appearance";
const root = document.documentElement;
const buttons = document.querySelectorAll<HTMLButtonElement>("#login [data-choice]");
const appearanceButtons = document.querySelectorAll<HTMLButtonElement>("#login [data-appearance]");
function apply(value?: string | null) {
	const theme = value === "clean" ? "clean" : "vellum";
	root.dataset.theme = theme;
	for (const button of buttons)
		button.setAttribute("aria-pressed", String(button.dataset.choice === theme));
}
function applyAppearance(value?: string | null) {
	const mode = value === "light" || value === "dark" ? value : "system";
	if (mode === "system") delete root.dataset.appearance;
	else root.dataset.appearance = mode;
	for (const button of appearanceButtons)
		button.setAttribute("aria-pressed", String(button.dataset.appearance === mode));
}
function select(button: HTMLButtonElement) {
	const value = button.dataset.choice ?? "vellum";
	apply(value);
	try {
		localStorage.setItem(key, value);
	} catch {
		// Browsers can disable storage. Keep the selected appearance in this tab.
	}
}
function selectAppearance(mode: "light" | "dark" | "system") {
	applyAppearance(mode);
	try {
		if (mode === "system") localStorage.removeItem(appearanceKey);
		else localStorage.setItem(appearanceKey, mode);
	} catch {
		// Browsers can disable storage. Keep the selected appearance in this tab.
	}
}

for (const button of buttons) button.onclick = () => select(button);
for (const button of appearanceButtons)
	button.onclick = () =>
		selectAppearance((button.dataset.appearance as "light" | "dark" | "system") ?? "system");
try {
	apply(localStorage.getItem(key));
	applyAppearance(localStorage.getItem(appearanceKey));
} catch {
	apply();
	applyAppearance();
}
window.addEventListener("storage", (event) => {
	if (event.key === key || event.key === null) apply(event.newValue);
	if (event.key === appearanceKey || event.key === null) applyAppearance(event.newValue);
});

export function themeActions(): Action[] {
	const curAppearance = root.dataset.appearance || "system";
	const appearanceList: ["light" | "dark" | "system", string][] = [
		["light", "Light"],
		["dark", "Dark"],
		["system", "System"],
	];
	return [
		...Array.from(buttons, (button) => ({
			name: `Theme · ${button.textContent}`,
			...(button.dataset.choice === root.dataset.theme ? { image: "check" as const } : {}),
			run: () => select(button),
		})),
		...appearanceList.map(([mode, label]) => ({
			name: `Appearance · ${label}`,
			...(curAppearance === mode ? { image: "check" as const } : {}),
			run: () => selectAppearance(mode),
		})),
	];
}
