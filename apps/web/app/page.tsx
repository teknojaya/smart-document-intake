"use client";
import Link from "next/link";
import { Fragment } from "react";
import { ago, api, fmtMs, fmtTime } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";

interface Dashboard {
  documents: { total: number; queued: number; processing: number; needsReview: number; approved: number; failed: number; unsupported: number; rejected: number; byType: Record<string, number> };
  emails: { total: number; byStatus: Record<string, number>; attachmentsByOutcome: Record<string, number> };
  gmail: {
    mailbox: string; subjectMarker: string; account: string; pollIntervalSeconds: number;
    paused: { reason: string; at: string } | null;
    pollRunning: boolean;
    lastPoll: { at: string; ok: boolean; skipped: string | null; error: string | null; durationMs: number | null; newEmails: number; documents: number } | null;
    lastSuccessfulPoll: { at: string; durationMs: number | null } | null;
  };
  queue: Record<string, number>;
  workers: { workerId: string; at: string; concurrency: number; pollingEnabled: boolean; lastJobAt: string | null }[];
  services: { ocr: { ok: boolean; detail: string }; llm: { ok: boolean; detail: string; model: string } };
  recent: { action: string; actor: string; createdAt: string; entityId: string }[];
}

const Stat = ({ n, label, href }: { n: number; label: string; href?: string }) => {
  const body = (
    <div className="stat">
      <div className="n">{n}</div>
      <div className="l">{label}</div>
    </div>
  );
  return href ? <Link href={href} style={{ color: "inherit", textDecoration: "none" }}>{body}</Link> : body;
};

export default function DashboardPage() {
  const { data: d, error, updatedAt, reload } = usePoll<Dashboard>("/api/dashboard", 3000);
  if (!d) return <p className="muted">{error ?? "Loading…"}</p>;
  const g = d.gmail;
  const workerOnline = d.workers.length > 0;
  // Connected = the most recent successful poll is recent (a skipped poll is not an error).
  const okRecent = !!g.lastSuccessfulPoll && Date.now() - new Date(g.lastSuccessfulPoll.at).getTime() < 3 * g.pollIntervalSeconds * 1000;
  const lastFailed = !!g.lastPoll && !g.lastPoll.ok && !g.lastPoll.skipped;
  const gmailState = g.paused ? "paused" : !workerOnline ? "worker offline" : lastFailed ? "error (retrying every poll)" : okRecent ? "connected" : g.lastPoll ? "no recent successful poll" : "waiting for first poll";
  const gmailDot = g.paused || lastFailed || !workerOnline ? "off" : okRecent ? "on" : "warn";
  const ab = d.emails.attachmentsByOutcome;
  return (
    <>
      <h1>
        Dashboard <span className="muted small">auto-refresh 3 s · updated {updatedAt?.toLocaleTimeString()}</span>
      </h1>
      {error && <div className="alert error">API: {error}</div>}
      <div className="grid">
        <Stat n={d.documents.total} label="Documents received" href="/documents" />
        <Stat n={d.documents.queued} label="Queued" href="/documents?status=RECEIVED,QUEUED" />
        <Stat n={d.documents.processing} label="Processing" href="/documents?status=PROCESSING" />
        <Stat n={d.documents.needsReview} label="Needs review" href="/documents?status=NEEDS_REVIEW" />
        <Stat n={d.documents.approved} label="Approved" href="/documents?status=APPROVED,EXPORTED" />
        <Stat n={d.documents.failed} label="Failed" href="/documents?status=FAILED" />
        <Stat n={d.documents.unsupported} label="Unrelated / unsupported" href="/documents?status=UNSUPPORTED" />
        <Stat n={d.documents.rejected} label="Rejected" href="/documents?status=REJECTED" />
      </div>
      <div className="row">
        <div className="card">
          <h2>Gmail ingestion</h2>
          <p>
            <span className={`dot ${gmailDot}`} />
            <strong>{gmailState}</strong>
          </p>
          <dl className="kv">
            <dt>Account</dt><dd className="mono">{g.account || "(not configured)"}</dd>
            <dt>Label (read-only)</dt><dd className="mono">{g.mailbox}</dd>
            <dt>Subject marker</dt><dd className="mono">{g.subjectMarker}</dd>
            <dt>Poll interval</dt><dd>{g.pollIntervalSeconds} s</dd>
            <dt>Last poll</dt><dd>{g.pollRunning && <span className="badge b-PROCESSING">polling now</span>} {g.lastPoll ? `${ago(g.lastPoll.at)} · ${g.lastPoll.ok ? "ok" : g.lastPoll.skipped ? "skipped (another poll running)" : "failed"} · ${fmtMs(g.lastPoll.durationMs)}` : "–"}</dd>
            <dt>Last successful poll</dt><dd>{g.lastSuccessfulPoll ? `${fmtTime(g.lastSuccessfulPoll.at)} (${ago(g.lastSuccessfulPoll.at)})` : "never"}</dd>
            {g.lastPoll?.error && (<><dt>Last error</dt><dd className="small">{g.lastPoll.error}</dd></>)}
          </dl>
          {g.paused && (
            <div className="alert error" style={{ marginTop: 10 }}>
              Polling paused: {g.paused.reason}
              <div style={{ marginTop: 6 }}>
                <button onClick={async () => { await api("/api/gmail/resume", { method: "POST" }); void reload(); }}>Resume polling</button>
              </div>
            </div>
          )}
          <div className="actions" style={{ marginTop: 10 }}>
            <button onClick={async () => { await api("/api/gmail/poll-now", { method: "POST" }); void reload(); }} disabled={!workerOnline}>Poll now</button>
            <Link href="/emails">Email ingestion history →</Link>
          </div>
        </div>
        <div className="card">
          <h2>Emails</h2>
          <dl className="kv">
            <dt>Emails seen</dt><dd>{d.emails.total}</dd>
            <dt>Without attachment</dt><dd>{d.emails.byStatus.NO_ATTACHMENT ?? 0}</dd>
            <dt>Only unsupported attachments</dt><dd>{d.emails.byStatus.NO_SUPPORTED_ATTACHMENT ?? 0}</dd>
            <dt>Attachments accepted</dt><dd>{ab.REGISTERED ?? 0}</dd>
            <dt>Duplicate attachments</dt><dd>{ab.DUPLICATE ?? 0}</dd>
            <dt>Unsupported / rejected files</dt><dd>{(ab.REJECTED_TYPE ?? 0) + (ab.REJECTED_SIZE ?? 0) + (ab.IGNORED_INLINE ?? 0)}</dd>
            <dt>Blocked by operator</dt><dd>{ab.BLOCKED ?? 0}</dd>
          </dl>
          <h2 style={{ marginTop: 14 }}>Documents by type (AI classification)</h2>
          <dl className="kv">
            {Object.entries(d.documents.byType).map(([k, v]) => (<Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>))}
          </dl>
        </div>
        <div className="card">
          <h2>Processing</h2>
          <dl className="kv">
            <dt>Worker</dt><dd><span className={`dot ${workerOnline ? "on" : "off"}`} />{workerOnline ? `${d.workers.length} online · concurrency ${d.workers[0]!.concurrency}` : "offline"}</dd>
            <dt>Queue</dt><dd>waiting {d.queue.waiting ?? 0} · active {d.queue.active ?? 0} · retry delayed {d.queue.delayed ?? 0} · failed {d.queue.failed ?? 0}</dd>
            <dt>OCR (PaddleOCR)</dt><dd><span className={`dot ${d.services.ocr.ok ? "on" : "off"}`} />{d.services.ocr.ok ? "available" : d.services.ocr.detail}</dd>
            <dt>LLM</dt><dd><span className={`dot ${d.services.llm.ok ? "on" : "off"}`} />{d.services.llm.model} {d.services.llm.ok ? "" : `· ${d.services.llm.detail}`}</dd>
          </dl>
          <h2 style={{ marginTop: 14 }}>Recent activity</h2>
          <table>
            <tbody>
              {d.recent.map((r, i) => (
                <tr key={i}>
                  <td className="small">{ago(r.createdAt)}</td>
                  <td className="small"><Link href={`/documents/${r.entityId}`}>{r.action}</Link></td>
                  <td className="small muted">{r.actor}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
