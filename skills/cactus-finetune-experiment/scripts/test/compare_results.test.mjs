import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../compare_results.mjs', import.meta.url));

function resultFile(dir, name, { model, size, rows }) {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify({
    meta: {
      savedAt: '2026-11-24T00:00:00Z', toolsFile: 'tools.v5.json', casesFile: 'cases.v5.json',
      manifestFile: 'assets.' + name + '.json',
      model: { file: model, url: model + '?v=x', sha256: '0'.repeat(64), size },
      maxTokens: 384, resetBeforeEach: true, mode: 'raw: no guard, no confidence threshold',
    },
    summary: { total: rows.length, strict: 999, lenient: 999, names: 999 }, // deliberately wrong: script must recompute
    results: rows,
  }));
  return file;
}

const row = (group, text, expected, calls, latencyMs, extra = {}) => ({
  group, text, expected, calls, error: null, confidence: null, latencyMs,
  noAction: false, suppressed: [], validation: null, raw: '',
  strict: JSON.stringify(expected) === JSON.stringify(calls),
  lenient: JSON.stringify(expected) === JSON.stringify(calls),
  names: JSON.stringify(expected.map((e) => e.name)) === JSON.stringify((calls || []).map((e) => e.name)),
  ...extra,
});

test('compares baseline vs candidate and recomputes scores from rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'compare-'));
  const base = resultFile(dir, 'base.json', {
    model: 'needle3.cact', size: 35335380,
    rows: [
      row('toggle-on', 'turn on red', [{ name: 'toggle_light', arguments: { light: 'red', state: true } }], [{ name: 'toggle_light', arguments: { light: 'red', state: true } }], 800),
      row('none', 'hello', [], [{ name: 'get_clock_time', arguments: {} }], 900),
    ],
  });
  const cand = resultFile(dir, 'cand.json', {
    model: 'exp.cact', size: 63437076,
    rows: [
      row('toggle-on', 'turn on red', [{ name: 'toggle_light', arguments: { light: 'red', state: true } }], [{ name: 'toggle_light', arguments: { light: 'red', state: true } }], 700),
      row('none', 'hello', [], [], 750),
      row('time', 'what time is it', [{ name: 'get_clock_time', arguments: {} }], [], 1200),
    ],
  });
  const out = execFileSync(process.execPath, [script, base, cand], { encoding: 'utf8' });
  assert.match(out, /needle3\.cact \| 1\/2 \|/);
  assert.match(out, /exp\.cact \| 2\/3 \|/);
  assert.match(out, /1\/1/, 'wrong off-topic recomputed');
  assert.match(out, /60\.5/, 'size MB from meta.model.size');
  assert.match(out, /\+1 improved, -0 regressed/);
  assert.match(out, /what time is it/);
  assert.match(out, /\| 750 \|/, 'median latency recomputed from rows (700, 750, 1200)');
  assert.doesNotMatch(out, /999/, 'saved summary is not trusted');
});

test('refuses incomparable case files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'compare-'));
  const a = resultFile(dir, 'a.json', { model: 'a.cact', size: 10, rows: [row('g', 't', [], [], 100)] });
  const b = resultFile(dir, 'b.json', { model: 'b.cact', size: 10, rows: [row('g', 't', [], [], 100)] });
  const data = JSON.parse(readFileSync(b, 'utf8'));
  data.meta.casesFile = 'other.json';
  writeFileSync(b, JSON.stringify(data));
  assert.throws(
    () => execFileSync(process.execPath, [script, a, b], { encoding: 'utf8', stdio: 'pipe' }),
    (e) => String(e.stderr).includes('INCOMPARABLE'),
  );
});
