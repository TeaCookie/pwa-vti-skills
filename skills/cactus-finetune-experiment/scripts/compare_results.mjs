#!/usr/bin/env node
// Compare saved test-page result JSONs (needle/test.html "Save results").
//
//   node compare_results.mjs BASE.json CANDIDATE.json [MORE.json ...]
//
// The FIRST file is the baseline; every other file is compared against it.
// Scores are recomputed from the per-case rows (the saved summary is not
// trusted). Prints a markdown table, per-group strict scores, strict-score
// flips versus the baseline, and every failure in the LAST file with
// expected vs got. Exits 2 when files cannot be compared (different
// tools/cases files, or unparseable input).
import { readFileSync } from 'node:fs';

const files = process.argv.slice(2);
if (files.length < 2) {
  console.error('usage: node compare_results.mjs BASE.json CANDIDATE.json [MORE.json ...]');
  process.exit(2);
}

function load(file) {
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { console.error(file + ': ' + e.message); process.exit(2); }
  if (!data || !Array.isArray(data.results)) {
    console.error(file + ': not a test-page result JSON (no results array)');
    process.exit(2);
  }
  return data;
}

const runs = files.map((f) => ({ file: f, data: load(f) }));

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function p90(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(0.9 * s.length))];
}

function summarize(run) {
  const rows = run.data.results;
  const lat = rows.map((r) => r.latencyMs).filter((v) => typeof v === 'number');
  const groups = {};
  for (const r of rows) {
    const g = (groups[r.group] = groups[r.group] || { strict: 0, total: 0 });
    g.total++;
    if (r.strict) g.strict++;
  }
  return {
    total: rows.length,
    strict: rows.filter((r) => r.strict).length,
    lenient: rows.filter((r) => r.lenient).length,
    names: rows.filter((r) => r.names).length,
    wrongOffTopic: rows.filter((r) => Array.isArray(r.expected) && r.expected.length === 0 && Array.isArray(r.calls) && r.calls.length > 0).length,
    offTopicTotal: rows.filter((r) => Array.isArray(r.expected) && r.expected.length === 0).length,
    errors: rows.filter((r) => r.error).length,
    medianMs: median(lat),
    p90Ms: p90(lat),
    sizeMB: run.data.meta && run.data.meta.model && typeof run.data.meta.model.size === 'number'
      ? run.data.meta.model.size / 1048576 : null,
    groups,
  };
}

const sums = runs.map(summarize);
const baseMeta = runs[0].data.meta || {};
const incompat = runs.slice(1).filter((r) =>
  (r.data.meta || {}).toolsFile !== baseMeta.toolsFile ||
  (r.data.meta || {}).casesFile !== baseMeta.casesFile);
if (incompat.length) {
  for (const r of incompat) {
    console.error('INCOMPARABLE: ' + r.file + ' has tools=' + (r.data.meta || {}).toolsFile +
      ' cases=' + (r.data.meta || {}).casesFile + '; baseline has tools=' + baseMeta.toolsFile +
      ' cases=' + baseMeta.casesFile);
  }
  process.exit(2);
}

const nameOf = (run) => (run.data.meta && run.data.meta.model && run.data.meta.model.file) || run.file;
console.log('| Run | Strict | Lenient | Names | Wrong off-topic | Errors | Median ms | p90 ms | Size MB |');
console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
runs.forEach((run, i) => {
  const s = sums[i];
  const mb = s.sizeMB == null ? '-' : s.sizeMB.toFixed(1);
  console.log('| ' + nameOf(run) + ' | ' + s.strict + '/' + s.total + ' | ' + s.lenient + ' | ' + s.names +
    ' | ' + s.wrongOffTopic + '/' + s.offTopicTotal + ' | ' + s.errors + ' | ' +
    (s.medianMs ?? '-') + ' | ' + (s.p90Ms ?? '-') + ' | ' + mb + ' |');
});

console.log('\nPer-group strict (baseline -> last):');
const last = sums[sums.length - 1];
for (const g of Object.keys(last.groups).sort()) {
  const b = sums[0].groups[g];
  console.log('- ' + g + ': ' + (b ? b.strict + '/' + b.total : '(-/' + last.groups[g].total + ')') +
    ' -> ' + last.groups[g].strict + '/' + last.groups[g].total);
}

const keyOf = (r) => (r.group || '') + '\n' + r.text;
const baseByKey = new Map(runs[0].data.results.map((r) => [keyOf(r), r]));
const lastRows = runs[runs.length - 1].data.results;
let improved = 0, regressed = 0;
for (const r of lastRows) {
  const b = baseByKey.get(keyOf(r));
  if (!b) continue;
  if (!b.strict && r.strict) improved++;
  if (b.strict && !r.strict) regressed++;
}
console.log('\nStrict flips vs baseline: +' + improved + ' improved, -' + regressed + ' regressed.');

console.log('\nFailures in ' + nameOf(runs[runs.length - 1]) + ':');
const failures = lastRows.filter((r) => !r.strict);
if (!failures.length) console.log('- none');
for (const r of failures) {
  console.log('- [' + (r.group || '?') + '] ' + JSON.stringify(r.text) +
    ' expected ' + JSON.stringify(r.expected) +
    ' got ' + JSON.stringify(r.calls) +
    (r.error ? ' error ' + JSON.stringify(r.error) : '') +
    (r.raw ? ' raw ' + JSON.stringify(String(r.raw).slice(0, 200)) : ''));
}
