// Everything live on preprod, read through this site's provider proxy and
// decoded with the readers in ../off-chain/src.
import { BlockfrostProvider } from "@meshsdk/core";
import { decodeVaultDatum } from "@offchain/campaign";
import { decodeCrowdfundDatum } from "@offchain/crowdfund";
import { saleSucceeded } from "@offchain/sale";
import { decodeGrantDatum } from "@offchain/vesting";

import { PREPROD, type Deployment } from "@/lib/deployments";
import { saleContract } from "@/lib/sales";

export type Status = "Upcoming" | "Live" | "Ended" | "Succeeded" | "Failed";

export type Item = {
  kind: "Sale" | "Campaign" | "Raise" | "Grant";
  id: string;
  /** The token being sold, paid out, raised or vested. */
  unit: string;
  amounts: [label: string, value: bigint][];
  progress?: { value: bigint; max: bigint; label: string };
  status: Status;
  /** When the current phase ends, if it does. */
  until: number | null;
  href?: string;
};

type Asset = { policyId: string; assetName: string };
const unitOf = (a: Asset) => a.policyId + a.assetName;

export function phase(
  now: number,
  start: number,
  end: number,
  succeeded?: boolean,
): { status: Status; until: number | null } {
  if (now < start) return { status: "Upcoming", until: start };
  if (now < end) return { status: "Live", until: end };
  const status = succeeded === undefined ? "Ended" : succeeded ? "Succeeded" : "Failed";
  return { status, until: null };
}

/**
 * The instances at a deployment: UTxOs whose datum names a state token they
 * hold. Anyone can send anything to a script address, so the rest is ignored.
 */
async function instances<D>(
  deployment: Deployment | null,
  decode: (cbor: string) => D,
  idOf: (datum: D) => string,
) {
  if (!deployment) return [];
  const provider = new BlockfrostProvider("/api/provider");
  const utxos = await provider.fetchAddressUTxOs(deployment.address);
  return utxos.flatMap((utxo) => {
    if (!utxo.output.plutusData) return [];
    let datum: D;
    try {
      datum = decode(utxo.output.plutusData);
    } catch {
      return [];
    }
    const token = deployment.policyId + idOf(datum);
    if (!utxo.output.amount.some((a) => a.unit === token)) return [];
    const held = (unit: string) =>
      BigInt(utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? 0);
    return [{ datum, held }];
  });
}

async function sales(now: number): Promise<Item[]> {
  return (await saleContract().listSales()).map(({ datum: d }) => ({
    kind: "Sale",
    id: d.saleId,
    unit: unitOf(d.saleAsset),
    amounts: [
      ["Raised", d.raised],
      ["Soft cap", d.softCap],
      ["Hard cap", d.hardCap],
    ],
    progress: { value: d.raised, max: d.hardCap, label: "of hard cap" },
    ...phase(now, d.start, d.end, saleSucceeded(d)),
    href: `/sale/${d.saleId}`,
  }));
}

async function campaigns(now: number): Promise<Item[]> {
  const found = await instances(
    PREPROD.vaults,
    (cbor) => decodeVaultDatum(cbor, 0),
    (d) => d.vaultId,
  );
  return found.map(({ datum: d, held }) => ({
    kind: "Campaign",
    id: d.vaultId,
    unit: unitOf(d.asset),
    amounts: [
      ["In the vault", held(unitOf(d.asset))],
      ["Per epoch", d.epochBudget],
    ],
    ...phase(now, d.start, d.end),
  }));
}

async function raises(now: number): Promise<Item[]> {
  const found = await instances(
    PREPROD.raises,
    (cbor) => decodeCrowdfundDatum(cbor, 0),
    (d) => d.crowdfundId,
  );
  return found.map(({ datum: d }) => ({
    kind: "Raise",
    id: d.crowdfundId,
    unit: unitOf(d.asset),
    amounts: [
      ["Raised", d.raised],
      ["Goal", d.goal],
      ...(d.matching ? [["Matching", d.matching.amount] as [string, bigint]] : []),
    ],
    progress: { value: d.raised, max: d.goal, label: "of goal" },
    ...phase(now, 0, d.deadline, d.raised >= d.goal),
  }));
}

async function grants(now: number): Promise<Item[]> {
  const found = await instances(
    PREPROD.grants,
    (cbor) => decodeGrantDatum(cbor, 0),
    (d) => d.grantId,
  );
  return found.map(({ datum: d }) => ({
    kind: "Grant",
    id: d.grantId,
    unit: unitOf(d.asset),
    amounts: [
      ["Total", d.total],
      ["Claimed", d.claimed],
    ],
    ...phase(now, d.start, d.end),
  }));
}

export const GROUPS = [
  { title: "Sales", read: sales },
  { title: "Campaigns", read: campaigns },
  { title: "Raises", read: raises },
  { title: "Grants", read: grants },
];

export function timeLeft(status: Status, until: number | null, now: number): string {
  if (until === null) return "";
  const minutes = Math.max(1, Math.round((until - now) / 60_000));
  const span =
    minutes >= 2880
      ? `${Math.floor(minutes / 1440)} days`
      : minutes >= 120
        ? `${Math.floor(minutes / 60)} hours`
        : `${minutes} min`;
  return status === "Upcoming" ? `starts in ${span}` : `${span} left`;
}
