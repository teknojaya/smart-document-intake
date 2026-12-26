"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { fmtMs, fmtTime } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";

export interface DocRow {
  id: string;
  filename: string;
  mimeType: string;
  source: string;
  status: string;
  documentType: string | null;
  email: { subject: string; receivedAt: string | null; uid: number } | null;
  createdAt: string;
  textMethod: string | null;
  pages: number | null;
  timings: { queueWaitMs: number | null; processingMs: number | null; parseMs: number | null; ocrMs: number | null; aiMs: number | null; sinceEmailMs: number | null };
  validation: { errors: number; warnings: number; injection: boolean };
  edited: boolean;
  attempts: number;
  lastError: string | null;
  reviewedBy: string | null;
}

const FILTERS: [string, string][] = [
  ["", "All"],
  ["RECEIVED,QUEUED,PROCESSING", "In progress"],
  ["NEEDS_REVIEW", "Needs review"],
  ["APPROVED,EXPORTED", "Approved"],
  ["UNSUPPORTED", "Unrelated / unsupported"],
  ["FAILED", "Failed"],
  ["REJECTED", "Rejected"],
];

const METHOD: Record<string, string> = { DIGITAL: "PDF text", OCR: "OCR", MIXED: "PDF text + OCR" };

export default function DocumentsPage() {
  const router = useRouter();
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => setStatus(new URLSearchParams(window.location.search).get("status") ?? ""), []);
  const { data, error, updatedAt } = usePoll<DocRow[]>(status === null ? null : `/api/documents${status ? `?status=${status}` : ""}`, 3000);

  return (
    <>
      <h1>
        Documents <span className="muted small">auto-refresh 3 s · updated {updatedAt?.toLocaleTimeString()}</span>
      </h1>
      <div className="tabs">
        {FILTERS.map(([v, l]) => (
          <button key={v} className={status === v ? "on" : ""} onClick={() => { setStatus(v); window.history.replaceState(null, "", v ? `?status=${v}` : "/documents"); }}>
            {l}
          </button>
        ))}
      </div>
      {error && <div className="alert error">{error}</div>}
      <div className="card" style={{ padding: 0, overflow: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>File</th>
              <th>Type (AI)</th>
              <th>Email subject / received</th>
              <th>Status</th>
              <th>Text</th>
              <th>Queue wait</th>
              <th>Processing</th>
              <th>Email → result</th>
              <th>Validation</th>
              <th>Review</th>
            </tr>
          </thead>
          <tbody>
            {data?.length === 0 && (
              <tr><td colSpan={10} className="muted">No documents yet. Send an email with the subject marker to the Gmail label; it appears here within about 30 s.</td></tr>
            )}
            {data?.map((d) => (
              <tr key={d.id} className="clickable" onClick={() => router.push(`/documents/${d.id}`)}>
                <td><Link href={`/documents/${d.id}`}>{d.filename}</Link><div className="muted small">{d.source === "UPLOAD" ? "local test upload" : `Gmail UID ${d.email?.uid ?? "?"}`}</div></td>
                <td>{d.documentType ?? <span className="muted">–</span>}</td>
                <td className="small">{d.email ? (<>{d.email.subject}<div className="muted">{fmtTime(d.email.receivedAt)}</div></>) : <span className="muted">{fmtTime(d.createdAt)}</span>}</td>
                <td>
                  <span className={`badge b-${d.status}`}>{d.status}</span>
                  {d.attempts > 1 && <div className="muted small">attempt {d.attempts}</div>}
                  {d.lastError && <div className="small" style={{ color: "#a61b1b", maxWidth: 220 }}>{d.lastError}</div>}
                </td>
                <td className="small">{d.textMethod ? `${METHOD[d.textMethod]} · ${d.pages} p.` : "–"}</td>
                <td className="small">{fmtMs(d.timings.queueWaitMs)}</td>
                <td className="small">{fmtMs(d.timings.processingMs)}{d.timings.ocrMs ? <div className="muted">OCR {fmtMs(d.timings.ocrMs)}</div> : null}</td>
                <td className="small">{fmtMs(d.timings.sinceEmailMs)}</td>
                <td className="small">
                  {d.validation.errors > 0 && <span className="badge b-error">{d.validation.errors} error(s)</span>}{" "}
                  {d.validation.warnings > 0 && <span className="badge b-warning">{d.validation.warnings} warning(s)</span>}
                  {d.validation.injection && <div><span className="badge b-error">injection?</span></div>}
                  {d.status !== "RECEIVED" && d.status !== "QUEUED" && d.status !== "PROCESSING" && !d.validation.errors && !d.validation.warnings && !d.validation.injection && <span className="muted">no issues</span>}
                </td>
                <td className="small">{d.reviewedBy ? d.reviewedBy.replace("user:", "") : d.edited ? "edited, not approved" : "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
