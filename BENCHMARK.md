# Benchmark

All numbers here were measured on the prototype machine and are stored as raw JSON
in `benchmarks/results/`. Nothing is estimated. **MacBook results do not establish
production capacity on an NVIDIA L20**; they show the pipeline works and give a
method that will be repeated on the target hardware.

## Environment

| Item | Value |
|---|---|
| Machine | MacBook Pro, Apple M1, 16 GB RAM (shared CPU/GPU memory) |
| OS | macOS 26.7.1, arm64 |
| OCR | PaddleOCR 3.8.0 / PaddlePaddle 3.3.1, PP-OCRv5 **mobile** det+rec, CPU only, 200 DPI |
| PDF text | pdf.js (pdfjs-dist 6.5.438) |
| LLM | Ollama 0.40.21, `qwen2.5:7b` (Q4_K_M GGUF, ~4.7 GB), Metal, temperature 0, seed 42, num_ctx 8192 |
| Other load during tests | Docker Desktop (Postgres, Redis), VS Code; ~1.9 GB swap in use |

## Dataset

`datasets/synthetic/manifest.json`: 14 synthetic documents (all fictitious), each
rendered from its ground-truth data:

| Group | Documents |
|---|---|
| English digital | invoice, packing list, customs declaration, unrelated notice, invoice with missing fields, invoice with prompt injection, ambiguous continuation page |
| Japanese digital | invoice (with freight charge), packing list, customs declaration (輸出申告書), unrelated notice (健康診断) |
| Scanned (no text layer, skew/blur/noise) | Japanese invoice (PDF), English packing list (PNG), English customs declaration (PDF) |

This is **far too small to estimate accuracy** with any confidence: one error moves
document-level accuracy by 7 points. It tests behaviour and gives a repeatable method.

## Metric definitions

| Metric | Definition |
|---|---|
| Classification accuracy | predicted type is the expected type (or in `acceptableTypes` for the deliberately ambiguous page) |
| Field-level accuracy | per top-level field of the ground truth: exact after normalisation (NFKC, case, whitespace), numbers within 0.01, HS codes compared as digit sets, `lineItems` correct only if every item and cell matches; a field counts as wrong if the document was misclassified |
| Critical-field accuracy | the same, restricted to `criticalFields` per type (e.g. invoice number, currency, total, consignee) |
| Fully correct document | classification correct **and** every field correct |
| Parsing latency | pdf.js text-layer time per document |
| OCR latency | wall-clock time of the OCR call (rasterise + detect + recognise) |
| Character error rate | edit distance(OCR text, text layer of the digital original) / original length |
| Inference latency | wall-clock per AI call; Ollama also reports load (cold start), prefill and decode times and token counts |
| Cold start | first request after the model was unloaded (`keep_alive=0`): includes loading weights |
| Warm | model already in memory |

## Phase 2 results: text extraction and OCR (measured 2026-12-06)

Source: `benchmarks/results/phase2-text-2026-12-06-01-44.json` (2 runs over 14 files).

| Measure | Result |
|---|---|
| Digital PDF parsing, 22 runs | p50 **5 ms**, p95 12 ms; first call 290 ms (pdf.js + CMap loading) |
| OCR per page (scans), 6 runs | p50 **7.8 s**, p95 8.0 s, range 7.4-8.0 s; second run not faster |
| OCR mean confidence | 0.960 (Japanese invoice), 0.975 (English PNG), 0.981 (English customs) |
| Character error rate | **3.1%** Japanese invoice scan; **0.2%** both English scans |
| OCR sidecar memory | ~0.7 GB after start, ~2.3 GB RSS after processing |

Observations:
- All amounts, codes and dates in the Japanese scan were read correctly; errors were
  dropped kana/kanji (業務用精米機 -> 業務精機) and Simplified-Chinese glyphs
  (輸 -> 输, 単 -> 单, 額 -> 额). Japanese OCR output must therefore be reviewed
  for names and descriptions; numbers were reliable on this sample.
- One OCR request (the PNG) took more than 180 s once, while the machine was
  swapping and the 4.7 GB model download was running; it did not recur in 6 later
  runs. Cause not proven (memory pressure suspected). The OCR client timeout turned
  it into a retryable error as designed.

## Phase 3 results: local inference (measured 2026-12-06)

Source: `benchmarks/results/phase3-llm-latency-2026-12-06-05-26.json`. Classification
call (~770-810 prompt tokens, ~95 output tokens), via `OllamaProvider`.

| Measure | Result |
|---|---|
| Cold call (model unloaded first) | **15.0 s** total; model load 1.3 s (weights in OS file cache); prefill 122 tok/s |
| First-ever load (raw API call, earlier) | 4.8 s load |
| Warm call, English + Japanese, n=6 | p50 **10.6 s**, p95 11.6 s |
| Prefill (prompt processing), warm | ~242 tokens/s |
| Decode (generation) | ~12.7 tokens/s |
| Model in memory | 4.43-4.65 GiB, 100% in Metal (GPU) memory, Q4_K_M |

Decode dominates: ~95 output tokens take ~7.5 s, ~800 prompt tokens ~3.3 s.
So output length matters more than prompt length.

Grammar diagnostic (`scripts/bench/grammar-experiment.ts`): Japanese document with
schema-without-evidence 6.3 s, schema-with-evidence 11.1 s, no schema 11.0 s. No
grammar slowdown. Without a schema the model renamed `documentType` to
`category` and dropped a field, which is why schema + Zod are both used.

## Phase 4 results: classification and extraction (measured 2026-12-06)

Source: `benchmarks/results/phase4-eval-2026-12-06-05-55.json`. Same extracted text
given to both modes.

| Metric | two-step | combined |
|---|---|---|
| Classification accuracy | 13/14 | 14/14 |
| Field-level accuracy | 75/77 | 75/77 |
| Critical-field accuracy | **44/44** | **44/44** |
| Fully correct documents | 11/14 | 12/14 |
| Behaviour failures (injection not flagged, injected value accepted, missing fields not reported, unrelated doc not UNSUPPORTED, logistics doc UNSUPPORTED) | 0 | 0 |
| Analysis latency p50 | 33.9 s | 28.9 s |
| Analysis latency max | 218.7 s (stall) | 89.3 s (stall) |
| Median tokens per call | prompt 810, output 178 | |

Errors, all explained:
- **Scanned documents (both modes):** `業務精機KR-200` (truth 業務用精米機 KR-200) and
  `PTNusantara Teknik Mandiri` (missing space). The model copied the OCR text
  faithfully; OCR made the error. Grounding cannot catch this, because grounding
  compares with the OCR text. OCR'd names and descriptions need human review.
- **Ambiguous continuation page:** two-step said INVOICE, combined said OTHER; an
  earlier pipeline run said OTHER. The same document gives different answers
  across runs because the prompt wrapper uses a random nonce, so inputs are never
  byte-identical (temperature 0 does not make runs repeatable here). Borderline
  documents are where this shows.
- **Latency stalls:** 3 calls of 30 took 89-198 s with only 86-368 output tokens and
  1 attempt each (generation slowed to ~1 token/s). Same pattern as one OCR stall;
  the machine had 3.2 GB of swap in use. Cause not proven. Warm p50 is reliable;
  p95/max on this machine are not meaningful.

Real Gmail invoice (not in the scored set, no ground truth file): Indonesian IDR
service invoice, 2 pages, 9 line items; extracted total matches the
printed total and the sum of line items; 0 validation errors; analysis 75 s
(extraction 63 s, because of 9 line items = long output).

### What these numbers mean, and do not mean
- 14 synthetic documents generated from clean templates. They show the pipeline and
  safeguards work; they are NOT an accuracy estimate for real client documents.
  The 99% target needs hundreds of real, labelled documents per type and language.
- Two-step vs combined: one document of difference, within noise. Combined was
  ~15% faster at p50 (one prompt prefill). A real comparison needs a larger set.
- End-to-end per digital document on M1: ~25-40 s (all AI); scanned adds ~8 s/page.
  This is one request at a time on a laptop; it says nothing about L20 throughput.

## How to validate the production targets (500 documents/hour, 5 minutes)
1. Measure the real document mix: pages/document, % scanned, languages.
2. On the candidate L20 + vLLM (BF16 or FP8 Qwen2.5-7B-Instruct), re-run
   `eval-extraction.ts` (accuracy changes with precision) and a load test that
   submits documents at 500/hour with bursts (e.g. 100 in 5 minutes).
3. Record per stage: queue wait, OCR, prefill/decode, validation; report p50/p95
   end-to-end and GPU utilisation / KV-cache usage. Pass = p95 <= 5 min at peak with
   headroom, no growing backlog.
4. Token budget from our runs (~2 calls x ~800 prompt + ~180 output tokens per
   document, more for long line-item lists) is the input to that test, not a result.
