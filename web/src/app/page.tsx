import Link from "next/link";

import { anyDeployed, readStats } from "@/lib/stats";

// Re-read the chain at most once a minute.
export const revalidate = 60;

const FLOW = [
  {
    name: "Sponsor",
    text: "Someone puts tokens up: a team, a DAO, a group of backers.",
  },
  {
    name: "Vault",
    text: "A Cardano script holds them. Nobody can move them outside its rules, including us.",
  },
  {
    name: "Proof",
    text: "Time passes, a goal is met, or a result is posted and survives a challenge window.",
  },
  {
    name: "Claim",
    text: "The people it was meant for take their share. Nothing else gets out.",
  },
];

const ICON_PROPS = {
  width: 32,
  height: 32,
  viewBox: "0 0 32 32",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

const PRODUCTS = [
  {
    tab: "launch",
    name: "Launch",
    kind: "Token sales",
    fact: "Soft and hard caps",
    text: "Sell a new token on terms fixed at the start. Buyers and the team both know exactly what happens to the money.",
    icon: (
      <svg {...ICON_PROPS}>
        <path d="M6 26 h20" />
        <path d="M16 21 V6" />
        <path d="M10 12 l6 -6 l6 6" />
      </svg>
    ),
  },
  {
    tab: "campaigns",
    name: "Campaigns",
    kind: "Rewards for liquidity",
    fact: "Paid only for liquidity held",
    text: "Pay people for holding over time, not for showing up the day before a snapshot. Anyone can re-run the numbers.",
    icon: (
      <svg {...ICON_PROPS}>
        <path d="M9 5 h14 M9 27 h14" />
        <path d="M10 5 c0 7 12 7 12 11 s-12 4 -12 11" />
        <path d="M22 5 c0 7 -12 7 -12 11 s12 4 12 11" />
      </svg>
    ),
  },
  {
    tab: "raise",
    name: "Raise",
    kind: "Crowdfunding",
    fact: "Guaranteed refunds",
    text: "Miss the goal and every backer can take their money back. Hit it and the funds vest to the creator over time.",
    icon: (
      <svg {...ICON_PROPS}>
        <circle cx="16" cy="16" r="11" />
        <circle cx="16" cy="16" r="6" />
        <circle cx="16" cy="16" r="1.5" fill="currentColor" />
      </svg>
    ),
  },
  {
    tab: "vest",
    name: "Vest",
    kind: "Token unlocks",
    fact: "Cliff and linear unlocks",
    text: "Lock tokens for one person and release them on a schedule. Nothing unlocks before the cliff.",
    icon: (
      <svg {...ICON_PROPS}>
        <path d="M5 26 h6 v-6 h6 v-6 h6 v-6 h4" />
        <path d="M5 26 V8" />
      </svg>
    ),
  },
];

const show = (n: number | null) => (n === null ? "—" : n.toLocaleString("en-US"));

async function StatsStrip() {
  const stats = await readStats();
  const strip = [
    { label: "Vaults", value: show(stats.vaults) },
    { label: "Sales", value: show(stats.sales) },
    { label: "Grants", value: show(stats.grants) },
    { label: "Tokens locked", value: show(stats.tokensLocked) },
  ];
  return (
    <section className="section">
      <div className="stats">
        {strip.map((s) => (
          <div key={s.label}>
            <div className="value">{s.value}</div>
            <div className="label">{s.label}</div>
          </div>
        ))}
      </div>
      <p className="stats-note">Read live from Cardano preprod.</p>
    </section>
  );
}

export default function Home() {
  return (
    <main>
      <section className="hero">
        <h1>Money that unlocks only when the result is real.</h1>
        <p className="lede">
          Launch tokens, reward liquidity that stays, and release funds only on proof. On Cardano.
        </p>
        <p className="promise">Non-custodial. Open source. Every rule enforced by Cardano scripts.</p>
        <div className="actions">
          <Link href="/app" className="button">
            Open the app
          </Link>
          <Link href="#how" className="button button-ghost">
            How it works
          </Link>
        </div>
      </section>

      <section className="section" id="how">
        <span className="label">How it works</span>
        <h2>Four steps, and only one way out.</h2>
        <ol className="flow">
          {FLOW.map((step, i) => (
            <li key={step.name}>
              <span className="label step">0{i + 1}</span>
              <h3>{step.name}</h3>
              <p>{step.text}</p>
            </li>
          ))}
        </ol>
      </section>

      {anyDeployed && <StatsStrip />}

      <section className="section" id="products">
        <span className="label">Products</span>
        <h2>One rule underneath all four.</h2>
        <div className="cards">
          {PRODUCTS.map((p) => (
            <Link key={p.tab} href={`/app?tab=${p.tab}`} className="card">
              <div className="card-top">
                <span className="card-icon">{p.icon}</span>
                <span className="fact">{p.fact}</span>
              </div>
              <span className="label">{p.kind}</span>
              <h3>{p.name}</h3>
              <p>{p.text}</p>
              <span className="more">Open {p.name} →</span>
            </Link>
          ))}
        </div>
      </section>
    </main>
  );
}
