# Bundled wiring reference (copy, then adapt)

Provenance: copied from `TeaCookie/pwa-vti-bmock` `main` (commit `2d54b71`) —
the app-wiring layer built after fine-tune experiment 1: `adapter/` (registry,
validation, confirmations), `client/argument-normalizer.js`,
`assistant-controller.js`, plus the example `app-api.js` they dispatch to and
their Node tests under `needle/test/`. Same author, MIT (see the repo
`LICENSE`). The `needle/tools.v5.json`, `needle/fixtures/tool-contract.v5.json`
and `needle/assets.exp1_20l.json` are the bmock example fixtures the tests pin;
replace them with your app's schema/manifest/fixture triple.

Keep the relative layout (`adapter/`, `client/`, `assistant-controller.js`,
`needle/test/`): the tests import `../../adapter/...`, `../../client/...`,
`../../assistant-controller.js`, `../../app-api.js`, `../validate.js`,
`../tools.v5.json`, `../fixtures/...`.

App-specific parts to replace:

- `adapter/registry.js` — tool names, required app methods, `LIMITS`
  (bounded read/export sizes), which tools need confirmation.
- `client/argument-normalizer.js` — tool/column/light vocabularies and the
  shorthand/context rules (`TOOL_NAMES`, `COLUMNS`, `LIGHTS`, expansions,
  clarification cases). Keep the contract: explicit arguments win, ambiguous
  values become `needs_clarification`, never a guess.
- `adapter/validation.js` — cross-field rules for your schema.
- `app-api.js` — the example indicator-lights app API; supply your app's.
- `assistant-controller.js` — `MODEL_MANIFEST` / `TOOL_SCHEMA` paths and the
  events it emits (`needle:assistant-status`, `-tool-state`, ...).

Run the tests from this `reference/` directory (Node 22, pass files):

```
node --test needle/test/argument-normalizer.test.mjs needle/test/assistant-dispatch.test.mjs needle/test/confirmations.test.mjs needle/test/adapter.test.mjs needle/test/tool-contract.test.mjs needle/test/tool-handlers.test.mjs
```

These cover normalization, ordered dispatch with partial success, confirmation
binding/expiry, adapter validation against the trained-tool contract fixture,
and handlers against the example app API. They use fake app state, not a real
model — pair them with the browser raw-output scores.
