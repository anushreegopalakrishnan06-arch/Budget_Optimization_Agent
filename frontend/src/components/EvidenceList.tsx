import { useMemo } from 'react'
import type { EvidenceRef } from '../lib/types'

function groupKey(sourceId: string): string {
  const trimmed = sourceId.trim()
  if (trimmed === '') return 'unattributed'
  const slash = trimmed.indexOf('/')
  if (slash > 0) return trimmed.slice(0, slash)
  // Bare ids: the request row is worth its own bucket, everything else
  // (scopes, delivery and outcome reports, caps) is a record of the run.
  if (trimmed.startsWith('case_')) return 'request'
  return 'records'
}

/** Evidence grouped by the source-id prefix (request, campaign_briefs, ads, ...). */
export function EvidenceList({ evidence }: { evidence: EvidenceRef[] }) {
  const groups = useMemo(() => {
    const map = new Map<string, EvidenceRef[]>()
    for (const ref of evidence) {
      const key = groupKey(ref.source_id ?? '')
      const list = map.get(key)
      if (list) list.push(ref)
      else map.set(key, [ref])
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length)
  }, [evidence])

  if (evidence.length === 0) {
    return <p className="empty">No evidence references recorded for this plan.</p>
  }

  return (
    <div>
      {groups.map(([group, refs], index) => (
        <details className="evidence-group" key={group} open={index === 0}>
          <summary className="evidence-group__summary">
            <span>{group}</span>
            <span className="muted">
              {refs.length} {refs.length === 1 ? 'ref' : 'refs'}
            </span>
          </summary>
          <div className="evidence-list">
            {refs.map((ref, refIndex) => (
              <div className="evidence-item" key={`${ref.source_id}-${refIndex}`}>
                <span className="evidence-item__id">{ref.source_id ?? 'unknown'}</span>
                <span className="evidence-item__detail">{ref.detail ?? ''}</span>
              </div>
            ))}
          </div>
        </details>
      ))}
    </div>
  )
}
