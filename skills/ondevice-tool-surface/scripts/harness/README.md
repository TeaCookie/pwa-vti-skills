# Bundled starter harness (copy, then adapt)

Provenance: copied from `TeaCookie/pwa-vti-bmock` branch `needle3-finetune-exp1`
(commit `cef8672`), which is the run these skills were written from. Same author,
MIT (see the repo `LICENSE`). Model binaries are not included; the `*.json`
tool/case/manifest files are the bmock indicator-lights **example fixtures** —
they exist so the bundled tests run as-is. Replace them with your app's.

## Layout (mirrors the source repo on purpose)

```
needle/    validate.js guard.js needle.worker.js needle-client.js test.html
           tools.*.json cases.*.json assets*.json     <- EXAMPLE fixtures
           test/*.test.mjs                              <- tests for the above
finetune/  lib.mjs build_data.mjs seed.mjs check_len.py make_manifest.mjs
           tools.train.json                             <- generated from the example tools.v5.json
```

Keep this `needle/` + `finetune/` sibling layout: `finetune/lib.mjs` loads
`../needle/validate.js` and `../needle/guard.js`, `build_data.mjs` loads eval
cases from `../needle/`, and the tests assume these relative paths.

## What is generic vs app-specific

Generic, usually copy unchanged:

- `needle/validate.js` — output parsing, local-only marker checks, scoring.
- `needle/needle.worker.js` — load/verify/cache the runtime+model, `forEngine`
  stripping, serialized `cactus_complete`. Never free the model buffer.
- `needle/needle-client.js` — promise API (`init()` / `complete(text)`).
- `needle/test.html` — raw-output scoring page (`?tools=&cases=&manifest=`).
- `finetune/build_data.mjs` pipeline shape, `check_len.py`, `make_manifest.mjs`.

App-specific, must adapt (search for these):

- `finetune/seed.mjs` — **example templates only** (indicator-lights vocabulary:
  lights, log columns, HH:MM times). Rewrite the frames, `STATE` table, and
  off-topic lists for your app; keep the seeded-RNG determinism.
- `finetune/lib.mjs` — `problemWith()` encodes bmock rules (per-column state
  fields for `set_log_entry`, `delete_log_entry` needs a time, times must occur
  in the query). Keep the structure; replace the rules with your schema's.
  `loadEvalPrompts()` hardcodes the eval file names — add every eval file
  (especially a sealed hold-out) before generating training data.
- `needle/guard.js` — `DOMAIN_WORDS` and `COLUMN_FIELDS` are bmock's. Replace
  with your app's nouns; keep it a measured, separate layer, never part of the
  raw score.
- `finetune/tools.train.json` — regenerate: `node finetune/build_data.mjs tools`
  after changing `needle/tools.v5.json` (rename to your tool file everywhere).

## Run the bundled tests

From this `harness/` directory (Node 22; pass files, not the directory):

```
node --test needle/test/validate.test.mjs needle/test/guard.test.mjs needle/test/worker.mock.test.mjs needle/test/finetune.test.mjs
```

These prove parsing, guarding, the worker call sequence against a fake
runtime, tool-parity (`tools.train.json` == worker's `forEngine` output), seed
determinism, and the manifest content-hash — not real-model accuracy. That
needs the browser test page and a real `.cact`.
