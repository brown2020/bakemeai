#!/usr/bin/env node
/* global process, console, URL */
// Counts distinct passed checks from Playwright's JSON report and writes
// signed_in / signed_out / result to GITHUB_OUTPUT. Fails closed: a missing
// report, any failed, flaky or skipped test, or zero checks of either kind.
import { readFileSync, appendFileSync, existsSync } from "node:fs";

const file = new URL("./results.json", import.meta.url);
const rows = [];
let failed = false;

function walk(suite) {
  for (const spec of suite.specs || [])
    for (const t of spec.tests || []) {
      const kind = spec.title.match(/^\[(signed-in|signed-out)\]/)?.[1] || "unlabeled";
      rows.push({ kind, title: spec.title, ok: t.status === "expected", status: t.status });
    }
  for (const s of suite.suites || []) walk(s);
}

if (existsSync(file)) {
  const report = JSON.parse(readFileSync(file, "utf8"));
  for (const s of report.suites || []) walk(s);
  if ((report.errors || []).length) failed = true;
} else {
  failed = true;
}

const count = (kind) => rows.filter((r) => r.kind === kind && r.ok).length;
const signedIn = count("signed-in");
const signedOut = count("signed-out");
if (!rows.length || rows.some((r) => !r.ok || r.kind === "unlabeled") || signedIn === 0 || signedOut === 0) failed = true;

const summary = [
  "## Preview signed-in UI",
  `Signed-in checks passed: ${signedIn}`,
  `Signed-out checks passed: ${signedOut}`,
  "",
  ...(rows.length ? rows.map((r) => `- ${r.ok ? "PASS" : "FAIL"} ${r.title}${r.ok ? "" : ` (${r.status})`}`) : ["- FAIL no Playwright results"]),
].join("\n");
process.stdout.write(`${summary}\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
if (process.env.GITHUB_OUTPUT)
  appendFileSync(process.env.GITHUB_OUTPUT, `signed_in=${signedIn}\nsigned_out=${signedOut}\nresult=${failed ? "failure" : "success"}\n`);
if (failed) console.error("Preview gate failed");
process.exit(failed ? 1 : 0);
