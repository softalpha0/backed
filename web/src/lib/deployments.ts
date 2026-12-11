/**
 * Preprod deployments the site reads. Each script mints a state token under
 * its own policy for every instance it holds (a vault, a sale, a raise, a
 * grant), so an instance is a UTxO at the address carrying a token of that
 * policy. Null until the script is deployed.
 */
export type Deployment = { address: string; policyId: string };

export const PREPROD: Record<"vaults" | "sales" | "raises" | "grants", Deployment | null> = {
  vaults: {
    address: "addr_test1wpu3ny693hq8sx05uttt3n9mkswawzs0u365jcdg9a8l4dqcqdt6e",
    policyId: "791993458dc07819f4e2d6b8ccbbb41dd70a0fe4754961a82f4ffab4",
  },
  sales: null,
  raises: {
    address: "addr_test1wrp92rwmlhhpmvpcr20qeznywsc88jn420y3md9nj249ekq0xkxhz",
    policyId: "c2550ddbfdee1db0381a9e0c8a64743073ca7553c91db4b392aa5cd8",
  },
  grants: {
    address: "addr_test1wzksv0tjfk4pa592n8qa8m0u0w9564ljj4jjrn4hmp8j88g7j5wle",
    policyId: "ad063d724daa1ed0aa99c1d3edfc7b8b4d57f2956521ceb7d84f239d",
  },
};
