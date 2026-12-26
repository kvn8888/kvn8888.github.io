'use client'

import { useCallback, useEffect, useState } from 'react'

const url = '/api/jobs/evidence'
type Item = {
  id: string
  kind: 'resume' | 'posting'
  revision: number | null
  name: string
  bytes: number
  sha256: string
  created_at: string
  provenance: string
  source_url: string | null
  observed_at: string | null
}
type Link = { basis: string; note: string; evidence_id: string; kind: Item['kind'] }
type Registry = { resumes: Item[]; postings: Item[]; links: Link[]; pending: number }
const button =
  'rounded-full px-3 py-1.5 border border-glass-border hover:bg-foreground/10 disabled:opacity-40 cursor-pointer text-xs'
const field = 'bg-background text-foreground border border-glass-border rounded-lg p-2 text-sm min-w-0'
const date = (s: string) => new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export function useEvidenceAccess() {
  const [allowed, setAllowed] = useState(false)
  useEffect(() => {
    fetch(`${url}?access=1`, { cache: 'no-store' })
      .then(async (r) => {
        if (r.ok && (await r.json()).enabled) setAllowed(true)
      })
      .catch(() => {})
  }, [])
  return allowed
}
export function EvidenceDetails(props: { application?: number; collection?: string }) {
  const allowed = useEvidenceAccess()
  const [open, setOpen] = useState(false)
  return allowed ? (
    <details
      className="rounded-xl border border-glass-border p-3"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer text-sm font-medium">Private evidence</summary>
      {open && <JobEvidence {...props} />}
    </details>
  ) : null
}
export default function JobEvidence({
  application,
  collection,
}: {
  application?: number
  collection?: string
}) {
  const query = application
    ? `?application_id=${application}`
    : collection
      ? `?collection_id=${collection}`
      : ''
  const [data, setData] = useState<Registry | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState('')
  const [selected, setSelected] = useState(''),
    [note, setNote] = useState(''),
    [basis, setBasis] = useState('user_confirmed')
  const load = useCallback(async () => {
    const r = await fetch(url + query, { cache: 'no-store' })
    if (!r.ok) throw Error('Could not load the private archive.')
    setData(await r.json())
  }, [query])
  useEffect(() => {
    void load().catch((e) => setMessage(e.message))
  }, [load])
  async function submit(body: FormData | Record<string, unknown>) {
    setBusy(true)
    setMessage('')
    try {
      const r = await fetch(url, {
        method: 'POST',
        ...(body instanceof FormData
          ? { body }
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      })
      const result = await r.json()
      if (!r.ok) throw Error(result.error || 'Archive unavailable.')
      setSelected('')
      setNote('')
      setMessage(
        result.failed
          ? 'Some snapshots are still queued. Retry later.'
          : body instanceof FormData
            ? result.created
              ? 'Résumé version saved.'
              : 'Identical PDF already archived. No new version created.'
            : body.action === 'link'
              ? 'Link saved.'
              : `${result.created} new snapshots saved. ${result.pending} queued.`,
      )
      await load()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Could not save evidence.')
    } finally {
      setBusy(false)
    }
  }
  const render = (item: Item) => {
    const linked = data?.links.find((l) => l.evidence_id === item.id)
    const pinned = data?.links.some((l) => l.kind === item.kind)
    const pdf = item.kind === 'resume'
    return (
      <li key={item.id} className="py-3 space-y-2 border-t border-glass-border">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium break-words min-w-0 flex-auto">
            {!pdf && `v${item.revision} · `}
            {item.name}
          </span>
          {linked && (
            <span className="text-xs rounded-full bg-foreground/10 px-2 py-1">
              {collection ? 'Planned' : linked.basis === 'receipt' ? 'Receipt verified' : 'User confirmed'}
            </span>
          )}
          <a className={button} href={`${url}?download=${item.id}`} download>
            Download {pdf ? 'PDF' : 'JSON'}
          </a>
          {!linked && ((collection && pdf) || (application && !pinned)) && (
            <button
              className={button}
              disabled={busy}
              onClick={() => {
                setSelected(selected === item.id ? '' : item.id)
                setNote('')
              }}
            >
              {selected === item.id ? 'Cancel' : collection ? 'Plan to use' : 'Verify use'}
            </button>
          )}
        </div>
        <div className="text-xs text-foreground/60 break-words">
          {pdf
            ? 'Uploaded'
            : item.provenance === 'tracker_inventory'
              ? 'Tracker copy saved'
              : 'Tracker change saved'}{' '}
          {date(item.created_at)} · {Math.ceil(item.bytes / 1024)} KB ·{' '}
          <span title={item.sha256}>SHA-256 {item.sha256.slice(0, 12)}</span>
          {item.observed_at && ` · Last seen ${date(item.observed_at)}`}
        </div>
        {linked && <p className="text-xs break-words">{linked.note}</p>}
        {selected === item.id && (
          <form
            className="flex flex-col gap-2 items-start"
            onSubmit={(e) => {
              e.preventDefault()
              void submit({
                action: 'link',
                evidence_id: item.id,
                ...(application
                  ? { application_id: application, basis }
                  : { collection_id: collection, basis: 'planned' }),
                note,
              })
            }}
          >
            {application && (
              <>
                <p>
                  Only confirm if this exact version was used for application #{application}. This link is
                  permanent.
                </p>
                <select
                  className={field}
                  aria-label="Verification source"
                  value={basis}
                  onChange={(e) => setBasis(e.target.value)}
                >
                  <option value="user_confirmed">I confirm this exact version</option>
                  <option value="receipt">A receipt identifies this version</option>
                </select>
              </>
            )}
            <input
              aria-label="Evidence note"
              className={field + ' w-full'}
              required
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={application ? 'How was this exact version verified?' : 'Why choose this résumé?'}
            />
            <button className={button} disabled={busy || !note.trim()}>
              {application ? 'Confirm and pin' : 'Save as planned'}
            </button>
          </form>
        )}
      </li>
    )
  }
  return (
    <div className={`space-y-5 text-sm ${query ? 'pt-4' : 'p-5 sm:p-7'}`}>
      {!query && (
        <header className="space-y-1">
          <h2 className="text-lg font-medium">Private evidence</h2>
          <p className="text-foreground/60">
            Identical PDFs share a version. Open an opportunity to plan a résumé or an application to verify
            what you submitted.
          </p>
        </header>
      )}
      {application && (
        <p className="text-foreground/70">
          Only verified versions are pinned to application #{application}. Related postings and uploaded PDFs
          alone do not prove what was submitted.
        </p>
      )}
      {collection && (
        <button
          className={button}
          disabled={busy}
          onClick={() => submit({ action: 'snapshot', collection_id: collection })}
        >
          Snapshot full posting
        </button>
      )}
      {!query && (
        <form
          className="flex flex-wrap items-center gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            const form = e.currentTarget
            void submit(new FormData(form))
            form.reset()
          }}
        >
          <input
            className="max-w-full file:mr-3 file:rounded-full file:bg-foreground/10 file:px-3 file:py-2 file:text-foreground text-xs"
            type="file"
            required
            name="file"
            accept="application/pdf,.pdf"
            aria-label="Résumé PDF"
          />
          <button className={button} disabled={busy}>
            Archive PDF
          </button>
          <span className="text-xs text-foreground/60">4 MiB max</span>
        </form>
      )}
      {!!data?.pending && !query && (
        <button className={button} disabled={busy} onClick={() => submit({ action: 'drain' })}>
          Retry queued snapshots ({data.pending})
        </button>
      )}
      {(busy || message) && <p role="status">{busy ? 'Saving…' : message}</p>}
      {data && (
        <>
          <section>
            <h3 className="font-medium mb-2">Résumé versions ({data.resumes.length})</h3>
            <ul>{data.resumes.map(render)}</ul>
          </section>
          <section>
            <h3 className="font-medium">{query ? 'Posting snapshots' : 'Recent posting snapshots'}</h3>
            <p className="mt-1 mb-3 text-xs text-foreground/60">
              These preserve the tracker’s full text, not a fresh employer verification.
              {!query && ' Showing up to 30.'}
            </p>
            {data.postings.length ? <ul>{data.postings.map(render)}</ul> : <p>No snapshots recorded.</p>}
          </section>
        </>
      )}
    </div>
  )
}
