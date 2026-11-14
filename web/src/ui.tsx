/**
 * Shared layout primitives used by every page, so headers, figures and
 * empty states look and behave the same everywhere.
 */
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";

export function PageHeader({
  title,
  description,
  actions,
  crumbs,
  status,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** Breadcrumb trail: [label, href] pairs leading to this page. */
  crumbs?: [string, string][];
  /** Shown next to the title (e.g. a status badge). */
  status?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div style={{ minWidth: 0, flex: "1 1 320px" }}>
        {crumbs && crumbs.length > 0 && (
          <nav className="crumbs" aria-label="Breadcrumb">
            {crumbs.map(([label, href]) => (
              <span key={href} className="row" style={{ gap: 6 }}>
                <a href={href}>{label}</a>
                <ChevronRight aria-hidden="true" />
              </span>
            ))}
          </nav>
        )}
        <div className="title-row">
          <h1>{title}</h1>
          {status}
        </div>
        {description && <div className="sub">{description}</div>}
      </div>
      {actions && <div className="actions">{actions}</div>}
    </header>
  );
}

export interface Fact {
  label: string;
  value: ReactNode;
  unit?: string;
  tone?: "critical" | "warning";
}

/** A quiet row of figures separated by hairlines. */
export function Facts({ items }: { items: Fact[] }) {
  return (
    <dl className="facts">
      {items.map((f) => (
        <div key={f.label} className={`fact ${f.tone ?? ""}`}>
          <dt>{f.label}</dt>
          <dd>
            {f.value}
            {f.unit && <small>{f.unit}</small>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function EmptyState({ art, title, children, actions }: { art?: ReactNode; title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="card empty-hero">
      {art && <div className="empty-art" aria-hidden="true">{art}</div>}
      <h2>{title}</h2>
      {children && <p>{children}</p>}
      {actions && <div className="row">{actions}</div>}
    </div>
  );
}

/* --------------------------------------------------------------------------
   Illustrations. Drawn from the product's own vocabulary: a JSON response
   document, a schema diff, a heartbeat line. They use currentColor and the
   theme's tokens, so they work in light and dark without separate assets.
   -------------------------------------------------------------------------- */

/** A response document where one field was renamed: the problem Readback catches. */
export function ContractArt({ width = 220 }: { width?: number }) {
  const line = (y: number, w: number, x = 34, tone = "var(--border-strong)") => <rect x={x} y={y} width={w} height="6" rx="3" fill={tone} />;
  return (
    <svg width={width} viewBox="0 0 220 132" fill="none">
      <rect x="18" y="8" width="184" height="116" rx="10" fill="var(--surface-1)" stroke="var(--border-strong)" />
      <rect x="18" y="8" width="184" height="22" rx="10" fill="var(--surface-2)" />
      <rect x="18" y="22" width="184" height="8" fill="var(--surface-2)" />
      <circle cx="32" cy="19" r="3" fill="var(--border-strong)" />
      <rect x="42" y="16" width="56" height="6" rx="3" fill="var(--border-strong)" />
      <rect x="150" y="14" width="40" height="10" rx="5" fill="color-mix(in srgb, var(--good) 22%, transparent)" />
      {line(42, 10, 30, "var(--text-muted)")}
      {line(56, 48)}{line(56, 62, 88)}
      {line(70, 40)}{line(70, 50, 80)}
      {/* the renamed field: removed (red) and added (green) */}
      <rect x="26" y="81" width="168" height="12" rx="3" fill="color-mix(in srgb, var(--critical) 12%, transparent)" />
      <rect x="30" y="84" width="4" height="6" rx="1" fill="var(--critical)" />
      {line(84, 30, 40, "var(--critical)")}{line(84, 64, 76, "color-mix(in srgb, var(--critical) 45%, transparent)")}
      <rect x="26" y="95" width="168" height="12" rx="3" fill="color-mix(in srgb, var(--good) 12%, transparent)" />
      <rect x="30" y="98" width="4" height="6" rx="1" fill="var(--good)" />
      {line(98, 46, 40, "var(--good)")}{line(98, 52, 92, "color-mix(in srgb, var(--good) 45%, transparent)")}
      {line(112, 10, 30, "var(--text-muted)")}
    </svg>
  );
}

/** A flat, steady heartbeat: nothing is wrong. */
export function QuietArt({ width = 200 }: { width?: number }) {
  return (
    <svg width={width} viewBox="0 0 200 80" fill="none">
      <path d="M4 48h52l8-18 10 34 8-16h114" stroke="var(--border-strong)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M140 48h56" stroke="var(--good)" strokeWidth="2.5" strokeLinecap="round" />
      <circle cx="140" cy="48" r="11" fill="var(--surface-1)" stroke="var(--good)" strokeWidth="2" />
      <path d="M135 48.5l3.5 3.5 6.5-7" stroke="var(--good)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A stack of specification sheets. */
export function SpecArt({ width = 180 }: { width?: number }) {
  return (
    <svg width={width} viewBox="0 0 180 110" fill="none">
      <rect x="58" y="10" width="86" height="92" rx="8" fill="var(--surface-2)" stroke="var(--border-strong)" />
      <rect x="44" y="18" width="86" height="88" rx="8" fill="var(--surface-1)" stroke="var(--border-strong)" />
      <text x="56" y="44" fill="var(--text-muted)" fontFamily="var(--mono)" fontSize="15">{"{"}</text>
      <rect x="68" y="50" width="42" height="5" rx="2.5" fill="var(--border-strong)" />
      <rect x="68" y="62" width="30" height="5" rx="2.5" fill="var(--accent)" opacity="0.7" />
      <rect x="68" y="74" width="48" height="5" rx="2.5" fill="var(--border-strong)" />
      <text x="56" y="98" fill="var(--text-muted)" fontFamily="var(--mono)" fontSize="15">{"}"}</text>
    </svg>
  );
}
