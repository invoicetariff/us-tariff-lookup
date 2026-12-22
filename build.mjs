// Build: engine TS -> dist/index.mjs; full MFN + China 301 -> dist/full-data.json; src/{cli,mcp,runtime}.mjs -> dist/
import { build } from "esbuild";
import { copyFileSync, mkdirSync, chmodSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist");
// engine 目录解析：公开仓布局（engine/ 在包目录内）优先，主仓布局（../../engine）兜底
const engineRoot = existsSync(join(here, "engine", "src", "index.ts")) ? here : join(here, "..", "..");
mkdirSync(dist, { recursive: true });

await build({
  entryPoints: [join(engineRoot, "engine", "src", "index.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "node18",
  minify: true,
  outfile: join(dist, "index.mjs"),
  legalComments: "none",
  logLevel: "info",
});

// Pack full USITC MFN (non-seed ch 01-97 codes) + full 10,942-code China 301 table
const seed = JSON.parse(readFileSync(join(engineRoot, "engine", "data", "ruleset-seed.json"), "utf8"));
const seedSet = new Set(seed.mfn.map((m) => m.hts8));
const mfnFull = JSON.parse(readFileSync(join(engineRoot, "engine", "data", "mfn-full.json"), "utf8"));
const mfnExtra = mfnFull
  .filter((r) => r.hts8 && r.general && !r.hts8.startsWith("98") && !r.hts8.startsWith("99") && !seedSet.has(r.hts8))
  .map((r) => [r.hts8, r.description, r.general]);

const china301Full = JSON.parse(readFileSync(join(engineRoot, "engine", "data", "china301-full.json"), "utf8"));
writeFileSync(
  join(dist, "full-data.json"),
  JSON.stringify({ mfnExtra, china301Full }),
  "utf8",
);

for (const f of ["runtime.mjs", "mcp.mjs", "cli.mjs"]) {
  copyFileSync(join(here, "src", f), join(dist, f));
}
chmodSync(join(dist, "cli.mjs"), 0o755);
chmodSync(join(dist, "mcp.mjs"), 0o755);
console.log(`built dist/index.mjs + full-data.json (${seed.mfn.length}+${mfnExtra.length} MFN, ${Object.keys(china301Full.codes).length} China301) + cli/mcp`);
