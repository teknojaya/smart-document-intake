"use client";
import Link from "next/link";
import { useState } from "react";
import { fmtTime } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";

interface Email {
  id: string; uid: number; subject: string; from: string; receivedAt: string | null; ingestedAt: string; status: string; statusReason: string | null;
  attachments: { filename: string; detectedMime: string | null; sizeBytes: number; outcome: string; reason: string | null; document: { id: string; status: string; documentType: string | null } | null }[];
}

const EMAIL_STATUS: Record<string, string> = {
  PROCESSED: "Attachment(s) accepted",
  NO_ATTACHMENT: "Normal email (no attachment)",
  NO_SUPPORTED_ATTACHMENT: "No supported attachment",
  DUPLICATE_MESSAGE: "Duplicate message",
  TOO_LARGE: "Too large (not downloaded)",
  FAILED: "Could not be parsed",
  EXCLUDED: "Excluded by operator",
};
const OUTCOME: Record<string, string> = {
  REGISTERED: "Accepted",
  DUPLICATE: "Duplicate (same file already received)",
  IGNORED_INLINE: "Ignored (inline image)",
  REJECTED_TYPE: "Unsupported file type",
  REJECTED_SIZE: "Rejected (size)",
  BLOCKED: "Blocked by operator",
};

const FILTERS: [string, string, (e: Email) => boolean][] = [
  ["all", "All", () => true],
  ["noatt", "Without attachments", (e) => e.status === "NO_ATTACHMENT"],
  ["accepted", "Accepted attachments", (e) => e.attachments.some((a) => a.outcome === "REGISTERED")],
  ["dup", "Duplicates", (e) => e.status === "DUPLICATE_MESSAGE" || e.attachments.some((a) => a.outcome === "DUPLICATE")],
  ["unsupported", "Unsupported attachments", (e) => e.attachments.some((a) => ["REJECTED_TYPE", "REJECTED_SIZE", "IGNORED_INLINE"].includes(a.outcome))],
  ["unrelated", "Unrelated documents", (e) => e.attachments.some((a) => a.document?.status === "UNSUPPORTED" || a.document?.documentType === "OTHER")],
];

export default function EmailsPage() {
  const { data, error, updatedAt } = usePoll<Email[]>("/api/emails", 5000);
  const [filter, setFilter] = useState("all");
  const f = FILTERS.find(([k]) => k === filter)![2];
  return (
    <>
      <h1>
        Email ingestion history <span className="muted small">read-only Gmail label · auto-refresh 5 s · updated {updatedAt?.toLocaleTimeString()}</span>
      </h1>
      <p className="muted small">Every message under the label that carries the subject marker is recorded with a decision, including normal emails and files outside the supported scope. Nothing is silently dropped. Gmail itself is never modified.</p>
      <div className="tabs">
        {FILTERS.map(([k, l]) => (
          <button key={k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>
            {l} ({data ? data.filter(FILTERS.find(([x]) => x === k)![2]).length : "–"})
          </button>
        ))}
      </div>
      {error && <div className="alert error">{error}</div>}
      <div className="card" style={{ padding: 0, overflow: "auto" }}>
        <table>
          <thead>
            <tr><th>UID</th><th>Received</th><th>Subject / from</th><th>Email decision</th><th>Attachments → outcome → document</th></tr>
          </thead>
          <tbody>
            {data?.filter(f).map((e) => (
              <tr key={e.id}>
                <td className="mono">{e.uid}</td>
                <td className="small" style={{ whiteSpace: "nowrap" }}>{fmtTime(e.receivedAt)}</td>
                <td className="small">{e.subject}<div className="muted">{e.from}</div></td>
                <td className="small"><span className={`badge b-${e.status}`}>{e.status}</span><div className="muted">{EMAIL_STATUS[e.status]}</div>{e.statusReason && <div className="muted">{e.statusReason}</div>}</td>
                <td className="small">
                  {e.attachments.length === 0 && <span className="muted">–</span>}
                  {e.attachments.map((a, i) => (
                    <div key={i} style={{ marginBottom: 4 }}>
                      <span className="mono">{a.filename}</span> <span className="muted">({a.detectedMime ?? "unknown type"}, {(a.sizeBytes / 1024).toFixed(0)} KB)</span>{" "}
                      <span className={`badge b-${a.outcome}`}>{OUTCOME[a.outcome] ?? a.outcome}</span>
                      {a.reason && <span className="muted"> {a.reason}</span>}
                      {a.document && (
                        <> → <Link href={`/documents/${a.document.id}`}><span className={`badge b-${a.document.status}`}>{a.document.status}</span> {a.document.documentType ?? ""}</Link></>
                      )}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
            {data?.filter(f).length === 0 && <tr><td colSpan={5} className="muted">Nothing here yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}
