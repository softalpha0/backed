"use client";

import type { TxWallet } from "@meshsdk/core";
import { createContext, useCallback, useContext, useEffect, useState } from "react";

export type Balance = { unit: string; quantity: string };

type Connected = {
  walletId: string;
  address: string;
  balances: Balance[];
};

type WalletState = {
  connected: Connected | null;
  connect: (walletId: string) => Promise<void>;
  disconnect: () => void;
  /**
   * Enable the connected wallet again and return its CIP-30 API, which builds
   * and signs one transaction. A stored API can go stale (Lace's does).
   */
  freshWallet: () => Promise<TxWallet>;
  error: string | null;
};

// The wallets we support. Others may work through CIP-30 but are untested.
const SUPPORTED = [
  { id: "lace", name: "Lace", url: "https://www.lace.io" },
  { id: "eternl", name: "Eternl", url: "https://eternl.io" },
];

const WalletContext = createContext<WalletState | null>(null);

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const [connected, setConnected] = useState<Connected | null>(null);
  const [error, setError] = useState<string | null>(null);

  const connect = useCallback(async (walletId: string) => {
    setError(null);
    try {
      // MeshJS touches browser globals, so it loads only on the client.
      const { BrowserWallet } = await import("@meshsdk/core");
      const wallet = await BrowserWallet.enable(walletId);
      if ((await wallet.getNetworkId()) !== 0) {
        setError("Switch your wallet to the preprod testnet and connect again.");
        return;
      }
      const [address, balances] = await Promise.all([
        wallet.getChangeAddress(),
        wallet.getBalance(),
      ]);
      setConnected({ walletId, address, balances });
    } catch (err) {
      setError(err instanceof Error ? err.message : "The wallet refused to connect.");
    }
  }, []);

  const disconnect = useCallback(() => setConnected(null), []);

  const walletId = connected?.walletId;
  const freshWallet = useCallback(async () => {
    if (!walletId) throw new Error("Connect a wallet first.");
    const { BrowserWallet } = await import("@meshsdk/core");
    const wallet = await BrowserWallet.enable(walletId);
    if ((await wallet.getNetworkId()) !== 0) {
      throw new Error("Switch your wallet to the preprod testnet.");
    }
    return wallet.walletInstance as unknown as TxWallet;
  }, [walletId]);

  return (
    <WalletContext.Provider value={{ connected, connect, disconnect, freshWallet, error }}>
      {children}
    </WalletContext.Provider>
  );
}

export function useWallet(): WalletState {
  const state = useContext(WalletContext);
  if (!state) throw new Error("useWallet must be used inside WalletProvider");
  return state;
}

export function WalletButton() {
  const { connected, connect, disconnect, error } = useWallet();
  const [installed, setInstalled] = useState<string[] | null>(null);

  useEffect(() => {
    import("@meshsdk/core").then(({ BrowserWallet }) =>
      setInstalled(BrowserWallet.getInstalledWallets().map((w) => w.id)),
    );
  }, []);

  if (connected) {
    return (
      <div className="wallet">
        <span className="address" title={connected.address}>
          {connected.address.slice(0, 12)}…{connected.address.slice(-6)}
        </span>
        <button type="button" className="button button-ghost button-small" onClick={disconnect}>
          Disconnect
        </button>
      </div>
    );
  }

  return (
    <div>
      <div className="wallet">
        {SUPPORTED.map((w) =>
          installed === null || installed.includes(w.id) ? (
            <button
              key={w.id}
              type="button"
              className="button button-small"
              disabled={installed === null}
              onClick={() => connect(w.id)}
            >
              Connect {w.name}
            </button>
          ) : (
            <a key={w.id} href={w.url} target="_blank" rel="noreferrer" className="button button-ghost button-small">
              Get {w.name}
            </a>
          ),
        )}
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/** A short display name for a unit: "ada", the token name if it is text, or a shortened id. */
export function describeUnit(unit: string): string {
  if (unit === "lovelace") return "ada";
  const policy = unit.slice(0, 56);
  const name = unit.slice(56);
  const text = name.match(/../g)?.map((b) => parseInt(b, 16)) ?? [];
  const printable = text.length > 0 && text.every((c) => c >= 0x20 && c < 0x7f);
  return printable ? String.fromCharCode(...text) : `${policy.slice(0, 8)}…${name.slice(0, 8)}`;
}

export function formatQuantity(b: Balance): string {
  if (b.unit !== "lovelace") return BigInt(b.quantity).toLocaleString("en-US");
  const lovelace = BigInt(b.quantity);
  return `${(lovelace / 1_000_000n).toLocaleString("en-US")}.${(lovelace % 1_000_000n).toString().padStart(6, "0")}`;
}
