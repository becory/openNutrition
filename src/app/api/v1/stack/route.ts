import { addToStack, listStack, stackSchema } from '@/modules/supplements/service'
import { withUser } from '@/server/api'
import { body, json, route } from '@/server/http'

export const GET = route(async (req) => {
  const { db, user } = await withUser(req)
  const date = new URL(req.url).searchParams.get('date') ?? new Date().toISOString().slice(0, 10)
  return json({ items: await listStack(db, user, date, { stockAt: new Date() }) })
})

export const POST = route(async (req) => {
  const { db, user } = await withUser(req)
  return json({ item: await addToStack(db, user, await body(req, stackSchema)) }, { status: 201 })
})
