import { readFileSync } from "node:fs";

import type { BuiltTx } from "@meshsdk/core";

import type { Asset } from "./campaign.js";
import { launchRegistry, matched, receiptName } from "./crowdfund.js";
import {
  createCrowdfundFromEnv,
  createWalletFromEnv,
  type GiftCardEnv,
  loadRegistry,
  REGISTRY_FILE,
  resolveNetwork,
  saveRegistry,
  waitForTx,
} from "./node.js";
import { chainTime, ProtocolSettings, type SettingsDeployment } from "./settings.js";

// Crowdfund commands. Every command builds, signs with the wallet in
// .env.local, submits, and waits for the transaction.
//
//   crowdfund-registry-init                 deploy the registry (once per network)
//   crowdfund-create <config.json>          open a crowdfund (wallet = creator)
//   crowdfund-status <id>                   print the crowdfund's state
//   crowdfund-contribute <id> <amount>      contribute, receiving receipts
//   crowdfund-match <id> <amount>           lock matching funds (wallet = sponsor)
//   crowdfund-refund <id> <amount>          burn receipts after a missed goal
//   crowdfund-return-matching <id>          send matching back after a missed goal
//   crowdfund-finalize <id>                 turn a met goal into the vesting grant
//   crowdfund-close <id>                    close a fully refunded crowdfund (creator)

/** The JSON file `crowdfund-create` reads. The unit is policy id + hex name. */
type CrowdfundConfig = {
  assetUnit: string;
  goal: string;
  /** Time from now until the deadline. */
  durationMs: number;
  /** The grant's cliff and end, measured from the deadline. */
  vestCliffMs: number;
  vestDurationMs: number;
};

const assetOf = (unit: string): Asset => ({
  policyId: unit.slice(0, 56),
  assetName: unit.slice(56),
});

async function registryInit(env: GiftCardEnv, deployment: SettingsDeployment): Promise<void> {
  if (loadRegistry() !== null) {
    throw new Error(`${REGISTRY_FILE} already exists; the registry is deployed once per network`);
  }
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  const { built, deployment: registry, scripts } = await launchRegistry({
    provider,
    network,
    wallet,
    settings: settings.ref,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, scripts.registry.address);
  saveRegistry(registry);
  console.log(`Registry deployed and saved to ${REGISTRY_FILE}.`);
  console.log(`  tx: ${built.txHash}`);
  console.log(`  registry policy: ${scripts.registry.policyId}`);
  console.log(`  vesting script:  ${scripts.vesting.hash}`);
  console.log(`  crowdfund script: ${scripts.crowdfund.hash}`);
}

/** Run a `crowdfund-*` command. Returns false for an unknown command. */
export async function runCrowdfundCommand(
  command: string,
  args: string[],
  env: GiftCardEnv,
  deployment: SettingsDeployment,
): Promise<boolean> {
  if (!command.startsWith("crowdfund-")) return false;
  if (command === "crowdfund-registry-init") {
    await registryInit(env, deployment);
    return true;
  }
  const registry = loadRegistry();
  if (registry === null) {
    throw new Error(`No registry (${REGISTRY_FILE} missing). Run crowdfund-registry-init.`);
  }
  const need = (n: number, usage: string) => {
    if (args.length < n) throw new Error(`usage: ${command} ${usage}`);
  };
  const c = await createCrowdfundFromEnv({ env, deployment, registry });
  const submit = async (built: BuiltTx, what: string) => {
    await built.sign();
    await built.submit();
    await waitForTx(c.provider, built.txHash, await c.wallet.getChangeAddress());
    console.log(`${what}.`);
    console.log(`  tx: ${built.txHash}`);
  };
  const id = args[0]!;
  switch (command) {
    case "crowdfund-create": {
      need(1, "<config.json>");
      const config = JSON.parse(readFileSync(args[0]!, "utf-8")) as CrowdfundConfig;
      const { built, crowdfundId } = await c.crowdfund.create({
        asset: assetOf(config.assetUnit),
        goal: BigInt(config.goal),
        deadline: (await chainTime(c.provider)) + config.durationMs,
        vestCliff: config.vestCliffMs,
        vestDuration: config.vestDurationMs,
      });
      await submit(built, `Crowdfund ${crowdfundId} opened`);
      return true;
    }
    case "crowdfund-status": {
      need(1, "<id>");
      const { datum: d } = await c.crowdfund.findCrowdfund(id);
      const time = (ms: number) => new Date(ms).toISOString();
      console.log(`Crowdfund ${id}`);
      console.log(`  raised ${d.raised} of ${d.goal} (${d.raised >= d.goal ? "met" : "not met"})`);
      console.log(
        d.matching
          ? `  matching: ${matched(d)} from ${d.matching.sponsor}`
          : "  matching: none",
      );
      console.log(`  deadline: ${time(d.deadline)}`);
      console.log(
        `  grant vests ${time(d.deadline)} → ${time(d.deadline + d.vestDuration)}, ` +
          `cliff ${time(d.deadline + d.vestCliff)}`,
      );
      console.log(`  receipt unit: ${c.crowdfund.policyId + receiptName(id)}`);
      console.log(`  fee: ${d.feeBps} bps to ${d.feeAddress}`);
      return true;
    }
    case "crowdfund-contribute":
      need(2, "<id> <amount>");
      await submit(await c.crowdfund.contribute(id, BigInt(args[1]!)), "Contributed");
      return true;
    case "crowdfund-match":
      need(2, "<id> <amount>");
      await submit(await c.crowdfund.match(id, BigInt(args[1]!)), "Matching locked");
      return true;
    case "crowdfund-refund":
      need(2, "<id> <amount>");
      await submit(await c.crowdfund.refund(id, BigInt(args[1]!)), "Refunded");
      return true;
    case "crowdfund-return-matching":
      need(1, "<id>");
      await submit(await c.crowdfund.returnMatching(id), "Matching returned to the sponsor");
      return true;
    case "crowdfund-finalize": {
      need(1, "<id>");
      const { built, grantId } = await c.crowdfund.finalize(id);
      await submit(built, `Finalized into vesting grant ${grantId}`);
      return true;
    }
    case "crowdfund-close":
      need(1, "<id>");
      await submit(await c.crowdfund.close(id), "Crowdfund closed");
      return true;
    default:
      return false;
  }
}
