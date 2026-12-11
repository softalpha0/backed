"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { PREPROD } from "@/lib/deployments";
import { LaunchTab } from "@/components/launch";
import { CampaignsTab, RaiseTab, VestTab } from "@/components/tabs";
import { WalletButton, WalletProvider } from "@/components/wallet";

const TABS = [
  { id: "launch", name: "Launch", body: LaunchTab, deployed: PREPROD.sales !== null },
  { id: "campaigns", name: "Campaigns", body: CampaignsTab, deployed: PREPROD.vaults !== null },
  { id: "raise", name: "Raise", body: RaiseTab, deployed: PREPROD.raises !== null },
  { id: "vest", name: "Vest", body: VestTab, deployed: PREPROD.grants !== null },
] as const;

export function AppView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const active = TABS.find((t) => t.id === params.get("tab")) ?? TABS[0];
  const Body = active.body;

  return (
    <WalletProvider>
      <div className="app-top">
        <div>
          <span className="label">Preprod testnet</span>
          <h1>{active.name}</h1>
        </div>
        <WalletButton />
      </div>
      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={t.id === active.id}
            onClick={() => router.replace(`${pathname}?tab=${t.id}`, { scroll: false })}
          >
            {t.name}
          </button>
        ))}
      </div>
      <Body deployed={active.deployed} />
    </WalletProvider>
  );
}
