// Embedded only in the disposable Tauri build. Use rendered controls exclusively.
localStorage.setItem('i18nextLng', 'en')
window.addEventListener('DOMContentLoaded', async () => {
  const endpoint = 'http://127.0.0.1:45284/__RUN_TOKEN__'
  const step = async (stage, data = {}) => {
    const response = await fetch(endpoint, { method: 'POST', body: JSON.stringify({ stage, ...data }) })
    if (!response.ok) throw new Error('Lab disconnected')
    return response.json()
  }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const visible = el => el && el.getClientRects().length && !el.disabled
  const get = selector => document.querySelector(selector)
  const button = (text, root = document) => [...root.querySelectorAll('button')]
    .find(el => visible(el) && el.textContent.trim() === text)
  let current = 'boot'
  async function wait(stage, find) {
    current = stage
    for (let n = 0; n < 200; n++) {
      const result = find()
      if (result) return result
      await sleep(120)
    }
    throw new Error(stage)
  }
  async function click(stage, find) {
    const el = await wait(stage, () => {
      const target = find()
      return visible(target) && target
    })
    el.scrollIntoView({ block: 'center' })
    el.click()
    await sleep(250)
  }
  async function fill(selector, value) {
    const el = await wait(selector, () => visible(get(selector)) && get(selector))
    el.focus()
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(150)
  }
  try {
    const scenario = await step('boot')
    const { stale, fingerprint } = scenario
    const recovery = scenario.kind === 'recovery'
    const approval = scenario.kind === 'approve' || recovery
    await wait('startup', () => visible(get('#jid')) || visible(get('[data-nav=settings]')))
    if (!get('[data-nav=settings]')) {
      await fill('#jid', approval ? 'sender@localhost' : 'legacy@localhost')
      await fill('#password', approval ? 'pw-sender-1' : 'pw-legacy-1')
      if (get('#remember')?.checked) get('#remember').click()
      if (!get('#server')) await click('advanced', () => get('#login-advanced-mode'))
      await fill('#server', recovery ? 'ws://127.0.0.1:45285/ws' : 'ws://127.0.0.1:45281/ws')
      const minimum = await wait('local websocket', () => get('form[name=login] select'))
      minimum.value = '0'
      minimum.dispatchEvent(new Event('change', { bubbles: true }))
      await click('connect', () => get('form[name=login] button[type=submit]'))
    }
    async function openDevices() {
      await click('settings', () => get('[data-nav=settings]'))
      if (!get('[aria-describedby=omemo-availability]')) {
        await click('encryption', () => button('Encryption'))
        await click('omemo', () => [...document.querySelectorAll('button')].find(el => el.textContent.trim().startsWith('OMEMO')))
      }
    }
    await openDevices()
    if (scenario.resumed) {
      await wait('restored OMEMO', () => get('[role=switch][aria-describedby=omemo-availability][aria-checked=true]'))
    } else {
      if (recovery) await wait('initial device list', () => get('[data-testid=omemo-list-legacy]'))
      await click('enable', () => get('[role=switch][aria-describedby=omemo-availability][aria-checked=false]'))
    }
    const rows = () => [...document.querySelectorAll('[data-testid=omemo-list-legacy] li')]
    const id = row => Number(row.querySelector('p')?.textContent.match(/^Device ID (\d+)$/)?.[1])
    const localDevice = () => {
      const self = rows().find(row => row.textContent.includes('This device'))
      return self && id(self)
    }
    // A settings read can finish before the local device has published.
    // Reopen the panel once to request fresh lists through the UI.
    if (recovery) {
      for (let n = 0; n < 30 && !localDevice(); n++) await sleep(200)
      if (!localDevice()) {
        await click('leave devices', () => get('[data-nav=contacts]'))
        await openDevices()
      }
    }
    const device = await wait('registration', localDevice)
    const thread = () => get('[data-conversation-messages]')?.innerText || ''
    if (approval) {
      const first = await step('registered', { device })
      const matches = (code, expected) => /^[0-9a-f]{64}$/i.test(expected) &&
        code?.innerText.replace(/\s/g, '').toLowerCase() === expected.toLowerCase()
      const row = expected => [...document.querySelectorAll('[data-testid=identity-row]')]
        .find(el => visible(el) && matches(el.querySelector('code'), expected))
      async function review(expected, cancel) {
        await click('trust row', () => row(expected) && button('Trust', row(expected)))
        const dialog = await wait('compare fingerprints', () => {
          const modal = button('Fingerprints match, verify')?.closest('[data-modal]')
          return modal?.innerText.includes('Use a trusted second channel') &&
            modal.innerText.includes('Compare every digit and letter') &&
            Number(modal.innerText.match(/Device ID (\d+)/)?.[1]) === scenario.phone &&
            matches(modal.querySelector('code'), expected) && modal
        })
        await click(cancel ? 'cancel' : 'approve', () =>
          button(cancel ? 'Cancel' : 'Fingerprints match, verify', dialog))
        await wait('trust result', () => row(expected)?.innerText.includes(cancel ? 'Waiting for your decision' : 'Verified'))
      }
      async function chat() {
        await click('back', () => get('[data-modal] button[aria-label=Back]'))
        await click('conversation', () => button('Start Conversation'))
      }
      async function send(body) {
        await fill('textarea.message-input', body)
        await click('send', () => get('button[aria-label=Send]'))
      }
      async function openPhone() {
        await click('contacts', () => get('[data-nav=contacts]'))
        await click('phone', () => [...document.querySelectorAll('.sidebar-row')].find(el => /legacy/i.test(el.innerText)))
      }
      async function checkVerified() {
        await click('verified contact', () => button('Verified and encrypted'))
        await wait('restored fingerprint', () => row(first.fingerprint)?.innerText.includes('Verified') &&
          !row(first.fingerprint).innerText.includes('Inactive'))
      }
      async function recover(command) {
        const { prefix, count, accepted } = command
        const batch = () => [...document.querySelectorAll('[data-conversation-messages] [data-message-row-id]')]
          .filter(row => row.innerText.includes(prefix))
        const ids = () => batch().map(row => row.dataset.originId || row.dataset.messageId)
        const valid = (row, index, pending) => row.innerText.includes(prefix + index) &&
          !row.innerText.includes('Message not delivered') &&
          row.innerText.includes('Delivery unconfirmed') === pending &&
          !!button('Retry', row) === pending
        const check = (stage, pendingFrom, archived) => wait(stage, () => {
          const list = batch()
          return list.length === count && list.every((row, i) => valid(row, i, i >= pendingFrom) &&
            (i === command.gap ? !row.dataset.stanzaId : i >= archived || !!row.dataset.stanzaId))
        })
        if (!scenario.resumed) {
          for (let i = 0; i < count; i++) {
            if (i === accepted) await step('prefix')
            await send(prefix + i)
            await wait('composer row ' + i, () => batch().length === i + 1)
          }
          await step('written', { ids: ids() })
          for (let n = 0; n < 30; n++) {
            const list = batch()
            if (list.length === count && list.slice(accepted).every((row, i) => valid(row, i + accepted, true))) break
            if (n === 29) { current = 'stream expired'; throw new Error(current) }
            await sleep(500)
          }
        } else if (command.recovered) {
          await check('restored confirmations', count, count)
        } else {
          await check('restored failures', accepted, accepted)
          let action = await step('reconciled', { ids: ids() })
          for (let i = accepted; i < count; i++) {
            await click('retry ' + i, () => button('Retry', batch()[i]))
            if (action.inFlight) {
              // The proxy holds both stream and archive confirmation. The
              // clicked row must leave the retry state before the next cut.
              await wait('retry submitted ' + i, () => {
                const row = batch()[i]
                return row && !row.dataset.stanzaId && valid(row, i, false)
              })
              action = await step('submitted', { ids: ids() })
              if (action.disconnected) {
                await wait('interrupted retry pending', () => {
                  const list = batch()
                  return list.length === count && list.slice(i).every((row, j) => valid(row, i + j, true))
                })
                await step('done', { ids: ids() })
                return
              }
            } else {
              await wait('retry archived ' + i, () => {
                const row = batch()[i]
                return row?.dataset.stanzaId && valid(row, i, false)
              })
              action = await step('retried')
            }
          }
          await check('all recovered', count, count)
        }
        await step('done', { ids: ids() })
      }
      await openPhone()
      if (scenario.resumed) {
        await checkVerified()
        await chat()
        if (recovery) return await recover(first)
        for (let command = first; ; command = await step('done')) {
          if (command.withdrawn) {
            await send(command.blocked)
            await wait('confirmed departure', () => document.body.innerText.includes('This contact has no active OMEMO devices.'))
            const returned = await step('departed')
            await send(returned.blocked)
            await wait('return held', () => button('Review keys') &&
              document.body.innerText.includes("You can't send messages until then."))
            await click('review return', () => button('Review keys'))
            await wait('old key held', () => {
              const old = row(fingerprint)
              return old?.innerText.includes('Waiting for your decision') &&
                !old.innerText.includes('Inactive') && button('Trust', old)
            })
            await step('held')
            return
          }
          await send(command.body)
          await wait('resumed send', () => thread().includes(command.body))
          const response = await step('sent')
          await wait('resumed reply', () => thread().includes(response.reply))
          if (response.checkVerified) {
            await openPhone()
            await checkVerified()
          }
        }
      }
      await click('security', () => button('Encrypted, not verified'))
      await review(fingerprint, false)
      await chat()
      await send(first.body)
      await wait('original sent', () => thread().includes(first.body))
      const { reply } = await step('original')
      await wait('original reply', () => thread().includes(reply))
      const next = await step('verified')
      if (recovery) return await recover(next)
      if (next.fingerprint === fingerprint) throw new Error('Unchanged key')
      await send(next.blocked)
      await wait('held warning', () => document.body.innerText.includes('added a new key after you verified them') &&
        document.body.innerText.includes("You can't send messages until then."))
      await click('review', () => button('Review keys'))
      await wait('held row', () => row(next.fingerprint)?.innerText.includes('Waiting for your decision'))
      await review(next.fingerprint, true)
      const { body } = await step('pending')
      await review(next.fingerprint, false)
      await chat()
      await send(body)
      await wait('approved sent', () => thread().includes(body))
      const response = await step('sent')
      await wait('approved reply', () => thread().includes(response.reply))
      await step('done')
      return
    }
    await step('registered', { device })
    const target = (expected = stale) => rows().find(row => id(row) === expected &&
      row.querySelector('.font-mono')?.textContent.replace(/\s/g, '').toLowerCase() === fingerprint.toLowerCase())
    if (!Number.isSafeInteger(stale) || device === stale) throw new Error('Invalid target')
    await click('remove', () => target() && button('Remove', target()))
    await wait('confirmation', () => document.body.innerText.includes('refuse the fingerprint shown here'))
    await click('confirm', () => button('Remove device'))
    await wait('inactive', () => target()?.innerText.includes('Inactive') && target().innerText.includes('Not trusted'))
    let command = await step('removed')
    await click('messages', () => get('[data-nav=messages]'))
    for (;;) {
      const { body, response } = command
      if (!thread().includes(body)) {
        await click('chat', () => [...document.querySelectorAll('.sidebar-row')]
          .find(el => /sender/i.test(el.innerText)))
      }
      await wait('decrypt', () => thread().includes(body))
      await fill('textarea.message-input', response)
      await click('send', () => get('button[aria-label=Send]'))
      await wait('outgoing', () => thread().includes(response))
      command = await step('sent')
      if (command.reply) {
        await wait('carbon', () => thread().includes(command.reply))
        command = await step('synced')
      }
      if (command.returnedId) {
        await openDevices()
        await wait('active refusal', () => {
          const row = target(command.returnedId)
          return row && !row.innerText.includes('Inactive') && row.innerText.includes('Not trusted') &&
            button('Remove', row)
        })
        command = await step('refused')
        await click('messages', () => get('[data-nav=messages]'))
      }
    }
  } catch {
    console.error('[Fluux] OMEMO lab failed at ' + current)
    await step('failed', { current, controls: {
      reconnecting: document.body.innerText.includes('Reconnecting'),
      login: !!get('#jid'),
      offline: !!get('textarea[disabled]'),
      unconfirmed: (document.body.innerText.match(/Delivery unconfirmed/g) || []).length,
      retry: [...document.querySelectorAll('button')].filter(el => el.innerText === 'Retry').length,
      rows: document.querySelectorAll('[data-conversation-messages] [data-message-row-id]').length,
      archived: document.querySelectorAll('[data-conversation-messages] [data-stanza-id]').length,
      enabled: !!get('[role=switch][aria-describedby=omemo-availability][aria-checked=true]'),
      local: document.body.innerText.includes('This device'),
      devices: document.querySelectorAll('[data-testid=omemo-list-legacy] li').length,
      chats: document.querySelectorAll('.sidebar-row').length,
      thread: !!get('[data-conversation-messages]'),
      composer: !!get('textarea.message-input'),
      send: !!get('button[aria-label=Send]'),
    } })
  }
})
