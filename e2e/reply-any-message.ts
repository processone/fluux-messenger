import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { bootDemo } from './harness/demoBoot'
import { waitForActions } from './harness/messageInteraction'
import { activateChat, navigateToStressRoom, setScrollTop, settle } from './harness/scrollHarness'

interface WireReply {
  xml: string
  audience: string
  type: string
  target?: string
  author?: string
  body?: string
  fallback?: string
}
interface Stanza {
  name: string
  attrs: Record<string, string>
  getChild(name: string, ns?: string): Stanza | undefined
  getText(): string
  toString(): string
}
type ReplyDemo = Window & {
  __demoClient: DemoClient
  __replyWire: WireReply[]
}

// Issue #61's Always link choice: this owns the rendered reply journey through
// real SDK serialization. The demo's transport retains stanzas locally only.
for (const kind of ['chat', 'room'] as const) {
  for (const outgoing of [false, true]) {
    for (const arrival of [false, true]) {
      const modes = !outgoing && !arrival ? kind === 'chat' ? ['plain', 'history', 'encrypted', 'cancel', 'history-cancel'] : ['plain', 'history', 'cancel', 'history-cancel'] : ['plain']
      for (const mode of modes) {
        test(`${kind} ${mode.startsWith('history') ? 'historical' : 'newest'} ${outgoing ? 'own' : 'incoming'} ${mode.includes('cancel') ? 'Cancel sends retained draft without a target' : 'reply stays linked'}, arrival=${arrival}, source=${mode}`, async ({ page }, info) => {
          await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
          await bootDemo(page, '/demo.html?tutorial=false')
          const jid = kind === 'chat' ? 'emma@fluux.chat' : 'team@conference.fluux.chat'
          if (kind === 'chat') await activateChat(page, jid)
          else await navigateToStressRoom(page, true, jid)
          const id = `reply-target-${kind}`
          const originalBody = 'The draft is ready for review.'
          const targetFrom = kind === 'chat'
            ? outgoing ? 'you@fluux.chat' : jid
            : `${jid}/${outgoing ? 'Mickael' : 'Adrien'}`
          await page.evaluate(({ kind, jid, id, originalBody, outgoing, targetFrom, mode }) => {
            const w = window as unknown as ReplyDemo
            const client = w.__demoClient
            client.stopAnimation()
            w.__replyWire = []
            const transport = client as unknown as { beginStanzaSend(stanza: Stanza): Promise<void> }
            const send = transport.beginStanzaSend.bind(client)
            transport.beginStanzaSend = async stanza => {
              if (stanza.name === 'message' && stanza.getChild('body')) {
                const reply = stanza.getChild('reply', 'urn:xmpp:reply:0')
                w.__replyWire.push({
                  xml: stanza.toString(),
                  audience: stanza.attrs.to, type: stanza.attrs.type,
                  target: reply?.attrs.id, author: reply?.attrs.to,
                  body: stanza.getChild('body')?.getText(),
                  fallback: stanza.getChild('fallback', 'urn:xmpp:fallback:0')?.attrs.for,
                })
              }
              await send(stanza)
            }
            const message = {
              id, stanzaId: kind === 'room' ? 'reply-target-room-server' : undefined,
              originId: undefined, from: targetFrom, body: originalBody,
              timestamp: new Date(mode.startsWith('history') ? '2024-01-15T14:30:00Z' : Date.now() + 1000), isOutgoing: outgoing,
              ...(mode === 'encrypted' && { securityContext: { protocolId: 'openpgp', trust: 'verified' as const } }),
            }
            if (kind === 'chat') client.emitSDK('chat:message', {
              message: { ...message, type: 'chat', conversationId: jid }, isLiveArrival: !mode.startsWith('history'),
            })
            else client.emitSDK('room:message', {
              roomJid: jid, message: { ...message, type: 'groupchat', roomJid: jid,
                nick: outgoing ? 'Mickael' : 'Adrien', occupantId: outgoing ? 'mickael' : 'adrien' },
              isLiveArrival: !mode.startsWith('history'), incrementUnread: false,
            })
          }, { kind, jid, id, originalBody, outgoing, targetFrom, mode })
          await settle(page)
          if (mode.startsWith('history')) {
            await setScrollTop(page, 0)
            await settle(page)
          }

          const row = page.locator(`[data-message-id="${id}"][data-message-body]`)
          await row.getByText(originalBody, { exact: true }).scrollIntoViewIfNeeded()
          await expect(row.getByText(originalBody, { exact: true })).toBeVisible()
          const editor = kind === 'chat'
            ? page.getByPlaceholder('Message Emma Wilson', { exact: true })
            : page.locator('.message-input[contenteditable="true"]').first()
          await expect(editor).toBeVisible()
          await editor.fill('I will review it today.')
          await row.getByText(originalBody, { exact: true }).hover()
          // The row's toolbar takes clicks only after the pointer has rested on the row for the
          // hover delay, and stays hidden while the draft is typed. A click before that is
          // intercepted, and Playwright's retries scroll the list under the resting pointer:
          // another row then takes the hover, so the click can stall, or land with this message
          // scrolled out of view for the right-click below.
          await waitForActions(page, id)
          await row.locator('[data-message-toolbar]').getByRole('button', { name: 'Reply', exact: true }).click()
          const preview = page.getByText(/^Replying to /)
          await expect(preview).toBeVisible()
          await expect(editor).toBeFocused()
          await editor.press('Escape')
          await expect(preview).toHaveCount(0)
          if (kind === 'chat') await expect(editor).toHaveValue('I will review it today.')
          else await expect(editor).toHaveText('I will review it today.')
          if (mode.includes('cancel')) {
            await editor.press('Enter')
            await expect.poll(() => page.evaluate(() => (window as unknown as ReplyDemo).__replyWire.length)).toBe(1)
            const cancelled = await page.evaluate(() => (window as unknown as ReplyDemo).__replyWire[0])
            expect(cancelled.audience).toBe(jid)
            expect(cancelled.body).toBe('I will review it today.')
            expect(cancelled.target).toBeUndefined()
            expect(cancelled.fallback).toBeUndefined()
            if (process.env.FLUUX_REPLY_PROOF) {
              const folder = process.env.FLUUX_REPLY_PROOF
              mkdirSync(folder, { recursive: true })
              writeFileSync(join(folder, `${info.project.name}-${kind}-${mode}-${info.repeatEachIndex}.json`), JSON.stringify(cancelled, null, 2))
            }
            return
          }

          await row.getByText(originalBody, { exact: true }).click({ button: 'right' })
          const replyAction = page.getByRole('menu', { name: 'More options' }).getByRole('button', { name: 'Reply', exact: true })
          await replyAction.focus()
          await replyAction.press('Enter')
          await expect(preview).toBeVisible()
          await expect(editor).toBeFocused()
          if (arrival) {
            await page.evaluate(({ kind, jid }) => {
              const client = (window as unknown as ReplyDemo).__demoClient
              const message = { id: 'later-arrival', stanzaId: undefined, originId: undefined,
                from: kind === 'chat' ? jid : `${jid}/Adrien`, body: 'One more note for the review.',
                timestamp: new Date(Date.now() + 2000), isOutgoing: false }
              if (kind === 'chat') client.emitSDK('chat:message', {
                message: { ...message, type: 'chat', conversationId: jid }, isLiveArrival: true,
              })
              else client.emitSDK('room:message', {
                roomJid: jid, message: { ...message, type: 'groupchat', roomJid: jid, nick: 'Adrien', occupantId: 'adrien' },
                isLiveArrival: true, incrementUnread: false,
              })
            }, { kind, jid })
            await expect(page.locator('[data-message-id="later-arrival"][data-message-body]')).toBeAttached()
          }
          await editor.press('Enter')
          await expect.poll(() => page.evaluate(() => (window as unknown as ReplyDemo).__replyWire.length)).toBe(1)
          const captured = await page.evaluate(() => (window as unknown as ReplyDemo).__replyWire[0])
          const { xml, ...wire } = captured
          expect(wire).toEqual({
            audience: jid, type: kind === 'chat' ? 'chat' : 'groupchat',
            target: kind === 'chat' ? id : 'reply-target-room-server', author: targetFrom,
            body: mode === 'encrypted' ? 'I will review it today.' : `${kind === 'chat' ? outgoing ? '> you' : '> emma@fluux.chat' : outgoing ? '> Mickael' : '> Adrien'} wrote:\n> ${originalBody}\nI will review it today.`,
            fallback: mode === 'encrypted' ? undefined : 'urn:xmpp:reply:0',
          })
          if (mode === 'encrypted') expect(xml).not.toContain(originalBody)
          await expect(preview).toHaveCount(0)
          const sent = page.locator('[data-message-body]').filter({ hasText: 'I will review it today.' }).last()
          await expect(sent.locator('.reply-quote-card')).toBeVisible()
          await editor.fill('Thanks for the update.')
          await editor.press('Enter')
          await expect.poll(() => page.evaluate(() => (window as unknown as ReplyDemo).__replyWire.length)).toBe(2)
          const plain = await page.evaluate(() => (window as unknown as ReplyDemo).__replyWire[1])
          expect(plain.audience).toBe(jid)
          expect(plain.body).toBe('Thanks for the update.')
          expect(plain.target).toBeUndefined()
          expect(plain.fallback).toBeUndefined()
          if (process.env.FLUUX_REPLY_PROOF) {
            const folder = process.env.FLUUX_REPLY_PROOF
            mkdirSync(folder, { recursive: true })
            const name = `${info.project.name}-${kind}-${outgoing ? 'own' : 'incoming'}-${arrival ? 'arrival' : 'newest'}-${mode}-${info.repeatEachIndex}`
            writeFileSync(join(folder, `${name}.json`), JSON.stringify({ reply: captured, plain }, null, 2))
            await page.screenshot({ path: join(folder, `${name}.png`) })
          }
        })
      }
    }
  }
}
