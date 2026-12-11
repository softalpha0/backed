"use client";

import { deserializeAddress } from "@meshsdk/core";
import { type Sale, saleReceiptName, saleSucceeded, tokensFor } from "@offchain/sale";
import { useState } from "react";

import { useWallet } from "@/components/wallet";
import { saleContract } from "@/lib/sales";

export type Built = { txHash: string; sign(): Promise<unknown>; submit(): Promise<unknown> };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function whole(text: string, label: string): bigint {
  if (!/^\d+$/.test(text.trim())) throw new Error(`${label} must be a whole number`);
  return BigInt(text.trim());
}

/** Build, have the wallet sign, and submit; report what happened. */
export function useSend(onSent: () => void) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ error?: string; txHash?: string }>({});
  const send = async (build: () => Promise<Built>) => {
    setBusy(true);
    setStatus({});
    try {
      const built = await build();
      await built.sign();
      await built.submit();
      setStatus({ txHash: built.txHash });
      onSent();
    } catch (err) {
      setStatus({ error: message(err) });
    } finally {
      setBusy(false);
    }
  };
  return { busy, status, send };
}

export function Outcome({ status }: { status: { error?: string; txHash?: string } }) {
  if (status.error) return <p className="error notice">{status.error}</p>;
  if (!status.txHash) return null;
  return (
    <p className="notice">
      Sent.{" "}
      <a href={`https://preprod.cardanoscan.io/transaction/${status.txHash}`} target="_blank" rel="noreferrer">
        View transaction
      </a>
      . It shows up here after about a minute.
    </p>
  );
}

/** The buttons that are valid for this sale's state and the connected wallet. */
export function SaleActions({ sale, onSent }: { sale: Sale; onSent: () => void }) {
  const { connected, freshWallet } = useWallet();
  const { busy, status, send } = useSend(onSent);
  const [amount, setAmount] = useState("");
  if (!connected) return <p className="hint">Connect a wallet to take part.</p>;

  const d = sale.datum;
  const policy = sale.utxo.output.amount.find((a) => a.unit.endsWith(d.saleId))!.unit.slice(0, 56);
  const saleUnit = d.saleAsset.policyId + d.saleAsset.assetName;
  const now = Date.now();
  const open = now >= d.start && now < d.end;
  const ended = now >= d.end;
  const succeeded = ended && saleSucceeded(d);
  const failed = ended && !saleSucceeded(d);
  const held = BigInt(
    connected.balances.find((b) => b.unit === policy + saleReceiptName(d.saleId))?.quantity ?? 0,
  );
  const isCreator = deserializeAddress(connected.address).pubKeyHash === d.creator;
  const canContribute = open && !d.allowlistRoot && d.raised < d.hardCap;
  const canClaim = succeeded && held > 0n;
  const canRefund = failed && held > 0n;
  const canWithdraw = succeeded && isCreator && !d.withdrawn;
  const canReclaim = failed && isCreator && sale.utxo.output.amount.some((a) => a.unit === saleUnit);
  const contract = async () => saleContract(await freshWallet());

  const button = (label: string, build: () => Promise<Built>) => (
    <button type="button" className="button button-small" disabled={busy} onClick={() => void send(build)}>
      {label}
    </button>
  );

  return (
    <>
      {held > 0n && (
        <p className="hint">
          You hold {String(held)} receipts
          {succeeded && `, worth ${tokensFor(d, held)} tokens`}.
        </p>
      )}
      <div className="sale-actions">
        {canContribute && (
          <>
            <input
              aria-label="Amount to contribute"
              inputMode="numeric"
              placeholder="Amount"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            {button("Contribute", async () => {
              const value = whole(amount, "Amount");
              return (await contract()).contribute(d.saleId, value, null);
            })}
          </>
        )}
        {canClaim && button("Claim", async () => (await contract()).claim(d.saleId, held))}
        {canRefund && button("Refund", async () => (await contract()).refund(d.saleId, held))}
        {canWithdraw && button("Withdraw proceeds", async () => (await contract()).withdraw(d.saleId))}
        {canReclaim && button("Reclaim tokens", async () => (await contract()).reclaim(d.saleId))}
      </div>
      {!canContribute && !canClaim && !canRefund && !canWithdraw && !canReclaim && (
        <p className="hint">Nothing to do with this wallet right now.</p>
      )}
      <Outcome status={status} />
    </>
  );
}
