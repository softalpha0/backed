"use client";

import { describeUnit, formatQuantity, useWallet } from "@/components/wallet";

type TabProps = { deployed: boolean };

const NOT_DEPLOYED = "This contract isn't on preprod yet. You can fill in the form, but nothing can be sent.";

function TokenSelect({ name, label }: { name: string; label: string }) {
  const { connected } = useWallet();
  const tokens = connected?.balances.filter((b) => b.unit !== "lovelace") ?? [];
  return (
    <label>
      {label}
      <select name={name} disabled={tokens.length === 0} defaultValue="">
        <option value="" disabled>
          {connected ? (tokens.length ? "Choose a token" : "No tokens in this wallet") : "Connect a wallet first"}
        </option>
        {tokens.map((t) => (
          <option key={t.unit} value={t.unit}>
            {describeUnit(t.unit)} ({formatQuantity(t)})
          </option>
        ))}
      </select>
    </label>
  );
}

function Submit({ deployed, children }: { deployed: boolean; children: string }) {
  const { connected } = useWallet();
  return (
    <>
      {!deployed && <p className="notice">{NOT_DEPLOYED}</p>}
      <div className="wide">
        <button type="submit" className="button" disabled={!deployed || !connected}>
          {children}
        </button>
      </div>
    </>
  );
}

function Panel({ title, text, children }: { title: string; text: string; children: React.ReactNode }) {
  return (
    <section className="panel">
      <h2>{title}</h2>
      <p>{text}</p>
      {children}
    </section>
  );
}

function Balances() {
  const { connected } = useWallet();
  return (
    <Panel title="Your wallet" text="What the connected wallet holds on preprod.">
      {connected ? (
        <ul className="balances">
          {connected.balances.map((b) => (
            <li key={b.unit}>
              <span title={b.unit}>{describeUnit(b.unit)}</span>
              <span>{formatQuantity(b)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty">Connect Lace or Eternl to see your tokens.</p>
      )}
    </Panel>
  );
}

function Listing({ title }: { title: string }) {
  return (
    <Panel title={title} text="Live from preprod once the contract is deployed.">
      <p className="empty">Nothing to show yet.</p>
    </Panel>
  );
}

// Forms don't submit yet: the transactions are wired in once the contracts are deployed.
const hold = (e: React.FormEvent) => e.preventDefault();

export function LaunchTab({ deployed }: TabProps) {
  return (
    <div className="panel-grid">
      <div>
        <Panel title="Start a sale" text="Offer a token at a fixed price for a set window.">
          <form onSubmit={hold}>
            <TokenSelect name="token" label="Token for sale" />
            <label>
              Amount for sale
              <input name="amount" type="number" min="1" step="1" />
            </label>
            <label>
              Payment token
              <input name="payment" placeholder="Policy id and name, in hex" />
            </label>
            <label>
              Price per token
              <input name="price" type="number" min="0" step="any" />
            </label>
            <label>
              Opens
              <input name="start" type="datetime-local" />
            </label>
            <label>
              Closes
              <input name="end" type="datetime-local" />
            </label>
            <Submit deployed={deployed}>Start sale</Submit>
          </form>
        </Panel>
        <Listing title="Sales" />
      </div>
      <Balances />
    </div>
  );
}

export function CampaignsTab({ deployed }: TabProps) {
  return (
    <div className="panel-grid">
      <div>
        <Panel
          title="Fund a campaign"
          text="Reward people for holding a token over time. Each epoch pays out its budget by time-weighted holdings."
        >
          <form onSubmit={hold}>
            <TokenSelect name="reward" label="Reward token" />
            <label>
              Budget per epoch
              <input name="budget" type="number" min="1" step="1" />
            </label>
            <label className="wide">
              Token people must hold
              <input name="qualifying" placeholder="Policy id and name, in hex" />
            </label>
            <label>
              Starts
              <input name="start" type="datetime-local" />
            </label>
            <label>
              Ends
              <input name="end" type="datetime-local" />
            </label>
            <label>
              Epoch length (hours)
              <input name="epoch" type="number" min="1" step="1" />
            </label>
            <label>
              Operator address
              <input name="operator" placeholder="addr_test1…" />
              <span className="hint">Posts the reward roots.</span>
            </label>
            <Submit deployed={deployed}>Fund campaign</Submit>
          </form>
        </Panel>
        <Listing title="Campaigns" />
      </div>
      <Balances />
    </div>
  );
}

export function RaiseTab({ deployed }: TabProps) {
  return (
    <div className="panel-grid">
      <div>
        <Panel
          title="Open a raise"
          text="Set a goal and a deadline. If you miss it, backers refund. If you hit it, the funds vest to you."
        >
          <form onSubmit={hold}>
            <label className="wide">
              Token you are raising
              <input name="asset" placeholder="Policy id and name, in hex" />
            </label>
            <label>
              Goal
              <input name="goal" type="number" min="1" step="1" />
            </label>
            <label>
              Deadline
              <input name="deadline" type="datetime-local" />
            </label>
            <label>
              Cliff after success (days)
              <input name="cliff" type="number" min="0" step="1" />
            </label>
            <label>
              Vesting length (days)
              <input name="duration" type="number" min="1" step="1" />
            </label>
            <Submit deployed={deployed}>Open raise</Submit>
          </form>
        </Panel>
        <Listing title="Raises" />
      </div>
      <Balances />
    </div>
  );
}

export function VestTab({ deployed }: TabProps) {
  return (
    <div className="panel-grid">
      <div>
        <Panel title="Create a grant" text="Lock tokens for one person. They unlock in a straight line from start to end.">
          <form onSubmit={hold}>
            <TokenSelect name="token" label="Token" />
            <label>
              Amount
              <input name="amount" type="number" min="1" step="1" />
            </label>
            <label className="wide">
              Beneficiary address
              <input name="beneficiary" placeholder="addr_test1…" />
            </label>
            <label>
              Start
              <input name="start" type="datetime-local" />
            </label>
            <label>
              End
              <input name="end" type="datetime-local" />
            </label>
            <label>
              Cliff
              <input name="cliff" type="datetime-local" />
              <span className="hint">Optional. Nothing unlocks before it.</span>
            </label>
            <label className="check">
              <input name="cancellable" type="checkbox" />
              You can cancel it later
            </label>
            <Submit deployed={deployed}>Create grant</Submit>
          </form>
        </Panel>
        <Listing title="Your grants" />
      </div>
      <Balances />
    </div>
  );
}
