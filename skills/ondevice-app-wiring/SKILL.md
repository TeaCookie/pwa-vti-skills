---
name: "ondevice-app-wiring"
description: "Wire validated on-device tool calls into a PWA app: argument normalization, dispatch to app handlers, and confirmation for destructive calls. Use after raw model scores pass, when connecting a tuned tool-calling model to real app functions."
---

# Wiring validated calls into the app

The earlier skills end at a measured raw model. This stage connects that model to the app without losing the raw baseline: the test harness still scores guard-free output, and the app path is measured separately against the same cases. Behavior in this layer must never be credited to (or blamed on) the model.

A reference implementation is bundled at `${CLAUDE_SKILL_DIR}/scripts/reference/` (adapter registry/validation/confirmations, argument normalizer, assistant controller, example app API, and their tests — from pwa-vti-bmock `main`). Copy it, then replace the vocabularies and handler mappings listed in its README.

Pipeline: validated calls (worker) -> normalize -> confirm destructive -> dispatch in order -> one result per call. One inference at a time (controller queue); no call is retried after dispatch begins.

## 1. Pin the contract first
- Pin the model+schema pair together: manifest model SHA-256/size and the exact tool-schema file the model was trained on. If either changes, it is a new compatibility pair — rerun contract fixtures and raw eval before wiring.
- Write a contract fixture: for every tool, at least one valid and one invalid call, checked against the schema the engine was given (bmock: `needle/fixtures/tool-contract.v5.json`). The model emits calls; it does not define handler returns or authorize side effects. Document normalized handler result shapes in the adapter, without changing the model-facing schema.
- Registry: map each tool to exactly one app method; bound read/export results (entry caps, character caps — bmock main caps log reads at 100 entries/column and exports at 256K chars, because an assistant panel is not a bulk viewer). Clone/freeze results crossing to UI code.

## 2. Normalize arguments explicitly
- Closed schema: unknown properties, wrong types, and out-of-enum values are rejected by validation — enum values are case-sensitive, booleans must be JSON booleans (not `"on"`/`"true"`). Cross-field rules the schema cannot encode (e.g. which state fields belong to which log column) are validated in the adapter. Do not silently discard or reinterpret incompatible fields; surface the error. (The raw-eval guard may drop+note as a measured experiment layer; the app path must not hide model errors that way.)
- Explicit arguments always win over inferred ones. Shorthand expansions (e.g. "both halves" -> left+right) are allowed only as a recorded expansion with a reason. Context-dependent values (current toggle state, clock) are re-read at the last safe point before dispatch, not trusted from inference time.
- Ambiguity becomes `needs_clarification` with a user-facing question — never a guess, never a silent default. (Anti-pattern: pwa-vti dispatch defaults a missing/non-number `amount` to 1.) If normalization is fixing a large share of calls, that is a model/data problem: go back to the training-data/finetune skills instead of growing the normalizer into a second model.
- Omitting an argument means exactly what the contract says, per tool (e.g. bmock: omitted `time` on set-log = current time, applied by the app; delete without time = clarification, because the entry is found by time).

## 3. Confirm destructive calls
- Destructive tools (delete, clear, and anything the registry flags) require explicit UI confirmation before dispatch. Confirmation is an app/UI gate, never a model argument — the schema has no confirm property, and the model must not be able to supply one.
- Bind approval to the exact normalized request (stable fingerprint of tool+arguments), with a short TTL (bmock main: 60 s). Expired, mismatched, or interrupted confirmation = cancelled, no changes made. Asking must be cancellable while queued/in-flight.
- Agree the policy for non-destructive calls with the user up front (reads execute, toggles execute or confirm) and encode it in the registry, not ad hoc in UI code.

## 4. Dispatch and report per call
- Execute strictly left-to-right as normalized; report a structured result per call (success value, clarification, confirmation state, or adapter error) so compound requests can partially succeed — earlier successes stand, later failures are named, nothing is retried blindly.
- Emit progress/state events per call (loading, awaiting_confirmation, done) for the UI; keep the worker/client API unchanged (`init()` / `complete(text)`), normalization and dispatch live page-side.
- Pre-model layers belong here too, each measured separately: input preprocessing for voice (e.g. pwa-vti rewrites leading "+5" to "plus 5" because transcripts mislead the model), domain-word gates, field cleanup. Score raw vs preprocessed on the speech eval group before adopting.

## Tests
- Normalizer: explicit beats inferred; shorthand expansion recorded; delete without time clarifies; wrong-column field rejects (not silently dropped); toggle resolution re-reads state.
- Dispatch: ordered execution, partial success, no retry after dispatch, per-call results.
- Confirmations: approval bound to exact request, expiry cancels, mismatch cancels, no-confirmation-available throws, interruption cancels.
- Contract: fixture covers every trained tool and pins manifest SHA + schema; handlers tested against a fake/example app API.
- End-to-end honesty: run the dev/hold-out cases through the app path and compare with raw scores; investigate every difference — the app path should explain itself, not just score higher.

## Pitfalls
- Trusting inference-time state (clock, toggle states, log contents) at dispatch time.
- Letting the normalizer become an unmeasured second model that masks training-data gaps.
- Treating a cancelled/expired confirmation as approval, or reusing approval for a changed request.
- Describing the wired app with raw/hold-out numbers without the contamination and size caveats from the finetune stage.
