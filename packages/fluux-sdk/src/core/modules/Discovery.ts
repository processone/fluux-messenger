import { xml, Element } from '@xmpp/client'
import { BaseModule } from './BaseModule'
import { getBareJid, getDomain } from '../jid'
import { generateUUID } from '../../utils/uuid'
import {
  NS_DISCO_INFO,
  NS_DISCO_ITEMS,
  NS_DATA_FORMS,
  NS_HTTP_UPLOAD,
  NS_HTTP_UPLOAD_RETENTION,
  NS_MAM,
  NS_FULLTEXT,
  MAM_FULLTEXT_FIELD,
  NS_CARBONS,
  NS_BLOCKING,
  NS_PUBSUB,
} from '../namespaces'
import type { UploadSlot, HttpUploadService } from '../types'
import { logInfo, logWarn } from '../logger'

/**
 * Evaluate a disco#info result for PEP support (XEP-0163).
 *
 * An account hosted on a PEP-capable server advertises either the
 * `pubsub`/`pep` identity or the base pubsub feature namespace on its
 * bare JID. Used by {@link Discovery.checkPepSupport} and by E2EE plugins
 * probing before publishing key material (XEP-0373 requires PEP).
 */
export function discoSupportsPep(disco: {
  features: Array<{ var: string }>
  identities: Array<{ category: string; type: string }>
}): boolean {
  return (
    disco.identities.some((id) => id.category === 'pubsub' && id.type === 'pep') ||
    disco.features.some((f) => f.var === NS_PUBSUB)
  )
}

/**
 * Service discovery and HTTP file upload module.
 *
 * Handles server capability discovery and file upload service:
 * - XEP-0030: Service Discovery (disco#info, disco#items)
 * - XEP-0363: HTTP File Upload (service discovery, upload slot requests)
 *
 * @remarks
 * Server features are discovered on connection and stored in the connection
 * store. HTTP upload service is discovered separately via disco#items.
 *
 * @example
 * ```typescript
 * // Access via XMPPClient
 * client.server.fetchServerInfo()
 * client.server.discoverHttpUploadService()
 *
 * // Request upload slot for file sharing
 * const slot = await client.server.requestUploadSlot('photo.jpg', 1024000, 'image/jpeg')
 * // PUT file to slot.putUrl, then share slot.getUrl in message
 * ```
 *
 * @category Modules
 */
export class Discovery extends BaseModule {
  /**
   * Per-session cache for {@link checkPepSupport}. Holds the in-flight or
   * settled probe promise so concurrent callers share one IQ. Cleared by
   * {@link resetSessionCache} when a new session is established, and on
   * rejection so a failed probe can be retried.
   */
  private pepSupportProbe: Promise<boolean> | null = null
  private sessionGeneration = 0
  /** The account whose server last answered each search, even to say that it lacks the feature. */
  private readonly answeredFor = new Map<'upload' | 'search', string>()


  /**
   * Whether the logged-in account supports PEP (XEP-0163).
   *
   * Runs disco#info on the account **bare JID** — the domain disco
   * (`fetchServerInfo`) does not reflect PEP availability, which is an
   * account-entity capability. Required by features that publish to
   * personal eventing nodes, e.g. OpenPGP key distribution (XEP-0373).
   *
   * The result is cached for the lifetime of the session; failures are
   * not cached, so callers may retry after transient errors.
   */
  async checkPepSupport(): Promise<boolean> {
    if (this.pepSupportProbe) return this.pepSupportProbe

    const currentJid = this.deps.getCurrentJid()
    if (!currentJid) {
      throw new Error('Not connected — cannot probe PEP support')
    }
    const probe = this.queryInfo(getBareJid(currentJid)).then(discoSupportsPep)
    this.pepSupportProbe = probe
    probe.catch(() => {
      if (this.pepSupportProbe === probe) this.pepSupportProbe = null
    })
    return probe
  }

  /**
   * Drop session-scoped probe caches. Called by XMPPClient whenever a
   * session is (re-)established so a server-side configuration change is
   * picked up on the next probe.
   */
  resetSessionCache(): void {
    this.pepSupportProbe = null
    this.sessionGeneration += 1
  }

  /**
   * Whether the server still has to say if it offers a feature: the request was
   * lost with its connection, timed out, or was never sent since the page
   * loaded. A resumed session asks again only then.
   */
  isUnanswered(check: 'upload' | 'search'): boolean {
    const currentJid = this.deps.getCurrentJid()
    if (!currentJid || (check === 'upload' && this.deps.stores?.connection.getHttpUploadService?.())) return false
    return this.answeredFor.get(check) !== getBareJid(currentJid)
  }

  /**
   * Query a JID's supported features and identities via disco#info (XEP-0030).
   *
   * General-purpose version of {@link Discovery.fetchServerInfo} — returns
   * the parsed result instead of publishing it to the connection store.
   * Used by plugins (e.g. E2EE capability probing) that need to test for
   * a specific feature on an arbitrary peer or service.
   */
  async queryInfo(jid: string): Promise<{ features: Array<{ var: string }>; identities: Array<{ category: string; type: string; name?: string }> }> {
    const iq = xml(
      'iq',
      { type: 'get', to: jid, id: `disco_info_${generateUUID()}` },
      xml('query', { xmlns: NS_DISCO_INFO }),
    )
    const result = await this.deps.sendIQ(iq)
    const query = result.getChild('query', NS_DISCO_INFO)
    if (!query) return { features: [], identities: [] }

    const identities = query.getChildren('identity').map((identity: Element) => ({
      category: identity.attrs.category || '',
      type: identity.attrs.type || '',
      ...(identity.attrs.name && { name: identity.attrs.name }),
    }))
    const features = query.getChildren('feature')
      .map((feature: Element) => ({ var: (feature.attrs.var as string) || '' }))
      .filter((f) => f.var)

    return { features, identities }
  }

  /**
   * Fetch server features via disco#info (XEP-0030).
   * Queries the server domain to discover supported features and identities.
   */
  async fetchServerInfo(onRead?: () => void): Promise<void> {
    const currentJid = this.deps.getCurrentJid()
    if (!currentJid) return
    const generation = this.sessionGeneration
    const current = () => generation === this.sessionGeneration && this.deps.getCurrentJid() === currentJid

    // Query the server domain (bare domain, not full JID)
    const domain = getDomain(currentJid)
    if (!domain) return

    const iq = xml(
      'iq',
      { type: 'get', to: domain, id: `disco_${generateUUID()}` },
      xml('query', { xmlns: NS_DISCO_INFO })
    )

    try {
      const result = await this.deps.sendIQ(iq)
      if (!current()) return
      const query = result.getChild('query', NS_DISCO_INFO)
      if (!query) return

      // Parse identities
      const identities = query.getChildren('identity').map((identity: Element) => ({
        category: identity.attrs.category || '',
        type: identity.attrs.type || '',
        name: identity.attrs.name,
      }))

      // Parse features
      let features = query.getChildren('feature')
        .map((feature: Element) => feature.attrs.var as string)
        .filter(Boolean)
        .sort()

      // XEP-0313 §3: MAM support is advertised on the *archiving* JID — the
      // user's own bare JID — not necessarily the server domain. ejabberd
      // mirrors it onto the domain too, but Prosody advertises `urn:xmpp:mam:2`
      // only on the account JID. Without this fallback the domain-only disco
      // reports MAM unsupported on Prosody and all 1:1 history sync is silently
      // disabled. Only pay the extra round-trip when the domain didn't already
      // advertise MAM.
      if (!features.includes(NS_MAM)) {
        const accountMamFeatures = await this.fetchAccountMamFeatures(currentJid)
        if (!current() || accountMamFeatures === null) return
        if (accountMamFeatures.length > 0) {
          features = [...new Set([...features, ...accountMamFeatures])].sort()
        }
      }

      // Emit SDK event for server info
      const serverInfo = { domain, identities, features }
      this.deps.emitSDK('connection:server-info', { info: serverInfo })
      onRead?.()

      // Log server identity (e.g. "server/im ejabberd 24.06")
      const primaryIdentity = identities.find(i => i.category === 'server')
      if (primaryIdentity) {
        const idName = primaryIdentity.name ? ` "${primaryIdentity.name}"` : ''
        logInfo(`Server identity: ${primaryIdentity.category}/${primaryIdentity.type}${idName}`)
      }

      // Log key feature flags for troubleshooting
      const keyFeatures = {
        MAM: features.includes(NS_MAM),
        Carbons: features.includes(NS_CARBONS),
        Blocking: features.includes(NS_BLOCKING),
        PubSub: features.some(f => f.startsWith(NS_PUBSUB)),
      }
      const featureSummary = Object.entries(keyFeatures)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')
      logInfo(`Server features (${features.length}): ${featureSummary}`)

      this.deps.emitSDK('console:event', {
        message: `Server ${domain}: ${features.length} features discovered`,
        category: 'connection',
      })
    } catch (err) {
      if (current() && (err as { name?: unknown } | null)?.name === 'StanzaError') onRead?.()
      // Server disco#info not available - that's fine, not all servers support it
      logWarn(`Server disco#info failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Query the user's own bare JID — the archiving JID per XEP-0313 §3 — for MAM
   * support. Used as a fallback when the server-domain disco doesn't advertise
   * MAM: Prosody advertises `urn:xmpp:mam:2` only on the account JID, whereas
   * ejabberd mirrors it onto the domain as well.
   *
   * @param currentJid - The connected full JID
   * @returns The MAM-family feature namespaces advertised by the bare JID
   *   (e.g. `urn:xmpp:mam:2`, `urn:xmpp:mam:2#extended`), an empty array for a
   *   valid result without MAM or a definitive account refusal, or null when
   *   capability knowledge is unavailable.
   */
  private async fetchAccountMamFeatures(currentJid: string): Promise<string[] | null> {
    const bareJid = getBareJid(currentJid)
    if (!bareJid) return null

    try {
      const iq = xml(
        'iq',
        { type: 'get', to: bareJid, id: `mam_support_${generateUUID()}` },
        xml('query', { xmlns: NS_DISCO_INFO })
      )
      const result = await this.deps.sendIQ(iq)
      const query = result.getChild('query', NS_DISCO_INFO)
      if (!query) return null

      return query.getChildren('feature')
        .map((feature: Element) => feature.attrs.var as string)
        .filter((v: string) => typeof v === 'string' && v.startsWith(NS_MAM))
    } catch (err) {
      // A server error reply rejects account discovery; a lost reply remains unknown.
      logWarn(`Account MAM disco failed: ${err instanceof Error ? err.message : String(err)}`)
      return (err as { name?: unknown } | null)?.name === 'StanzaError' ? [] : null
    }
  }

  /**
   * Discover HTTP Upload service (XEP-0363).
   * First checks disco#info directly on server domain (some servers like Prosody
   * advertise the feature there), then falls back to querying disco#items.
   * A request of a replaced connection can still time out later: its failure
   * must not erase what the current connection found.
   */
  async discoverHttpUploadService(onRead?: () => void): Promise<void> {
    const currentJid = this.deps.getCurrentJid()
    if (!currentJid) return
    const { isConnectionCurrent } = this.captureQuery()

    const domain = getDomain(currentJid)
    if (!domain) return

    this.answeredFor.delete('upload')
    const markAnswered = () => {
      this.answeredFor.set('upload', getBareJid(currentJid))
      onRead?.()
    }

    try {
      // 1. First check disco#info directly on server domain
      // Some servers (e.g., Prosody with http_file_share) advertise the upload
      // feature directly on the server rather than as a separate component
      const serverInfoIq = xml(
        'iq',
        { type: 'get', to: domain, id: `info_${generateUUID()}` },
        xml('query', { xmlns: NS_DISCO_INFO })
      )
      const serverInfoResult = await this.deps.sendIQ(serverInfoIq)
      if (!isConnectionCurrent()) return
      const serverQuery = serverInfoResult.getChild('query', NS_DISCO_INFO)
      let answered = serverQuery != null
      const serverFeatures = serverQuery?.getChildren('feature') || []
      const serverHasUpload = serverFeatures.some((f: Element) => f.attrs.var === NS_HTTP_UPLOAD)

      if (serverHasUpload) {
        const uploadService = this.extractUploadService(domain, serverQuery)
        this.deps.emitSDK('connection:http-upload-service', { service: uploadService })
        markAnswered()
        logInfo(`HTTP Upload service: ${domain}${uploadService.maxFileSize ? ` (max ${Math.round(uploadService.maxFileSize / 1024 / 1024)}MB)` : ''}`)
        this.deps.emitSDK('console:event', {
          message: `HTTP Upload service discovered on server: ${domain}${uploadService.maxFileSize ? ` (max ${Math.round(uploadService.maxFileSize / 1024 / 1024)}MB)` : ''}`,
          category: 'connection',
        })
        return
      }

      // 2. Query disco#items on server domain to find upload component
      const itemsIq = xml(
        'iq',
        { type: 'get', to: domain, id: `items_${generateUUID()}` },
        xml('query', { xmlns: NS_DISCO_ITEMS })
      )
      const itemsResult = await this.deps.sendIQ(itemsIq)
      if (!isConnectionCurrent()) return

      // 3. For each item, query disco#info to find HTTP Upload feature
      const itemQuery = itemsResult.getChild('query', NS_DISCO_ITEMS)
      answered &&= itemQuery != null
      const items = itemQuery?.getChildren('item') || []
      logInfo(`Disco#items: ${items.length} component(s) on ${domain}`)

      for (const item of items) {
        const itemJid = item.attrs.jid
        if (!itemJid) continue

        try {
          const infoIq = xml(
            'iq',
            { type: 'get', to: itemJid, id: `info_${generateUUID()}` },
            xml('query', { xmlns: NS_DISCO_INFO })
          )
          const infoResult = await this.deps.sendIQ(infoIq)
          if (!isConnectionCurrent()) return

          // Check for HTTP Upload feature
          const query = infoResult.getChild('query', NS_DISCO_INFO)
          answered &&= query != null
          const features = query?.getChildren('feature') || []
          const hasUpload = features.some((f: Element) => f.attrs.var === NS_HTTP_UPLOAD)

          if (hasUpload) {
            const uploadService = this.extractUploadService(itemJid, query)
            this.deps.emitSDK('connection:http-upload-service', { service: uploadService })
            markAnswered()
            logInfo(`HTTP Upload service: ${itemJid}${uploadService.maxFileSize ? ` (max ${Math.round(uploadService.maxFileSize / 1024 / 1024)}MB)` : ''}`)
            this.deps.emitSDK('console:event', {
              message: `HTTP Upload service discovered: ${itemJid}${uploadService.maxFileSize ? ` (max ${Math.round(uploadService.maxFileSize / 1024 / 1024)}MB)` : ''}`,
              category: 'connection',
            })
            return
          }
        } catch (err) {
          if (!isConnectionCurrent()) return
          answered &&= (err as { name?: unknown } | null)?.name === 'StanzaError'
          // Failed to query this item, continue to next
        }
      }

      // No HTTP Upload service found
      logInfo('No HTTP Upload service found')
      this.deps.emitSDK('connection:http-upload-service', { service: null })
      if (answered) markAnswered()
    } catch (err) {
      if (!isConnectionCurrent()) return
      if ((err as { name?: unknown } | null)?.name === 'StanzaError') markAnswered()
      // disco#info/items not available
      logWarn(`HTTP Upload discovery failed: ${err instanceof Error ? err.message : String(err)}`)
      this.deps.emitSDK('connection:http-upload-service', { service: null })
    }
  }

  /**
   * Discover whether the server supports fulltext search in MAM queries.
   *
   * Sends disco#info to the user's bare JID (the MAM archive endpoint) and
   * looks for XEP-0431: the `urn:xmpp:fulltext:0` feature (what ejabberd
   * announces), or the namespaced fulltext field in an embedded MAM form.
   */
  async discoverMAMSearchCapability(): Promise<void> {
    const currentJid = this.deps.getCurrentJid()
    if (!currentJid) return
    const { isConnectionCurrent } = this.captureQuery()
    this.answeredFor.delete('search')

    try {
      const iq = xml(
        'iq',
        { type: 'get', id: `mam_disco_${generateUUID()}` },
        xml('query', { xmlns: NS_DISCO_INFO })
      )

      const result = await this.deps.sendIQ(iq)
      if (!isConnectionCurrent()) return
      this.answeredFor.set('search', getBareJid(currentJid))
      const query = result.getChild('query', NS_DISCO_INFO)
      if (!query) {
        this.deps.emitSDK('connection:history-search', { supported: false })
        return
      }

      const features = query.getChildren('feature') || []
      let supportsFulltext = features.some((f: Element) => f.attrs.var === NS_FULLTEXT)

      const xForms = query.getChildren('x', NS_DATA_FORMS) || []
      for (const form of xForms) {
        if (supportsFulltext) break
        const fields = form.getChildren('field') || []
        const formType = fields.find((f: Element) => f.attrs.var === 'FORM_TYPE')
        if (formType?.getChildText('value') === NS_MAM) {
          supportsFulltext = fields.some((f: Element) => f.attrs.var === MAM_FULLTEXT_FIELD)
          break
        }
      }

      this.deps.emitSDK('connection:history-search', { supported: supportsFulltext })
      if (supportsFulltext) {
        logInfo('MAM fulltext search: supported')
      }
    } catch (err) {
      if (!isConnectionCurrent()) return
      if ((err as { name?: unknown } | null)?.name === 'StanzaError') this.answeredFor.set('search', getBareJid(currentJid))
      // Disco query failed — assume no fulltext support
      logWarn(`MAM search capability discovery failed: ${err instanceof Error ? err.message : String(err)}`)
      this.deps.emitSDK('connection:history-search', { supported: false })
    }
  }

  /**
   * Extract HTTP Upload service info from a disco#info query result.
   * @param jid - The JID of the service
   * @param query - The query element from disco#info response
   * @returns HttpUploadService with jid and optional maxFileSize
   */
  private extractUploadService(jid: string, query: Element | undefined): HttpUploadService {
    let maxFileSize: number | undefined

    // Extract max-file-size from x-data form if present
    const xForm = query?.getChild('x', 'jabber:x:data')
    if (xForm) {
      const fields = xForm.getChildren('field') || []
      for (const field of fields) {
        if (field.attrs.var === 'max-file-size') {
          const value = field.getChildText('value')
          if (value) {
            maxFileSize = parseInt(value, 10)
          }
          break
        }
      }
    }

    const supportsRetention = query?.getChildren('feature').some(f => f.attrs.var === NS_HTTP_UPLOAD_RETENTION)
    return { jid, maxFileSize, ...(supportsRetention && { supportsRetention: true }) }
  }

  /**
   * Request an upload slot from the HTTP Upload service (XEP-0363).
   * @param filename - Name of the file to upload
   * @param size - Size of the file in bytes
   * @param contentType - MIME type of the file
   * @param options - Optional suggested retention duration in seconds; the server controls its policy
   * @returns Upload slot with PUT and GET URLs
   */
  async requestUploadSlot(filename: string, size: number, contentType: string, options?: { suggestedRetentionSeconds?: number }): Promise<UploadSlot> {
    if (!this.deps.getXmpp()) {
      throw new Error('Not connected')
    }

    const service = this.deps.stores?.connection.getHttpUploadService?.()
    if (!service) {
      throw new Error('HTTP Upload service not available')
    }

    // Check file size limit
    if (service.maxFileSize && size > service.maxFileSize) {
      throw new Error(`File too large (max ${Math.round(service.maxFileSize / 1024 / 1024)}MB)`)
    }

    const suggested = options?.suggestedRetentionSeconds
    if (suggested !== undefined && (!Number.isSafeInteger(suggested) || suggested <= 0)) {
      throw new Error('Retention duration must be a positive safe integer in seconds')
    }

    const iq = xml(
      'iq',
      { type: 'get', to: service.jid, id: `slot_${generateUUID()}` },
      xml('request', {
        xmlns: NS_HTTP_UPLOAD,
        filename,
        size: String(size),
        'content-type': contentType,
      }, ...(suggested === undefined ? [] : [xml('retention', { xmlns: NS_HTTP_UPLOAD_RETENTION, suggested: String(suggested) })]))
    )

    try {
      const result = await this.deps.sendIQ(iq)
      const slot = result.getChild('slot', NS_HTTP_UPLOAD)
      const put = slot?.getChild('put')
      const get = slot?.getChild('get')

      if (!put?.attrs.url || !get?.attrs.url) {
        throw new Error('Invalid upload slot response')
      }

      // Extract headers from put element
      const headers: Record<string, string> = {}
      const headerElements = put.getChildren('header') || []
      for (const h of headerElements) {
        if (h.attrs.name) {
          headers[h.attrs.name] = h.text() || ''
        }
      }

      const applied = slot?.getChild('retention', NS_HTTP_UPLOAD_RETENTION)?.attrs.applied
      const appliedSeconds = applied && /^[0-9]+$/.test(applied) ? Number(applied) : undefined
      const appliedRetentionSeconds = appliedSeconds !== undefined && Number.isSafeInteger(appliedSeconds) && appliedSeconds > 0
        ? appliedSeconds : undefined

      return {
        ...(appliedRetentionSeconds !== undefined && { appliedRetentionSeconds }),
        putUrl: put.attrs.url,
        getUrl: get.attrs.url,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      }
    } catch (err) {
      if (err instanceof Error) {
        throw err
      }
      throw new Error('Failed to request upload slot', { cause: err })
    }
  }
}
