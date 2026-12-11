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
  sales: {
    address: "addr_test1wpsa5p08j0j77qnrjyd4ph8dd2t4xd6uc23ypz4mpvcazpgl54ffp",
    policyId: "61da05e793e5ef0263911b50dced6a9753375cc2a2408abb0b31d105",
  },
  raises: {
    address: "addr_test1wppufsu3jfhnkfrg20c2pwwsj6ll98g4jrav0c2z64kxx5qekve45",
    policyId: "43c4c391926f3b246853f0a0b9d096bff29d1590fac7e142d56c6350",
  },
  grants: {
    address: "addr_test1wz2zsem69lc007anf6sj8h0xh8exqhprlevrum2p5t2l55gcpvnjs",
    policyId: "9428677a2ff0f7fbb34ea123dde6b9f2605c23fe583e6d41a2d5fa51",
  },
};
