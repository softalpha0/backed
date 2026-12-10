import { deserializeDatum, serializeAddressObj } from "@meshsdk/core";

import type { Credential } from "@contracts-library/meshjs";

// Readers for inline datums decoded to Plutus JSON, shared by the datum
// decoders of each validator. Each reader names the datum in its errors.

export type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

/** Every JS object has a `constructor` property, so check its type. */
export const constr = (v: PlutusJson | undefined): number | null => {
  const c = v?.constructor;
  return typeof c === "number" || typeof c === "bigint" ? Number(c) : null;
};

/**
 * Decode `datumCbor` as constructor 0 with `arity` fields, and return readers
 * for those fields that name `what` in their errors.
 */
export function readDatum(datumCbor: string, what: string, arity: number, networkId: number) {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  if (constr(json) !== 0 || json.fields?.length !== arity) throw new Error(`Not a ${what}`);

  const field = (v: PlutusJson | undefined, name: string): PlutusJson => {
    if (v === undefined) throw new Error(`${what} is missing ${name}`);
    return v;
  };
  const bytes = (v: PlutusJson | undefined, name: string): string => {
    const b = field(v, name).bytes;
    if (b === undefined) throw new Error(`${what} field ${name} is not bytes`);
    return b;
  };
  const int = (v: PlutusJson | undefined, name: string): bigint => {
    const i = field(v, name).int;
    if (i === undefined) throw new Error(`${what} field ${name} is not an integer`);
    return BigInt(i);
  };
  const address = (v: PlutusJson | undefined, name: string): string =>
    serializeAddressObj(field(v, name) as never, networkId);
  const credential = (v: PlutusJson | undefined, name: string): Credential => {
    const hash = bytes(field(v, name).fields?.[0], name);
    switch (constr(v)) {
      case 0:
        return { kind: "key", hash };
      case 1:
        return { kind: "script", hash };
      default:
        throw new Error(`${what} field ${name} is not a credential`);
    }
  };
  /** The payload of `Some(x)`, or null for `None`. */
  const option = (v: PlutusJson | undefined, name: string): PlutusJson | null => {
    switch (constr(field(v, name))) {
      case 0:
        return field(v!.fields?.[0], name);
      case 1:
        return null;
      default:
        throw new Error(`${what} field ${name} is not an option`);
    }
  };
  return { fields: json.fields, field, bytes, int, address, credential, option };
}
