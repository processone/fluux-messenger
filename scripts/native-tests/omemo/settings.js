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
    const deadline = Date.now() + 30000
    for (let n = 0; n < 200 && Date.now() < deadline; n++) {
      const result = await find()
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
    const rotation = scenario.kind === 'rotation'
    const archive = scenario.archive
    const mixed = archive?.mixed
    const probe = mixed && (window.__mixedArchive = { automatic: mixed.automatic, received: new Map(), pending: new Set() })
    const terminal = '[Encrypted message: could not decrypt]'
    const matchesId = (row, item) => row.id === item.id || row.originId === item.id
    if (mixed) probe.snapshot = async () => (await probe.read()).map(row => ({
      index: mixed.items.findIndex(item => matchesId(row, item)),
      pending: !!row.encryptedPayload,
      terminal: row.body === terminal,
      readable: mixed.items.findIndex(item => item.body === row.body),
      state: row.contentAvailability?.state,
    })).filter(row => row.index >= 0)
    async function durable(completed) {
      if (!probe.read) return false
      const rows = (await probe.read()).filter(row => mixed.items.some(item => matchesId(row, item)))
      return rows.length === mixed.items.length && rows.every((row, i) => {
        const item = mixed.items[i]
        if (!matchesId(row, item)) return false
        if (!completed.includes(item.id)) return !!row.encryptedPayload && row.body !== item.body
        return !row.encryptedPayload && row.body === (item.expired ? terminal : item.body)
      })
    }
    async function pageCursor() {
      const anchor = mixed.items.at(-2)
      const row = (await probe.read()).find(row => matchesId(row, anchor))
      if (!row?.ownArchiveId || row.ownArchiveBy !== 'sender@localhost') throw new Error('missing archive cursor')
      return row.ownArchiveId
    }
    async function expectGap(gap) {
      if ((await probe.read()).some(row => matchesId(row, gap))) throw new Error('unexpected gap fill')
    }
    async function watchSaveFailure() {
      const target = mixed.items[1]
      const row = (await probe.read()).find(row => matchesId(row, target))
      const payload = new DOMParser().parseFromString(row.encryptedPayload, 'application/xml')
        .getElementsByTagNameNS('eu.siacs.conversations.axolotl', 'payload')[0]?.textContent
      if (!payload) throw new Error('missing target ciphertext')
      probe.matchesPayload = bytes => bytes && btoa(String.fromCharCode(...bytes)) === payload
      probe.forceCheckpoint = mixed.saveFailure === 'abort'
      // Only a digest stays in the disposable profile. No session bytes
      // leave the webview or become inputs to the restarted application.
      const digest = async bytes => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))))
      const key = 'lab-checkpoint-' + target.id
      let before
      probe.loaded = async bytes => {
        before = await digest(bytes)
        if (!probe.forceCheckpoint) probe.restored = localStorage.getItem(key) === before
      }
      probe.saved = async bytes => {
        const after = await digest(bytes)
        if (!before || before === after || !probe.forceCheckpoint) throw new Error('unexpected checkpoint')
        localStorage.setItem(key, after)
        probe.advanced = true
      }
      probe.attempts = []
      probe.before = async message => {
        const item = mixed.items.find(item => message && matchesId(message, item))
        if (!item) return
        probe.attempts.push(item.id)
        if (probe.forceCheckpoint && probe.aborted) {
          if (item === target) await new Promise(() => {})
        }
      }
      if (!probe.forceCheckpoint) return
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (value, ...args) {
        const request = put.call(this, value, ...args)
        if (this.name === 'messages-canonical' && matchesId(value, target) &&
            value.body === target.body && !value.encryptedPayload && probe.advanced) {
          IDBObjectStore.prototype.put = put
          this.transaction.addEventListener('abort', () => { probe.aborted = true })
          request.addEventListener('success', () => this.transaction.abort())
        }
        return request
      }
    }
    let lastChecked
    function timeline(completed) {
      const rows = [...document.querySelectorAll('[data-conversation-messages] [data-message-row-id]')]
        .filter(row => mixed.items.some(item => row.dataset.messageId === item.id || row.dataset.originId === item.id))
      const thread = get('[data-conversation-messages]')?.innerText || ''
      probe.rendered = rows.map(row => [
        mixed.items.findIndex(item => row.dataset.messageId === item.id || row.dataset.originId === item.id),
        mixed.items.findIndex(item => row.innerText.includes(item.body)),
        row.innerText.includes(terminal),
      ])
      if (!rows.length) return false
      // The virtual list may never mount the entire batch. Walk forward
      // in contiguous windows, requiring the same boundary row in both.
      const start = probe.rendered[0][0]
      const boundary = (lastChecked?.index ?? 0) - start
      if (boundary < 0 || boundary >= rows.length) {
        rows.at(boundary < 0 ? 0 : -1).scrollIntoView({ block: 'center' })
        return false
      }
      if (lastChecked && rows[boundary].dataset.messageRowId !== lastChecked.rowId) return false
      const valid = rows.every((row, i) => {
        const item = mixed.items[start + i]
        if (!item) return false
        const copies = thread.split(item.body).length - 1
        return (row.dataset.messageId === item.id || row.dataset.originId === item.id) &&
          (!completed.includes(item.id) ? copies === 0 : item.expired ? copies === 0 && row.innerText.includes(terminal)
            : copies === 1 && row.innerText.includes(item.body))
      })
      if (!valid) return false
      if (start + rows.length === mixed.items.length) {
        lastChecked = undefined
        return true
      }
      const last = rows.at(-1)
      lastChecked = { index: start + rows.length - 1, rowId: last.dataset.messageRowId }
      last.scrollIntoView({ block: 'center' })
      return false
    }
    if (archive) localStorage.setItem('lab-rotation-days', String(archive.days))
    const recovery = scenario.kind === 'recovery'
    const approval = scenario.kind === 'approve' || recovery || rotation
    await wait('startup', () => visible(get('#jid')) || visible(get('[data-nav=settings]')))
    if (!get('[data-nav=settings]')) {
      await fill('#jid', approval ? 'sender@localhost' : 'legacy@localhost')
      await fill('#password', approval ? 'pw-sender-1' : 'pw-legacy-1')
      if (get('#remember')?.checked) get('#remember').click()
      if (!get('#server')) await click('advanced', () => get('#login-advanced-mode'))
      await fill('#server', recovery || rotation ? 'ws://127.0.0.1:45285/ws' : 'ws://127.0.0.1:45281/ws')
      const level = () => get('form[name=login] select')
      const minimum = await wait('local websocket', () => visible(level()) && level())
      if (minimum.value !== '0') {
        minimum.value = '0'
        minimum.dispatchEvent(new Event('change', { bubbles: true }))
        // The native minimum is saved asynchronously. Wait for the controlled
        // select to reflect that save before submitting the lab login.
        await sleep(150)
        await wait('saved websocket setting', () => visible(level()) && level().value === '0')
      }
      const submit = () => get('form[name=login] button[type=submit]')
      await click('connect', submit)
      if (rotation) {
        // Retry a failed disposable login once, only on the same idle local form.
        const retryAt = Date.now() + 5000
        await wait('desktop login', () => visible(get('[data-nav=settings]')) ||
          (Date.now() >= retryAt && visible(submit()) && get('#jid')?.value === 'sender@localhost' &&
            get('#server')?.value === 'ws://127.0.0.1:45285/ws' && level()?.value === '0'))
        if (!get('[data-nav=settings]')) submit().click()
      }
    }
    async function openDevices() {
      await click('settings', () => get('[data-nav=settings]'))
      if (!get('[aria-describedby=omemo-availability]')) {
        await click('encryption', () => button('Encryption'))
        await click('omemo', () => [...document.querySelectorAll('button')].find(el => el.textContent.trim().startsWith('OMEMO')))
      }
    }
    async function openPhone() {
      await click('contacts', () => get('[data-nav=contacts]'))
      await click('phone', () => [...document.querySelectorAll('.sidebar-row')].find(el => /legacy/i.test(el.innerText)))
    }
    const archivedRows = () => [...document.querySelectorAll('[data-conversation-messages] [data-message-row-id]')]
      .filter(el => el.dataset.messageId === archive.id || el.dataset.originId === archive.id)
    await openDevices()
    if (scenario.resumed) {
      await wait('restored OMEMO', () => get('[role=switch][aria-describedby=omemo-availability][aria-checked=true]'))
    } else {
      if (recovery) await wait('initial device list', () => get('[data-testid=omemo-list-legacy]'))
      await click('enable', () => get('[role=switch][aria-describedby=omemo-availability][aria-checked=false]'))
    }
    if (rotation && scenario.locked) {
      const ask = () => button('Ask macOS again')
      await wait('keychain refusal', ask)
      if (mixed?.automatic === 'inside') {
        // Stay in Settings. Opening the conversation can start another
        // catch-up before the crash boundary is observed.
        await wait('saved latest preview', () => durable(mixed.completed))
        for (const missing of mixed.missing) await expectGap(missing)
        await step('saved-above-gap')
        return
      }
      if (mixed?.automatic === 'disjoint') {
        const { query } = await step('watching')
        await wait('received interrupted gap page', () => probe.received.has(query))
        const expected = mixed.items
        mixed.items = expected.filter(item => !mixed.missing.some(missing => missing.id === item.id))
        await wait('durable islands', () => durable(mixed.completed))
        for (const missing of mixed.missing) await expectGap(missing)
        if (!probe.pending.has(query)) throw new Error('archive request already settled')
        const command = await step('partial-page', { ids: [probe.received.get(query),
          ...probe.initialGaps.flatMap(gap => [gap.startId, gap.endId])] })
        if (mixed.duringPage) {
          mixed.items.push(...command.live)
          await wait('live rows saved during pagination', () => durable(mixed.completed))
          for (const missing of mixed.missing) await expectGap(missing)
          if (!probe.pending.has(query)) throw new Error('interrupted query ended before live commit')
          await step('live-during-page', { ids: command.live.map(item => item.id) })
        }
        if (!mixed.reconnect) return
        // Stay in Settings so opening the chat cannot trigger a fetch
        // that masks missing background recovery.
        mixed.items = expected.concat(command.live ?? [])
        await wait('automatic catch-up after reconnect', () => durable(mixed.completed))
        await step('reconnected')
      }
      if (archive) {
        await openPhone()
        await click('open locked conversation', () => button('Start Conversation'))
        if (mixed?.automatic === 'interrupt') {
          const { query } = await step('watching')
          await wait('received partial automatic page', () => probe.received.has(query))
          await step('partial-page', { ids: [probe.received.get(query)] })
          return
        }
        if (mixed) {
          const completed = mixed.completed
          await wait('locked timeline', () => timeline(completed))
          await wait('locked durable backlog', () => durable(completed))
          if (mixed.gap) await expectGap(mixed.gap)
        } else {
          await wait('archived while locked', () => archivedRows().length === 1)
          if (archivedRows()[0].innerText.includes(archive.body)) throw new Error('opened before unlock')
        }
        await openDevices()
        await wait('return to refusal', ask)
      }
      await step('locked')
      if (mixed?.saveFailure) await watchSaveFailure()
      if (mixed?.interrupt) {
        async function savedIds() {
          const rows = await probe.read()
          return mixed.items.filter(item => rows.some(entry =>
            matchesId(entry, item) && !entry.encryptedPayload)).map(item => item.id)
        }
        let paused = false
        probe.before = async row => {
          if (!row || !mixed.items.some(item => matchesId(row, item))) return
          if (!paused) {
            try {
              // The sparse cache index can visit rows in a different order
              // from the timeline. Stop on committed progress in either pass.
              let ids
              if (mixed.byCount) {
                ids = await savedIds()
                if (ids.length < mixed.cut) return
              } else {
                if (!matchesId(row, mixed.items[mixed.cut])) return
                ids = await wait('saved key outcomes', async () => {
                  const saved = await savedIds()
                  return saved.includes(mixed.items[1].id) && saved.includes(mixed.items[2].id) && saved
                })
              }
              paused = true
              await wait('durable partial backlog', () => durable(ids))
              const { live, overlap, pages } = await step('partial', { ids })
              // Keep the archive retry suspended while normal inbound
              // processing decrypts and commits the new Conversations rows.
              mixed.items.push(...live)
              const completed = ids.concat(live.map(item => item.id))
              await wait('live cache commit', () => durable(completed))
              if (pages) {
                const [gap, newest] = pages
                current = 'latest archive page'
                await expectGap(gap)
                await expectGap(newest)
                mixed.items.splice(-1, 0, newest)
                completed.push(newest.id)
                const first = await probe.replay('', 2)
                await wait('saved latest page', () => durable(completed))
                const before = await pageCursor()
                if (first.complete || first.page.first !== before) throw new Error('invalid page boundary')
                await probe.replay('', 2)
                await wait('duplicate latest page', () => durable(completed))
                await expectGap(gap)
                await step('page-saved', { ids: completed })
                current = 'interrupted archive page'
                const stop = probe.onResult(id => {
                  if (id !== gap.id) return
                  stop()
                  void step('partial-page')
                })
                await probe.replay(before, 2)
                throw new Error('interrupted page unexpectedly completed')
              }
              if (overlap) {
                const { second } = await step('first-live-saved')
                mixed.items.push(second)
                current = 'overlapping archive query'
                await probe.replay()
                // MAM itself may repair pending rows. No saved result may regress.
                const committed = await wait('merged live and archive rows', async () => {
                  const now = await savedIds()
                  return [...completed, second.id].every(id => now.includes(id)) && await durable(now) && now
                })
                await step('live-saved', { ids: committed })
                return
              }
              await step('live-saved', { ids: completed })
            } catch {
              const controls = await probe.snapshot()
              await step('failed', { current, controls })
            }
          }
          await new Promise(() => {})
        }
      }
      await click('retry keychain', ask)
      if (mixed?.saveFailure === 'abort') {
        const ids = [mixed.items[0].id, mixed.items[2].id]
        await wait('checkpoint then aborted transaction', () => probe.aborted && durable(ids))
        await step('save-aborted', { ids })
        return
      }
      if (mixed?.interrupt) return
      await wait('keychain accepted', () => !ask())
    }
    const rows = () => [...document.querySelectorAll('[data-testid=omemo-list-legacy] li')]
    const id = row => Number(row.querySelector('p')?.textContent.match(/^Device ID (\d+)$/)?.[1])
    const localDevice = () => {
      const self = rows().find(row => row.textContent.includes('This device'))
      return self && id(self)
    }
    // A settings read can finish before the local device has published.
    // Reopen the panel once to request fresh lists through the UI.
    if (recovery || rotation) {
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
      if (mixed) {
        await click('open mixed conversation', () => button('Start Conversation'))
        if (mixed.gap) {
          const known = mixed.items.map(item => item.id)
          await wait('known rows before pagination', () => durable(known))
          await expectGap(mixed.gap)
          const before = await pageCursor()
          mixed.items.splice(-2, 0, mixed.gap)
          const all = mixed.items.map(item => item.id)
          for (const [phase, cursor] of [['resumed', before], ['late latest', ''], ['duplicate older', before]]) {
            current = phase + ' page'
            await probe.replay(cursor, 2)
            await wait(phase + ' ordered cache', () => durable(all))
            await wait(phase + ' ordered chat', () => timeline(all))
          }
        }
        await wait('recovered durable backlog', () => durable(mixed.items.map(item => item.id)))
        await wait('recovered timeline', () => timeline(mixed.items.map(item => item.id)))
        if (mixed.saveFailure === 'recover') {
          current = 'reloaded checkpoint and retried only the aborted message'
          if (!probe.restored || probe.attempts.length !== 1 || probe.attempts[0] !== mixed.items[1].id) {
            throw new Error(current)
          }
        }
        if (mixed.checkGaps) await wait('closed archive gaps', () => probe.gaps?.().length === 0)
        await step('mixed-checked')
        await openPhone()
      }
      if (archive?.id) {
        await click('open recovered conversation', () => button('Start Conversation'))
        await wait('archive outcome', () => {
          const rows = archivedRows()
          return rows.length === 1 && (archive.expired
            ? rows[0].innerText.includes('[Encrypted message: could not decrypt]') && !thread().includes(archive.body)
            : rows[0].innerText.includes(archive.body) && thread().split(archive.body).length === 2)
        })
        await step('archive-checked')
        await openPhone()
      }
      if (scenario.resumed && !archive?.id) {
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
      if (rotation) localStorage.setItem('lab-rotation-days', '29')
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
      submitting: get('form[name=login] button[type=submit]')?.disabled,
      loopback: get('#server')?.value.startsWith('ws://127.0.0.1:'),
      websocket: get('form[name=login] select')?.value === '0',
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
      gaps: window.__mixedArchive?.initialGaps?.length,
      rendered: window.__mixedArchive?.rendered,
      advanced: window.__mixedArchive?.advanced,
      aborted: window.__mixedArchive?.aborted,
      restored: window.__mixedArchive?.restored,
      attempts: window.__mixedArchive?.attempts?.length,
      cache: await window.__mixedArchive?.snapshot?.(),
      terminal: document.body.innerText.includes('[Encrypted message: could not decrypt]'),
      unreadable: document.body.innerText.includes('This message could not be read'),
      waiting: document.body.innerText.includes('Encrypted message'),
      composer: !!get('textarea.message-input'),
      send: !!get('button[aria-label=Send]'),
    } })
  }
})
