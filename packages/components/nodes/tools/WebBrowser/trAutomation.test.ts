import { KEY_HEADER, automationHeaderFor, automationKey, fetchGuarded, getHtmlGuarded, isOurHost } from './trAutomation'

const KEY = 'test-key-not-real'

type Call = { url: string; headers: Record<string, string> }

/** A fake fetch: answers from a route table and records each hop's URL and headers. */
function fakeFetch(routes: Record<string, { status: number; location?: string; body?: string }>) {
    const calls: Call[] = []
    const impl = async (url: string, init: RequestInit) => {
        calls.push({ url, headers: { ...(init.headers as Record<string, string>) } })
        const route = routes[url]
        if (!route) throw new Error(`no route for ${url}`)
        const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' }
        if (route.location) headers.location = route.location
        return new Response(route.body ?? '', { status: route.status, headers })
    }
    return { impl, calls }
}

describe('isOurHost', () => {
    it.each([
        'https://www.therapyroute.com/',
        'https://therapyroute.com/therapists',
        'http://www.therapyroute.com',
        'https://WWW.TherapyRoute.com/x',
        'https://app-staging.therapyroute.com:443/a?b=c'
    ])('accepts %s', (url) => {
        expect(isOurHost(url)).toBe(true)
    })

    it.each([
        'https://example.com/',
        'https://evil-therapyroute.com/',
        'https://therapyroute.com.evil.example/',
        'https://www.therapyroute.com./',
        'https://user@www.therapyroute.com/',
        'https://evil.example\\@www.therapyroute.com/',
        'https://evil.example@www.therapyroute.com/',
        'https://www.therapyroute.com@evil.example/',
        'https:www.therapyroute.com',
        '//www.therapyroute.com/',
        'ftp://www.therapyroute.com/',
        'https://www.therapyroute.com /x',
        'https://www.therapy\troute.com/',
        '',
        'not a url'
    ])('refuses %s', (url) => {
        expect(isOurHost(url)).toBe(false)
    })

    it('refuses non-strings', () => {
        expect(isOurHost(undefined)).toBe(false)
        expect(isOurHost(null)).toBe(false)
        expect(isOurHost(42)).toBe(false)
    })
})

describe('automationKey', () => {
    it('reads TR_AUTOMATION_KEY, trimmed', () => {
        expect(automationKey({ TR_AUTOMATION_KEY: ` ${KEY} ` })).toBe(KEY)
    })
    it('is undefined when unset or blank', () => {
        expect(automationKey({})).toBeUndefined()
        expect(automationKey({ TR_AUTOMATION_KEY: '  ' })).toBeUndefined()
    })
})

describe('automationHeaderFor', () => {
    it('sends the header to www.therapyroute.com', () => {
        expect(automationHeaderFor('https://www.therapyroute.com/', KEY)).toEqual({ [KEY_HEADER]: KEY })
    })
    it('sends nothing to another host', () => {
        expect(automationHeaderFor('https://example.com/', KEY)).toEqual({})
    })
    it('sends nothing when the key is unset', () => {
        expect(automationHeaderFor('https://www.therapyroute.com/', undefined)).toEqual({})
    })
    it('sends nothing over plain http, even to our host', () => {
        expect(automationHeaderFor('http://www.therapyroute.com/', KEY)).toEqual({})
    })
})

describe('fetchGuarded', () => {
    it('sends the key to www.therapyroute.com', async () => {
        const { impl, calls } = fakeFetch({ 'https://www.therapyroute.com/': { status: 200, body: 'ok' } })
        await fetchGuarded('https://www.therapyroute.com/', { 'User-Agent': 'ua' }, impl, KEY)
        expect(calls).toHaveLength(1)
        expect(calls[0].headers[KEY_HEADER]).toBe(KEY)
        expect(calls[0].headers['User-Agent']).toBe('ua')
        expect(calls[0].headers.Host).toBe('www.therapyroute.com')
    })

    it('sends no key to another host', async () => {
        const { impl, calls } = fakeFetch({ 'https://example.com/': { status: 200 } })
        await fetchGuarded('https://example.com/', {}, impl, KEY)
        expect(calls[0].headers[KEY_HEADER]).toBeUndefined()
    })

    it('sends no key when unset', async () => {
        const { impl, calls } = fakeFetch({ 'https://www.therapyroute.com/': { status: 200 } })
        await fetchGuarded('https://www.therapyroute.com/', {}, impl, undefined)
        expect(calls[0].headers[KEY_HEADER]).toBeUndefined()
    })

    it('drops a key the caller put in the base headers for another host', async () => {
        const { impl, calls } = fakeFetch({ 'https://example.com/': { status: 200 } })
        await fetchGuarded('https://example.com/', { 'X-TR-Automation': 'smuggled' }, impl, KEY)
        expect(Object.keys(calls[0].headers).map((h) => h.toLowerCase())).not.toContain(KEY_HEADER)
    })

    it('decides per redirect hop: ours over http no key, ours over https key, off-site no key', async () => {
        const { impl, calls } = fakeFetch({
            'http://therapyroute.com/x': { status: 301, location: 'https://www.therapyroute.com/x' },
            'https://www.therapyroute.com/x': { status: 302, location: 'https://example.com/landing' },
            'https://example.com/landing': { status: 200, body: 'there' }
        })
        const res = await fetchGuarded('http://therapyroute.com/x', {}, impl, KEY)
        expect(res.status).toBe(200)
        expect(calls.map((c) => c.url)).toEqual(['http://therapyroute.com/x', 'https://www.therapyroute.com/x', 'https://example.com/landing'])
        expect(calls[0].headers[KEY_HEADER]).toBeUndefined()
        expect(calls[1].headers[KEY_HEADER]).toBe(KEY)
        expect(calls[2].headers[KEY_HEADER]).toBeUndefined()
        expect(calls[2].headers.Host).toBe('example.com')
    })

    it('adds the key on a redirect from another host to ours (relative Location resolved)', async () => {
        const { impl, calls } = fakeFetch({
            'https://example.com/go': { status: 307, location: 'https://www.therapyroute.com/a' },
            'https://www.therapyroute.com/a': { status: 308, location: '/b' },
            'https://www.therapyroute.com/b': { status: 200 }
        })
        await fetchGuarded('https://example.com/go', {}, impl, KEY)
        expect(calls.map((c) => c.headers[KEY_HEADER])).toEqual([undefined, KEY, KEY])
    })

    it('stops after too many redirects', async () => {
        const { impl } = fakeFetch({ 'https://www.therapyroute.com/loop': { status: 302, location: '/loop' } })
        await expect(fetchGuarded('https://www.therapyroute.com/loop', {}, impl, KEY)).rejects.toThrow('too many redirects')
    })

    it('refuses a redirect to a non-http scheme', async () => {
        const { impl } = fakeFetch({ 'https://www.therapyroute.com/f': { status: 302, location: 'file:///etc/passwd' } })
        await expect(fetchGuarded('https://www.therapyroute.com/f', {}, impl, KEY)).rejects.toThrow('unsupported scheme')
    })
})

describe('getHtmlGuarded', () => {
    it('returns the body of a 200 page', async () => {
        const { impl } = fakeFetch({ 'https://www.therapyroute.com/': { status: 200, body: '<p>hi</p>' } })
        await expect(getHtmlGuarded('https://www.therapyroute.com/', {}, impl, KEY)).resolves.toBe('<p>hi</p>')
    })

    it('throws on a non-ok status without the key in the message', async () => {
        const { impl } = fakeFetch({ 'https://www.therapyroute.com/': { status: 403 } })
        const err = await getHtmlGuarded('https://www.therapyroute.com/', {}, impl, KEY).catch((e) => e)
        expect(String(err)).toBe('Error: http response 403')
        expect(String(err)).not.toContain(KEY)
    })
})
