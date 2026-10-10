// 构建：engine TS + 内置数据 JSON → dist/index.mjs；src/cli.mjs → dist/cli.mjs
// 运行：node build.mjs（npm publish 前经 prepublishOnly 自动执行）
import { build } from "esbuild";
import { copyFileSync, mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist");
mkdirSync(dist, { recursive: true });

await build({
  entryPoints: [join(here, "engine", "src", "index.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "node18",
  minify: true,
  outfile: join(dist, "index.mjs"),
  legalComments: "none",
  logLevel: "info",
});

copyFileSync(join(here, "src", "cli.mjs"), join(dist, "cli.mjs"));
chmodSync(join(dist, "cli.mjs"), 0o755);
console.log("built dist/index.mjs + dist/cli.mjs");
