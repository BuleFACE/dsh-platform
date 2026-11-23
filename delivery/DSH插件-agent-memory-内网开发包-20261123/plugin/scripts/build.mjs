/**
 * 构建：src/ → dist/（ESM 原样拷贝，无转译步骤）。
 * 配置与提示词为包内侧车，随 tgz 原样分发，不进 dist。
 */
import { rmSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
const srcDir = join(pkgDir, "src");
const distDir = join(pkgDir, "dist");

try {
  rmSync(distDir, { recursive: true, force: true });
} catch {
  /* 部分环境文件层限制删除时，保留旧目录并由下方拷贝覆盖同名文件 */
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
console.log(`[build] OK → ${relative(pkgDir, distDir)}`);
