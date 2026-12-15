// SPDX-License-Identifier: AGPL-3.0-only
/** Fail closed when an internal invariant is broken. Never include the value in the error. */
export function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Missing required value");
	return value;
}
