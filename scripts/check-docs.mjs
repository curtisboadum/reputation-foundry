#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const SKIP = new Set(["node_modules", ".git", "data", "coverage", "review"]);
const MARKDOWN = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const HTML = /(?:href|src)="([^"]+)"/g;
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

function walk(dir) {
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) entries.push(...walk(path));
    else if (stat.isFile()) entries.push(path);
  }
  return entries;
}

const files = walk(ROOT).filter((file) => [".md", ".html"].includes(extname(file).toLowerCase()));
const broken = [];
let checked = 0;

for (const file of files) {
  const source = readFileSync(file, "utf8");
  const pattern = extname(file).toLowerCase() === ".html" ? HTML : MARKDOWN;
  for (const match of source.matchAll(pattern)) {
    const raw = match[1];
    if (!raw || EXTERNAL.test(raw)) continue;

    let target;
    try {
      target = decodeURIComponent(raw.split("#")[0].split("?")[0]);
    } catch {
      broken.push(`${file.slice(ROOT.length + 1)} -> ${raw} (invalid encoding)`);
      continue;
    }
    if (!target) continue;

    checked += 1;
    const absolute = resolve(dirname(file), target);
    if (!existsSync(absolute)) {
      broken.push(`${file.slice(ROOT.length + 1)} -> ${raw}`);
    }
  }
}

if (broken.length > 0) {
  console.error(`docs:check — ${broken.length} broken local link(s):`);
  for (const item of broken) console.error(`  ${item}`);
  process.exit(1);
}

console.log(`docs:check — ${files.length} files, ${checked} local links, 0 broken.`);
