"use client";
import Link from "next/link";
import { ago, fmtMs, fmtTime } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";

interface QueueInfo {
  counts: Record<string, number>;
  failed: { jobId: string; documentId: string; attemptsMade: number; failedReason: string; finishedOn: string | null }[];
  workers: { workerId: string; pid: number; startedAt: string; at: string; concurrency: number; pollingEnabled: boolean; pollIntervalSeconds: number; lastJobAt: string | null }[];
  pollRuns: { id: string; startedAt: string; ok: boolean; skipped: string | null; error: string | null; candidates: number; newEmails: number; documents: number; durationMs: number | null }[];
  paused: { reason: string; at: string } | null;
  concurrency: number; attempts: number; backoffMs: number;
}

export default function QueuePage() {
  const { data: q, error } = usePoll<QueueInfo>("/api/queue", 3000);
  if (!q) return <p className="muted">{error ?? "Loading…"}</p>;
  return (
    <>
      <h1>Queue &amp; workers</h1>
      <div className="grid">
        {["waiting", "active", "delayed", "failed", "completed"].map((k) => (
          <div className="stat" key={k}><div className="n">{q.counts[k] ?? 0}</div><div className="l">{k === "delayed" ? "waiting to retry" : k}</div></div>
        ))}
      </div>
      <div className="row">
        <div className="card">
          <h2>Workers</h2>
          {q.workers.length === 0 && <div className="alert error">No worker heartbeat. Start the worker (see README).</div>}
          {q.workers.map((w) => (
            <dl className="kv" key={w.workerId}>
              <dt>Worker</dt><dd className="mono">{w.workerId}</dd>
              <dt>Heartbeat</dt><dd><span className="dot on" />{ago(w.at)}</dd>
              <dt>Started</dt><dd>{fmtTime(w.startedAt)}</dd>
              <dt>Concurrency</dt><dd>{w.concurrency} document(s) at a time</dd>
              <dt>Gmail polling</dt><dd>{w.pollingEnabled ? `every ${w.pollIntervalSeconds} s` : "disabled"}</dd>
              <dt>Last job</dt><dd>{ago(w.lastJobAt)}</dd>
            </dl>
          ))}
          <p className="muted small" style={{ marginTop: 10 }}>Retries: up to {q.attempts} attempts, exponential backoff from {fmtMs(q.backoffMs)}. Retryable: OCR/LLM unavailable or timed out. Not retryable: encrypted or invalid PDF, page limit.</p>
        </div>
        <div className="card">
          <h2>Failed jobs</h2>
          {q.failed.length === 0 && <p className="muted">None.</p>}
          <table>
            <tbody>
              {q.failed.map((f) => (
                <tr key={f.jobId}>
                  <td className="small"><Link href={`/documents/${f.documentId}`}>document</Link></td>
                  <td className="small">{f.attemptsMade} attempt(s)</td>
                  <td className="small">{f.failedReason}</td>
                  <td className="small muted">{fmtTime(f.finishedOn)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="card">
        <h2>Gmail poll runs (latest 20)</h2>
        {q.paused && <div className="alert error">Polling paused: {q.paused.reason}</div>}
        <table>
          <thead><tr><th>Started</th><th>Result</th><th>Matching messages</th><th>New emails</th><th>New documents</th><th>Duration</th></tr></thead>
          <tbody>
            {q.pollRuns.map((p) => (
              <tr key={p.id}>
                <td className="small">{fmtTime(p.startedAt)}</td>
                <td className="small">{p.ok ? <span className="badge b-ok">ok</span> : p.skipped ? <span className="badge b-warning">skipped: {p.skipped}</span> : p.error ? <span className="badge b-error" title={p.error}>failed</span> : <span className="badge">running</span>}{p.error && <div className="muted">{p.error}</div>}</td>
                <td className="small">{p.candidates}</td>
                <td className="small">{p.newEmails}</td>
                <td className="small">{p.documents}</td>
                <td className="small">{fmtMs(p.durationMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
