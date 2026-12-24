// Supplement stock: count it, buy a pack, correct the brand, switch the product, and see it on the stack.
import { expect, test } from '@playwright/test'

test('track the stock of a supplement', async ({ page }) => {
  const r = await page.request.post('/api/v1/auth/register', { data: { email: `stock-${Date.now()}@example.test`, password: 'correct horse battery staple', displayName: 'Stock' } })
  expect(r.status()).toBe(201)
  await page.request.patch('/api/v1/me', { data: { settings: { onboarded: true, gettingStartedDone: true } } })
  const make = async (name: string, servingUnit: string, servingQuantity: number) =>
    (await (await page.request.post('/api/v1/supplements', { data: { name, brand: 'Plain', category: 'creatine', form: 'powder', servingQuantity, servingUnit, ingredients: [{ name: 'Creatine', amount: 5, unit: 'g', amountBasis: 'ingredient' }] } })).json()).supplement.id as string
  const powder = await make('Creatine powder', 'g', 5)
  await make('Creatine caps', 'capsule', 4)
  await page.request.post('/api/v1/stack', { data: { supplementId: powder, schedule: { times: ['08:00'], days: [], servings: 1 } } })

  await page.goto('/supplements')
  const row = page.getByRole('button', { name: /Creatine powder/ }).first()
  await row.click()
  const sheet = page.getByRole('dialog').first()
  await sheet.locator('summary', { hasText: /^Stock$/ }).click()
  await sheet.getByLabel('Left now (g)').fill('45')
  await sheet.getByRole('button', { name: 'Track stock' }).click()
  await expect(sheet.getByText('45 g left')).toBeVisible()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/sheet.png` })

  // bought: the amount after restocking is shown before it is saved
  await sheet.getByRole('button', { name: 'Bought' }).click()
  const bought = page.getByRole('dialog', { name: /Bought/ })
  await bought.getByLabel('One pack holds (g)').fill('300')
  await expect(bought.getByText('345 g after restocking')).toBeVisible()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/bought.png` })
  await bought.getByRole('button', { name: 'Bought' }).click()
  await expect(sheet.getByText('345 g left')).toBeVisible()

  // the reminder is switched on right here (a headless browser shows none, the choice is saved)
  await sheet.getByRole('switch', { name: 'Remind me to buy' }).click()
  await expect(sheet.getByRole('switch', { name: 'Remind me to buy' })).toHaveAttribute('aria-checked', 'true')

  // a link that is not a web page cannot be saved
  await sheet.getByLabel('Shop link').fill('javascript:alert(1)')
  await expect(sheet.getByText('A link starts with https:// or http://')).toBeVisible()

  await sheet.locator('summary', { hasText: /^Product$/ }).click()
  await sheet.getByLabel('Brand').fill('Better')
  await sheet.locator('.card', { has: page.getByLabel('Brand') }).getByRole('button', { name: 'Save' }).click()
  await expect(sheet.getByText('Better · Creatine · Powder')).toBeVisible()

  await sheet.getByRole('button', { name: 'Switch product' }).click()
  await page.getByRole('searchbox').fill('Creatine caps')
  await page.getByRole('dialog').getByRole('button', { name: /Creatine caps/ }).click()
  await page.getByLabel('One pack holds (pcs)').fill('40')
  await page.getByRole('button', { name: 'Switch product' }).click()

  // 40 capsules at 4 a day: ten days, which is when to order
  const now = page.getByRole('button', { name: /Creatine caps/ }).first()
  await expect(now).toContainText('40 pcs left · about 10 days · Time to buy')
  await expect(now).toContainText('08:00')
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/list.png` })
  await expect(page.getByRole('link', { name: /Remind me to buy/ })).toContainText('On')

  // Today says so as well: the row opens the supplement, the button its shop, and it can wait
  const items = (await (await page.request.get('/api/v1/stack')).json()).items as { id: string }[]
  await page.request.patch(`/api/v1/stack/${items[0].id}`, { data: { buyUrl: 'https://shop.test/caps' } })
  // the list has the shop next to what is due: 1rem before the chevron, which stays at the end of the row
  await page.context().route('https://shop.test/**', (r) => r.fulfill({ contentType: 'text/html', body: 'shop' }))
  await page.goto('/supplements')
  const listRow = page.locator('.swrow', { hasText: 'Time to buy' })
  const shopLink = listRow.getByRole('link', { name: 'Open shop' })
  const [rowBox, linkBox, chevron] = [(await listRow.boundingBox())!, (await shopLink.boundingBox())!, (await listRow.locator('.lrow-c').boundingBox())!]
  expect(chevron.x - (linkBox.x + linkBox.width)).toBeCloseTo(16, 0)
  expect(rowBox.x + rowBox.width - (chevron.x + chevron.width)).toBeCloseTo(14, 0)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/list-shop.png` })
  const [shop] = await Promise.all([page.waitForEvent('popup'), shopLink.click()])
  await expect(shop).toHaveURL('https://shop.test/caps')
  await shop.close()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // the rest of the row, the chevron too, opens the supplement
  await page.mouse.click(chevron.x + chevron.width / 2, chevron.y + chevron.height / 2)
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Bought' })).toBeVisible()
  // swiping all the way still takes (toward the end) and removes (toward the start)
  await page.goto('/supplements')
  const swipe = (dx: number) =>
    listRow.evaluate(async (el, dx) => {
      const r = el.getBoundingClientRect()
      const fire = (type: string, x: number) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: r.left + r.width / 2 + x, clientY: r.top + r.height / 2 }))
      fire('pointerdown', 0)
      for (let k = 1; k <= 12; k++) {
        fire('pointermove', (dx * k) / 12)
        await new Promise((ok) => setTimeout(ok, 16))
      }
      fire('pointerup', dx)
    }, dx)
  const api = async () => (await (await page.request.get('/api/v1/stack')).json()).items as { id: string; stock: { remaining: number } }[]
  const left = (await api())[0].stock.remaining
  await swipe(320)
  await expect.poll(async () => (await api())[0].stock.remaining).toBe(left - 4)
  await page.request.patch(`/api/v1/stack/${items[0].id}`, { data: { stockAmount: 40 } })
  await page.reload()
  await swipe(-320)
  await expect.poll(async () => (await api()).length).toBe(0)
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(async () => (await api()).length).toBe(1)
  await page.goto('/')
  const card = page.getByRole('region', { name: 'Time to restock' })
  await expect(card).toContainText('Time to buy: Creatine caps')
  await expect(card).toContainText('40 pcs left · about 10 days')
  await expect(card.getByRole('link', { name: 'Open shop' })).toHaveAttribute('href', 'https://shop.test/caps')
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/today.png` })
  await card.getByRole('link', { name: /Creatine caps/ }).click()
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Bought' })).toBeVisible()
  await page.goto('/')
  await card.getByRole('button', { name: 'Remind me in 3 days' }).click()
  await expect(card).toHaveCount(0)
  await page.reload()
  await expect(page.locator('section[aria-label="Breakfast"]')).toBeVisible()
  await expect(card).toHaveCount(0)
})

test('enter the stock while adding a product from the search', async ({ page }) => {
  await page.request.post('/api/v1/auth/register', { data: { email: `stock-add-${Date.now()}@example.test`, password: 'correct horse battery staple', displayName: 'Stock' } })
  await page.request.patch('/api/v1/me', { data: { locale: 'zh-Hant', settings: { onboarded: true, gettingStartedDone: true } } })
  await page.request.post('/api/v1/supplements', { data: { name: 'Zinc tabs', category: 'mineral', form: 'tablet', servingQuantity: 1, servingUnit: 'tablet', ingredients: [] } })
  await page.goto('/supplements')
  await page.getByRole('button', { name: '尋找產品' }).first().click()
  await page.getByRole('searchbox').fill('Zinc tabs')
  await page.getByRole('dialog').getByRole('button', { name: /Zinc tabs/ }).click()
  const left = page.getByLabel('現在剩下 (顆)')
  await left.scrollIntoViewIfNeeded()
  await left.fill('60')
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/add.png` })
  await page.locator('.sheet button.btn', { hasText: '加入' }).click()
  await expect(page.getByRole('button', { name: /Zinc tabs/ }).first()).toContainText('剩 60 顆')

  // three logged on the first day are no habit; a picked time is a plan, without tapping +
  const row = page.getByRole('button', { name: /Zinc tabs/ }).first()
  await row.click()
  await expect(page.getByText('在「計畫與提醒」設定服用時間')).toBeVisible()
  const everyDay = page.getByRole('button', { name: '每天', exact: true })
  await expect(everyDay).not.toHaveClass(/ on/)
  await page.locator('.sheet input[type=time]').fill('09:30')
  await expect(everyDay).toHaveClass(/ on/)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/plan.png` })
  await page.locator('details', { hasText: '計畫與提醒' }).last().getByRole('button', { name: '儲存' }).click()
  await expect(row).toContainText('09:30')
  await expect(row).toContainText('剩 60 顆 · 約 60 天')
})

test('a catalogue product corrected from a link stays open as the same supplement', async ({ page }) => {
  await page.request.post('/api/v1/auth/register', { data: { email: `stock-copy-${Date.now()}@example.test`, password: 'correct horse battery staple', displayName: 'Stock' } })
  await page.request.patch('/api/v1/me', { data: { settings: { onboarded: true, gettingStartedDone: true } } })
  const found = (await (await page.request.get('/api/v1/supplements?q=creatine')).json()) as { items: { id: string; name: string; ownerId: string | null }[] }
  const cat = found.items.find((i) => !i.ownerId)!
  await page.request.post('/api/v1/stack', { data: { supplementId: cat.id, stockAmount: 40 } })
  await page.goto(`/supplements?product=${cat.id}`)
  const sheet = page.getByRole('dialog')
  await sheet.locator('summary', { hasText: /^Product$/ }).click()
  await sheet.getByLabel('Brand').fill('Better')
  await sheet.locator('.card', { has: page.getByLabel('Brand') }).getByRole('button', { name: 'Save' }).click()
  await expect(sheet.getByText(/^Better · /)).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Bought' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Add to stack' })).toHaveCount(0)
})
