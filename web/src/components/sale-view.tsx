"use client";

import { type Sale, saleSucceeded } from "@offchain/sale";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { SaleActions } from "@/components/sale-actions";
import { Progress } from "@/components/progress";
import { Panel } from "@/components/tabs";
import { describeUnit, WalletButton, WalletProvider } from "@/components/wallet";
import { phase, timeLeft } from "@/lib/explore";
import { saleContract } from "@/lib/sales";

const when = (ms: number) => new Date(ms).toLocaleString();

function Details({ sale, onSent }: { sale: Sale; onSent: () => void }) {
  const d = sale.datum;
  const token = describeUnit(d.saleAsset.policyId + d.saleAsset.assetName);
  const payment = describeUnit(d.payAsset.policyId + d.payAsset.assetName);
  const { status, until } = phase(Date.now(), d.start, d.end, saleSucceeded(d));
  const rows: [string, string][] = [
    ["Price", `${d.priceDen === 1n ? d.priceNum : `${d.priceNum}/${d.priceDen}`} ${token} per ${payment}`],
    ["Raised", `${d.raised.toLocaleString("en-US")} ${payment}`],
    ["Soft cap", `${d.softCap.toLocaleString("en-US")} ${payment}`],
    ["Hard cap", `${d.hardCap.toLocaleString("en-US")} ${payment}`],
    ["Opens", when(d.start)],
    ["Closes", when(d.end)],
    ["Vesting", d.vesting ? `cliff ${when(d.vesting.cliff)}, ends ${when(d.vesting.end)}` : "None"],
    ["Allowlist", d.allowlistRoot ? "Yes. Contribute with the CLI." : "No"],
    ["Fee", `${d.feeBps / 100}%`],
  ];
  return (
    <>
      <Panel title={token} text={`${status}${until ? ` · ${timeLeft(status, until, Date.now())}` : ""}`}>
        <Progress value={d.raised} max={d.hardCap} label="of hard cap" />
        <ul className="balances">
          {rows.map(([label, value]) => (
            <li key={label}>
              <span>{label}</span>
              <span>{value}</span>
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title="Your options" text="Only what your wallet can do right now is shown.">
        <SaleActions sale={sale} onSent={onSent} />
      </Panel>
    </>
  );
}

export function SaleView({ id }: { id: string }) {
  const [sale, setSale] = useState<Sale | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    Promise.resolve()
      .then(() => saleContract().listSales())
      .then((sales) => {
        setSale(sales.find((s) => s.datum.saleId === id) ?? null);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, [id]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 30_000);
    return () => clearInterval(timer);
  }, [load]);

  return (
    <WalletProvider>
      <div className="app-top">
        <div>
          <Link href="/explore" className="label">
            ← Explore
          </Link>
          <h1>Sale</h1>
        </div>
        <WalletButton />
      </div>
      {failed && <p className="error">Couldn&apos;t read this sale from preprod.</p>}
      {sale === undefined && !failed && <p className="empty">Loading…</p>}
      {sale === null && <p className="empty">No sale with this id. It may have been closed.</p>}
      {sale && <Details sale={sale} onSent={load} />}
    </WalletProvider>
  );
}
