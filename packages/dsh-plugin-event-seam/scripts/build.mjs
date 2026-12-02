/** Build src/ into dist/ by copying ESM JavaScript without transpilation. */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
const srcDir = join(pkgDir, "src");
const distDir = join(pkgDir, "dist");

try {
  rmSync(distDir, { recursive: true, force: true });
} catch {
  // Keep an undeletable dist directory and overwrite matching files below.
}
mkdirSync(distDir, { recursive: true });

function copyTree(from, to) {
  for (const entry of readdirSync(from)) {
    const fromPath = join(from, entry);
    const toPath = join(to, entry);
    if (statSync(fromPath).isDirectory()) {
      mkdirSync(toPath, { recursive: true });
      copyTree(fromPath, toPath);
    } else if (entry.endsWith(".js")) {
      writeFileSync(toPath, readFileSync(fromPath));
    }
  }
}

copyTree(srcDir, distDir);

const entry = join(distDir, "index.js");
if (!existsSync(entry)) {
  console.error(`[build] missing entry: ${entry}`);
  process.exit(1);
}
console.log(`[build] OK -> ${relative(pkgDir, distDir)}`);
