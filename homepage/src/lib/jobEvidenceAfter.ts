import { after } from 'next/server'
import type { Client } from '@libsql/client'
import { archive, enabled } from './jobEvidenceStorage'
import { drain } from './jobEvidence'

// The schema is installed on first owner inventory. The transactional outbox
// stays in Turso even if Vercel stops the task or storage is unavailable.
export function flushAfterWrite(db: Client) {
  if (!enabled()) return
  try {
    after(async () => {
      try {
        if ((await drain(db, archive())).failed) console.warn('Posting archive retry pending')
      } catch {
        console.warn('Posting archive unavailable')
      }
    })
  } catch {
    /* Never report an already committed collection write as failed. */
  }
}
