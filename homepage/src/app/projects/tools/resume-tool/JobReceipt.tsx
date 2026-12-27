'use client'
import { useEffect, useState } from 'react'
import { useEvidenceAccess } from './JobEvidence'

const url = '/api/jobs/receipts'
const btn =
  'cursor-pointer rounded-full border border-glass-border px-3 py-1.5 text-xs hover:bg-foreground/10 disabled:opacity-40'
const input = 'w-full rounded-lg border border-glass-border bg-background px-3 py-2 text-sm text-foreground'
const stamp = (s: string) =>
  new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const label = (s: string) => s.replaceAll('_', ' ')
type Capture = { id: string; revision: number; stage: string; captured_at: string }
type Answer = { index: number; question: string; answer: unknown; type: string }
type Manual = { question: string; answer: string }
type Review = { entry: Capture; fields: Answer[]; gaps: string[] }
type Version = {
  revision: number
  sha256: string
  confirmation: string
  recorded_at: string
  answer_count: number
  coverage: string
  resume_id: string | null
  posting_id: string | null
}
type Current = {
  application: { id: number; company: string; role: string; submitted_at: string | null; date: string }
  workflow: string | null
  source: string
  origin_at: string | null
  opportunity: { status_notes: string | null } | null
  pins: { kind: string; id: string; name: string }[]
  captures: Capture[]
  history: Version[]
}
type Saved = {
  source: string
  confirmation: { kind: string; note: string; resolved_kind: string }
  answers: { basis: string | null; note: string; coverage: string; captures: Review[]; manual: Manual[] }
  gaps: string[]
}
const show = (a: unknown) => (typeof a === 'string' ? a : JSON.stringify(a))
async function request<T>(query: string, body?: unknown): Promise<T> {
  const res = await fetch(url + query, {
    cache: 'no-store',
    ...(body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  })
  const data = await res.json()
  if (!res.ok) throw Error(data.error || 'Receipt request failed')
  return data
}
const message = (e: unknown) => (e instanceof Error ? e.message : 'Unable to load evidence.')
function Fields({ rows }: { rows: Manual[] }) {
  return (
    <ol className="space-y-3">
      {rows.map((f, i) => (
        <li key={i} className="border-l-2 border-glass-border pl-3">
          <p className="font-medium">{f.question}</p>
          <p className="whitespace-pre-wrap text-foreground/75">{f.answer}</p>
        </li>
      ))}
    </ol>
  )
}
function Editor({ data, previous, done }: { data: Current; previous: Saved | null; done: () => void }) {
  const [kind, setKind] = useState(previous?.confirmation.kind ?? (data.workflow ? 'workflow' : '')),
    [proof, setProof] = useState(previous?.confirmation.note ?? '')
  const [coverage, setCoverage] = useState(previous?.answers.coverage ?? 'unknown'),
    [basis, setBasis] = useState(previous?.answers.basis ?? ''),
    [note, setNote] = useState(previous?.answers.note ?? '')
  const [manual, setManual] = useState<Manual[]>(previous?.answers.manual ?? [])
  const [checked, setChecked] = useState<Record<string, number[]>>(() =>
    Object.fromEntries(
      (previous?.answers.captures ?? []).map((c) => [c.entry.id, c.fields.map((f) => f.index)]),
    ),
  )
  const [review, setReview] = useState<Review | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [attest, setAttest] = useState(false)
  const selections = Object.entries(checked)
    .filter(([, indices]) => indices.length)
    .map(([id, indices]) => ({ id, indices }))
  const count = selections.reduce((n, c) => n + c.indices.length, manual.length)
  async function inspect(id: string) {
    setError('')
    setBusy(true)
    setReview(null)
    try {
      if (id) setReview(await request<Review>(`?application_id=${data.application.id}&capture=${id}`))
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  async function save() {
    setBusy(true)
    setError('')
    try {
      await request('', {
        application_id: data.application.id,
        base_revision: data.history[0]?.revision ?? 0,
        source: data.source,
        confirmation: { kind, note: proof },
        answers: {
          coverage,
          basis: coverage === 'unknown' ? null : basis,
          note: coverage === 'unknown' ? '' : note,
          selections,
          manual,
        },
      })
      done()
    } catch (e) {
      setError(message(e))
      setBusy(false)
    }
  }
  return (
    <form
      className="space-y-3 rounded-lg bg-foreground/[0.03] p-4"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
      onChange={(e) => {
        if (e.target.getAttribute('name') !== 'attest') setAttest(false)
      }}
    >
      <h4 className="font-medium">Submission confirmation</h4>
      <select
        aria-label="Confirmation source"
        required
        className={input}
        value={kind}
        onChange={(e) => setKind(e.target.value)}
      >
        <option value="">Select evidence</option>
        {data.workflow && <option value="workflow">Recorded workflow: {label(data.workflow)}</option>}
        <option value="ats_receipt">Employer receipt or success page</option>
        <option value="user_confirmed">I confirm submission</option>
      </select>
      <input
        className={input}
        aria-label="Confirmation note"
        required={kind !== 'workflow'}
        maxLength={1000}
        value={proof}
        onChange={(e) => setProof(e.target.value)}
        placeholder="Source, reference or confirmation note"
      />
      <h4 className="font-medium">Exact submitted answers ({count})</h4>
      <p className="text-xs text-foreground/65">
        Select only answers you can verify word for word. A draft is not evidence of submission. Omit
        sensitive disclosures, signatures and security fields.
      </p>
      {!!data.captures.length && (
        <select
          aria-label="Review capture"
          className={input}
          defaultValue=""
          disabled={busy}
          onChange={(e) => void inspect(e.target.value)}
        >
          <option value="">Review saved answers</option>
          {data.captures.map((c) => (
            <option key={c.id} value={c.id}>
              {stamp(c.captured_at)} · v{c.revision} · {c.stage} · {checked[c.id]?.length || 0} selected
            </option>
          ))}
        </select>
      )}
      {review && (
        <div className="max-h-80 space-y-3 overflow-y-auto rounded-lg border border-glass-border p-3">
          {review.gaps.map((g, i) => (
            <p key={i} className="text-xs text-foreground/60">
              {g}
            </p>
          ))}
          {!review.fields.length && <p>No eligible fields in this capture.</p>}
          {review.fields.map((f) => {
            const id = review.entry.id,
              values = checked[id] || []
            return (
              <label key={f.index} className="flex items-start gap-2">
                <input
                  className="mt-1"
                  type="checkbox"
                  checked={values.includes(f.index)}
                  onChange={(e) =>
                    setChecked({
                      ...checked,
                      [id]: e.target.checked ? [...values, f.index] : values.filter((v) => v !== f.index),
                    })
                  }
                />
                <span>
                  {f.question}
                  <span className="block whitespace-pre-wrap text-foreground/65">{show(f.answer)}</span>
                </span>
              </label>
            )
          })}
        </div>
      )}
      {manual.map((f, i) => (
        <div key={i} className="space-y-1">
          <input
            className={input}
            required
            aria-label="Exact question"
            placeholder="Exact question"
            value={f.question}
            onChange={(e) =>
              setManual(manual.map((v, n) => (n === i ? { ...v, question: e.target.value } : v)))
            }
          />
          <textarea
            className={input}
            required
            aria-label="Exact answer"
            placeholder="Exact answer"
            value={f.answer}
            onChange={(e) =>
              setManual(manual.map((v, n) => (n === i ? { ...v, answer: e.target.value } : v)))
            }
          />
          <button
            type="button"
            className={btn}
            onClick={() => {
              setManual(manual.filter((_, n) => i !== n))
              setAttest(false)
            }}
          >
            Remove answer
          </button>
        </div>
      ))}
      <button
        type="button"
        className={btn}
        onClick={() => {
          setManual([...manual, { question: '', answer: '' }])
          setAttest(false)
        }}
      >
        Add exact question and answer
      </button>
      <select
        className={input}
        aria-label="Answer coverage"
        value={coverage}
        onChange={(e) => setCoverage(e.target.value)}
      >
        <option value="unknown">Answers unknown</option>
        <option value="partial">Some answers verified</option>
        <option value="complete">All non-sensitive answers verified</option>
        <option value="none">Verified no applicable questions</option>
      </select>
      {coverage !== 'unknown' && (
        <>
          <select
            className={input}
            aria-label="Answer verification"
            required
            value={basis}
            onChange={(e) => setBasis(e.target.value)}
          >
            <option value="">How were answers verified?</option>
            <option value="user_confirmed">I confirm the exact answers</option>
            <option value="ats_receipt">Employer copy shows exact answers</option>
          </select>
          <input
            required
            className={input}
            aria-label="Answer source"
            maxLength={1000}
            placeholder="What confirms this coverage and wording?"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </>
      )}
      <label className="flex items-start gap-2">
        <input
          className="mt-1"
          name="attest"
          type="checkbox"
          required
          checked={attest}
          onChange={(e) => setAttest(e.target.checked)}
        />
        I verify this submission and the stated answer coverage. Saving adds a permanent private revision.
      </label>
      {error && <p role="alert">{error}</p>}
      <button className={btn} disabled={busy || !attest}>
        Save receipt revision
      </button>
    </form>
  )
}
function Panel({ id }: { id: number }) {
  const [data, setData] = useState<Current | null>(null),
    [error, setError] = useState(''),
    [seq, refresh] = useState(0),
    [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState(false),
    [saved, setSaved] = useState<Saved | null>(null),
    [proof, setProof] = useState(''),
    [revision, setRevision] = useState(0)
  const query = `?application_id=${id}`
  useEffect(() => {
    let active = true
    request<Current>(query)
      .then((v) => {
        if (active) setData(v)
      })
      .catch((e) => {
        if (active) setError(message(e))
      })
    return () => {
      active = false
    }
  }, [query, seq])
  function reset() {
    setEditor(false)
    setSaved(null)
    setProof('')
    setError('')
    setData(null)
    refresh((n) => n + 1)
  }
  async function view(rev: number, edit = false) {
    setBusy(true)
    setError('')
    setSaved(null)
    try {
      setRevision(rev)
      if (rev) setSaved(await request<Saved>(query + '&revision=' + rev))
      setEditor(edit)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  if (!data)
    return (
      <p role="status" className="py-3">
        {error || 'Loading receipt…'}
      </p>
    )
  const top = data.history[0]
  return (
    <div className="space-y-3 pt-4 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium">
          #{id} · {data.application.company} · {data.application.date}
        </h4>
        <button className={btn} disabled={busy} onClick={reset}>
          {editor ? 'Cancel editing' : 'Refresh'}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[
          [
            'Confirmation',
            top ? label(top.confirmation) : data.workflow ? label(data.workflow) : 'Not verified',
          ],
          ['Résumé', top?.resume_id ? 'Pinned' : 'Not pinned'],
          ['Posting', top?.posting_id ? 'Pinned' : 'Not pinned'],
          ['Submitted answers', top ? `${top.answer_count} · ${top.coverage}` : 'Unknown'],
        ].map(([k, v]) => (
          <div key={k} className="rounded-lg bg-foreground/5 p-3">
            <div className="text-xs text-foreground/60">{k}</div>
            <div className="mt-1 font-medium">{v}</div>
          </div>
        ))}
      </div>
      <p className="text-xs text-foreground/60">
        {data.origin_at ? 'Original tracker entry preserved. ' : 'Historical tracker entry. '}
        {data.application.submitted_at
          ? `Submitted ${stamp(data.application.submitted_at)}.`
          : 'Exact submission time unknown.'}{' '}
        {data.captures.length} related captures. A linked capture is not proof of final answers.
      </p>
      <p className="text-xs">
        {data.pins.length
          ? 'Current verified files: '
          : 'No verified files. Use Private evidence below to pin exact versions, then refresh before saving.'}
        {data.pins.map((p) => (
          <a key={p.id} className="mr-2 underline" href={'/api/jobs/evidence?download=' + p.id}>
            {p.name}
          </a>
        ))}
      </p>
      {data.opportunity?.status_notes && (
        <p className="text-xs text-foreground/70">Tracker note: {data.opportunity.status_notes}</p>
      )}
      {!editor && (
        <div className="flex flex-wrap gap-2">
          <button disabled={busy} className={btn} onClick={() => void view(top?.revision || 0, true)}>
            {top ? 'Add revised receipt' : 'Record receipt'}
          </button>
          <button
            className={btn}
            onClick={async () => {
              if (proof) return setProof('')
              try {
                setProof(JSON.stringify(await request(query + '&proof=1'), null, 2))
              } catch (e) {
                setError(message(e))
              }
            }}
          >
            {proof ? 'Hide' : 'Review'} original evidence
          </button>
        </div>
      )}
      {proof && <pre className="max-h-56 overflow-auto whitespace-pre-wrap text-xs">{proof}</pre>}
      {error && <p role="alert">{error}</p>}
      {editor ? (
        <Editor data={data} previous={saved} done={reset} />
      ) : (
        data.history.map((r) => (
          <div
            className="flex flex-wrap items-center gap-3 border-t border-glass-border pt-3 text-xs"
            key={r.revision}
          >
            <span className="flex-auto" title={r.sha256}>
              v{r.revision} · {stamp(r.recorded_at)} · {r.answer_count} answers · {r.coverage}
            </span>
            <button
              className={btn}
              disabled={busy}
              onClick={() => (saved && revision === r.revision ? setSaved(null) : void view(r.revision))}
            >
              {saved && revision === r.revision ? 'Hide details' : 'View receipt'}
            </button>
            <a className={btn} download href={`${url}${query}&revision=${r.revision}&download=1`}>
              Download JSON
            </a>
          </div>
        ))
      )}
      {saved && !editor && (
        <div className="space-y-3 rounded-lg border border-glass-border p-4">
          <h4 className="font-medium">
            Receipt v{revision} · {label(saved.confirmation.resolved_kind)}
          </h4>
          <p>{saved.confirmation.note}</p>
          <p>
            Coverage: {saved.answers.coverage} · {saved.answers.note}
          </p>
          <p className="text-xs text-foreground/60">
            {saved.gaps.length
              ? 'Missing: ' + saved.gaps.join(', ')
              : 'All tracked evidence categories present.'}
          </p>
          {saved.answers.captures.map((c) => (
            <Fields
              key={c.entry.id}
              rows={c.fields.map((f) => ({ question: f.question, answer: show(f.answer) }))}
            />
          ))}
          <Fields rows={saved.answers.manual} />
        </div>
      )}
    </div>
  )
}
export default function JobReceipt({ id }: { id: number }) {
  const allowed = useEvidenceAccess(),
    [open, setOpen] = useState(false)
  return allowed ? (
    <details
      className="rounded-xl border border-glass-border p-4"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer text-sm font-medium">Application receipt</summary>
      {open && <Panel id={id} />}
    </details>
  ) : null
}
