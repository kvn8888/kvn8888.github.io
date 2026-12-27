import { createHash } from 'node:crypto'
import { DeleteObjectCommand, S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
export const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
export type Kind = 'posting' | 'resume' | 'receipt' | 'alert-trace'
export type Archive = {
  expireTrace(sha: string): Promise<void>
  put(kind: Kind, bytes: Buffer): Promise<string>
  get(kind: Kind, sha: string): Promise<Buffer>
}
export const enabled = () =>
  Boolean(process.env.JOBS_EVIDENCE_R2) &&
  (!process.env.VERCEL_ENV || process.env.VERCEL_ENV === 'production')
let store: Archive | undefined
export function archive(): Archive {
  if (!enabled()) throw Error('Storage disabled')
  if (store) return store
  const { account, accessKeyId, secretAccessKey } = JSON.parse(process.env.JOBS_EVIDENCE_R2!)
  if (!/^[0-9a-f]{32}$/.test(account) || !accessKeyId || !secretAccessKey)
    throw Error('Invalid configuration')
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${account}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
  })
  const target = (kind: Kind, sha: string) => ({
    Bucket: 'job-tracker-evidence',
    Key: `v1/${kind}/${sha}.${kind === 'resume' ? 'pdf' : 'json'}`,
  })
  async function get(kind: Kind, sha: string) {
    const result = await client.send(new GetObjectCommand(target(kind, sha)))
    const bytes = Buffer.from((await result.Body?.transformToByteArray()) || [])
    if (hash(bytes) !== sha) throw Error('Integrity check failed')
    return bytes
  }
  store = {
    get,
    async expireTrace(sha) {
      if (!/^[a-f0-9]{64}$/.test(sha)) throw Error('Invalid trace')
      await client.send(new DeleteObjectCommand(target('alert-trace',sha)))
    },
    async put(kind, bytes) {
      const sha = hash(bytes)
      try {
        await client.send(
          new PutObjectCommand({
            ...target(kind, sha),
            Body: bytes,
            IfNoneMatch: '*',
            CacheControl: 'private, no-store',
            ContentType: kind === 'resume' ? 'application/pdf' : 'application/json',
          }),
        )
      } catch (error) {
        if ((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode !== 412)
          throw error
      }
      // Verify both successful writes and objects left by retries before publishing a reference.
      await get(kind, sha)
      return sha
    },
  }
  return store
}
