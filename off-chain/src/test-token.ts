import {
  type BuiltTx,
  deserializeAddress,
  mint,
  type NativeScript,
  type NetworkInput,
  resolveNativeScriptHash,
  resolveSlotNo,
  stringToHex,
  TxBuilder,
  type TxWallet,
  validity,
} from "@meshsdk/core";

import type { GiftCardProvider } from "./contract.js";

/** How long after the mint the policy stays open. */
const MINT_WINDOW_MS = 15 * 60_000;

/**
 * Mint a preprod test token to the wallet, under a native policy that needs the
 * wallet's signature and closes minutes later, so the supply is then fixed.
 */
export async function mintTestToken(input: {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  name: string;
  amount: bigint;
  now: number;
}): Promise<{ built: BuiltTx; unit: string }> {
  if (input.amount <= 0n) throw new Error("amount must be positive");
  if (input.name.length === 0 || Buffer.byteLength(input.name) > 32) {
    throw new Error("name must be 1 to 32 bytes");
  }
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { changeAddress } = await builder.readPayer(input.wallet);
  const closes = resolveSlotNo("preprod", input.now + MINT_WINDOW_MS);
  const script: NativeScript = {
    type: "all",
    scripts: [
      { type: "sig", keyHash: deserializeAddress(changeAddress).pubKeyHash },
      { type: "before", slot: closes },
    ],
  };
  const assetName = stringToHex(input.name);
  const built = await builder.build(
    [
      mint.native({ script, assets: { [assetName]: input.amount } }),
      validity({ invalidHereafter: Number(closes) }),
    ],
    { payer: input.wallet },
  );
  return { built, unit: resolveNativeScriptHash(script) + assetName };
}
