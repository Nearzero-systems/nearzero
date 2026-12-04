import { joinNames } from "./access-text.ts";

/**
 * Add user's "New policy" (spec 32.6): making a policy is its own step, saved through the Access
 * policies tab's route with its rules, so these are only the dialog's words around it.
 */

/** The name as the control plane stores it: trimmed, inner runs of spaces made one. */
export function policyName(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export const POLICY_NAME_REQUIRED = "Enter a name for the policy.";

/** Said when someone sends the invitation with the New policy form still open. */
export const FINISH_POLICY_FIRST = "Save the new policy or cancel it first.";

/**
 * After the invitation (or the account with a password) failed, for policies made in this
 * dialog: they were saved on their own and stay (spec 32.6).
 */
export function keptPoliciesNote(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  const quoted = joinNames(names.map((name) => `"${name}"`));
  return names.length === 1
    ? `The policy ${quoted} was created and stays in Access policies.`
    : `The policies ${quoted} were created and stay in Access policies.`;
}

/** The count on a folded capability group: "2 chosen", or nothing. */
export function chosenCount(count: number): string {
  return count > 0 ? `${count} chosen` : "";
}

/** Where a policy goes in the dialog's list: by name, ignoring case, as the server lists them. */
export function policyIndex(names: readonly string[], name: string): number {
  const at = names.findIndex(
    (existing) => existing.localeCompare(name, "en", { sensitivity: "base" }) > 0,
  );
  return at === -1 ? names.length : at;
}
