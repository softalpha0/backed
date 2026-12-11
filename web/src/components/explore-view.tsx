"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { Progress } from "@/components/progress";
import { describeUnit } from "@/components/wallet";
import { GROUPS, type Item, timeLeft } from "@/lib/explore";

function Card({ item }: { item: Item }) {
  const body = (
    <>
      <div className="card-top">
        <span className="label">{item.kind}</span>
        <span className="fact">{item.status}</span>
      </div>
      <h3>{describeUnit(item.unit)}</h3>
      <dl className="amounts">
        {item.amounts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value.toLocaleString("en-US")}</dd>
          </div>
        ))}
      </dl>
      {item.progress && <Progress {...item.progress} />}
      <span className="hint">{timeLeft(item.status, item.until, Date.now())}</span>
    </>
  );
  return item.href ? (
    <Link href={item.href} className="card explore-card">
      {body}
    </Link>
  ) : (
    <div className="card explore-card">{body}</div>
  );
}

function Group({ title, read }: (typeof GROUPS)[number]) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const load = () =>
      read(Date.now())
        .then((found) => {
          setItems(found);
          setFailed(false);
        })
        .catch(() => setFailed(true));
    void load();
    const timer = setInterval(load, 60_000);
    return () => clearInterval(timer);
  }, [read]);

  return (
    <section className="explore-group">
      <h2>{title}</h2>
      {failed && <p className="error">Couldn&apos;t read these from preprod.</p>}
      {items === null && !failed && <p className="empty">Loading…</p>}
      {items?.length === 0 && <p className="empty">Nothing here yet.</p>}
      <div className="cards">
        {items?.map((item) => <Card key={item.id} item={item} />)}
      </div>
    </section>
  );
}

export function ExploreView() {
  return (
    <>
      <div className="app-top">
        <div>
          <span className="label">Preprod testnet</span>
          <h1>Explore</h1>
        </div>
      </div>
      {GROUPS.map((g) => (
        <Group key={g.title} {...g} />
      ))}
    </>
  );
}
