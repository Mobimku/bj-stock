import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const migrations = [
  {
    file: "202607100009_sales_warranty.sql",
    lines: 287,
    sha256: "dc7603e331d2d8044ae5b28cb761e0af9e314eb6baadb4f6290ddf50b576315d",
  },
  {
    file: "202607110001_service_module.sql",
    lines: 590,
    sha256: "f6194c32aafbd8a929ac04d36e3b852cbf148d1abc871d83fdd31125e08de4e9",
  },
  {
    file: "202607110004_dynamic_sales_warranty.sql",
    lines: 136,
    sha256: "90b9b8a77f99ba2890a94a7f46fbd2044454fdad3968a137724861b5702e1a70",
  },
  {
    file: "202607110005_finance_module.sql",
    lines: 1179,
    sha256: "0c6d5803dbc1db3178ad092fe5a7d93701e91058e8b801cba2e0dd88b0a9f6d0",
  },
];
const paginationFooter = /^\(Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.\)$/;
const failures = [];

for (const expected of migrations) {
  const source = await readFile(
    new URL(`../migrations/${expected.file}`, import.meta.url),
    "utf8",
  );
  const canonical = source
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n*$/, "\n");
  const lines = canonical.split("\n");
  const footerIndex = lines.findIndex((line) => paginationFooter.test(line));
  const lineCount = lines.length - 1;
  const sha256 = createHash("sha256").update(canonical, "utf8").digest("hex");

  if (footerIndex !== -1) {
    failures.push(
      `${expected.file}: literal pagination footer at line ${footerIndex + 1}: ${lines[footerIndex]}`,
    );
  }
  if (lineCount !== expected.lines) {
    failures.push(`${expected.file}: expected ${expected.lines} lines, received ${lineCount}`);
  }
  if (sha256 !== expected.sha256) {
    failures.push(`${expected.file}: expected SHA-256 ${expected.sha256}, received ${sha256}`);
  }
}

assert.equal(
  failures.length,
  0,
  `Historical migration integrity failures:\n- ${failures.join("\n- ")}`,
);

console.log("Historical migration integrity verified");
