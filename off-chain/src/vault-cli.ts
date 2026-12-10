import { readFileSync } from "node:fs";

import type { BuiltTx } from "@meshsdk/core";

import { type Asset, type VaultDatum, unitOf } from "./campaign.js";
import {
  type AttributionParams,
  buildTrie,
  computeEntitlements,
  createCampaignFromEnv,
  entitlementsMatching,
  fetchBalanceChanges,
  fetchClaimed,
  finishedEpochs,
  type GiftCardEnv,
  paymentKeyOf,
  prepareClaim,
  rootOf,
  totalOf,
  waitForTx,
} from "./node.js";
import { chainTime, type SettingsDeployment } from "./settings.js";

// Incentives vault commands. Every command builds, signs with the wallet in
// .env.local, submits, and waits for the transaction.
//
//   vault-create <config.json>    create and fund a vault (wallet = sponsor)
//   vault-status <vaultId>        print the vault's state
//   vault-fund <vaultId> <amount> add reward tokens
//   vault-verify <vaultId>        re-run attribution, compare with the roots
//   vault-post-root <vaultId>     post the root for finished epochs (operator)
//   vault-activate <vaultId>      make a matured root claimable
//   vault-reject <vaultId>        reject the pending root (guardian)
//   vault-claim <vaultId>         claim the wallet's entitlement
//   vault-reclaim <vaultId>       take back the rest after end + grace (sponsor)

/** The JSON file `vault-create` reads. Units are policy id + hex asset name. */
type VaultConfig = {
  rewardUnit: string;
  amount: string;
  qualifyingUnit: string;
  epochBudget: string;
  epochLengthMs: number;
  epochs: number;
  disputeDelayMs: number;
  graceMs: number;
  operatorKeyHash: string;
  guardianKeyHash: string;
  rejections: number;
  /** Defaults to the chain's current time. */
  startMs?: number;
};

const assetOf = (unit: string): Asset => ({
  policyId: unit.slice(0, 56),
  assetName: unit.slice(56),
});

const attributionOf = (d: VaultDatum): AttributionParams => ({
  start: d.start,
  end: d.end,
  epochLength: d.epochLength,
  epochBudget: d.epochBudget,
});

type Connected = Awaited<ReturnType<typeof createCampaignFromEnv>>;

async function submit(c: Connected, built: BuiltTx, what: string): Promise<void> {
  await built.sign();
  await built.submit();
  await waitForTx(c.provider, built.txHash, await c.wallet.getChangeAddress());
  console.log(`${what}.`);
  console.log(`  tx: ${built.txHash}`);
}

async function walletKey(c: Connected): Promise<string> {
  const key = paymentKeyOf(await c.wallet.getChangeAddress());
  if (key === null) throw new Error("The wallet's address has no payment key");
  return key;
}

/** Attribution for the vault's finished epochs, from the indexer's history. */
async function attribute(c: Connected, d: VaultDatum) {
  const params = attributionOf(d);
  const now = await chainTime(c.provider);
  const epochs = finishedEpochs(params, now);
  const changes = await fetchBalanceChanges(
    c.provider,
    unitOf(d.qualifying),
    params.start + epochs * params.epochLength,
  );
  return { params, epochs, changes };
}

async function create(c: Connected, configPath: string): Promise<void> {
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as VaultConfig;
  const start = config.startMs ?? (await chainTime(c.provider));
  const { built, vaultId } = await c.campaign.createVault({
    asset: assetOf(config.rewardUnit),
    amount: BigInt(config.amount),
    qualifying: assetOf(config.qualifyingUnit),
    epochBudget: BigInt(config.epochBudget),
    start,
    end: start + config.epochs * config.epochLengthMs,
    epochLength: config.epochLengthMs,
    disputeDelay: config.disputeDelayMs,
    grace: config.graceMs,
    operator: { kind: "key", hash: config.operatorKeyHash },
    guardian: { kind: "key", hash: config.guardianKeyHash },
    rejections: config.rejections,
  });
  await submit(c, built, `Vault ${vaultId} created`);
}

async function status(c: Connected, vaultId: string): Promise<void> {
  const { utxo, datum: d } = await c.campaign.findVault(vaultId);
  const held = utxo.output.amount.find((a) => a.unit === unitOf(d.asset))?.quantity ?? "0";
  const time = (ms: number) => new Date(ms).toISOString();
  console.log(`Vault ${vaultId}`);
  console.log(`  holds ${held} of ${unitOf(d.asset)}`);
  console.log(`  epochs: ${time(d.start)} → ${time(d.end)}, every ${d.epochLength} ms`);
  console.log(`  active root: ${d.activeRoot}`);
  console.log(
    d.pending
      ? `  pending root: ${d.pending.root} (claimable at ${time(d.pending.claimableAt)})`
      : "  pending root: none",
  );
  console.log(`  rejections left: ${d.rejectionsLeft}`);
  console.log(`  fee: ${d.feeBps} bps to ${d.feeAddress}`);
  console.log(`  sponsor can reclaim after ${time(d.end + d.grace)}`);
}

async function verify(c: Connected, vaultId: string): Promise<void> {
  const { datum: d } = await c.campaign.findVault(vaultId);
  const { params, epochs, changes } = await attribute(c, d);
  const entitlements = computeEntitlements(params, changes, epochs);
  const root = rootOf(await buildTrie(entitlements));
  console.log(`Attribution over ${epochs} finished epoch(s): root ${root}`);
  console.log(`  ${entitlements.size} key(s), ${totalOf(entitlements)} in total`);
  for (const [label, posted] of [
    ["active", d.activeRoot],
    ["pending", d.pending?.root],
  ] as const) {
    if (posted === undefined) continue;
    const match = await entitlementsMatching(params, changes, posted, epochs);
    console.log(
      match
        ? `  ${label} root matches attribution over ${match.epochs} epoch(s)`
        : `  ${label} root does NOT match any attribution of this history`,
    );
  }
}

async function postRoot(c: Connected, vaultId: string): Promise<void> {
  const { datum: d } = await c.campaign.findVault(vaultId);
  const { params, epochs, changes } = await attribute(c, d);
  if (epochs === 0) throw new Error("No epoch has finished yet");
  const root = rootOf(await buildTrie(computeEntitlements(params, changes, epochs)));
  const { built, claimableAt } = await c.campaign.postRoot(vaultId, root, await walletKey(c));
  await submit(c, built, `Root for ${epochs} epoch(s) posted`);
  console.log(`  claimable at ${new Date(claimableAt).toISOString()}`);
}

async function claim(c: Connected, vaultId: string): Promise<void> {
  const { datum: d } = await c.campaign.findVault(vaultId);
  const { params, epochs, changes } = await attribute(c, d);
  const match = await entitlementsMatching(params, changes, d.activeRoot, epochs);
  if (match === null) throw new Error("The active root does not match the attribution");
  const claimed = await fetchClaimed(
    c.provider,
    c.campaign.policyId + vaultId,
    c.campaign.policyId,
  );
  const prepared = await prepareClaim(match.entitlements, claimed, await walletKey(c));
  const built = await c.campaign.claim(
    vaultId,
    prepared.claim,
    prepared.claimedRootAfter,
    await c.wallet.getChangeAddress(),
  );
  await submit(c, built, `Claimed ${prepared.amount} (before the fee)`);
}

/** Run a `vault-*` command. Returns false for an unknown command. */
export async function runVaultCommand(
  command: string,
  args: string[],
  env: GiftCardEnv,
  deployment: SettingsDeployment,
): Promise<boolean> {
  if (!command.startsWith("vault-")) return false;
  const need = (n: number, usage: string) => {
    if (args.length < n) throw new Error(`usage: ${command} ${usage}`);
  };
  const c = await createCampaignFromEnv({ env, deployment });
  const vaultId = args[0]!;
  switch (command) {
    case "vault-create":
      need(1, "<config.json>");
      await create(c, args[0]!);
      return true;
    case "vault-status":
      need(1, "<vaultId>");
      await status(c, vaultId);
      return true;
    case "vault-fund":
      need(2, "<vaultId> <amount>");
      await submit(c, await c.campaign.fund(vaultId, BigInt(args[1]!)), "Vault funded");
      return true;
    case "vault-verify":
      need(1, "<vaultId>");
      await verify(c, vaultId);
      return true;
    case "vault-post-root":
      need(1, "<vaultId>");
      await postRoot(c, vaultId);
      return true;
    case "vault-activate":
      need(1, "<vaultId>");
      await submit(c, await c.campaign.activateRoot(vaultId), "Root activated");
      return true;
    case "vault-reject":
      need(1, "<vaultId>");
      await submit(c, await c.campaign.rejectRoot(vaultId, await walletKey(c)), "Root rejected");
      return true;
    case "vault-claim":
      need(1, "<vaultId>");
      await claim(c, vaultId);
      return true;
    case "vault-reclaim":
      need(1, "<vaultId>");
      await submit(c, await c.campaign.reclaim(vaultId), "Vault reclaimed and closed");
      return true;
    default:
      return false;
  }
}
