---
name: "ondevice-tool-surface"
description: "Explore a repo and define the tool surface and eval cases for on-device tool calling. Use when starting to make a small local model (e.g. Cactus Needle) call an app's functions, before any fine-tuning."
---

# Tool surface and eval cases

Goal: turn an app into (1) a small, unambiguous set of tool definitions, (2) a fixed set of eval prompts with expected calls, and (3) a browser test page that scores raw model output. Everything later (training data, fine-tuning) depends on these being stable, so settle them first. This stage ends at a measured raw baseline; wiring calls into the app is the separate `ondevice-app-wiring` skill.

A working starter harness (worker, client, validator, guard, test page, data pipeline, tests) is bundled at `${CLAUDE_SKILL_DIR}/scripts/harness/` — copy its `needle/` and `finetune/` folders into the project, then adapt the app-specific parts (see that folder's README). It came from the pwa-vti-bmock exp1 run; the JSON fixtures there are that app's examples, not yours.

## Working rules (learned the hard way)
- Keep changes small and staged: one branch per experiment, one variable per experiment. A previous attempt that changed ~40k lines at once got lost.
- Do not change the base model unless the user says so. If they say the model is fixed, all gains must come from tools, data or training.
- Evaluate raw model output first: no app-side guard, no confidence threshold, schema parsing only. Post-model layers (guards, domain-word gates, field cleanup, argument normalization) are added later and measured separately, otherwise you cannot tell what the model itself learned.
- Pin versions: record the Cactus runtime/model revisions (manifest sha256), the `cactus-compute` package version, and tool/case file names in every saved result. CLI flags drift between versions (see cactus-finetune-experiment), so results without versions cannot be reproduced.

## Steps
1. **Explore the repo.** Read the README/CLAUDE.md, the entry HTML/JS, and find every user-visible action and read-only query. List state the app owns (e.g. light states, log columns, terminal history). Note which runtime loads the model (wasm, worker) and how the worker registers tools. Note the input modality: typed text, or speech transcripts (ASR word numbers, "+5" signs, recognition errors need their own eval variants and training shapes).
2. **Design tools.** Flat `{name, description, parameters}` objects. Prefer few, orthogonal tools with enum parameters over many near-duplicates. Separate tools for opposite semantics when one signed parameter confuses the model (the pwa-vti lesson: separate `increment`/`decrement` with positive-only amounts beat one signed `modify`). Make destructive actions (delete, clear) require explicit arguments (e.g. delete needs a time). Keep one tool per intent; avoid optional fields that tempt the model to invent values.
   Schema extras are unresolved across the two reference repos: bmock strips `minimum`/`pattern`/`const` and uses no `triggers`; pwa-vti passes `triggers` and `minimum` to the engine in both training rows and at inference. Do not assume the engine honours or ignores extras — pick one form, verify with the test page, and keep training == engine == app parity (next step).
3. **Know the registration transform.** Local-only markers (e.g. `noop`, `localAllowed`, property-level `localPattern`) are stripped before the engine sees the tools (`forEngine`). Training data must use the stripped form, so keep one function that produces it and test parity. (bmock exp1 duplicated `forEngine` in the worker and in `finetune/lib.mjs` and bridged them with a test that extracts the worker's copy — one shared function is better.)
4. **Write eval cases.** A dev set (~80) and a separate hold-out (~35), as JSON `{group, text, expected:[{name, arguments}]}`. Cover each tool, each argument value, compound requests (two tools), read-vs-destructive near misses ("list the red logs" vs "clear the red log"), and ~15 off-topic prompts with `expected: []`. Add speech/ASR variants if the input is voice. Rule: an argument may only contain values present in the query (after a stated normalization, e.g. "7 am" -> `07:00`, "five" -> `5`).
5. **Build the test page.** Start from the bundled harness `needle/test.html`: load a manifest (`?manifest=`, `?tools=`, `?cases=` params), run all cases with model reset between cases, show strict / lenient / names-only scores, per-group results and failures, and a "Save results (JSON)" button that records meta (tools, cases, manifest, model file/size/sha, max tokens, mode "raw"), summary, and per-case rows (calls, error, confidence, latency, suppressed, raw output).
6. **Cache hazard.** Worker asset caches may key on URL + size only. Retrained models must put a content hash in the URL (`?v=<sha256 prefix>`) in their manifest.
7. **Baseline.** Run the untuned model on dev and hold-out and save the JSONs — and commit them. Exp1's result JSONs were never committed (only the train log), so its headline numbers survive only as prose in the README. Treat committed result JSONs as a hard gate for every later comparison. Noise: ±5 points on 83 cases and ±7.5 on 37 are roughly *one standard error* at p≈0.7; a 95% range is about double that. Do not over-read small differences either way.
8. **Agree gates up front** (adjust with the user): loads in browser; no regression on simple tools; ≥90% raw strict; zero destructive calls on off-topic/read prompts; zero truncation errors; size and median latency targets (e.g. ≤30 MB, ≤1.2 s), plus a recorded cold-load time.

## Pitfalls
- Writing both training templates and eval prompts yourself leaks style. Ask the user for a sealed hold-out written in their own phrasing, and record that overlap exists. Add the sealed file to the training checker's eval list *before* the next training run.
- Tool definitions have a ceiling: past a point, rewording descriptions stops helping. If dev stays well under target after a couple of rounds, move to fine-tuning.
- Without a GPU or HF access in a sandbox, tokenizer-dependent checks must be run by the user locally.
