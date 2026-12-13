import { createHash } from 'node:crypto'

import type { Config, PayloadRequest } from 'payload'
import { describe, expect, it, test, vi } from 'vitest'

import { contactEndpoints, contactTilesPlugin, memoryLimiter, publicConfig, resolveOptions, resultAnchor, searchTopics, toPublic, type ContactPluginOptions } from '../src/index.js'
import { MAX_QUERY, MAX_WORDS } from '../src/topics.js'
import { good, make, topics } from './helpers.js'

describe('routing and sending', () => {
  it('sends to the topic group with the sender as reply-to, and stores nothing', async () => {
    const { call, sent } = make()
    const res = await call(good)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ to: 'orders@example.com', replyTo: 'Made Up <made.up@example.org>' })
    expect(String(sent[0]!.subject)).toBe('[Contact] Order question: Made Up')
    expect(String(sent[0]!.text)).toContain('Where is my order')
  })

  it('routes each topic to its own group', async () => {
    const { call, sent } = make()
    await call({ ...good, topic: 'press' })
    expect(sent[0]!.to).toBe('press@example.com')
  })

  it('refuses an unknown topic and sends nothing', async () => {
    const { call, sent } = make({ limits: { address: 99, email: 99 } })
    for (const topic of ['nope', '', 'ORDERS', 'orders@example.com', '__proto__', 'constructor', 7]) {
      const res = await call({ ...good, topic })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unknownTopic')
    }
    expect(sent).toHaveLength(0)
  })

  it('never trusts an address from the client', async () => {
    const { call, sent } = make()
    await call({ ...good, to: 'attacker@example.net', cc: 'attacker@example.net', bcc: 'attacker@example.net', replyTo: 'x@example.net', recipient: 'attacker@example.net' })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.to).toBe('orders@example.com')
    expect(JSON.stringify(sent[0])).not.toContain('attacker')
    // a topic field holding an address is an unknown topic, not a route
    const res = await call({ ...good, topic: 'attacker@example.net' })
    expect(res.status).toBe(400)
    expect(sent).toHaveLength(1)
  })

  it('logs only the adapter error constructor and returns a plain 500', async () => {
    const m = make()
    m.payload.sendEmail = async () => {
      throw new TypeError('delivery failed for visitor@example.org')
    }
    const res = await m.call(good)
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toContain('visitor@example.org')
    expect(m.logs).toEqual([{ errorName: 'TypeError', msg: 'contact-tiles: send failed' }])
  })

  it('logs only the verifier error constructor when verification fails', async () => {
    const { call, logs, sent } = make({
      verifyHuman: async () => { throw new RangeError('check failed for visitor@example.org') },
    })
    expect((await call(good)).status).toBe(400)
    expect(sent).toHaveLength(0)
    expect(logs).toEqual([{ errorName: 'RangeError', msg: 'contact-tiles: the human check failed, so refused' }])
  })

  it('unreadable bodies fail validation', async () => {
    const { call, sent } = make()
    for (const body of ['not json', '[]', 'null', '"x"']) expect((await call(body)).status).toBe(400)
    expect(sent).toHaveLength(0)
  })
})

describe('validation', () => {
  it.each([
    ['name', { name: '' }],
    ['name too long', { name: 'x'.repeat(101) }],
    ['email', { email: 'not-an-email' }],
    ['email with a space', { email: 'a b@example.com' }],
    ['email with two addresses', { email: 'a@example.com,b@example.net' }],
    ['email too long', { email: `${'a'.repeat(250)}@example.com` }],
    ['message short', { message: 'hi' }],
    ['message long', { message: 'x'.repeat(5001) }],
    ['non-string fields', { name: ['a'], email: { a: 1 }, message: 5 }],
  ])('refuses a bad %s', async (_n, bad) => {
    const { call, sent } = make()
    const res = await call({ ...good, ...bad })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid')
    expect(sent).toHaveLength(0)
  })
})

describe('header injection', () => {
  const evil = ['A\r\nBcc: x@example.net', 'A\nBcc: x@example.net', 'A\rBcc: x@example.net', 'A B', 'A\0B']
  it.each(evil)('refuses a line break or NUL in the name (%j)', async (name) => {
    const { call, sent } = make()
    expect((await call({ ...good, name })).status).toBe(400)
    expect(sent).toHaveLength(0)
  })
  it.each(evil)('refuses a line break or NUL in the email (%j)', async (tail) => {
    const { call, sent } = make()
    expect((await call({ ...good, email: `made.up@example.org${tail}` })).status).toBe(400)
    expect(sent).toHaveLength(0)
  })
  describe.each(['name', 'email'] as const)('%s', (field) => {
    it.each(['\n', '\r', '\u2028', '\u2029', '\0', '\uFEFF'])('refuses line separator, NUL or BOM %j at both edges of the raw value', async (separator) => {
      for (const value of [separator + good[field], good[field] + separator]) {
        const { call, sent } = make()
        expect((await call({ ...good, [field]: value })).status, JSON.stringify(value)).toBe(400)
        expect(sent).toHaveLength(0)
      }
    })

    test.each([
      '\u061C', '\u00AD', '\u034F', '\u180E', '\u206A', '\uFFF9', '\u{E0001}',
      '\u{E0041}', '\u115F', '\u1160', '\u3164', '\uFFA0', '\u2800', '\u{1D173}',
    ])('refuses Unicode format or filler character %j inside the value', async (character) => {
      const { call, sent } = make()
      const value = good[field].slice(0, 2) + character + good[field].slice(2)
      expect((await call({ ...good, [field]: value })).status).toBe(400)
      expect(sent).toHaveLength(0)
    })

    it.each([
      '\u0001', '\u001B', '\u007F', '\u0085', '\u200B', '\u202E',
      '\u2060', '\u2066', '\uFEFF', '\t', '\f', '\v',
    ])('refuses control or invisible character %j inside the value', async (character) => {
      const { call, sent } = make()
      const value = good[field].slice(0, 2) + character + good[field].slice(2)
      const res = await call({ ...good, [field]: value })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: { code: 'invalid', message: 'Name and email can’t contain line breaks.' } })
      expect(sent).toHaveLength(0)
    })
  })

  it('trims ordinary surrounding spaces from the name and email', async () => {
    const { call, sent } = make()
    expect((await call({ ...good, name: '  Made Up  ', email: '  made.up@example.org  ' })).status).toBe(200)
    expect(sent[0]!.replyTo).toBe('Made Up <made.up@example.org>')
  })

  it.each(['\t', '\f', '\v', '\u00A0'])('trims email edge whitespace %j', async (space) => {
    const { call, sent } = make()
    expect((await call({ ...good, email: space + good.email + space })).status).toBe(200)
    expect(sent[0]!.replyTo).toBe(good.name + ' <' + good.email + '>')
  })

  it.each(['Zoë Müller', 'José'])('keeps accented name %s in both mail headers', async (name) => {
    const { call, sent } = make()
    expect((await call({ ...good, name })).status).toBe(200)
    expect(sent[0]).toMatchObject({
      replyTo: name + ' <' + good.email + '>',
      subject: '[Contact] Order question: ' + name,
    })
  })

  test.each(['نیک‌نام', 'क्‍ष'])('keeps a name %j that needs a zero-width joiner or non-joiner', async (name) => {
    const { call, sent } = make()
    expect((await call({ ...good, name })).status).toBe(200)
    expect(sent[0]).toMatchObject({ replyTo: name + ' <' + good.email + '>' })
  })

  test.each(['‌', '‍'])('still refuses %j in the email', async (character) => {
    const { call, sent } = make()
    const email = good.email.slice(0, 2) + character + good.email.slice(2)
    expect((await call({ ...good, email })).status).toBe(400)
    expect(sent).toHaveLength(0)
  })

  test.each(['أحمد علي', 'דוד כהן', '山田 花子', 'Alex 😊'])('keeps Unicode name %s in both mail headers', async (name) => {
    const { call, sent } = make()
    expect((await call({ ...good, name })).status).toBe(200)
    expect(sent[0]).toMatchObject({
      replyTo: name + ' <' + good.email + '>',
      subject: '[Contact] Order question: ' + name,
    })
  })

  it('keeps angle brackets and quotes in a name out of the reply-to', async () => {
    const { call, sent } = make()
    await call({ ...good, name: 'Mallory "<evil@example.net>"' })
    expect(sent[0]!.replyTo).toBe('Mallory evil@example.net <made.up@example.org>')
    expect(String(sent[0]!.replyTo)).not.toMatch(/[<>"].*[<>"].*[<>"]/)
  })
  it('refuses a topic label with a line break at start-up', () => {
    expect(() => make({ topics: [{ id: 'a', label: 'A\r\nBcc: x@example.net', to: 'a@example.com' }] })).toThrow(/label/)
  })
  it('a line break in the message is body text and can’t reach a header', async () => {
    const { call, sent } = make()
    await call({ ...good, message: 'line one\r\nBcc: x@example.net\r\nmore' })
    expect(String(sent[0]!.subject)).not.toMatch(/[\r\n]/)
    expect(String(sent[0]!.replyTo)).not.toMatch(/[\r\n]/)
    expect(sent[0]).not.toHaveProperty('bcc')
  })
})

describe('honeypot', () => {
  it('looks like success and sends nothing', async () => {
    const { call, sent } = make()
    const res = await call({ ...good, website: 'https://spam.example.net' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(sent).toHaveLength(0)
  })
  it('uses the configured field name, and the default name then does nothing', async () => {
    const { call, sent } = make({ honeypotField: 'url' })
    await call({ ...good, url: 'x' })
    expect(sent).toHaveLength(0)
    await call({ ...good, website: 'x' })
    expect(sent).toHaveLength(1)
  })
  it('whitespace alone doesn’t trip it', async () => {
    const { call, sent } = make()
    await call({ ...good, website: '   ' })
    expect(sent).toHaveLength(1)
  })
  it('a bot that fills it still uses up its address count', async () => {
    const { call } = make({ limits: { address: 2 } })
    await call({ ...good, website: 'x' })
    await call({ ...good, website: 'x' })
    expect((await call({ ...good })).status).toBe(429)
  })
})

describe('rate limits', () => {
  it('limits per address, counting refused requests too', async () => {
    const { call, sent } = make({ limits: { address: 3, email: 99 } })
    for (let i = 0; i < 3; i++) expect((await call({ ...good, message: 'x' })).status).toBe(400)
    const res = await call(good)
    expect(res.status).toBe(429)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('busy')
    expect(sent).toHaveLength(0)
    expect((await call(good, { ip: '203.0.113.9' })).status).toBe(200)
  })
  it('limits per email, whatever the address or letter case', async () => {
    const { call, sent } = make({ limits: { address: 99, email: 2 } })
    expect((await call(good, { ip: '203.0.113.1' })).status).toBe(200)
    expect((await call({ ...good, email: 'MADE.UP@example.org' }, { ip: '203.0.113.2' })).status).toBe(200)
    expect((await call(good, { ip: '203.0.113.3' })).status).toBe(429)
    expect(sent).toHaveLength(2)
    expect((await call({ ...good, email: 'other@example.org' }, { ip: '203.0.113.3' })).status).toBe(200)
  })
  it('requests with no address share one count', async () => {
    const m = make({ limits: { address: 2, email: 99 } })
    const call = (b: unknown) => m.call(b, { ip: '' })
    // an empty x-real-ip is no address at all
    expect((await call(good)).status).toBe(200)
    expect((await call(good)).status).toBe(200)
    expect((await call(good)).status).toBe(429)
  })
  it('behind a proxy the last x-forwarded-for entry counts, so a faked first entry buys nothing', async () => {
    const m = make({ limits: { address: 1, email: 99 }, trustProxy: 'x-forwarded-for' })
    const call = (xff: string) => m.call(good, { ip: '', headers: { 'x-real-ip': '', 'x-forwarded-for': xff } })
    expect((await call('1.1.1.1, 203.0.113.7')).status).toBe(200)
    expect((await call('2.2.2.2, 203.0.113.7')).status).toBe(429)
  })
  it('fails closed when the limiter throws, answers false, or answers something other than true', async () => {
    for (const rateLimit of [() => { throw new Error('db down') }, async () => { throw new Error('down') }, () => false, () => undefined as never, () => 'yes' as never, () => 1 as never]) {
      const { call, sent } = make({ rateLimit })
      const res = await call(good)
      expect([429, 503]).toContain(res.status)
      expect(sent).toHaveLength(0)
    }
    const { call } = make({ rateLimit: () => { throw new Error('x') } })
    expect((await call(good)).status).toBe(503)
  })
  it('a custom limiter is asked about the address and the email', async () => {
    const asked: string[] = []
    const { call } = make({ rateLimit: (kind, key) => (asked.push(kind), key !== '', true) })
    await call(good)
    expect(asked).toEqual(['address', 'email'])
  })
  const observeStorage = (lim: ReturnType<typeof memoryLimiter>, visitor: string) => {
    const set = vi.spyOn(Map.prototype, 'set')
    try {
      lim('email', visitor)
      const write = set.mock.calls.findIndex(([, value]) => Array.isArray(value) && value.length === 1 && typeof value[0] === 'number')
      return set.mock.contexts[write] as Map<string, number[]>
    } finally {
      set.mockRestore()
    }
  }

  it('stores only a hashed visitor key in the built-in limiter', () => {
    const visitor = 'Visitor@example.org'
    const lim = memoryLimiter({ address: 1, email: 1 }, 1000, () => 0)
    const storage = observeStorage(lim, visitor)
    const hash = createHash('sha256').update(visitor.toLowerCase()).digest('hex')
    expect([...storage.keys()]).toEqual(['email:' + hash])
    expect([...storage.keys()][0]).not.toContain(visitor.toLowerCase())
  })

  it('removes an expired key from built-in limiter storage', () => {
    let now = 0
    const lim = memoryLimiter({ address: 1, email: 1 }, 1000, () => now)
    const visitor = 'visitor@example.org'
    const storage = observeStorage(lim, visitor)
    const [expired] = [...storage.keys()]
    expect(expired).toBeDefined()
    expect(lim('email', visitor)).toBe(false)
    now = 1001
    expect(lim('email', 'another@example.org')).toBe(true)
    expect(storage.has(expired!)).toBe(false)
    expect(lim('email', visitor)).toBe(true)
  })
})

describe('no-JS form posts', () => {
  it('redirects back with sent=1', async () => {
    const { call, sent } = make()
    const res = await call(good, { form: true })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/contact?sent=1#contact-result')
    expect(sent).toHaveLength(1)
  })
  it.each([
    ['/help', '/help?sent=1#contact-result', '/help?error=invalid#contact-result'],
    ['/help?lang=en', '/help?lang=en&sent=1#contact-result', '/help?lang=en&error=invalid#contact-result'],
    ['/help#details', '/help?sent=1#details', '/help?error=invalid#details'],
    ['/help?lang=en#details', '/help?lang=en&sent=1#details', '/help?lang=en&error=invalid#details'],
    ['/help?error=old&sent=0#details', '/help?sent=1#details', '/help?error=invalid#details'],
    ['/help/..//outside.example?lang=en', '/.//outside.example?lang=en&sent=1#contact-result', '/.//outside.example?lang=en&error=invalid#contact-result'],
  ])('puts the result in the query and keeps the fragment for %s', async (redirectTo, success, failure) => {
    const { call } = make({ redirectTo })
    const sent = await call(good, { form: true })
    const refused = await call({ ...good, email: 'bad' }, { form: true })
    expect(sent.status).toBe(303)
    expect(refused.status).toBe(303)
    expect(sent.headers.get('location')).toBe(success)
    expect(refused.headers.get('location')).toBe(failure)
  })

  it('redirects back with the error code', async () => {
    const { call } = make({ redirectTo: '/help/contact' })
    const res = await call({ ...good, email: 'bad' }, { form: true })
    expect(res.headers.get('location')).toBe('/help/contact?error=invalid#contact-result')
  })
})

describe('what the browser may see', () => {
  it('lists topics and tiles with no address anywhere', async () => {
    const { topicsReq } = make()
    const text = JSON.stringify(await (await topicsReq()).json())
    expect(text).toContain('Order question')
    expect(text).toContain('refund')
    expect(text).not.toMatch(/@example\.com/)
    expect(text).not.toContain('"to"')
  })
  it('publicConfig and toPublic drop the address', () => {
    expect(toPublic(topics[0]!)).not.toHaveProperty('to')
    expect(JSON.stringify(publicConfig(make().o))).not.toContain('@')
  })
  it('an error never includes an address', async () => {
    const { call } = make()
    const res = await call({ ...good, topic: 'nope' })
    expect(await res.text()).not.toContain('@example.com')
  })
  it('tiles default to the first six topics and use the topic label', () => {
    const cfg = publicConfig(make({ tiles: [{ topic: 'press', label: 'Media' }] }).o)
    expect(cfg.tiles).toEqual([{ topic: 'press', label: 'Media' }])
    expect(publicConfig(make().o).tiles.map((t) => t.topic)).toEqual(['orders', 'sponsors', 'press', 'other'])
  })
})

describe('configuration', () => {
  it.each([
    ['no topics', { topics: [] }],
    ['a bad id', { topics: [{ id: 'Bad Id', label: 'x', to: 'a@example.com' }] }],
    ['a repeated id', { topics: [topics[0]!, topics[0]!] }],
    ['no address', { topics: [{ id: 'a', label: 'A', to: '' }] }],
    ['two addresses', { topics: [{ id: 'a', label: 'A', to: 'a@example.com, b@example.com' }] }],
    ['a display name in the address', { topics: [{ id: 'a', label: 'A', to: 'A <a@example.com>' }] }],
    ['a tile for no topic', { tiles: [{ topic: 'ghost' }] }],
    ['an outside redirect', { redirectTo: 'https://example.net/' }],
    ['a protocol-relative redirect', { redirectTo: '//example.net/' }],
  ])('refuses %s at start-up', (_n, extra) => {
    expect(() => make(extra as unknown as Partial<ContactPluginOptions>)).toThrow(/Contact tiles/)
  })
  describe.each(['path', 'redirectTo'] as const)('%s', (option) => {
    it.each(['', '/help me', '/help\u0085me', '/help\nme', '/help\u0001me', 'help', '//outside.example/help', 'https://outside.example/help', '/\\outside.example'])(
      'refuses an unsafe route %j at start-up',
      (route) => expect(() => make({ [option]: route })).toThrow(option),
    )
  })

  it.each(['/help?lang=en', '/help#details'])('refuses a non-path endpoint %j at start-up', (path) => {
    expect(() => make({ path })).toThrow('path')
  })

  it.each([
    'orders @example.com', 'orders\u0001@example.com', '@example.com', 'orders@', 'orders@@example.com',
    'orders@example', '.orders@example.com', 'or..ders@example.com', 'orders@ex/ample.com',
    'orders@example..com', ['orders', '-example.com'].join('@'), 'orders@example.com.',
  ])(
    'refuses an invalid topic recipient %j at start-up',
    (to) => expect(() => make({ topics: [{ ...topics[0]!, to }] })).toThrow('email address'),
  )

  it.each([
    ['verifyHuman', null], ['verifyHuman', true],
    ['rateLimit', null], ['rateLimit', true], ['rateLimit', 'shared'], ['rateLimit', []],
    ['rateLimit', {}], ['rateLimit', { hit: () => ({ count: 1 }) }],
    ['rateLimit', { store: null }], ['rateLimit', { store: { hit: true } }],
    ['trustProxy', true], ['trustProxy', null], ['trustProxy', 'forwarded'],
    ['clientAddress', null], ['clientAddress', 'x-real-ip'],
    ['subjectPrefix', null], ['subjectPrefix', 7], ['subjectPrefix', 'Contact\0'],
    ['subjectPrefix', 'Contact\t'], ['subjectPrefix', 'Contact\u0085'], ['subjectPrefix', 'Contact\u2028'],
  ])('refuses invalid %s option %j at start-up', (option, value) => {
    expect(() => make({ [option]: value })).toThrow(new RegExp('^Contact tiles: .' + option + '.'))
  })

  test.each(['Help\u202E desk', 'Help\u200B desk'])('refuses a subject prefix with a Unicode format character %j at start-up', (subjectPrefix) => {
    expect(() => make({ subjectPrefix })).toThrow(/subjectPrefix/)
  })

  test.each(['Help desk', 'Équipe assistance'])('starts with subject prefix %s', (subjectPrefix) => {
    expect(make({ subjectPrefix }).o.subjectPrefix).toBe(subjectPrefix)
  })

  it('starts with the documented callback, store, proxy and subject options', () => {
    const verifyHuman = async () => true
    const clientAddress = () => null
    const rateLimit = async () => true
    const store = { hit: async () => ({ count: 1 }) }
    for (const trustProxy of [false, 'x-real-ip', 'x-forwarded-for'] as const) {
      for (const limiter of [undefined, rateLimit, { store }]) {
        expect(() => resolveOptions({ topics, verifyHuman, clientAddress, rateLimit: limiter, trustProxy, subjectPrefix: 'Help desk' })).not.toThrow()
      }
    }
    expect(() => resolveOptions({ topics })).not.toThrow()
  })

  it('accepts custom site paths and a plain topic recipient', async () => {
    const { o, call, sent } = make({ path: '/help/contact', redirectTo: '/help?lang=en#details', topics: [{ ...topics[0]!, to: 'orders+web@example.com' }] })
    expect(contactEndpoints(o).map(({ path }) => path)).toEqual(['/help/contact', '/help/contact/topics'])
    expect((await call(good)).status).toBe(200)
    expect(sent[0]!.to).toBe('orders+web@example.com')
  })

  describe.each([
    { option: 'limits.address', options: (value: number) => ({ limits: { address: value } }) },
    { option: 'limits.email', options: (value: number) => ({ limits: { email: value } }) },
    { option: 'windowMinutes', options: (value: number) => ({ windowMinutes: value }) },
    { option: 'maxKeys', options: (value: number) => ({ maxKeys: value }) },
    { option: 'maxMessage', options: (value: number) => ({ maxMessage: value }) },
    { option: 'verifyTimeoutMs', options: (value: number) => ({ verifyTimeoutMs: value }) },
  ])('$option', ({ option, options }) => {
    it.each([NaN, Infinity, -1, 0, 1.5])('refuses an invalid numeric guard value %s at start-up', (value) => {
      expect(() => make(options(value))).toThrow(option)
    })
  })

  it('refuses a message cap below the minimum supported length', () => {
    expect(() => make({ maxMessage: 4 })).toThrow('maxMessage')
  })

  it('refuses a verifier timeout above the timer range', () => {
    expect(() => make({ verifyTimeoutMs: 2 ** 31 })).toThrow('verifyTimeoutMs')
  })

  it('adds two endpoints and no collections, and refuses a clash', async () => {
    const cfg = (await contactTilesPlugin({ topics })({ collections: [] } as unknown as Config)) as Config
    expect(cfg.endpoints?.map((e) => `${e.method} ${e.path}`)).toEqual(['post /contact', 'get /contact/topics'])
    expect(cfg.collections).toEqual([])
    expect(() => contactTilesPlugin({ topics })(cfg)).toThrow(/already exists/)
  })
})

describe('search', () => {
  const pub = topics.map(toPublic)
  it('finds by label, synonym and word, best first', () => {
    expect(searchTopics(pub, 'ord')[0]!.id).toBe('orders')
    expect(searchTopics(pub, 'refund').map((t) => t.id)).toEqual(['orders', 'other'])
    expect(searchTopics(pub, 'podcast')[0]!.id).toBe('press')
    expect(searchTopics(pub, 'Jöurnalist')[0]!.id).toBe('press')
  })
  it('gives all topics for an empty query, and only the fallback when nothing matches', () => {
    expect(searchTopics(pub, '  ')).toHaveLength(4)
    expect(searchTopics(pub, 'zzz').map((t) => t.id)).toEqual(['other'])
  })
  it('ignores filler words', () => {
    expect(searchTopics(pub, 'where is my kit').map((t) => t.id)).toEqual(['orders', 'other'])
    expect(searchTopics(pub, 'I want to be featured on a podcast').map((t) => t.id)).toEqual(['press', 'other'])
    expect(searchTopics(pub, 'I want to sponsor you')[0]!.id).toBe('sponsors')
  })
  it('uses the words as given when the query is only filler', () => {
    expect(searchTopics(pub, 'the').map((t) => t.id)).toEqual(['other'])
    expect(searchTopics([{ id: 'a', label: 'My account' }, { id: 'other', label: 'Other' }], 'my').map((t) => t.id)).toEqual(['a', 'other'])
  })
  it('ranks by how many words match, full matches first, then lists partial matches', () => {
    const t = [
      { id: 'a', label: 'Order question', synonyms: ['refund'] },
      { id: 'b', label: 'Podcast guest', synonyms: ['refund', 'interview'] },
      { id: 'c', label: 'Podcast' },
    ]
    expect(searchTopics(t, 'podcast refund interview').map((x) => x.id)).toEqual(['b', 'c', 'a'])
    expect(searchTopics(t, 'order podcast').map((x) => x.id)).toEqual(['a', 'b', 'c'])
  })
  it('matches a longer typed word to a shorter topic word (featured, interviews)', () => {
    expect(searchTopics(pub, 'interviews').map((t) => t.id)).toEqual(['press', 'other'])
  })
  it('always puts the fallback last, even when it matches and the limit is small', () => {
    expect(searchTopics(pub, 'something', 8).map((t) => t.id)).toEqual(['other'])
    expect(searchTopics(pub, 'o', 2).map((t) => t.id)).toHaveLength(2)
    expect(searchTopics(pub, 'o', 2).at(-1)!.id).toBe('other')
    expect(searchTopics(pub, 'zzz', 8, 'nothing')).toEqual([])
    expect(searchTopics(pub, 'sponsor', 8, 'press').map((t) => t.id)).toEqual(['sponsors', 'press'])
  })
  it('puts a label start before a synonym start', () => {
    const t = [
      { id: 'b', label: 'Billing', synonyms: ['sponsor'] },
      { id: 's', label: 'Sponsors' },
    ]
    expect(searchTopics(t, 'spon').map((x) => x.id)).toEqual(['s', 'b'])
  })
})

describe('redirect anchor', () => {
  it('adds the result anchor to default no-JS redirects', async () => {
    const { call } = make()
    expect((await call(good, { form: true })).headers.get('location')).toMatch(/#contact-result$/)
    expect((await call({ ...good, topic: 'nope' }, { form: true })).headers.get('location')).toBe('/contact?error=unknownTopic#contact-result')
    expect(resultAnchor).toBe('contact-result')
  })
})

describe('optional human check', () => {
  it('is off unless set: behavior is unchanged and the page is told so', async () => {
    const { call, sent, o } = make()
    expect((await call(good)).status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(publicConfig(o).humanCheck).toBe(false)
  })
  it('true sends, and the token, address and request reach the hook', async () => {
    const seen: { token?: string; address: string | null; hasReq: boolean }[] = []
    const { call, sent, o } = make({ verifyHuman: ({ token, address, req }) => (seen.push({ token, address, hasReq: !!req?.headers?.get }), true) })
    expect((await call({ ...good, humanToken: 'tok-123' }, { ip: '203.0.113.5' })).status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(seen).toEqual([{ token: 'tok-123', address: '203.0.113.5', hasReq: true }])
    expect(publicConfig(o).humanCheck).toBe(true)
  })
  it('a missing or non-string token reaches the hook as undefined', async () => {
    const tokens: unknown[] = []
    const { call } = make({ verifyHuman: ({ token }) => (tokens.push(token), true) })
    await call(good)
    await call({ ...good, humanToken: ['x'] })
    expect(tokens).toEqual([undefined, undefined])
  })
  it('reads the token from the configured field', async () => {
    const tokens: unknown[] = []
    const { call } = make({ humanTokenField: 'cf-turnstile-response', verifyHuman: ({ token }) => (tokens.push(token), true) })
    await call({ ...good, humanToken: 'wrong', 'cf-turnstile-response': 'right' })
    expect(tokens).toEqual(['right'])
  })
  it.each([
    ['false', () => false],
    ['a throw', () => { throw new Error('verifier down: secret-detail') }],
    ['a rejection', async () => { throw new Error('verifier down') }],
    ['undefined', () => undefined as never],
    ['a string', () => 'true' as never],
    ['1', () => 1 as never],
    ['an object', () => ({}) as never],
  ])('%s refuses, sends nothing, and says nothing about why', async (_n, verifyHuman) => {
    const { call, sent } = make({ verifyHuman })
    const res = await call({ ...good, humanToken: 't' })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(JSON.parse(body).error.code).toBe('human')
    expect(body).not.toMatch(/secret-detail|verifier|@example/)
    expect(sent).toHaveLength(0)
  })
  it('runs before the topic is routed: a bad human check with a bad topic says only "human"', async () => {
    const { call } = make({ verifyHuman: () => false })
    expect(((await (await call({ ...good, topic: 'nope' })).json()) as { error: { code: string } }).error.code).toBe('human')
  })
  it('the no-JS form post forwards the token and redirects with the error', async () => {
    const tokens: unknown[] = []
    const ok = make({ verifyHuman: ({ token }) => (tokens.push(token), true) })
    expect((await ok.call({ ...good, humanToken: 'form-tok' }, { form: true })).headers.get('location')).toBe('/contact?sent=1#contact-result')
    expect(tokens).toEqual(['form-tok'])
    const no = make({ verifyHuman: () => false })
    expect((await no.call(good, { form: true })).headers.get('location')).toBe('/contact?error=human#contact-result')
    expect(no.sent).toHaveLength(0)
  })
  it('still counts the address, so a failing check can’t be hammered', async () => {
    const { call } = make({ limits: { address: 2 }, verifyHuman: () => false })
    await call(good)
    await call(good)
    expect((await call(good)).status).toBe(429)
  })
})

describe('review fixes', () => {
  it('by default no header is trusted: a spoofed x-real-ip or x-forwarded-for buys no new count', async () => {
    const m = make({ trustProxy: false, limits: { address: 5, email: 999 } })
    let ok = 0
    for (let i = 0; i < 20; i++) {
      const res = await m.call({ ...good, email: `u${i}@example.org` }, { ip: `9.9.9.${i}`, headers: { 'x-forwarded-for': `8.8.8.${i}` } })
      if (res.status === 200) ok++
    }
    expect(ok).toBe(5)
  })
  it('with trustProxy x-forwarded-for, a spoofed x-real-ip is ignored', async () => {
    const m = make({ trustProxy: 'x-forwarded-for', limits: { address: 2, email: 999 } })
    let ok = 0
    for (let i = 0; i < 6; i++) if ((await m.call({ ...good, email: `u${i}@example.org` }, { ip: `9.9.9.${i}`, headers: { 'x-forwarded-for': '203.0.113.7' } })).status === 200) ok++
    expect(ok).toBe(2)
  })
  it('the built-in limiter keeps at most maxKeys keys and refuses new ones when full', async () => {
    const { memoryLimiter } = await import('../src/limit.js')
    let t = 0
    const lim = memoryLimiter({ address: 5, email: 5 }, 1000, () => t, 3)
    expect(['a', 'b', 'c'].map((k) => lim('address', k))).toEqual([true, true, true])
    expect(lim('address', 'd')).toBe(false)
    expect(lim('address', 'a')).toBe(true)
    t = 2000
    expect(lim('address', 'd')).toBe(true)
  })
  it('refuses a large content-length and multipart before reading, but after counting the address', async () => {
    const m = make({ limits: { address: 2, email: 99 } })
    const big = await m.call(good, { headers: { 'content-length': '70000' } })
    expect(big.status).toBe(413)
    const multi = await m.call(good, { headers: { 'content-type': 'multipart/form-data; boundary=x' } })
    expect(multi.status).toBe(415)
    expect((await m.call(good)).status).toBe(429)
  })
  it('cuts off a streamed body over the cap', async () => {
    const m = make()
    const res = await m.call('{"name":"' + 'a'.repeat(70_000) + '"}')
    expect(res.status).toBe(413)
    expect(m.sent).toHaveLength(0)
  })
  it('a human check that never answers refuses after the timeout', async () => {
    const m = make({ verifyHuman: () => new Promise<boolean>(() => undefined), verifyTimeoutMs: 20 })
    const res = await m.call({ ...good, humanToken: 't' })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('human')
    expect(m.sent).toHaveLength(0)
  })
  it('a human token over 2048 characters refuses without calling the check', async () => {
    let called = false
    const m = make({ verifyHuman: () => ((called = true), true) })
    expect((await m.call({ ...good, humanToken: 'x'.repeat(2049) })).status).toBe(400)
    expect(called).toBe(false)
  })
  it('rateLimit.store: counts through the store, and refuses past the limit', async () => {
    const counts = new Map<string, number>()
    const keys: string[] = []
    const store = { hit: async (k: string) => (keys.push(k), counts.set(k, (counts.get(k) ?? 0) + 1), { count: counts.get(k)! }) }
    const m = make({ rateLimit: { store }, limits: { address: 2, email: 99 } })
    expect((await m.call(good)).status).toBe(200)
    expect((await m.call(good)).status).toBe(200)
    expect((await m.call(good)).status).toBe(429)
    expect(keys.every((k) => /^(address|email):[0-9a-f]{64}$/.test(k))).toBe(true)
  })
  it('rateLimit.store: a store that never answers refuses after five seconds', async () => {
    vi.useFakeTimers()
    try {
      const hit = vi.fn(() => new Promise<{ count: number }>(() => {}))
      const { call, sent } = make({ rateLimit: { store: { hit } } })
      const done = vi.fn()
      const pending = call(good).then((response) => {
        done()
        return response
      })
      await vi.advanceTimersByTimeAsync(4999)
      expect(hit).toHaveBeenCalledOnce()
      expect(done).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(done).toHaveBeenCalledOnce()
      const res = await pending
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({ error: { code: 'unavailable' } })
      expect(sent).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rateLimit.store: clears the timer when the store answers', async () => {
    vi.useFakeTimers()
    try {
      const { call, sent } = make({ rateLimit: { store: { hit: async () => ({ count: 1 }) } } })
      expect((await call(good)).status).toBe(200)
      expect(sent).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([-1, 0, 0.5, 1.5, NaN, Infinity])('rateLimit.store: refuses an invalid count %s', async (count) => {
    const { call, sent } = make({ rateLimit: { store: { hit: () => ({ count }) } } })
    expect((await call(good)).status).toBe(429)
    expect(sent).toHaveLength(0)
  })

  it('rateLimit.store: a store that throws, or answers a non-number, refuses the send', async () => {
    for (const hit of [async () => { throw new Error('redis down') }, () => { throw new Error('x') }, async () => ({ count: NaN }), async () => ({}) as never]) {
      const m = make({ rateLimit: { store: { hit } } })
      expect([429, 503]).toContain((await m.call(good)).status)
      expect(m.sent).toHaveLength(0)
    }
  })
})

describe('smart topic search', () => {
  const list = [
    { id: 'press', label: 'Press podcast', synonyms: ['journalist', 'media kit'] },
    { id: 'press2', label: 'Press podcast archive' },
    { id: 'cafe', label: 'Café menu' },
    { id: 'tt', label: 'Tabletop Playground', synonyms: ['Role Play Games'] },
    { id: 'other', label: 'Something else' },
  ]
  const ids = (q: string) => searchTopics(list, q).map((t) => t.id)
  it('ignores spaces, hyphens and case', () => {
    for (const q of ['presspodcast', 'press-podcast', 'press podcast', 'PRESS_Podcast', 'pressp']) {
      expect(ids(q)[0]).toBe('press')
    }
    expect(ids('mediakit')).toEqual(['press', 'other'])
  })
  it('ignores accents both ways', () => {
    expect(ids('cafe')).toEqual(['cafe', 'other'])
    expect(ids('Café-menu')[0]).toBe('cafe')
    expect(ids('cafémenu')[0]).toBe('cafe')
  })
  it('matches initials of a single token of 2 or more letters', () => {
    expect(ids('tp')[0]).toBe('tt')
    expect(ids('rpg')).toEqual(['tt', 'other'])
    expect(ids('zz')).toEqual(['other'])
  })
  it('does not use initials for a multi-word query', () => {
    const list = [{ id: 'x', label: 'Zed Yak Zebra Quail' }, { id: 'other', label: 'Other' }]
    expect(searchTopics(list, 'zyzq').map((t) => t.id)).toEqual(['x', 'other'])
    expect(searchTopics(list, 'zyzq v').map((t) => t.id)).toEqual(['other'])
    expect(searchTopics(list, 'zy zq').map((t) => t.id)).toEqual(['other'])
  })
  it('ranks a one-letter word prefix above a word containing it', () => {
    const list = [{ id: 'contains', label: 'Fuzzy Tool' }, { id: 'starts', label: 'Quiet Zebra' }]
    expect(searchTopics(list, 'z').map((t) => t.id)).toEqual(['starts', 'contains'])
  })
  it('puts an exact match before a prefix match, then the rest', () => {
    expect(searchTopics([list[1]!, list[0]!, list[4]!], 'press podcast').map((t) => t.id)).toEqual(['press', 'press2', 'other'])
    expect(ids('presspodcast').slice(0, 2)).toEqual(['press', 'press2'])
    expect(searchTopics([{ id: 'a', label: 'Media kit orders' }, { id: 'b', label: 'Kit', synonyms: ['media kit'] }], 'mediakit').map((t) => t.id)).toEqual(['b', 'a'])
  })
  it('finds a topic by a synonym alone', () => {
    expect(ids('Journalist')).toEqual(['press', 'other'])
    expect(ids('journ-alist')[0]).toBe('press')
  })
  it('is not fuzzy', () => {
    expect(ids('prezs')).toEqual(['other'])
    expect(ids('podcxst')).toEqual(['other'])
  })
  it('keeps the fallback last and the empty query as given', () => {
    expect(ids('pre').at(-1)).toBe('other')
    expect(ids('zzzz')).toEqual(['other'])
    expect(searchTopics(list, '')).toHaveLength(5)
  })
  it('keeps contains matches inside one word', () => {
    const l = [{ id: 'order', label: 'Order question' }, { id: 'other', label: 'Other' }]
    expect(searchTopics(l, 'rq').map((t) => t.id)).toEqual(['other'])
    expect(searchTopics(l, 'uest').map((t) => t.id)).toEqual(['order', 'other'])
  })
  it('counts a repeated word once', () => {
    const l = [
      { id: 'a', label: 'Press podcast' },
      { id: 'b', label: 'Podcast guest' },
      { id: 'other', label: 'Other' },
    ]
    expect(searchTopics(l, 'press press press podcast').map((t) => t.id)).toEqual(['a', 'b', 'other'])
    expect(searchTopics(l, 'guest guest guest guest press').map((t) => t.id)[0]).toBe('a')
  })
  it('searches only the first 200 characters and 12 distinct words', () => {
    expect(MAX_QUERY).toBe(200)
    expect(MAX_WORDS).toBe(12)
    const l = [{ id: 'late', label: 'Zebra' }, { id: 'other', label: 'Other' }]
    expect(searchTopics(l, 'x'.repeat(200) + ' zebra').map((t) => t.id)).toEqual(['other'])
    const many = Array.from({ length: 12 }, (_, i) => `w${i}q`).join(' ') + ' zebra'
    expect(searchTopics(l, many).map((t) => t.id)).toEqual(['other'])
    const big = 'lorem ipsum '.repeat(5000)
    const t0 = performance.now()
    searchTopics(Array.from({ length: 200 }, (_, i) => ({ id: `t${i}`, label: `Topic number ${i}` })), big)
    expect(performance.now() - t0).toBeLessThan(200)
  })
})

describe('request guard boundaries', () => {
  it.each([
    ['an empty label', { topics: [{ ...topics[0]!, label: ' ' }] }],
    ['a recipient without an at sign', { topics: [{ ...topics[0]!, to: 'orders' }] }],
    ['a backslash in the redirect', { redirectTo: '/help\\contact' }],
    ['a line break in the redirect', { redirectTo: '/help\ncontact' }],
    ['an endpoint path without a slash', { path: 'contact' }],
  ])('refuses %s at start-up', (_name, options) => {
    expect(() => make(options)).toThrow(/Contact tiles/)
  })

  it('refuses a clash on just the topics endpoint at a custom path', () => {
    const endpoints = [{ method: 'get' as const, path: '/help/topics', handler: () => new Response() }]
    expect(() => contactTilesPlugin({ topics, path: '/help' })({ endpoints } as unknown as Config)).toThrow(/GET \/help\/topics already exists/)
  })

  it('refuses a name that is empty after cleaning', async () => {
    const { call, sent } = make()
    const res = await call({ ...good, name: '<>"' })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: { code: 'invalid' } })
    expect(sent).toHaveLength(0)
  })

  it('removes commas, semicolons and backslashes from both name headers', async () => {
    const { call, sent } = make()
    expect((await call({ ...good, name: 'Made, Up;\\' })).status).toBe(200)
    expect(sent[0]).toMatchObject({
      replyTo: 'Made Up <made.up@example.org>',
      subject: '[Contact] Order question: Made Up',
    })
  })

  it('refuses a null character in the configured subject before sending', async () => {
    const { call, sent, o } = make()
    o.subjectPrefix = 'Contact\0'
    const res = await call(good)
    expect(res.status).toBe(500)
    expect(await res.json()).toMatchObject({ error: { code: 'error' } })
    expect(sent).toHaveLength(0)
  })

  it.each([
    [429, {}, false],
    [413, { 'content-length': '65537' }, true],
    [415, { 'content-type': 'multipart/form-data; boundary=x' }, true],
  ])('returns %i without opening the body reader', async (status, headers, allowed) => {
    const { o, payload, sent } = make({ rateLimit: () => allowed })
    let opened = false
    const req = {
      headers: new Headers(headers as Record<string, string>),
      payload,
      body: { getReader: () => { opened = true; throw new Error('unexpected read') } },
    } as unknown as PayloadRequest
    const res = await contactEndpoints(o)[0]!.handler(req)
    expect(res.status).toBe(status)
    expect(opened).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('cancels an oversized body even when cancellation rejects', async () => {
    const { o, payload, sent } = make()
    let reads = 0
    let canceled = false
    const reader = {
      read: async () => ({ done: ++reads > 2, value: new Uint8Array(32769) }),
      cancel: async () => { canceled = true; throw new Error('cancel failed') },
    }
    const req = {
      headers: new Headers(),
      payload,
      body: { getReader: () => reader },
    } as unknown as PayloadRequest
    const res = await contactEndpoints(o)[0]!.handler(req)
    expect(res.status).toBe(413)
    expect(reads).toBe(2)
    expect(canceled).toBe(true)
    expect(sent).toHaveLength(0)
  })

  it('uses clientAddress instead of the configured proxy header', async () => {
    const { call, sent } = make({
      trustProxy: 'x-real-ip',
      clientAddress: (req) => req.headers.get('x-test-address'),
      limits: { address: 1, email: 99 },
    })
    const post = (ip: string, address: string) => call(good, { ip, headers: { 'x-test-address': address } })
    expect((await post('203.0.113.1', '192.0.2.1')).status).toBe(200)
    expect((await post('203.0.113.2', '192.0.2.1')).status).toBe(429)
    expect((await post('203.0.113.1', '192.0.2.2')).status).toBe(200)
    expect(sent).toHaveLength(2)
  })

  it('skips the human check for the honeypot and runs it before field validation', async () => {
    let checks = 0
    const { call, sent } = make({ verifyHuman: () => (++checks, false) })
    expect(await (await call({ ...good, website: 'bot' })).json()).toEqual({ ok: true })
    expect(checks).toBe(0)
    const res = await call({ ...good, email: 'bad' })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: { code: 'human' } })
    expect(checks).toBe(1)
    expect(sent).toHaveLength(0)
  })

  it('does not cache topics, JSON submissions or form redirects', async () => {
    const { call, topicsReq } = make()
    for (const res of [await topicsReq(), await call(good), await call({ ...good, email: 'bad' }), await call(good, { form: true })]) {
      expect(res.headers.get('cache-control')).toBe('no-store')
    }
  })
})

describe('documented options', () => {
  it('keeps tile order and overrides, with a default of six topics', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ ...topics[0]!, id: `topic-${i}` }))
    expect(publicConfig(make({ topics: many }).o).tiles.map((tile) => tile.topic)).toEqual(many.slice(0, 6).map((topic) => topic.id))
    const tiles = [{ topic: 'press', label: 'Media', hint: 'For reporters' }, { topic: 'orders' }]
    expect(publicConfig(make({ tiles }).o).tiles).toEqual([tiles[0], { topic: 'orders', label: 'Order question', hint: 'Where is my kit?' }])
  })

  it('uses the custom subject prefix and enforces the custom message limit', async () => {
    const { call, sent } = make({ subjectPrefix: 'Help desk', maxMessage: 5 })
    expect((await call({ ...good, message: '123456' })).status).toBe(400)
    expect(sent).toHaveLength(0)
    expect((await call({ ...good, message: '12345' })).status).toBe(200)
    expect(sent[0]!.subject).toBe('Help desk Order question: Made Up')
  })

  it('uses the default address and email quotas independently', async () => {
    const { call, sent } = make({ trustProxy: false })
    for (let i = 0; i < 3; i++) expect((await call(good)).status).toBe(200)
    expect((await call(good)).status).toBe(429)
    expect((await call({ ...good, email: 'other@example.org' })).status).toBe(200)
    expect((await call({ ...good, email: 'third@example.org' })).status).toBe(429)
    expect(sent).toHaveLength(4)
  })

  it('passes the configured window to the shared store', async () => {
    const windows: number[] = []
    const store = { hit: async (_key: string, windowMs: number) => (windows.push(windowMs), { count: 1 }) }
    const { call } = make({ rateLimit: { store }, windowMinutes: 2 })
    expect((await call(good)).status).toBe(200)
    expect(windows).toEqual([120000, 120000])
  })
})
