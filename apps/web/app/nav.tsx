"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { api } from "@/lib/api";

const LINKS = [
  ["/", "Dashboard"],
  ["/documents", "Documents"],
  ["/emails", "Email ingestion"],
  ["/queue", "Queue & workers"],
] as const;

export function Nav() {
  const path = usePathname();
  if (path.startsWith("/login")) return null;
  return (
    <header className="nav">
      <strong>Smart Document Intake</strong>
      <span className="env">local prototype · synthetic data</span>
      <nav>
        {LINKS.map(([href, label]) => (
          <Link key={href} href={href} className={(href === "/" ? path === "/" : path.startsWith(href)) ? "active" : ""}>
            {label}
          </Link>
        ))}
      </nav>
      <button
        className="link"
        onClick={async () => {
          await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
          window.location.href = "/login";
        }}
      >
        Sign out
      </button>
    </header>
  );
}
