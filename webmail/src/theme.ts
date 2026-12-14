// SPDX-License-Identifier: AGPL-3.0-only
import type { Action } from "./ui.js";

// A browser preference, independent of the account or its credentials. Change only
// the root attribute so switching an open tab preserves its editor and selection.
const key = "courier.webmail.theme";
const root = document.documentElement;
const buttons = document.querySelectorAll<HTMLButtonElement>("#login [data-choice]");
function apply(value?: string | null) {
	const theme = value === "clean" ? "clean" : "vellum";
	root.dataset.theme = theme;
	for (const button of buttons)
		button.setAttribute("aria-pressed", String(button.dataset.choice === theme));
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

for (const button of buttons) button.onclick = () => select(button);
try {
	apply(localStorage.getItem(key));
} catch {
	apply();
}
window.addEventListener("storage", (event) => {
	if (event.key === key || event.key === null) apply(event.newValue);
});

export function themeActions(): Action[] {
	return Array.from(buttons, (button) => ({
		name: `Theme · ${button.textContent}`,
		...(button.dataset.choice === root.dataset.theme ? { image: "check" as const } : {}),
		run: () => select(button),
	}));
}
