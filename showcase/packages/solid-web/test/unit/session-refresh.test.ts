import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateDpopKey } from '../../src/crypto'
import { SolidSession } from '../../src/session'
import { MemoryKV } from '../../src/storage'

const ISSUER = 'https://pods.example'
const TOKEN_ENDPOINT = `${ISSUER}/token`
const key = await generateDpopKey('ES256')

function jwt(payload: object): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${enc({ alg: 'none' })}.${enc(payload)}.x`
}

/**
 * A token endpoint with refresh token rotation: each refresh token works once,
 * a used one is refused (invalid_grant), like the engine outside its grace window.
 */
function fakeServer() {
  let n = 1
  const valid = new Set(['refresh-1'])
  const refreshes: string[] = []
  const impl = (async (input: any, init: RequestInit = {}) => {
    const url = String(input)
    if (url.endsWith('/.well-known/openid-configuration')) {
      return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: TOKEN_ENDPOINT })
    }
    if (url === TOKEN_ENDPOINT) {
      const rt = new URLSearchParams(String(init.body)).get('refresh_token')!
      refreshes.push(rt)
      // Let the other tab run while this request is "on the network"
      await new Promise((r) => setTimeout(r, 5))
      if (!valid.delete(rt)) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      n++
      valid.add(`refresh-${n}`)
      return Response.json({ access_token: jwt({ webid: 'https://alice.pods.example/profile/card#me', n }), refresh_token: `refresh-${n}`, expires_in: 3600 })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
  return { impl, refreshes }
}

/** navigator.locks, enough for one exclusive lock name at a time. */
function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>()
  return {
    request(name: string, cb: () => Promise<unknown>) {
      const run = (tails.get(name) ?? Promise.resolve()).then(cb, cb)
      tails.set(name, run.catch(() => undefined))
      return run
    },
  }
}

/** Like IndexedDB, every tab gets its own copy of what is stored (structured clone). */
class CloningKV extends MemoryKV {
  async get<T>(k: string) {
    const v = await super.get<T>(k)
    return v === undefined ? undefined : structuredClone(v)
  }
  async set<T>(k: string, v: T) {
    await super.set(k, structuredClone(v))
  }
}

async function tab(kv: MemoryKV): Promise<SolidSession> {
  return SolidSession.init({ kv })
}

describe('SolidSession refresh across tabs', () => {
  let kv: MemoryKV
  let server: ReturnType<typeof fakeServer>

  beforeEach(async () => {
    server = fakeServer()
    vi.stubGlobal('location', new URL('https://app.example/'))
    vi.stubGlobal('fetch', server.impl)
    kv = new CloningKV() // stands in for the IndexedDB all tabs of the app share
    await kv.set('session', {
      issuer: ISSUER,
      clientId: 'client-1',
      key,
      accessToken: jwt({ webid: 'https://alice.pods.example/profile/card#me', n: 1 }),
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 30 * 60_000,
      webId: 'https://alice.pods.example/profile/card#me',
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses the tokens another tab already refreshed instead of the stale refresh token', async () => {
    const a = await tab(kv)
    const b = await tab(kv)

    const tokenA = await a.refresh()
    const tokenB = await b.refresh()

    expect(server.refreshes).toEqual(['refresh-1'])
    expect(tokenB).toBe(tokenA)
    expect(b.state).toBe('active')
    expect(a.state).toBe('active')
  })

  it('refreshes once WHEN two tabs refresh at the same moment', async () => {
    vi.stubGlobal('navigator', { locks: fakeLocks() })
    const a = await tab(kv)
    const b = await tab(kv)

    const [tokenA, tokenB] = await Promise.all([a.refresh(), b.refresh()])

    expect(server.refreshes).toEqual(['refresh-1'])
    expect(tokenB).toBe(tokenA)
    expect([a.state, b.state]).toEqual(['active', 'active'])
  })

  it('still refreshes WHEN the stored tokens are the ones this tab has (a 401 before expiry)', async () => {
    const a = await tab(kv)

    await a.refresh()
    await a.refresh()

    expect(server.refreshes).toEqual(['refresh-1', 'refresh-2'])
    expect(a.state).toBe('active')
  })
})
