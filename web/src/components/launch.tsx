"use client";

import { type Sale, saleSucceeded } from "@offchain/sale";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { Outcome, SaleActions, useSend, whole } from "@/components/sale-actions";
import { Balances, Panel, TokenSelect } from "@/components/tabs";
import { describeUnit, useWallet } from "@/components/wallet";
import { saleContract } from "@/lib/sales";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const when = (ms: number) => new Date(ms).toLocaleString();

/** A positive decimal such as "2.5" as the fraction 25/10. */
function fraction(text: string): { num: bigint; den: bigint } {
  const match = /^(\d+)(?:\.(\d{1,12}))?$/.exec(text.trim());
  if (!match) throw new Error("Tokens per payment unit must be a positive number");
  const decimals = match[2] ?? "";
  return { num: BigInt(match[1] + decimals), den: 10n ** BigInt(decimals.length) };
}

const time = (text: string): number | null => (text ? new Date(text).getTime() : null);

function CreateForm({ onSent }: { onSent: () => void }) {
  const { connected, freshWallet } = useWallet();
  const { busy, status, send } = useSend(onSent);

  const submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const field = (name: string) => String(form.get(name) ?? "");
    void send(async () => {
      const saleUnit = field("token");
      const payUnit = field("payment").trim().toLowerCase();
      if (!saleUnit) throw new Error("Choose the token for sale");
      if (!/^[0-9a-f]{56,120}$/.test(payUnit)) {
        throw new Error("Payment token must be the policy id and name, in hex");
      }
      const asset = (unit: string) => ({ policyId: unit.slice(0, 56), assetName: unit.slice(56) });
      const price = fraction(field("price"));
      const end = time(field("end"));
      if (end === null) throw new Error("Set when the sale closes");
      const cliff = time(field("cliff"));
      const vestEnd = time(field("vestEnd"));
      if (cliff !== null && vestEnd === null) throw new Error("A cliff needs a vesting end");
      const { built } = await saleContract(await freshWallet()).create({
        saleAsset: asset(saleUnit),
        payAsset: asset(payUnit),
        priceNum: price.num,
        priceDen: price.den,
        softCap: whole(field("softCap"), "Soft cap"),
        hardCap: whole(field("hardCap"), "Hard cap"),
        // Blank means now; a minute back so the first contribution isn't early.
        start: time(field("start")) ?? Date.now() - 60_000,
        end,
        allowlistRoot: null,
        vesting: vestEnd === null ? null : { cliff: cliff ?? end, end: vestEnd },
      });
      return built;
    });
  };

  return (
    <Panel
      title="Start a sale"
      text="Offer a token at a fixed price. You deposit enough to fill the hard cap. If the soft cap is missed, buyers refund."
    >
      <form onSubmit={submit}>
        <TokenSelect name="token" label="Token for sale" />
        <label>
          Tokens per payment unit
          <input name="price" inputMode="decimal" placeholder="2" required />
        </label>
        <label className="wide">
          Payment token
          <input name="payment" placeholder="Policy id and name, in hex" required />
        </label>
        <label>
          Soft cap
          <input name="softCap" inputMode="numeric" required />
          <span className="hint">In payment units. Below this, everyone refunds.</span>
        </label>
        <label>
          Hard cap
          <input name="hardCap" inputMode="numeric" required />
          <span className="hint">The most the sale accepts.</span>
        </label>
        <label>
          Opens
          <input name="start" type="datetime-local" />
          <span className="hint">Blank opens it now.</span>
        </label>
        <label>
          Closes
          <input name="end" type="datetime-local" required />
          <span className="hint">At least a few minutes from now.</span>
        </label>
        <label>
          Vesting cliff
          <input name="cliff" type="datetime-local" />
          <span className="hint">Optional.</span>
        </label>
        <label>
          Vesting end
          <input name="vestEnd" type="datetime-local" />
          <span className="hint">Optional. Buyers&apos; tokens unlock gradually until then.</span>
        </label>
        <div className="wide">
          <button type="submit" className="button" disabled={!connected || busy}>
            {busy ? "Waiting for wallet…" : connected ? "Start sale" : "Connect a wallet first"}
          </button>
        </div>
        <Outcome status={status} />
      </form>
    </Panel>
  );
}

function SaleCard({ sale, onSent }: { sale: Sale; onSent: () => void }) {
  const d = sale.datum;
  const unit = (a: { policyId: string; assetName: string }) => a.policyId + a.assetName;
  const now = Date.now();
  const phase = now < d.start ? "upcoming" : now < d.end ? "open" : saleSucceeded(d) ? "succeeded" : "missed";

  return (
    <li className="sale">
      <h3>
        <Link href={`/sale/${d.saleId}`}>{describeUnit(unit(d.saleAsset))}</Link>{" "}
        <span className="fact">{phase}</span>
      </h3>
      <p>
        {d.priceDen === 1n ? String(d.priceNum) : `${d.priceNum}/${d.priceDen}`} per{" "}
        {describeUnit(unit(d.payAsset))} · raised {String(d.raised)} (soft {String(d.softCap)}, hard{" "}
        {String(d.hardCap)})
      </p>
      <p className="hint">
        {phase === "upcoming" ? `Opens ${when(d.start)}` : `${phase === "open" ? "Closes" : "Closed"} ${when(d.end)}`}
        {d.vesting && ` · vests until ${when(d.vesting.end)}`}
        {d.allowlistRoot && " · allowlist only (contribute with the CLI)"}
      </p>
      <SaleActions sale={sale} onSent={onSent} />
    </li>
  );
}

function SaleList({ version, onSent }: { version: number; onSent: () => void }) {
  const [sales, setSales] = useState<Sale[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    Promise.resolve()
      .then(() => saleContract().listSales())
      .then(setSales)
      .catch((err) => setError(message(err)));
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, 60_000);
    return () => clearInterval(timer);
  }, [load, version]);

  return (
    <Panel title="Sales" text="Read live from preprod.">
      {error && <p className="error">Couldn&apos;t read sales: {error}</p>}
      {sales === null && !error && <p className="empty">Loading…</p>}
      {sales?.length === 0 && <p className="empty">No sales yet.</p>}
      <ul className="sales">
        {sales?.map((s) => <SaleCard key={s.datum.saleId} sale={s} onSent={onSent} />)}
      </ul>
    </Panel>
  );
}

export function LaunchTab() {
  const [version, setVersion] = useState(0);
  const onSent = useCallback(() => setVersion((v) => v + 1), []);
  return (
    <div className="panel-grid">
      <div>
        <CreateForm onSent={onSent} />
        <SaleList version={version} onSent={onSent} />
      </div>
      <Balances />
    </div>
  );
}
