/**
 * Preprod deployments the site reads. Each script mints a state token under
 * its own policy for every instance it holds (a vault, a sale, a raise, a
 * grant), so an instance is a UTxO at the address carrying a token of that
 * policy. Null until the script is deployed.
 */
export type Deployment = { address: string; policyId: string };

export const PREPROD: Record<"vaults" | "sales" | "raises" | "grants", Deployment | null> = {
  vaults: null,
  sales: null,
  raises: null,
  grants: null,
};
