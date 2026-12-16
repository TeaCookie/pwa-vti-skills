---
name: "cactus-finetune-experiment"
description: "Run and evaluate a Cactus finetune experiment in WSL: train, build .cact, make manifest, browser-test raw output, compare to baseline, then shrink via layer depth. Use when the user trains or evaluates Needle models."
---

# Finetune, build, evaluate

Prereqs: tools and eval cases (ondevice-tool-surface) and `train.jsonl` (ondevice-training-data). Training runs in WSL on the user's GPU (the Windows runtime is CPU only). Give the user copy-paste WSL commands to run in the project directory; you cannot train in a sandbox. Put each experiment on its own branch with a README runbook. The data/manifest scripts below are bundled in the harness (`ondevice-tool-surface/scripts/harness/finetune/`); results comparison is `${CLAUDE_SKILL_DIR}/scripts/compare_results.mjs`.

**Version-pin the CLI first.** Flag shapes drift: exp1's runbook and the current Cactus guide use `cactus build --lora adapter --out model.cact` with no positional base, while pwa-vti's scripts and exp1's own train-log "next" line use the older `cactus build base.safetensors --lora …` form. Run `cactus build --help` / `cactus finetune --help` against the installed version, record `pip show cactus-compute` in the runbook, and adjust the commands below to match before handing them over.

## Commands (experiment 1 shape)
```
cactus finetune finetune/data/train.jsonl --epochs 20 --batch-size 16 --lr 1e-4 --lora-rank 32 --lora-alpha 64 --max-len 2048 --val-split 0.1 --seed 42 --checkpoint-dir finetune/checkpoints --out finetune/checkpoints/NAME_adapter.safetensors 2>&1 | tee finetune/results/NAME_train.log
cactus build --lora finetune/checkpoints/NAME_adapter.safetensors --out finetune/models/NAME.cact
node finetune/make_manifest.mjs finetune/models/NAME.cact   # writes needle/assets.NAME.json with ?v=<sha12>
python3 -m http.server 8000   # open test.html?tools=...&cases=...&manifest=assets.NAME.json
```
Then Load model, Run all cases, Save results (JSON) for dev and hold-out, with the new manifest and with no manifest (untuned baseline).

## Expectations
- A 20-layer local build is about 63 MB (4-bit local quantization). `cactus build` drops the confidence head, so confidence is None; do not use a confidence sweep on tuned models. (The hosted platform path trains the head and quantizes to 2-bit — a different size/confidence trade-off; see Next experiments.)
- Think in **steps**, not epochs. Exp1 ran 20 epochs × ~1,773 training rows ÷ batch 16 ≈ 8,880 steps in 3+ hours on the user's WSL GPU (the repo does not record the card; measure your own step time). Validation loss bottomed around epoch 8 there because 8 epochs was already ~3,500 steps. A few hundred examples at batch 16 is ~13 steps/epoch and needs far more epochs to move (the Cactus guide suggests 10–30+; pwa-vti used 100 epochs on ~240 rows). Pick epochs from a step target, watch the per-epoch validation line, and stop when validation rises while training loss falls — at exp1 scale that point was 8–10 epochs, at small-data scale it will not be.
- The `accuracy N/M held-out calls exact` line scores the quantized weights that ship.

## Analyzing results
Run the bundled compare script on the saved JSONs — it recomputes scores from per-case rows, refuses incomparable tools/cases files, and lists failures:

```
node ${CLAUDE_SKILL_DIR}/scripts/compare_results.mjs finetune/results/base_dev.json finetune/results/NAME_dev.json
```

Compare strict/lenient/names scores, wrong calls on off-topic prompts, error/truncation counts, median and p90 latency, and model size to the untuned baseline per group, and check the gates agreed earlier. Committing those result JSONs is part of the experiment, not bookkeeping: exp1's numbers are quoted from README prose because its JSONs were never pushed, which makes them unverifiable. Reference result: untuned 58/83 dev and 25/37 hold-out; exp1 80/83 and 37/37, 0/15 wrong off-topic calls, 63 MB, median 804 ms.
- Say plainly what the numbers do not show: hold-out contamination (recompute the Jaccard overlap on the committed train file — exp1 reproduces at 53/120, not the 39/120 its docs quote), noise (±5 points on 83 and ±7.5 on 37 are ~1 standard error, roughly half a 95% range), no run-to-run variance measured.
- Read the raw `reasoning` strings. They reveal whether the model is deriving arguments or pattern-matching.

## Next experiments (one variable each)
1. Retrain at fewer **steps** (exp1 scale: 8–10 epochs), then build the depth ladder with `cactus build --layers N` (e.g. 20, 14, 10, 8 — verify the flag on your version) toward ~30 MB (about 8–9 layers at 4 bits is an estimate). Size has a second lever: local builds are 4-bit while the shipped 35 MB base is 2-bit post-training, so a 20-layer 2-bit/platform build is an alternative to slicing. Local `cactus finetune` trains at the full 20 layers and `cactus build` slices afterward (per the Cactus guide); do not plan on "training at target depth" locally without verifying your version supports it. Unknown whether shallow slices trained locally keep accuracy; the ladder measures it.
2. A sealed hold-out written by the user, and a variance check (repeat training with another seed).
3. Only after a good raw threshold: add pre/post-model layers (domain gate, field cleanup, argument normalization — see `ondevice-app-wiring`) and re-measure against the raw numbers.

## Practicalities
- Runtime compatibility: bmock's manifest and pwa-vti's worker pin identical `cactus.js`/`cactus.wasm` hashes (release 4.0.0), and a tuned `.cact` loads through the same call sequence in both. But do **not** reuse pwa-vti's `needle.worker.js` as the base: it frees the model buffer after `cactus_load`, its cache-hit path returns without ever calling `cactus_load` (a bug its `?v=Date.now()` cache-buster happens to mask by never hitting the cache), loads the runtime twice, and has no request queue. Port the bmock harness worker instead.
- Large files: .cact and .safetensors via git LFS; push the branch with data, logs, results and manifest so the next session can analyze them.
- Do not start the next experiment before the user confirms; give exact commands and run the compare script for the user.
