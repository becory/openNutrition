import { restock, restockSchema } from '@/modules/supplements/service'
import { withUser, type Params } from '@/server/api'
import { body, json, route } from '@/server/http'

/** "Bought": adds packs to what is left. */
export const POST = route<Params<{ id: string }>>(async (req, { params }) => {
  const { db, user } = await withUser(req)
  return json({ stock: await restock(db, user, (await params).id, await body(req, restockSchema)) }, { status: 201 })
})
