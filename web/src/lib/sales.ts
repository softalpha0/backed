// The Launch tab's link to the sale contract: the builders in
// ../off-chain/src, pointed at the preprod deployment and at this site's
// provider proxy.
import { BlockfrostProvider, type TxWallet } from "@meshsdk/core";
import { SaleContract } from "@offchain/sale";
import { settingsRefFor } from "@offchain/settings";
import type { Blueprint } from "@offchain/contract";

import { PREPROD } from "@/lib/deployments";
import registry from "../../../off-chain/registry.json";
import settings from "../../../off-chain/settings.json";
import blueprint from "../../blueprint.json";

// Reading the chain needs no wallet; building a transaction does.
const NO_WALLET = {} as TxWallet;

export function saleContract(wallet: TxWallet = NO_WALLET): SaleContract {
  const contract = new SaleContract(
    {
      provider: new BlockfrostProvider("/api/provider"),
      network: "preprod",
      wallet,
      settings: settingsRefFor(settings, 0),
      registry,
    },
    blueprint as unknown as Blueprint,
  );
  if (contract.policyId !== PREPROD.sales?.policyId) {
    throw new Error("The site's contract code doesn't match the deployed sale contract.");
  }
  return contract;
}
