import { flushAfterWrite } from '@/lib/jobEvidenceAfter'
import { NextResponse } from 'next/server'
import { decodeCollection } from '@/lib/jobCollection'
import { withRouting } from '@/lib/jobRouting'
import { observeJobRequest } from '@/lib/jobObservability'
import { collectionContext, collectionFailure, collectionResponse, collectionId, collectionVersion } from '@/lib/jobCollectionHttp'
import { CollectionError, getCollection, patchCollection, readCollectionBody, validateCollection } from '@/lib/jobCollection'

type Context = { params: Promise<{ id: string }> }
export async function GET(request: Request, context: Context) {
  try {
    const { db } = await collectionContext(request)
    const row = await getCollection(db, collectionId((await context.params).id))
    if (!row) throw new CollectionError('Collection job not found', 404)
    const [job] = await withRouting(db, 'collection', [{...decodeCollection(row),id:String(row.id)}])
    return NextResponse.json({job}, {headers:{ETag:'"'+row.version+'"','Cache-Control':'no-store'}})
  } catch (error) { return collectionFailure(error) }
}
async function patch(request: Request, context: Context) {
  try {
    const { db, actor } = await collectionContext(request)
    const id = collectionId((await context.params).id)
    const version = collectionVersion(request)
    const patch = validateCollection(await readCollectionBody(request), true)
    const updated = await patchCollection(db, id, patch, version, actor)
    flushAfterWrite(db)
    return collectionResponse(updated)
  } catch (error) { return collectionFailure(error) }
}

export const PATCH=(request:Request,context:Context)=>observeJobRequest(request,()=>patch(request,context))
