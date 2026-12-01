# EVE-370: Jev box assumptions against the live API

Spike record for Plane EVE-370 (parent epic EVE-338, feeds EVE-369's `box` rules). Evidence and a recommendation only: no product code, no dependency, and the branch never merges.

| Field             | Value                                                                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Written           | 2026-11-30, by Claude Code (claude-opus-5-5), AI level autonomous                                                                                                                                |
| Accountable human | tgtgamer                                                                                                                                                                                         |
| Source revision   | `origin/main` at `1edbe9a6e`                                                                                                                                                                     |
| Status            | Docs checked, harness and image set built and self-tested. **Live run pending**: `TYPESAFE_API_KEY` and `AI_GATEWAY_API_KEY` were not set in the agent's environment on 2026-11-30               |
| Rules             | AI-PAY-1 (Plane page "AI rule AI-PAY-1", accepted 2026-11-30): every call is charged to the credential it names, no payer fallback. Keys come only from the environment and never reach the repo |
| Tracker mapping   | Plane EVE-370 and its GitHub mirror Resnovas/Eventiva#1206 (filed 2026-11-30; none existed before)                                                                                               |

## Assumptions and what the docs already say

Live results will replace the "Docs" column with a verdict. Until then nothing below is confirmed by a call.

| #   | Assumption (EVE-370)                                                                              | Docs on 2026-11-30                                                                                                                                                                                                                                                                                                                                                                                | Live test              |
| --- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| 1   | `box` is rejected on the gateway's `/v1/decisions` but works natively, direct and via `/typesafe` | Conflicting. The `/v1/decisions` question table lists only predicate, choice and score, but the gateway's `/v1/evaluate` migration table maps `box` to `box`. No page says whether `/typesafe` forwards `TypeSafe-Danger-Zone-Images` or accepts `assets`                                                                                                                                         | t1 (11 calls + parity) |
| 2   | Box needs `jev-1.14.0` or `jev-preview`, the images header and an image                           | Box needs Jev 1.14; `jev-latest` and `jev-preview` both point to `jev-1.14.0` today, so all three names should work. `jev-1.13.0` reads images but has no box. The header is needed for any image **or** box; missing it is a 400. The error for box with no image, or box on 1.13, is undocumented. The gateway has no `jev-preview` slug                                                        | t2 (38 calls)          |
| 3   | A box comes back even when the target is absent                                                   | Confirmed on paper: "A Box answer is always a box. There is no 'not found' answer." TypeSafe itself says to pair it with a `noul` (yes/no) question. `confidence` is `number \| null`, and the API reference's own example returns `null`                                                                                                                                                         | t5 cases c11 to c13    |
| 4   | Coordinate format unknown                                                                         | Four named edges `{top, bottom, left, right}`, each 0 to 1, from the top-left corner (two corners, not corner and size). The harness still fits common conventions (corners, corner and size, centre and size, y-first; unit, per-mille, pixel and letterboxed scales; both origins) against ground truth rather than trusting this                                                               | t5, all present cases  |
| 5   | Stability unknown                                                                                 | Undocumented. TypeSafe calls images and box "Dreamer-ready", not production-ready, and gives no confidence threshold                                                                                                                                                                                                                                                                              | t5, 10 runs per case   |
| 6   | Latency, size limits and price unknown; charged to the named credential                           | Price is per input token: 0.042 USD per million, output free, images billed as input tokens. Images 280 to 1568 px per side, 16 MiB per file, 32 MiB per body. No cost header or usage API natively; the gateway reports `provider_metadata.gateway.cost` and `GET /v1/generation` (with `is_byok`). All Jev slugs on the gateway are served from region `us` only (see the residency note below) | t6 (14 probes) + all   |

Two corrections to EVE-369's decision comment follow from the docs alone, before any call:

- The native question types are `noul`, `choice`, `score` and `box`, keyed by name in an object, with `state` and `assets`. `predicate`, `choices`, `levels`, `input` and answers-as-an-array belong to the gateway's OpenAI-compatible `/v1/decisions`, not the TypeSafe-native codec that box needs. The native API documents no `refusal` answer.
- "Jev on `/v1/decisions` returns 400 for images" holds for the unpinned `typesafe-ai/jev` slug (text-only in the gateway catalogue). `typesafe-ai/jev-1.14.0` and `jev-1.13.0` list image input, and the gateway's Jev 1.14 changelog shows an image request on `/v1/decisions`.

**Residency note.** The public gateway catalogue lists every Jev slug in region `us` only, so Jev through the gateway cannot meet the UK/EU residency flag today. The residency alternative is Nace.AI's Drex Max. Plane EVE-346 runs Drex Max open weights locally and checks parity with the hosted API; it is the route for UK/EU residency. Plane EVE-349 adds the DecisionProvider adapters for Jev (AI Gateway), Drex (Nace or OpenRouter) and local Drex Max, so a decision can move between providers. Both sit under the decision-model epic, Plane EVE-338.

Sources: [TypeSafe box](https://docs.typesafe.ai/primitives/box), [images](https://docs.typesafe.ai/images), [models](https://docs.typesafe.ai/models), [changelog](https://docs.typesafe.ai/changelog), [System One API](https://docs.typesafe.ai/api/system-one), [errors](https://docs.typesafe.ai/api/errors); Vercel [TypeSafe API](https://vercel.com/docs/ai-gateway/sdks-and-apis/typesafe) (updated 2026-10-05), [Decisions API](https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-decisions) (2026-10-08), [REST API](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api) and the public model list `GET https://ai-gateway.vercel.sh/v1/models`.

## Method

- **Images.** `gen_images.py` draws 15 synthetic PNGs (flat shapes, no people or documents) and writes `ground-truth.json` with boxes measured from the drawn pixels. Cases: five single objects at asymmetric positions (one portrait canvas, to separate the x and y axes), three with several similar objects (ambiguous, "largest", one blue among grey), two small (12 px and 6 px), three absent targets, two low contrast. `--check` proves the committed files are reproducible byte for byte.
- **Paired request (tests 3 to 5).** Each case sends one request with a `box` question, a `noul` presence question and a `choice` of none, one or several, pinned to `jev-1.14.0`, direct, 10 runs per case in run-major order: 150 calls.
- **Test 1, route.** Text-only controls on both gateway routes first, so a key or route failure is not mistaken for a box failure; then box with and without the header on `/typesafe`, and box, images (with and without the header) and the `typesafe-ai/jev` alias on `/v1/decisions`. If box works on `/typesafe`, every case runs once there for route parity.
- **Test 2, opt-in.** Box only: pin (`jev-1.14.0`, `jev-preview`, `jev-latest`, `jev-1.13.0`) x header x image, direct and via `/typesafe` (gateway slugs), plus the four native TypeSafe ids sent verbatim to `/typesafe` and two controls. Both free model listings are recorded. Exact status and error body for every call.
- **Test 6, limits.** 280x280, 279x280, 1568x1568 and 1569x1568, an 8-bit noise image (about 7 MB), and 16-bit noise images of about 14.8 MiB (under the 16 MiB file limit) and 19.8 MiB (over it), on both native routes. Latency p50 and p95 are reported per route and test over kept-alive connections; t6 is kept out of the like-for-like comparison.
- **Analysis.** `analyse.py` recomputes everything from the raw records. The convention fit uses single-object cases only and is backed by a per-axis linear fit of raw edges against truth. It reports IoU (also strict, where an inverted box scores 0), broken box invariants, hit rate at 0.5, which object a box picked in multi-object cases (only above IoU 0.3 with a 0.1 margin, otherwise "missed" or "multiple"), and whether box confidence alone separates absent from present (AUC and gap, with null confidence counted separately and as the lowest value) compared with the paired `noul`. It also reports flip rates and corner jitter (unambiguous present cases only), latency, cost and the AI-PAY-1 checks. A 200 counts as success only when every requested answer is present.

## Cost and AI-PAY-1 controls

228 calls in all. At the documented price the run costs under 0.10 USD even if every call used 10,000 input tokens; the spend guard uses a pessimistic 0.001 USD per call, fails closed on a corrupt ledger and stops at 5 USD.

- Direct calls run only on `TYPESAFE_API_KEY`; both gateway routes run only on `AI_GATEWAY_API_KEY`. Preflight refuses to run when both variables hold the same value, a 401 or 403 stops every later call on that key, and requests never follow redirects.
- Only 429, 529, 5xx and network errors are retried, on the same route and key, and every attempt is recorded. A call counts as done only after a definite answer, so a rerun resumes without paying twice.
- **Payer gate:** after the first successful gateway call, its generation is looked up, and all further gateway calls are skipped unless the gateway reports `is_byok: false`, meaning the call was billed to the named key's credits. Gateway decision fallbacks are never requested, so a fallback header, a second model attempt or a different answering slug is a finding. Credits are read before and after; every generation id is looked up at the end.
- Each saved record is scrubbed whole before it is written or printed: `Authorization` is `[REDACTED]`, and any loaded key, or any 8-character prefix or suffix of one, is removed from every string and object key. Images are stored as size and digest.

What the client cannot see: whether the gateway team has a TypeSafe BYOK key configured with "Fallback to Vercel Keys" on. The gate catches BYOK being used, but a failed BYOK call that silently fell back would also report `is_byok: false`. Confirm in the gateway dashboard that the team has no TypeSafe BYOK key, or that the fallback is off.

## Run it

```sh
cd docs/planning/eve-370-jev-box
python3 -I -B test_offline.py          # 38 offline tests: the plan against the stub, hostile servers, leaks
python3 -I -B harness.py preflight     # names any missing variable
python3 -I -B harness.py plan          # every call, no network
python3 -I -B harness.py run           # live; appends redacted records to results/raw, resumable
python3 -I -B analyse.py               # results/summary.json and results/summary.md
```

`mock_server.py` imitates the documented behaviour for the offline tests. Its output is stamped "NOT EVIDENCE" and the harness refuses to write it into `results/`. Before the first live run the harness was reviewed adversarially (secrets and payer, method, robustness); the 30 findings were fixed and each blocker has a regression test.

## Files

| File                                | Purpose                                                           |
| ----------------------------------- | ----------------------------------------------------------------- |
| `gen_images.py`, `images/`          | Synthetic image set and its generator                             |
| `ground-truth.json`                 | Boxes, targets, presence questions and expected counts            |
| `harness.py`                        | Call plan, runner, spend guard, billing checks                    |
| `codec.py`                          | Wire shapes for the three routes                                  |
| `transport.py`                      | HTTP, credential loading, redaction, spend ledger                 |
| `metrics.py`, `analyse.py`          | IoU, convention fitting, flips, jitter, latency; the report       |
| `mock_server.py`, `test_offline.py` | Offline stub and self-tests                                       |
| `results/`                          | Redacted raw records and the generated summary (after a live run) |

## Results

Pending the live run.
