import { listStockEvents } from '@/modules/supplements/service'
import { withUser, type Params } from '@/server/api'
import { json, route } from '@/server/http'

export const GET = route<Params<{ id: string }>>(async (req, { params }) => {
  const { db, user } = await withUser(req)
  return json({ items: await listStockEvents(db, user, (await params).id) })
})
