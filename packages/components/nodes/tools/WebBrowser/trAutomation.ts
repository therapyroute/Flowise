/**
 * TherapyRoute bot pass key for the Web Browser tool (2026-12-14).
 *
 * checked: grep packages/components + packages/server/src for "x-tr-automation", "TR_AUTOMATION", "redirect: 'manual'" → src/httpSecurity.ts secureFetch; it sends the same headers to every redirect hop (would carry the key off-site) and the stock tool does not use it, so not reused.
 *
 * www.therapyroute.com is moving behind Vercel Bot Protection. A request that
 * carries `x-tr-automation: <key>` bypasses the bot check. This tool must send
 * that header to therapyroute.com and its subdomains, and never anywhere else:
 * the model chooses the URLs, and a leaked key opens the bypass to anyone.
 *
 * Same rule as Database Reads `trdb/site_http.py` (merge e2e744744):
 *  - the key comes from env TR_AUTOMATION_KEY; unset means no header at all;
 *  - https only: never sent over plain http, where it would travel in cleartext;
 *  - the host check fails closed (userinfo, backslash, whitespace, control
 *    characters, non-http(s) schemes, trailing-dot hosts are never ours);
 *  - the decision is made per request hop. Native fetch follows redirects
 *    itself and copies custom headers to the new host, so redirects are
 *    followed here by hand, and the key is dropped and re-decided on each hop.
 *
 * The key value is never logged or put in an error message.
 */

export const KEY_HEADER = 'x-tr-automation'
export const KEY_ENV = 'TR_AUTOMATION_KEY'

const OUR_DOMAIN = 'therapyroute.com'
const MAX_REDIRECTS = 10
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])
const ALLOWED_CONTENT_TYPES = ['text/html', 'application/json', 'application/xml', 'application/javascript', 'text/plain']

type FetchFn = (url: string, init: RequestInit) => Promise<Response>

/** The key from env, or undefined when unset or blank. */
export function automationKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const key = env[KEY_ENV]?.trim()
    return key ? key : undefined
}

/** True only for http(s) URLs whose host is therapyroute.com or a subdomain of it. */
export function isOurHost(url: unknown): boolean {
    if (typeof url !== 'string' || !url) return false
    // Backslash, whitespace or control characters anywhere: refuse (parsers disagree on them).
    if (/[\\\s\x00-\x1f\x7f]/.test(url)) return false
    // Explicit scheme and authority only; no scheme-relative or "https:host" forms.
    const match = /^https?:\/\/([^/?#]*)/i.exec(url)
    if (!match || match[1].includes('@')) return false
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return false
    }
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase()
    return host === OUR_DOMAIN || host.endsWith('.' + OUR_DOMAIN)
}

/**
 * `{ 'x-tr-automation': key }` when a key is given AND the URL is ours AND it is https, else `{}`.
 * Never over plain http: the key would cross the network in cleartext. An http URL of ours
 * redirects to https, and that hop gets the key.
 */
export function automationHeaderFor(url: string, key: string | undefined = automationKey()): Record<string, string> {
    return key && isOurHost(url) && /^https:\/\//i.test(url) ? { [KEY_HEADER]: key } : {}
}

function withoutKey(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() !== KEY_HEADER) out[name] = value
    }
    return out
}

/**
 * GET `url`, following redirects by hand so the key is decided on every hop.
 * Host and Alt-Used are set to each hop's host, as the stock tool does for the first one.
 */
export async function fetchGuarded(
    url: string,
    baseHeaders: Record<string, string>,
    fetchImpl: FetchFn = fetch,
    key: string | undefined = automationKey()
): Promise<Response> {
    let current = url
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const domain = new URL(current).hostname
        const headers = withoutKey(baseHeaders)
        headers.Host = domain
        headers['Alt-Used'] = domain
        Object.assign(headers, automationHeaderFor(current, key))

        const response = await fetchImpl(current, { method: 'GET', headers, redirect: 'manual' })
        const location = response.headers.get('location')
        if (!REDIRECT_CODES.has(response.status) || !location) return response

        await response.body?.cancel().catch(() => undefined)
        const next = new URL(location, current)
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
            throw new Error(`redirect to unsupported scheme ${next.protocol}`)
        }
        current = next.toString()
    }
    throw new Error('too many redirects')
}

/** The stock tool's getHtml, on top of fetchGuarded. */
export async function getHtmlGuarded(
    baseUrl: string,
    baseHeaders: Record<string, string>,
    fetchImpl: FetchFn = fetch,
    key: string | undefined = automationKey()
): Promise<string> {
    const response = await fetchGuarded(baseUrl, baseHeaders, fetchImpl, key)
    if (!response.ok) throw new Error(`http response ${response.status}`)
    const contentType = (response.headers.get('content-type') || '').split(';')[0]
    if (contentType && !ALLOWED_CONTENT_TYPES.includes(contentType)) throw new Error('returned page was not utf8')
    return response.text()
}
