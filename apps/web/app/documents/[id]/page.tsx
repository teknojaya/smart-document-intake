"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Fragment, useEffect, useMemo, useState } from "react";
import { ApiError, api, fmtMs, fmtTime } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";

interface Issue { field: string; code: string; severity: "error" | "warning"; message: string }
interface Detail {
  id: string; filename: string; mimeType: string; sizeBytes: number; sha256: string; source: string; status: string;
  documentType: string | null; forcedType: string | null; lastError: string | null; attempts: number; jobState: string | null;
  createdAt: string; processedAt: string | null;
  review: { by: string | null; at: string | null; note: string | null; edited: boolean };
  emails: { uid: number; subject: string; receivedAt: string | null; from: string; outcome: string; filename: string }[];
  text: { method: string; pageCount: number; charCount: number; parseMs: number; ocrMs: number; ocrEngine: string | null; ocrConfidence: number | null; warnings: string[]; text: string } | null;
  timings: { queueWaitMs: number | null; parseMs: number | null; ocrMs: number | null; classifyMs: number | null; extractMs: number | null; aiMs: number | null; processingMs: number | null; sinceEmailMs: number | null; sinceStoredMs: number | null };
  extraction: {
    id: string; mode: string; model: string; promptVersion: string; documentType: string;
    classification: { evidence: string[]; documentType: string; confidence: string; language: string; containsInstructionsToAI: boolean } | null;
    reviewReasons: string[]; injectionSuspected: boolean; outcome: string; createdAt: string;
    calls: { task: string; latencyMs: number; attempts: number; usage: { promptTokens?: number; outputTokens?: number } }[];
  } | null;
  runs: { id: string; createdAt: string; documentType: string; outcome: string; analysisMs: number }[];
  fields: Record<string, unknown> | null;
  issues: Issue[];
  requiredFields: string[];
  approval: { blocking: Issue[]; needsAcknowledgement: Issue[]; allowed: boolean };
  history: { at: string; action: string; actor: string; details: unknown }[];
}

// Field layout per type (mirrors the API's Zod schemas; the API re-validates on save).
type Kind = "s" | "n";
const TEMPLATES: Record<string, { scalars: [string, Kind][]; list?: { key: string; cols: [string, Kind][] }; hsCodes?: boolean }> = {
  INVOICE: { scalars: [["invoiceNumber", "s"], ["invoiceDate", "s"], ["shipper", "s"], ["consignee", "s"], ["currency", "s"], ["totalAmount", "n"]], list: { key: "lineItems", cols: [["description", "s"], ["quantity", "n"], ["unitPrice", "n"], ["amount", "n"]] } },
  PACKING_LIST: { scalars: [["referenceNumber", "s"], ["shipper", "s"], ["consignee", "s"], ["totalPackages", "n"], ["grossWeightKg", "n"], ["netWeightKg", "n"]], list: { key: "lineItems", cols: [["description", "s"], ["quantity", "n"], ["packages", "n"], ["netWeightKg", "n"], ["grossWeightKg", "n"]] } },
  CUSTOMS_DECLARATION: { scalars: [["declarationNumber", "s"], ["shipper", "s"], ["consignee", "s"], ["countryOfOrigin", "s"], ["customsValue", "n"], ["currency", "s"]], hsCodes: true },
};
const LABELS: Record<string, string> = { invoiceNumber: "Invoice number", invoiceDate: "Invoice date (YYYY-MM-DD)", referenceNumber: "Reference number", declarationNumber: "Declaration number", totalAmount: "Total amount", totalPackages: "Total packages", grossWeightKg: "Gross weight (kg)", netWeightKg: "Net weight (kg)", countryOfOrigin: "Country of origin (ISO)", customsValue: "Customs value", hsCodes: "HS codes (comma-separated)" };
const label = (k: string) => LABELS[k] ?? k.charAt(0).toUpperCase() + k.slice(1);
const str = (v: unknown) => (v == null ? "" : String(v));
const toVal = (s: string, kind: Kind): string | number | null => {
  const t = s.trim();
  if (!t) return null;
  if (kind === "s") return t;
  const n = Number(t.replace(/,/g, ""));
  return Number.isFinite(n) ? n : NaN;
};

interface FormState { scalars: Record<string, string>; rows: Record<string, string>[]; hs: string }
function toForm(type: string, f: Record<string, unknown> | null): FormState {
  const t = TEMPLATES[type]!;
  return {
    scalars: Object.fromEntries(t.scalars.map(([k]) => [k, str(f?.[k])])),
    rows: t.list ? ((f?.[t.list.key] as Record<string, unknown>[] | undefined) ?? []).map((r) => Object.fromEntries(t.list!.cols.map(([c]) => [c, str(r[c])]))) : [],
    hs: ((f?.hsCodes as string[] | undefined) ?? []).join(", "),
  };
}
function fromForm(type: string, s: FormState): { fields: Record<string, unknown>; bad: string[] } {
  const t = TEMPLATES[type]!;
  const bad: string[] = [];
  const fields: Record<string, unknown> = {};
  for (const [k, kind] of t.scalars) {
    const v = toVal(s.scalars[k] ?? "", kind);
    if (Number.isNaN(v)) bad.push(k);
    fields[k] = v;
  }
  if (t.list) {
    fields[t.list.key] = s.rows.map((r, i) => Object.fromEntries(t.list!.cols.map(([c, kind]) => {
      const v = toVal(r[c] ?? "", kind);
      if (Number.isNaN(v)) bad.push(`${t.list!.key}[${i}].${c}`);
      return [c, v];
    })));
  }
  if (t.hsCodes) fields.hsCodes = s.hs.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  return { fields, bad };
}

const issuesFor = (issues: Issue[], key: string) => issues.filter((i) => i.field === key || i.field.startsWith(`${key}[`) || i.field.startsWith(`${key}.`));
const cls = (iss: Issue[]) => (iss.some((i) => i.severity === "error") ? "err" : iss.length ? "warn" : "");

export default function DocumentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data: d, error, reload } = usePoll<Detail>(`/api/documents/${id}`, 3000);
  const [form, setForm] = useState<FormState | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error" | "warn"; text: string; details?: string[] } | null>(null);
  const [ack, setAck] = useState(false);
  const [showText, setShowText] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reclassTo, setReclassTo] = useState("INVOICE");

  // Re-initialise the form only when the saved fields change (not on every poll),
  // so polling never overwrites what the reviewer is typing.
  const formKey = d ? `${d.extraction?.id}|${d.documentType}|${JSON.stringify(d.fields)}` : "";
  useEffect(() => {
    if (d && d.documentType && TEMPLATES[d.documentType]) setForm(toForm(d.documentType, d.fields));
    else setForm(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formKey]);

  const dirty = useMemo(() => {
    if (!d || !form || !d.documentType || !TEMPLATES[d.documentType]) return false;
    return JSON.stringify(toForm(d.documentType, d.fields)) !== JSON.stringify(form);
  }, [d, form]);

  if (!d) return <p className="muted">{error ?? "Loading…"}</p>;
  const tpl = d.documentType ? TEMPLATES[d.documentType] : undefined;
  const editable = d.status === "NEEDS_REVIEW" && !!tpl;
  const inProgress = ["RECEIVED", "QUEUED", "PROCESSING"].includes(d.status);

  async function act(fn: () => Promise<unknown>, okText: string) {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg({ kind: "ok", text: okText });
      await reload();
    } catch (e) {
      const err = e as ApiError;
      const det = Array.isArray(err.details) ? (err.details as (Issue | string)[]).map((x) => (typeof x === "string" ? x : `${x.field}: ${x.message}`)) : undefined;
      setMsg({ kind: "error", text: err.message, details: det });
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!form || !d?.documentType) return;
    const { fields, bad } = fromForm(d.documentType, form);
    if (bad.length) return setMsg({ kind: "error", text: "Not a number:", details: bad });
    await act(() => api(`/api/documents/${d.id}/fields`, { method: "PUT", body: { fields } }), "Corrections saved and re-validated.");
  }

  const set = (k: string, v: string) => setForm((f) => (f ? { ...f, scalars: { ...f.scalars, [k]: v } } : f));
  const setCell = (i: number, c: string, v: string) => setForm((f) => (f ? { ...f, rows: f.rows.map((r, j) => (j === i ? { ...r, [c]: v } : r)) } : f));
  const fileUrl = `/api/documents/${d.id}/file`;

  return (
    <>
      <p className="small"><Link href="/documents">← Documents</Link></p>
      <h1>
        {d.filename} <span className={`badge b-${d.status}`}>{d.status}</span>{" "}
        {d.documentType && <span className="badge">{d.documentType}</span>}
      </h1>
      <div className="split">
        <div className="preview">
          {d.mimeType === "application/pdf" ? <iframe src={fileUrl} title="Original document" /> : d.mimeType.startsWith("image/") && d.mimeType !== "image/tiff" ? <img src={fileUrl} alt="Original document" /> : <p style={{ padding: 16 }}>Preview not available for {d.mimeType}. <a href={fileUrl}>Download</a></p>}
        </div>

        <div>
          {msg && (
            <div className={`alert ${msg.kind}`}>
              {msg.text}
              {msg.details && <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>{msg.details.map((x, i) => <li key={i}>{x}</li>)}</ul>}
            </div>
          )}
          {inProgress && <div className="alert info">Processing in the background ({d.status}{d.jobState ? `, job ${d.jobState}` : ""}). This page refreshes automatically.</div>}
          {d.lastError && <div className="alert error">Last error: {d.lastError}</div>}
          {d.status === "UNSUPPORTED" && <div className="alert warn">Classified as unrelated to the supported logistics documents. It is kept, not discarded: confirm by rejecting it, or reclassify it if it is a logistics document.</div>}
          {d.extraction?.injectionSuspected && <div className="alert error">Possible prompt injection in the document text. Treat extracted values with suspicion and check them against the original.</div>}

          {/* ---------------------------------------------------------------- actions */}
          <div className="card">
            <h2>Review decision</h2>
            {d.status === "APPROVED" && <div className="alert ok">Approved by {d.review.by?.replace("user:", "")} at {fmtTime(d.review.at)}{d.review.note ? ` – ${d.review.note}` : ""}</div>}
            {d.status === "REJECTED" && <div className="alert warn">Rejected by {d.review.by?.replace("user:", "")} at {fmtTime(d.review.at)}: {d.review.note}</div>}
            {d.status === "NEEDS_REVIEW" && d.approval.blocking.length > 0 && <div className="alert error">Approval blocked by {d.approval.blocking.length} validation error(s): {d.approval.blocking.map((i) => i.field).join(", ")}. Correct the fields or reject.</div>}
            {d.status === "NEEDS_REVIEW" && !tpl && <div className="alert warn">Document type {d.documentType ?? "unknown"} cannot be approved. Reclassify it as a supported type or reject it.</div>}
            {d.status === "NEEDS_REVIEW" && d.approval.needsAcknowledgement.length > 0 && (
              <label style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, color: "#1f2933" }}>
                <input type="checkbox" style={{ width: "auto" }} checked={ack} onChange={(e) => setAck(e.target.checked)} />
                I checked {d.approval.needsAcknowledgement.map((i) => i.field).join(", ")} against the original (value not found in the extracted text).
              </label>
            )}
            <div className="actions">
              {d.status === "NEEDS_REVIEW" && (
                <button className="primary" disabled={busy || !d.approval.allowed || dirty || (d.approval.needsAcknowledgement.length > 0 && !ack)} title={dirty ? "Save corrections first" : ""}
                  onClick={() => act(() => api(`/api/documents/${d.id}/approve`, { method: "POST", body: { acknowledgeUngrounded: ack } }), "Approved.")}>
                  Approve
                </button>
              )}
              {["NEEDS_REVIEW", "UNSUPPORTED", "FAILED"].includes(d.status) && (
                <button className="danger" disabled={busy} onClick={() => {
                  const reason = window.prompt("Reason for rejection (required):", d.status === "UNSUPPORTED" ? "Not a logistics document" : "");
                  if (reason) void act(() => api(`/api/documents/${d.id}/reject`, { method: "POST", body: { reason } }), "Rejected.");
                }}>
                  Reject
                </button>
              )}
              {["FAILED", "NEEDS_REVIEW", "UNSUPPORTED"].includes(d.status) && (
                <button disabled={busy} onClick={() => {
                  if (d.status === "FAILED" || window.confirm("Re-run text extraction (reused) and AI analysis? Unsaved corrections will be discarded.")) void act(() => api(`/api/documents/${d.id}/retry`, { method: "POST" }), "Queued for processing.");
                }}>
                  {d.status === "FAILED" ? "Retry processing" : "Re-run analysis"}
                </button>
              )}
              {["NEEDS_REVIEW", "UNSUPPORTED", "FAILED"].includes(d.status) && (
                <span className="actions">
                  <select value={reclassTo} onChange={(e) => setReclassTo(e.target.value)} style={{ width: "auto" }}>
                    <option value="INVOICE">INVOICE</option>
                    <option value="PACKING_LIST">PACKING_LIST</option>
                    <option value="CUSTOMS_DECLARATION">CUSTOMS_DECLARATION</option>
                  </select>
                  <button disabled={busy} onClick={() => act(() => api(`/api/documents/${d.id}/reclassify`, { method: "POST", body: { documentType: reclassTo } }), `Reclassified as ${reclassTo}; re-extracting.`)}>Reclassify &amp; re-extract</button>
                </span>
              )}
            </div>
          </div>

          {/* ---------------------------------------------------------------- fields */}
          {tpl && form && (
            <div className="card">
              <h2>
                Extracted fields {d.review.edited ? <span className="badge b-warning">edited by reviewer</span> : <span className="badge">AI output</span>}
              </h2>
              {!d.fields && <div className="alert warn">The AI returned no usable fields. Enter them manually from the original.</div>}
              {tpl.scalars.map(([k]) => {
                const iss = issuesFor(d.issues, k);
                return (
                  <div className="field" key={k}>
                    <label>{label(k)}{d.requiredFields.includes(k) && " *"}</label>
                    <input className={cls(iss)} value={form.scalars[k] ?? ""} disabled={!editable} onChange={(e) => set(k, e.target.value)} />
                    {iss.map((i, j) => <div key={j} className={`issue ${i.severity}`}>{i.code}: {i.message}</div>)}
                  </div>
                );
              })}
              {tpl.hsCodes && (() => {
                const iss = issuesFor(d.issues, "hsCodes");
                return (
                  <div className="field">
                    <label>{label("hsCodes")} *</label>
                    <input className={cls(iss)} value={form.hs} disabled={!editable} onChange={(e) => setForm({ ...form, hs: e.target.value })} />
                    {iss.map((i, j) => <div key={j} className={`issue ${i.severity}`}>{i.code}: {i.message}</div>)}
                  </div>
                );
              })()}
              {tpl.list && (
                <>
                  <label style={{ marginTop: 10 }}>Line items</label>
                  <div style={{ overflowX: "auto" }}>
                    <table>
                      <thead><tr>{tpl.list.cols.map(([c]) => <th key={c}>{c}</th>)}{editable && <th />}</tr></thead>
                      <tbody>
                        {form.rows.map((r, i) => (
                          <tr key={i}>
                            {tpl.list!.cols.map(([c]) => {
                              const iss = d.issues.filter((x) => x.field === `${tpl.list!.key}[${i}].${c}` || x.field === `${tpl.list!.key}[${i}]`);
                              return <td key={c}><input className={cls(iss)} title={iss.map((x) => x.message).join("\n")} value={r[c] ?? ""} disabled={!editable} onChange={(e) => setCell(i, c, e.target.value)} /></td>;
                            })}
                            {editable && <td><button className="link" title="Remove row" onClick={() => setForm({ ...form, rows: form.rows.filter((_, j) => j !== i) })}>✕</button></td>}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {issuesFor(d.issues, tpl.list.key).map((i, j) => <div key={j} className={`issue ${i.severity}`}>{i.field}: {i.message}</div>)}
                  {editable && <button style={{ marginTop: 6 }} onClick={() => setForm({ ...form, rows: [...form.rows, Object.fromEntries(tpl.list!.cols.map(([c]) => [c, ""]))] })}>+ Add row</button>}
                </>
              )}
              {editable && (
                <div className="actions" style={{ marginTop: 12 }}>
                  <button className="primary" disabled={busy || !dirty} onClick={save}>Save corrections</button>
                  {dirty && <button onClick={() => setForm(toForm(d.documentType!, d.fields))}>Discard changes</button>}
                  <span className="muted small">Saved values are re-validated with the same rules as the AI output.</span>
                </div>
              )}
            </div>
          )}

          {/* ---------------------------------------------------------------- validation */}
          <div className="card">
            <h2>Validation and review reasons</h2>
            {d.issues.length === 0 && !d.extraction?.reviewReasons.length && <p className="muted">No issues.</p>}
            {d.issues.length > 0 && (
              <table>
                <tbody>
                  {d.issues.map((i, j) => (
                    <tr key={j}><td><span className={`badge b-${i.severity}`}>{i.severity}</span></td><td className="mono">{i.field}</td><td className="small">{i.code}: {i.message}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
            {!!d.extraction?.reviewReasons.length && (
              <ul className="small" style={{ margin: "10px 0 0 16px", padding: 0 }}>
                {d.extraction.reviewReasons.map((r, i) => <li key={i}>{r}</li>)}
              </ul>
            )}
          </div>

          {/* ---------------------------------------------------------------- timings */}
          <div className="card">
            <h2>Processing timings</h2>
            <dl className="kv">
              <dt>Text method</dt><dd>{d.text ? `${d.text.method === "DIGITAL" ? "PDF text layer" : d.text.method === "OCR" ? "OCR (PaddleOCR, local)" : "PDF text + OCR"} · ${d.text.pageCount} page(s) · ${d.text.charCount} chars${d.text.ocrConfidence != null ? ` · OCR confidence ${d.text.ocrConfidence.toFixed(3)}` : ""}` : "–"}</dd>
              <dt>Queue waiting time</dt><dd>{fmtMs(d.timings.queueWaitMs)}</dd>
              <dt>PDF parsing</dt><dd>{fmtMs(d.timings.parseMs)}</dd>
              <dt>OCR</dt><dd>{d.timings.ocrMs ? fmtMs(d.timings.ocrMs) : "not needed"}</dd>
              <dt>AI inference</dt><dd>{fmtMs(d.timings.aiMs)} {d.timings.classifyMs != null && <span className="muted small">(classify {fmtMs(d.timings.classifyMs)}{d.timings.extractMs ? `, extract ${fmtMs(d.timings.extractMs)}` : ""})</span>}</dd>
              <dt>Total processing</dt><dd>{fmtMs(d.timings.processingMs)} {d.attempts > 1 && <span className="muted small">(last of {d.attempts} attempts)</span>}</dd>
              <dt>Gmail arrival → result</dt><dd>{fmtMs(d.timings.sinceEmailMs)} <span className="muted small">(includes ≤30 s polling delay; target ≤ 5 min)</span></dd>
            </dl>
            {d.extraction && (
              <p className="muted small" style={{ marginTop: 8 }}>
                {d.extraction.model} · {d.extraction.mode} · prompt {d.extraction.promptVersion} · {d.extraction.calls.map((c) => `${c.task}: ${fmtMs(c.latencyMs)}, ${c.usage.promptTokens ?? "?"}→${c.usage.outputTokens ?? "?"} tokens${c.attempts > 1 ? `, ${c.attempts} attempts` : ""}`).join(" · ")}
              </p>
            )}
          </div>

          {/* ---------------------------------------------------------------- classification */}
          {d.extraction?.classification && (
            <div className="card">
              <h2>AI classification</h2>
              <dl className="kv">
                <dt>Type</dt><dd>{d.extraction.classification.documentType}{d.forcedType && <> → <strong>{d.forcedType}</strong> (set by reviewer)</>}</dd>
                <dt>Model-reported confidence</dt><dd>{d.extraction.classification.confidence} <span className="muted small">(uncalibrated; never used to skip review)</span></dd>
                <dt>Language</dt><dd>{d.extraction.classification.language}</dd>
                <dt>Evidence</dt><dd className="small">{d.extraction.classification.evidence.join(" · ")}</dd>
              </dl>
            </div>
          )}

          {/* ---------------------------------------------------------------- source + history */}
          <div className="card">
            <h2>Source</h2>
            {d.emails.length === 0 && <p className="muted small">Registered locally (test upload), not from Gmail.</p>}
            {d.emails.map((e, i) => (
              <p key={i} className="small">UID {e.uid} · <strong>{e.subject}</strong> · {fmtTime(e.receivedAt)} · {e.from} · <span className={`badge b-${e.outcome}`}>{e.outcome}</span></p>
            ))}
            <p className="muted small mono">SHA-256 {d.sha256} · {(d.sizeBytes / 1024).toFixed(1)} KB · {d.mimeType}</p>
          </div>

          <div className="card">
            <h2>Correction and approval history</h2>
            <table>
              <tbody>
                {d.history.map((h, i) => (
                  <Fragment key={i}>
                    <tr>
                      <td className="small" style={{ whiteSpace: "nowrap" }}>{fmtTime(h.at)}</td>
                      <td className="small"><strong>{h.action}</strong></td>
                      <td className="small muted">{h.actor}</td>
                    </tr>
                    {h.action === "FIELDS_CORRECTED" && Array.isArray((h.details as { changes?: unknown[] })?.changes) && (
                      <tr><td /><td colSpan={2} className="small mono">
                        {((h.details as { changes: { field: string; from: unknown; to: unknown }[] }).changes).map((c, j) => <div key={j}>{c.field}: {JSON.stringify(c.from)} → {JSON.stringify(c.to)}</div>)}
                      </td></tr>
                    )}
                    {(h.action === "DOCUMENT_REJECTED" || h.action === "PROCESSING_FAILED" || h.action === "RECLASSIFIED") && (
                      <tr><td /><td colSpan={2} className="small muted">{JSON.stringify(h.details)}</td></tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
            {d.runs.length > 1 && <p className="muted small">{d.runs.length} analysis runs (latest shown).</p>}
          </div>

          {d.text && (
            <div className="card">
              <h2>
                Extracted text <button className="link small" onClick={() => setShowText(!showText)}>{showText ? "hide" : "show"}</button>
              </h2>
              {d.text.warnings.length > 0 && <div className="alert warn">{d.text.warnings.join(" · ")}</div>}
              {showText && <pre className="text">{d.text.text}</pre>}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
