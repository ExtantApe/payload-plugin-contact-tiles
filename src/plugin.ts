import type { Config, Endpoint, PayloadRequest, Plugin } from 'payload'

import { ContactError, EMAIL, clientAddressFrom, emailEdgeWhitespaceControls, errorConstructorName, submitContact, unsafeHeaderCharacters } from './handler.js'
import { memoryLimiter, storeLimiter } from './limit.js'
import { resultAnchor } from './anchor.js'
import { toPublic } from './topics.js'
import type { ContactPluginOptions, ResolvedContact } from './types.js'

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

const MAX_BODY = 64 * 1024
const tooBig = () => new ContactError('invalid', 'That message is too large.', 413)
const unsafeAddressCharacters = /[\s\p{Cc}\\]/u
const isSitePath = (value: string) =>
  typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !unsafeAddressCharacters.test(value)

const domainLabel = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,61}[\p{L}\p{M}\p{N}])?$/u

function isTopicRecipient(value: string): boolean {
  if (typeof value !== 'string' || value.length > 254 || unsafeAddressCharacters.test(value) || !EMAIL.test(value)) return false
  const [local, domain] = value.split('@') as [string, string]
  return local.length <= 64 && local.split('.').every(Boolean) && domain.split('.').every((label) => domainLabel.test(label))
}

function wholeNumber(option: string, value: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    const range = min === 1 && max === Number.MAX_SAFE_INTEGER ? 'a positive safe integer' : `an integer from ${min} to ${max}`
    throw new Error(`Contact tiles: \`${option}\` must be ${range}.`)
  }
  return value
}

/**
 * Reads a JSON or url-encoded body, at most 64 KB. A larger `content-length` is refused before reading, and a
 * stream is cut off at the cap. Multipart is refused. Anything unreadable counts as empty, which fails validation.
 */
const readBody = async (req: PayloadRequest): Promise<{ data: Record<string, unknown>; form: boolean }> => {
  const type = req.headers.get('content-type') ?? ''
  if (type.includes('multipart/form-data')) throw new ContactError('invalid', 'This form can’t take file uploads.', 415)
  const form = type.includes('application/x-www-form-urlencoded')
  const declared = Number(req.headers.get('content-length') ?? 0)
  if (declared > MAX_BODY) throw tooBig()
  let body = ''
  const reader = (req.body as ReadableStream<Uint8Array> | null | undefined)?.getReader?.()
  if (reader) {
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY) {
        await reader.cancel().catch(() => undefined)
        throw tooBig()
      }
      chunks.push(value)
    }
    body = new TextDecoder().decode(Buffer.concat(chunks))
  }
  try {
    if (form) return { data: Object.fromEntries(new URLSearchParams(body).entries()), form }
    const parsed = JSON.parse(body) as unknown
    return { data: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}, form }
  } catch {
    return { data: {}, form }
  }
}

/** Resolves and checks the options. Throws at start-up for anything that would fail later or leak. */
export function resolveOptions(options: ContactPluginOptions): ResolvedContact {
  if (!options?.topics?.length) throw new Error('Contact tiles: give `topics`, at least one.')
  const topics = new Map<string, ContactPluginOptions['topics'][number]>()
  for (const t of options.topics) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(t.id ?? '')) throw new Error(`Contact tiles: topic id "${t.id}" must be lowercase letters, digits and hyphens.`)
    if (topics.has(t.id)) throw new Error(`Contact tiles: topic id "${t.id}" is used twice.`)
    if (!t.label?.trim() || /[\r\n]/.test(t.label)) throw new Error(`Contact tiles: topic "${t.id}" needs a one-line label.`)
    if (!isTopicRecipient(t.to)) {
      throw new Error(`Contact tiles: topic "${t.id}" needs one plain email address in \`to\`.`)
    }
    topics.set(t.id, t)
  }
  const tiles = options.tiles ?? options.topics.slice(0, 6).map((t) => ({ topic: t.id }))
  for (const tile of tiles) if (!topics.has(tile.topic)) throw new Error(`Contact tiles: a tile points at "${tile.topic}", which isn't a topic.`)
  const redirectTo = options.redirectTo ?? '/contact'
  if (!isSitePath(redirectTo)) throw new Error('Contact tiles: `redirectTo` must be a path on the site, such as /contact.')
  const path = options.path ?? '/contact'
  if (!isSitePath(path) || /[?#]/.test(path)) throw new Error('Contact tiles: `path` must be an endpoint path starting with a slash, such as /contact.')
  const limits = {
    address: wholeNumber('limits.address', options.limits?.address ?? 5),
    email: wholeNumber('limits.email', options.limits?.email ?? 3),
  }
  const windowMinutes = wholeNumber('windowMinutes', options.windowMinutes ?? 60, 1, Math.floor(Number.MAX_SAFE_INTEGER / 60_000))
  const windowMs = windowMinutes * 60_000
  const maxKeys = wholeNumber('maxKeys', options.maxKeys ?? 50_000)
  const verifyTimeoutMs = wholeNumber('verifyTimeoutMs', options.verifyTimeoutMs ?? 10_000, 1, 2 ** 31 - 1)
  const maxMessage = wholeNumber('maxMessage', options.maxMessage ?? 5000, 5)
  const rl = options.rateLimit
  if (rl !== undefined && typeof rl !== 'function' &&
    (typeof rl !== 'object' || rl === null || Array.isArray(rl) || typeof rl.store?.hit !== 'function')) {
    throw new Error('Contact tiles: `rateLimit` must be a function or an object with a store.hit function.')
  }
  const { verifyHuman, trustProxy, clientAddress, subjectPrefix } = options
  if (verifyHuman !== undefined && typeof verifyHuman !== 'function') {
    throw new Error('Contact tiles: `verifyHuman` must be a function.')
  }
  if (trustProxy !== undefined && trustProxy !== false && trustProxy !== 'x-real-ip' && trustProxy !== 'x-forwarded-for') {
    throw new Error('Contact tiles: `trustProxy` must be false, "x-real-ip" or "x-forwarded-for".')
  }
  if (clientAddress !== undefined && typeof clientAddress !== 'function') {
    throw new Error('Contact tiles: `clientAddress` must be a function.')
  }
  if (subjectPrefix !== undefined && (
    typeof subjectPrefix !== 'string' || unsafeHeaderCharacters.test(subjectPrefix) || emailEdgeWhitespaceControls.test(subjectPrefix)
  )) {
    throw new Error('Contact tiles: `subjectPrefix` must be a string without line breaks, control characters, Unicode format characters or blank fillers.')
  }
  const rateLimit = typeof rl === 'function' ? rl
    : rl ? storeLimiter(rl.store, limits, windowMs)
    : memoryLimiter(limits, windowMs, Date.now, maxKeys)
  return {
    topics,
    tiles,
    subjectPrefix: subjectPrefix ?? '[Contact]',
    path,
    redirectTo,
    honeypotField: options.honeypotField ?? 'website',
    limits,
    windowMs,
    rateLimit,
    clientAddress: clientAddress ?? clientAddressFrom(trustProxy ?? false),
    verifyTimeoutMs,
    maxMessage,
    verifyHuman,
    humanTokenField: options.humanTokenField ?? 'humanToken',
  }
}

export const contactEndpoints = (o: ResolvedContact): Endpoint[] => [
  {
    path: o.path,
    method: 'post',
    handler: async (req) => {
      const form = (req.headers.get('content-type') ?? '').includes('application/x-www-form-urlencoded')
      try {
        await submitContact(o, req, async () => (await readBody(req)).data)
        return form ? redirect(o, 'sent', '1') : json({ ok: true })
      } catch (err) {
        const e =
          err instanceof ContactError
            ? err
            : (req.payload.logger?.error?.({ errorName: errorConstructorName(err), msg: 'contact-tiles: request failed' }), new ContactError('error', 'Something went wrong. Please try again later.', 500))
        return form ? redirect(o, 'error', e.code) : json({ error: { code: e.code, message: e.message } }, e.status)
      }
    },
  },
  {
    // What the browser may know: ids, labels, synonyms and hints. Never an address.
    path: `${o.path}/topics`,
    method: 'get',
    handler: () => json(publicConfig(o)),
  },
]

const redirect = (o: ResolvedContact, key: 'sent' | 'error', value: string) => {
  const url = new URL(o.redirectTo, 'https://contact-tiles.invalid')
  url.searchParams.delete(key === 'sent' ? 'error' : 'sent')
  url.searchParams.set(key, value)
  if (!url.hash) url.hash = resultAnchor
  // A dot segment can normalize the pathname to one that starts with two slashes.
  const path = url.pathname.startsWith('//') ? '/.' + url.pathname : url.pathname
  return new Response(null, { status: 303, headers: { Location: path + url.search + url.hash, 'Cache-Control': 'no-store' } })
}

/** Topics and tiles for the page, with no addresses. Use it in a server component, or fetch `GET <path>/topics`. */
export function publicConfig(o: ResolvedContact) {
  return {
    topics: [...o.topics.values()].map(toPublic),
    tiles: o.tiles.map((t) => ({ topic: t.topic, label: t.label ?? o.topics.get(t.topic)!.label, ...(t.hint ?? o.topics.get(t.topic)!.hint ? { hint: t.hint ?? o.topics.get(t.topic)!.hint } : {}) })),
    path: o.path,
    honeypotField: o.honeypotField,
    humanCheck: !!o.verifyHuman,
    humanTokenField: o.humanTokenField,
    maxMessage: o.maxMessage,
  }
}

/**
 * Contact tiles: a contact form's back end. Topics, routes and tiles come from the options. It adds two
 * endpoints and no collections, and stores nothing.
 */
export const contactTilesPlugin =
  (options: ContactPluginOptions): Plugin =>
  (config: Config): Config => {
    const o = resolveOptions(options)
    const taken = new Set((config.endpoints ?? []).map((e) => `${e.method}:${e.path}`))
    for (const e of contactEndpoints(o)) if (taken.has(`${e.method}:${e.path}`)) throw new Error(`Contact tiles: ${e.method.toUpperCase()} ${e.path} already exists in this config. Set \`path\`.`)
    return { ...config, endpoints: [...(config.endpoints ?? []), ...contactEndpoints(o)] }
  }

export type PublicConfig = ReturnType<typeof publicConfig>
