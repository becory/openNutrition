import { editStackProduct, stackProductSchema, supplementDto } from '@/modules/supplements/service'
import { withUser, type Params } from '@/server/api'
import { body, json, route } from '@/server/http'

/** Corrects the brand or the one ingredient's amount; a catalogue product becomes the user's own copy first. */
export const PATCH = route<Params<{ id: string }>>(async (req, { params }) => {
  const { db, user } = await withUser(req)
  const r = await editStackProduct(db, user, (await params).id, await body(req, stackProductSchema))
  return json({ supplement: supplementDto(r.supplement, r.ingredients) })
})
