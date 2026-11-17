/**
 * The metric block both scanning surfaces show — a camera scanner's debug
 * overlay and a room's recognition debug block. The rows come from
 * `scanMetricSections` / `scanMetricHeadline` (debug-metrics.ts), so this is
 * presentation only: two variants, because a camera scanner paints over a live
 * camera on a black ground while the room block sits on a themed app surface,
 * and a theme token on the camera would go dark-on-black in light mode.
 *
 * Lives in scan-core rather than a UI primitives package because it reads
 * scan-core's types, and a domain-free primitive layer should not depend on
 * this package. The host's Tailwind setup must scan this directory for the
 * classnames it uses.
 */
import {
  scanMetricHeadline,
  scanMetricSections,
  type MetricRow,
  type MetricTone,
  type ScanMetricsInput,
} from '../debug-metrics'

export type ScanMetricsVariant = 'overlay' | 'surface'

const VARIANT: Record<
  ScanMetricsVariant,
  {
    title: string
    note: string
    label: string
    value: string
    divider: string
    /** Two columns on the 22.5rem camera overlay; four on a host's full-width surface. */
    columns: string
    tone: Record<MetricTone, string>
  }
> = {
  overlay: {
    title: 'text-white',
    note: 'text-gray-500',
    label: 'text-gray-500',
    value: 'text-white',
    divider: 'border-white/10',
    columns: 'grid-cols-2',
    tone: {
      default: 'text-white',
      good: 'text-emerald-400',
      warn: 'text-amber-400',
      bad: 'text-red-400',
      muted: 'text-gray-400',
    },
  },
  surface: {
    title: 'text-foreground',
    note: 'text-muted-foreground',
    label: 'text-muted-foreground',
    value: 'text-foreground',
    divider: 'border-border',
    columns: 'grid-cols-2 md:grid-cols-4',
    tone: {
      default: 'text-foreground',
      good: 'text-emerald-600 dark:text-emerald-400',
      warn: 'text-amber-600 dark:text-amber-400',
      bad: 'text-red-600 dark:text-red-400',
      muted: 'text-muted-foreground',
    },
  },
}

/**
 * The tone REPLACES the base value colour instead of joining it: two text
 * colour utilities on one element are resolved by their order in the generated
 * stylesheet, not in the className (a scanner's control badge was bitten by
 * exactly that once).
 */
function valueClass(v: (typeof VARIANT)[ScanMetricsVariant], tone: MetricTone | undefined): string {
  return tone && tone !== 'default' ? v.tone[tone] : v.value
}

export interface ScanMetricsProps {
  input: ScanMetricsInput
  variant: ScanMetricsVariant
  className?: string
}

/** Every section, two columns of label/value rows, one bordered block per section. */
export function ScanMetrics({ input, variant, className }: ScanMetricsProps) {
  const v = VARIANT[variant]
  // The input is a fresh literal on every render of the owner (FPS readings
  // change every second anyway); memoising on it would never hit, and the
  // builder is a dozen string formats.
  const sections = scanMetricSections(input)
  return (
    <div className={className}>
      {sections.map((section) => (
        <section key={section.title} className={`border-t ${v.divider} px-3 py-2`}>
          <p className="mb-1 flex items-baseline justify-between gap-2">
            <span className={`font-medium ${v.title}`}>{section.title}</span>
            {section.note && <span className={v.note}>{section.note}</span>}
          </p>
          <div className={`grid ${v.columns} gap-x-4 gap-y-0.5`}>
            {section.rows.map((row) => (
              <p key={row.label} className="flex min-w-0 items-baseline justify-between gap-2">
                <span className={`shrink-0 ${v.label}`}>{row.label}</span>
                <span className={`truncate font-medium tabular-nums ${valueClass(v, row.tone)}`} title={row.value}>
                  {row.value}
                </span>
              </p>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

/** The five headline numbers on one line, for the collapsed scanner panel. */
export function ScanMetricsStrip({ input, variant, className }: ScanMetricsProps) {
  const v = VARIANT[variant]
  const rows = scanMetricHeadline(input)
  return (
    <p className={`flex flex-wrap items-baseline gap-x-3 gap-y-0.5 ${className ?? ''}`}>
      {rows.map((row: MetricRow) => (
        <span key={row.label} className="flex items-baseline gap-1">
          <span className={v.label}>{row.label}</span>
          <span className={`font-medium tabular-nums ${valueClass(v, row.tone)}`}>{row.value}</span>
        </span>
      ))}
    </p>
  )
}
