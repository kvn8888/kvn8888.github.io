'use client'
import { useState, useEffect } from 'react'
const endpoint = '/api/jobs/alerts'
const control =
  'rounded-full border border-glass-border px-3 py-1.5 text-xs cursor-pointer hover:bg-foreground/10 disabled:opacity-40'
type Account = { mailbox: string; enabled: number; heartbeat: string | null; stats: string | null }
type Message = {
  message: string
  mailbox: string
  provider: string
  received: string
  version: string
  status: string
  reason: string | null
  card_count: number
  created_count: number
  records: string
}
type Data = {
  clients: Account[]
  counts: { status: string; n: number; cards: number; created: number }[]
  recent: Message[]
}
const date = (s: string) => new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
export default function JobAlerts() {
  const [data, setData] = useState<Data | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let active = true
    fetch(endpoint, { cache: 'no-store' })
      .then(async (r) => {
        if (!r.ok) throw Error()
        const d = await r.json()
        if (active) {
          setData(d)
          setError('')
        }
      })
      .catch(() => {
        if (active) setError('Could not load the ingestion log.')
      })
    return () => {
      active = false
    }
  }, [refresh])
  async function toggle(c: Account) {
    setBusy(true)
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: c.enabled ? 'pause' : 'resume', mailbox: c.mailbox }),
      })
      if (!r.ok) throw Error()
      setRefresh((x) => x + 1)
    } catch {
      setError('Change not confirmed. Refresh to check.')
    } finally {
      setBusy(false)
    }
  }
  const total = (col: 'n' | 'cards' | 'created', status?: string) =>
    data?.counts.reduce((n, c) => n + (!status || status === c.status ? c[col] : 0), 0) ?? 0
  return (
    <div className="space-y-5 p-5 text-sm sm:p-7">
      <div className="flex justify-between gap-3">
        <header>
          <h2 className="text-lg font-medium">Job alerts</h2>
          <p className="mt-1 text-foreground/60">
            New listings enter Opportunities, never Applications. Review and error messages stay in Gmail.
          </p>
        </header>
        <button className={control + ' self-start'} onClick={() => setRefresh((x) => x + 1)}>
          Refresh
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
            {[
              ['Messages', total('n')],
              ['Job cards', total('cards')],
              ['New opportunities', total('created')],
              ['Archived', total('n', 'archived')],
              ['Needs review', total('n', 'review') + total('n', 'error')],
            ].map(([name, value]) => (
              <div key={name} className="rounded-xl border border-glass-border p-3">
                <p className="text-xs text-foreground/60">{name}</p>
                <p className="text-xl font-medium">{value}</p>
              </div>
            ))}
          </div>
          <section className="grid gap-3 sm:grid-cols-2">
            {['personal', 'rit'].map((box) => {
              const c = data.clients.find((r) => r.mailbox === box)
              return (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg bg-foreground/5 p-3"
                  key={box}
                >
                  <div>
                    <strong>{box === 'rit' ? 'RIT' : 'Personal'}</strong> ·{' '}
                    {!c ? 'Not connected' : c.enabled ? 'Ingestion allowed' : 'Paused'}
                    <p className="text-xs text-foreground/60">
                      {c?.heartbeat ? 'Last run ' + date(c.heartbeat) : 'No hourly run recorded'}
                    </p>
                  </div>
                  {c && (
                    <button className={control} disabled={busy} onClick={() => toggle(c)}>
                      {c.enabled ? 'Pause' : 'Resume'}
                    </button>
                  )}
                </div>
              )
            })}
          </section>
          <section className="space-y-2">
            <h3 className="font-medium">Latest messages</h3>
            <p className="text-xs text-foreground/60">
              Ready means the tracker verified every listing. Archived means Gmail confirmed the label change.
              A board listing does not verify an employer application link.
            </p>
            {!data.recent.length && <p>No alerts processed yet.</p>}
            {data.recent.map((m) => (
              <details className="border-t border-glass-border py-3" key={m.mailbox + m.message}>
                <summary className="cursor-pointer">
                  <span className="font-medium capitalize">{m.provider}</span> · {m.mailbox} ·{' '}
                  {date(m.received)} · {m.card_count} cards · {m.created_count} new ·{' '}
                  <strong>{m.status}</strong>
                  {m.reason ? ' (' + m.reason.replaceAll('_', ' ') + ')' : ''}
                </summary>
                <p className="mt-2 text-xs text-foreground/60">
                  Gmail message {m.message} · {m.version}
                </p>
                <ul className="mt-2 space-y-1 text-xs break-all">
                  {JSON.parse(m.records).map(
                    (r: { source_id: string; collection_id: string; resolved: boolean }, i: number) => (
                      <li key={i}>
                        {r.source_id} → {r.collection_id} ·{' '}
                        {r.resolved ? 'identified' : 'external verification needed'}
                      </li>
                    ),
                  )}
                </ul>
              </details>
            ))}
          </section>
        </>
      )}
    </div>
  )
}
