import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { costTable } from "../src/costs.ts";
import { PLANS } from "../src/plans.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

function markdownAndHtmlFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...markdownAndHtmlFiles(full));
    else if (/\.(md|html)$/i.test(entry)) files.push(full);
  }
  return files;
}

const forbidden = [
  { label: "legacy brand", pattern: /flowaudit/i },
  { label: "removed status heading", pattern: /status and deliberate limits/i },
  { label: "removed claims heading", pattern: /deliberately not claimed/i },
  { label: "plan name", pattern: /\bStarter\b|\bGrowth\b/ },
  { label: "plan price", pattern: /\$(79|149|299)\b/ },
  { label: "plan price field", pattern: /priceCents/ },
  { label: "commercial model", pattern: /\bARPU\b|gross margin|revenue model|plan margins/i },
];

test("public documentation carries no legacy brand or pricing-tier copy", () => {
  const files = [join(root, "README.md"), join(root, "CONTEXT.md"), ...markdownAndHtmlFiles(join(root, "docs"))];
  const hits: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const rule of forbidden) {
      if (rule.pattern.test(text)) hits.push(`${relative(root, file)}: ${rule.label}`);
    }
  }
  assert.deepEqual(hits, []);
});

test("cost output and plan definitions expose no monetary plan pricing", () => {
  const output = costTable();
  assert.match(output, /\| 0% \| \$3\.58 \|/);
  assert.match(output, /\| 25% \| \$20\.55 \|/);
  assert.match(output, /\| 60% \| \$44\.32 \|/);
  assert.match(output, /\| 100% \| \$71\.48 \|/);
  assert.match(output, /Variable total/);
  assert.doesNotMatch(output, /\b(Starter|Growth|Scale)\b/);
  assert.doesNotMatch(output, /gross margin|break-even|revenue model/i);
  assert.deepEqual(Object.keys(PLANS).sort(), ["paid", "trial"]);
  assert.doesNotMatch(JSON.stringify(PLANS), /\b(Starter|Growth|Scale)\b/);
  const env = readFileSync(join(root, ".env.example"), "utf8");
  assert.doesNotMatch(env, /\b(Starter|Growth|Scale)\b/);
  assert.doesNotMatch(env, /STRIPE_PRICE_(STARTER|GROWTH|SCALE)/);
  for (const plan of Object.values(PLANS)) {
    assert.equal("priceCents" in plan, false, `${plan.id} still carries a price`);
  }
});
