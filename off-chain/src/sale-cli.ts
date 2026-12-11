import { readFileSync } from "node:fs";

import type { BuiltTx } from "@meshsdk/core";

import type { Amounts } from "./attribution.js";
import type { Asset } from "./campaign.js";
import { fetchPaid, paymentKeyOf } from "./history.js";
import {
  createWalletFromEnv,
  type GiftCardEnv,
  loadRegistry,
  REGISTRY_FILE,
  resolveNetwork,
  waitForTx,
} from "./node.js";
import { allowlistRoot, prepareContribution } from "./sale-allowlist.js";
import { SaleContract } from "./sale.js";
import { chainTime, ProtocolSettings, type SettingsDeployment } from "./settings.js";

// Sale (launch) commands. Every command builds, signs with the wallet in
// .env.local, submits, and waits for the transaction.
//
//   sale-create <config.json>                     open a sale (wallet = creator)
//   sale-contribute <id> <amount> [allow.json]    pay in, receiving receipts
//   sale-claim <id> <amount>                      burn receipts for tokens
//   sale-refund <id> <amount>                     burn receipts after a missed soft cap
//   sale-withdraw <id>                            take the proceeds (creator)
//   sale-reclaim <id>                             take unsold tokens after a miss (creator)
//   sale-close <id>                               close once all receipts are burned (creator)
//
// An allowlist file is JSON: { "<payment key hash>": "<cap in pay units>" }.

/** The JSON file `sale-create` reads. Units are policy id + hex name. */
type SaleConfig = {
  saleUnit: string;
  payUnit: string;
  priceNum: string;
  priceDen: string;
  softCap: string;
  hardCap: string;
  /** Time from now until the sale opens, and how long it stays open. */
  startsInMs: number;
  durationMs: number;
  allowlistFile?: string;
  /** Buyer vesting, measured from the end of the sale. */
  vestCliffMs?: number;
  vestDurationMs?: number;
};

const assetOf = (unit: string): Asset => ({
  policyId: unit.slice(0, 56),
  assetName: unit.slice(56),
});

const readAllowlist = (path: string): Amounts =>
  new Map(
    Object.entries(JSON.parse(readFileSync(path, "utf-8")) as Record<string, string>).map(
      ([key, cap]) => [key, BigInt(cap)],
    ),
  );

/** Run a `sale-*` command. Returns false for an unknown command. */
export async function runSaleCommand(
  command: string,
  args: string[],
  env: GiftCardEnv,
  deployment: SettingsDeployment,
): Promise<boolean> {
  if (!command.startsWith("sale-")) return false;
  const registry = loadRegistry();
  if (registry === null) {
    throw new Error(`No registry (${REGISTRY_FILE} missing). Run crowdfund-registry-init.`);
  }
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  const sale = new SaleContract({ provider, wallet, network, settings: settings.ref, registry });

  const need = (n: number, usage: string) => {
    if (args.length < n) throw new Error(`usage: ${command} ${usage}`);
  };
  const submit = async (built: BuiltTx, what: string) => {
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
    console.log(`${what}.`);
    console.log(`  tx: ${built.txHash}`);
  };
  const id = args[0]!;
  switch (command) {
    case "sale-create": {
      need(1, "<config.json>");
      const c = JSON.parse(readFileSync(args[0]!, "utf-8")) as SaleConfig;
      const start = (await chainTime(provider)) + c.startsInMs;
      const end = start + c.durationMs;
      const { built, saleId } = await sale.create({
        saleAsset: assetOf(c.saleUnit),
        payAsset: assetOf(c.payUnit),
        priceNum: BigInt(c.priceNum),
        priceDen: BigInt(c.priceDen),
        softCap: BigInt(c.softCap),
        hardCap: BigInt(c.hardCap),
        start,
        end,
        allowlistRoot: c.allowlistFile
          ? await allowlistRoot(readAllowlist(c.allowlistFile))
          : null,
        vesting:
          c.vestDurationMs === undefined
            ? null
            : { cliff: end + (c.vestCliffMs ?? 0), end: end + c.vestDurationMs },
      });
      await submit(built, `Sale ${saleId} opened`);
      return true;
    }
    case "sale-contribute": {
      need(2, "<id> <amount> [allow.json]");
      const amount = BigInt(args[1]!);
      let allowed = null;
      if ((await sale.findSale(id)).datum.allowlistRoot !== null) {
        need(3, "<id> <amount> <allow.json>");
        const key = paymentKeyOf(await wallet.getChangeAddress())!;
        const paid = await fetchPaid(provider, sale.policyId + id, sale.policyId);
        allowed = await prepareContribution(readAllowlist(args[2]!), paid, key, amount);
      }
      await submit(await sale.contribute(id, amount, allowed), "Contributed");
      return true;
    }
    case "sale-claim":
      need(2, "<id> <amount>");
      await submit(await sale.claim(id, BigInt(args[1]!)), "Claimed");
      return true;
    case "sale-refund":
      need(2, "<id> <amount>");
      await submit(await sale.refund(id, BigInt(args[1]!)), "Refunded");
      return true;
    case "sale-withdraw":
      need(1, "<id>");
      await submit(await sale.withdraw(id), "Proceeds withdrawn");
      return true;
    case "sale-reclaim":
      need(1, "<id>");
      await submit(await sale.reclaim(id), "Sale tokens reclaimed");
      return true;
    case "sale-close":
      need(1, "<id>");
      await submit(await sale.close(id), "Sale closed");
      return true;
    default:
      return false;
  }
}
