# Learning Log

## Phase 1 - IMAP concepts

- **IMAP vs POP3:** IMAP leaves mail on the server and lets clients search and fetch
  parts. Gmail exposes labels as IMAP folders.
- **SELECT vs EXAMINE:** SELECT opens read-write; EXAMINE opens read-only. We use
  EXAMINE and check the server confirmed it.
- **BODY.PEEK[]:** fetching `BODY[]` sets `\Seen`; `BODY.PEEK[]` does not. ImapFlow
  uses PEEK for `source`, and EXAMINE blocks flag changes anyway (two safeguards).
- **UID and UIDVALIDITY:** UIDs are per-mailbox and ascending. If the server
  renumbers, UIDVALIDITY changes and old UIDs are invalid.
- **`N:*` quirk:** a UID range `N:*` always returns the highest UID even if it is
  below N, so results are filtered in code.
- **Message-ID:** sender-generated header, normally unique but not guaranteed and can
  be missing - which is why it is one layer, not the only layer.
- **MIME:** an email is a tree of parts. mailparser flattens attachments and marks
  `related` parts (cid images embedded in HTML, e.g. signature logos).
- **App Password:** a 16-character password for IMAP when 2-step verification is on.
  It is account-wide: it cannot be scoped to one label.

## Phase 1 - lessons from the live test
- **CONDSTORE / MODSEQ:** every change to a message (flags, labels) gives it a new
  modification sequence number. Comparing per-message MODSEQ before and after is
  strong evidence nothing was modified. Gmail's mailbox HIGHESTMODSEQ is shared
  across the account, so it is not proof on its own.
- **Fail-safe is not the same as diagnosable:** the first version hid the server's
  reason for "mailbox unavailable". Fail closed, but keep a sanitised cause.
- **Provider limits matter:** Gmail throttles frequent new IMAP connections.

## Phase 2 - PDF text and OCR concepts

- **Digital vs scanned PDF.** A digitally generated PDF contains a *text layer*:
  characters plus positions. Reading it is exact and takes milliseconds. A scanned
  PDF contains only a *picture* of the page; text must be recognised by OCR, which
  is probabilistic and takes seconds.
- **Per-page decision.** A page with >= 30 real characters (and >= 80% "good"
  characters) uses its text layer; otherwise that page is OCR'd. Logistics PDFs are
  often mixed (typed cover page + scanned annex), so deciding per file is wrong.
- **"Good" characters.** Fonts without a Unicode map produce private-use glyphs or
  U+FFFD; the text layer then exists but is garbage, so OCR is used instead.
- **CMaps.** Japanese PDFs often use CID fonts; CMaps translate glyph codes to
  Unicode. Without them Japanese text extraction can fail silently.
- **OCR pipeline.** Rasterise the page (200 DPI) -> *detection* model finds text
  boxes -> *recognition* model reads each box -> we rebuild reading order (rows
  top-to-bottom, boxes left-to-right) so table rows stay on one line.
- **Confidence.** Each recognised box has a confidence (0-1). Mean confidence is a
  signal for review, not a guarantee: a confident misread is still possible.
- **Character error rate (CER)** = edit distance(reference, OCR) / reference length,
  after normalising width and whitespace. Measured on our scans: 0.2% English,
  3.1% Japanese.
- **Why a sidecar.** PaddleOCR is Python; the API is Node. A long-running local HTTP
  sidecar loads the model once (cold start) and then serves requests (warm). It is
  behind an `OcrProvider` interface, like storage and the LLM.
- **Apple Silicon.** PaddlePaddle 3.3.1 has a native macOS arm64 wheel; it runs on
  the CPU only (no Metal/GPU acceleration on Mac). Production OCR can use a GPU.

## Phase 3 - LLM concepts (plain English)

- **Pretrained model.** A neural network trained once, by its developer, on a very
  large text corpus to predict the next token. We do not train anything; we *use*
  Qwen2.5-7B-Instruct, a pretrained model further tuned to follow instructions.
- **Weights.** The learned numbers (parameters) of the model. "7B" = about 7 billion
  of them. The weights ARE the model: a file you download and load into memory.
- **Inference.** Running the model to produce output for an input. No learning
  happens; the weights do not change. Our documents never train the model.
- **Tokens.** Models read and write tokens (word pieces), not characters. English is
  roughly 0.75 words per token; Japanese is denser in characters per token but
  varies. Cost and latency scale with tokens: *prefill* processes the prompt tokens
  (fast, parallel), *decode* generates output tokens one at a time (slow, sequential).
- **Context window.** The maximum tokens (prompt + output) per request. Ollama's
  default is small, so we set `num_ctx` explicitly (8192).
- **Quantization.** Storing weights with fewer bits. BF16 = 16 bits per weight
  (7B -> ~15 GB). Q4_K_M = ~4.5-5 bits (7B -> ~4.7 GB). Smaller and faster, at a
  small accuracy cost. Accuracy measured on a quantized model must be re-measured
  on the production precision.
- **KV cache.** Memory that stores attention state for tokens already processed.
  It grows with context length x concurrent requests; it is why GPU memory, not
  just compute, limits concurrency.
- **Ollama.** A local model runner built on llama.cpp. One command to download and
  serve GGUF quantized models; uses Metal on Apple Silicon. Excellent for
  development; limited parallelism and batching.
- **vLLM.** A production GPU inference server. *Continuous batching* (new requests
  join a running batch instead of waiting), *PagedAttention* (KV cache managed in
  pages, so many sequences fit in GPU memory), OpenAI-compatible HTTP API, and
  structured output (JSON Schema guided decoding). Typically serves BF16/FP8/AWQ
  weights on NVIDIA GPUs.
- **Structured output.** The server restricts which tokens may be generated so the
  output must match a JSON Schema (grammar-constrained decoding). It guarantees
  *shape*, not *truth*: values can still be wrong or invented, so we validate
  (Zod), check business rules and check grounding in the source text.
- **temperature 0 + seed.** Always pick the most likely token, so the same input
  gives (nearly) the same output. Extraction wants repeatability, not creativity.

## Phases 2-4 - lessons from the live runs
- **Test the real input early.** The only real Gmail invoice was Indonesian (IDR,
  `1.500.000` thousands dots, FROM/BILL TO). It broke two assumptions my synthetic
  data never tested: number parsing in grounding, and "invoice = goods only".
- **A timeout must never look like "no data".** pdf.js returned empty text after
  its task was destroyed. Without an explicit timeout flag, a slow PDF would have
  been silently treated as "no text layer". Found because a test passed the wrong
  option name; `pnpm test` now type-checks first.
- **Grounding has a blind spot.** It proves a value exists in the *extracted text*,
  not in the *paper*. OCR misreads are copied faithfully by the model and pass.
  Different safeguards catch different errors: grounding catches model invention;
  OCR confidence + human review catch OCR errors.
- **temperature 0 is not reproducibility.** The random nonce in the prompt wrapper
  changes the input every run, so borderline documents flip classification.
  Security choice (unforgeable delimiter) vs repeatability: an HMAC-derived nonce
  gives both.
- **Schemas earn their keep.** Without a schema the model renamed a key and dropped
  a field. With schema + Zod, shape is guaranteed and checked.
- **Measure, then explain.** Two of my hypotheses were wrong (PNG noise slowing OCR;
  Japanese text slowing grammar decoding). Small experiments disproved them quickly.
- **Generation (decode) dominates latency** on this hardware: ~12.7 tokens/s output
  vs ~240 tokens/s prompt processing. Long line-item lists = long outputs = slow.
- **Downloads fail.** The 4.7 GB model download stalled for >1 hour; Ollama discarded
  progress on errors. A resumable downloader + SHA-256 verification against the
  registry digest solved it. Production: pre-stage verified model artefacts inside
  the private network rather than pulling from the internet at deploy time.

## Phases 5-6 (2026-12-06)
- **Recovery code needs to be tested by actually killing things.** My first
  "kill -9 the worker" test killed only the `tsx` launcher; its child kept running
  and finished the job, so the test proved nothing (and two workers ran at once,
  safely, thanks to the atomic claim). Launching `node --import tsx` directly made
  the PID the real process; the real crash test then showed stalled-job
  re-delivery, text reuse and exactly one result.
- **Safe defaults can still be wrong defaults.** A poll lease as long as the worst-
  case poll prevented overlap but blocked polling for 20 minutes after a crash. A
  short lease with renewal is both safe and quick to recover.
- **The laptop is part of the system.** It went to sleep on battery during a test;
  everything froze for 5.5 minutes and every time-based lock expired on wake. For a
  demo: plug in power and keep `caffeinate` running.
- **Read the framework's own docs for new major versions.** Next.js 16 ships its
  docs in `node_modules/next/dist/docs`; the APIs I used (rewrites, `useParams`)
  were checked there rather than assumed. Next.js telemetry is disabled because the
  project must not send data out.
- **Browser tests catch what API tests do not:** the dashboard called a poll that
  was simply *still running* an "error". Fixed by showing the last finished poll.
