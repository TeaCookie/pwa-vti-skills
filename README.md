# pwa-vti-skills

A Claude Code plugin with five skills that capture the workflow we used to take a vanilla PWA (`pwa-vti-bmock`) from "explore the repo" to a fine-tuned on-device [Cactus](https://cactuscompute.com) Needle 3 tool-calling model, wire its calls into the app, and choose how to host it. Skills 1–3 come from experiment 1 on bmock branch `needle3-finetune-exp1`; skill 5 comes from the wiring layer later merged to bmock `main`; skill 4 is a designed-but-unproven hosting variant.

The skills are written from real runs, not from theory. The reference numbers below come from experiment 1 of that run. Starter code is bundled, not just prose: the harness skill ships the worker/client/test-page/data pipeline (`skills/ondevice-tool-surface/scripts/harness/`), the wiring skill ships the adapter/normalizer/controller reference (`skills/ondevice-app-wiring/scripts/reference/`), and the finetune skill ships a results-compare script. Copy those folders into your project and adapt the app-specific parts (each bundle's README lists what to replace). All bundled tests pass (`node --test`, 48 harness + 70 wiring + 7 engine/compare).

## The workflow

```
explore repo -> tool surface + eval cases -> training data -> finetune, build, evaluate -> wire into app
   (1)                  (1)                      (2)                  (3)                      (5)
                                                        hosting choice (4): dedicated vs shared vs service worker
```

| # | Skill | Use it when |
|---|-------|-------------|
| 1 | [`ondevice-tool-surface`](skills/ondevice-tool-surface/SKILL.md) | Starting out: read the app, design the tool definitions, write dev and hold-out eval cases, build a raw-output test page, measure the untuned baseline, agree the gates. Ships the starter harness. |
| 2 | [`ondevice-training-data`](skills/ondevice-training-data/SKILL.md) | Building `train.jsonl`: seeded templates, LLM augmentation, validation, dedupe, exact-match eval decontamination, Jaccard overlap report, token-length check. |
| 3 | [`cactus-finetune-experiment`](skills/cactus-finetune-experiment/SKILL.md) | Training in WSL with `cactus finetune`, `cactus build`, manifest, browser testing, comparing to baseline with the bundled compare script, then shrinking (layer depth and/or quantization). |
| 4 | [`needle-in-service-worker`](skills/needle-in-service-worker/SKILL.md) | Hosting the wasm model in `sw.js` instead of a page-owned worker — after evaluating dedicated and shared workers. Covers idle-kill, inference blocking, `importScripts` timing, cold starts. Ships an engine core + SW skeleton. |
| 5 | [`ondevice-app-wiring`](skills/ondevice-app-wiring/SKILL.md) | Connecting validated calls to real app functions: pinned tool contract, argument normalization (clarify, never guess), ordered dispatch with partial success, confirmation for destructive calls. Ships the reference adapter/controller. |

## Install

In Claude Code:

```
/plugin marketplace add TeaCookie/pwa-vti-skills
/plugin install pwa-vti-skills@pwa-vti-skills
```

Or load it from a local clone for a session: `claude --plugin-dir ./pwa-vti-skills`.

The skills trigger from their descriptions, so you can just say things like "help me build training data for the Needle model", "run the next finetune experiment", or "wire the tool calls into the app". They can also be invoked by name. Bundled scripts assume the plugin install (`${CLAUDE_SKILL_DIR}` substitution).

## Principles the skills encode

- Stage the work: one branch and one variable per experiment. A previous one-shot attempt with ~40k lines of changes got lost.
- Do not change models unless asked. Gains come from tools, data and training.
- Measure raw model output first (no guard, no confidence threshold). Add pre- and post-model layers (guards, normalization, confirmations) later under the wiring skill and compare against the raw numbers.
- Pin versions and contracts: Cactus package/runtime revisions and the exact trained tool schema travel with every result; a changed hash is a new compatibility pair.
- Think in training steps, not epochs, and in both size levers (layer depth *and* quantization bits).
- Commit the evidence: saved result JSONs are part of the experiment. Exp1's survive only as README prose because its JSONs were never pushed — do not repeat that.
- Treat eval numbers with suspicion: about +/-5 points (1 standard error) on 83 cases, +/-7.5 on 37, and training templates written by the same author as the eval prompts leak style. Decontamination drops *exact* eval matches; near-duplicates at Jaccard >= 0.8 are reported, not dropped (exp1: 53/120 on the committed train file, recomputed — bmock's docs quote a stale 39/120).
- Retrained models need a content hash in the manifest URL, or the worker cache will serve the old file.

## Reference result (experiment 1)

Raw output, no guard, `tools.v5.json`, 20 layers, 4-bit local build:

| | Dev (83) strict | Hold-out (37) strict | Wrong calls on off-topic prompts | Median latency | Size |
|---|---|---|---|---|---|
| Untuned base | 58 | 25 | 9/15 dev, 6/15 hold-out | 849 ms | 35 MB |
| Fine-tuned | 80 | 37 | 0/15 both | 804 ms | 63 MB |

The hold-out score is likely inflated (template overlap with training). The open goal is about 30 MB via fewer layers and/or 2-bit quantization (the 35 MB base is 2-bit post-training; local builds are 4-bit).

## Status

Version 0.2.0. Skills 1–3 and 5 are exercised by the bundled tests (fake runtime/app, not the real model) and by the bmock runs they came from; they have not been driven end-to-end by a fresh agent session yet. Some figures are estimates and are marked as such inside the skills (for example the layer count that reaches ~30 MB). `needle-in-service-worker` remains the least proven: its engine core is unit-tested against a fake runtime, but the service-worker host itself (lifetime, blocking, `importScripts` strategy) is general web-platform behavior to verify on the target browser, not a measured result from this project.

## Layout

```
.claude-plugin/plugin.json        plugin manifest
.claude-plugin/marketplace.json   makes this repo installable as a marketplace
skills/<name>/SKILL.md            one folder per skill
skills/*/scripts/                 bundled starter code + tests (see each bundle's README)
LICENSE                           MIT
```

## Related

- App and harness: `TeaCookie/pwa-vti-bmock` (branch `needle3-finetune-exp1` for skills 1–3; `main` for the skill-5 wiring layer)
- Voice app using the tuned model: `TeaCookie/pwa-vti` (first-generation experiment; its worker/training data divergences are called out in skills 3–4 — copy bmock's harness worker, not vti's)
- Fine-tuning guide: https://cactuscompute.com/blog/finetuning-needle
