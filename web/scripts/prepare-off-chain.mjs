// The site builds its transactions with ../off-chain/src. It keeps its own
// copy of the validators it needs (blueprint.json, committed), so it can be
// built where Aiken isn't installed. When the on-chain blueprint exists, the
// copy is refreshed from it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const web = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(web, "..", "blueprint", "plutus.json");
const NEEDED = ["registry.", "vesting.", "crowdfund.", "sale."];

if (existsSync(source)) {
  const { preamble, validators } = JSON.parse(readFileSync(source, "utf-8"));
  const subset = {
    preamble,
    validators: validators.filter((v) => NEEDED.some((prefix) => v.title.startsWith(prefix))),
  };
  writeFileSync(resolve(web, "blueprint.json"), `${JSON.stringify(subset)}\n`);
}

// Off-chain modules import this generated file; the site passes its blueprint
// explicitly, so an empty placeholder is enough.
const generated = resolve(web, "..", "off-chain", "src", "blueprint.generated.ts");
if (!existsSync(generated)) {
  writeFileSync(
    generated,
    'import type { Blueprint } from "./contract.js";\n\nexport const bundledBlueprint: Blueprint | null = null;\n',
  );
}
