// a parser for wnacg's image list script (/photos-item-aid-{aid}.html)
// the script looks like: mReader.initData({"page_url":[...],"page_size":[[w,h],...],...});
// newer albums put only the first 3 preview urls in page_url and keep the rest in
// p_enc (encrypted paths + h_map + h_sig), which the site decrypts in reader.m.mini.js.

export interface WnacgImgListItem {
    url: string
    width: number
    height: number
}

export interface ImgListParserOptions {
    /** current page hostname; defaults to window.location.hostname */
    hostname?: string
}

const URL_KEY_SALT = 'rM9#kL2$vP7!qX4'
const HOST_SIGN_SALT = 'wN5@cG8^tB3&zH6'

export class ImgListParser {
    private items: Array<WnacgImgListItem> = []

    constructor(scriptText: string, options?: ImgListParserOptions) {
        const data = parseInitData(scriptText)
        const plainUrls: Array<unknown> = Array.isArray(data.page_url) ? data.page_url : []
        const sizes: Array<unknown> = Array.isArray(data.page_size) ? data.page_size : []
        const hostname = options?.hostname ?? getCurrentHostname()
        const urls: Array<string> = plainUrls.map(url => typeof url === 'string' ? url : '')
        // keep the same indexing as the site reader: plain preview urls first, then decrypted p_enc
        urls.push(...decryptObfuscatedUrls(data, hostname, plainUrls.length))
        /*
         * page_url / p_enc 与 page_size 是**按下标一一对应**的。
         * 原来先 filter 再 map，一旦中间有某一项被过滤掉，
         * map 的 index 就不再是原数组下标，从那一项开始后面所有尺寸都错位
         * （最后一页还会取到 undefined → 0），结果是 heightOfWidth 用错比例、
         * 书页模式横向拉伸。
         * 这里改成按原始下标遍历，过滤只影响是否 push，不影响取 size。
         */
        const items: Array<WnacgImgListItem> = []
        for (let index = 0; index < urls.length; index++) {
            const url = urls[index]
            if (typeof url !== 'string' || url.trim() === '') {
                continue
            }
            const size = Array.isArray(sizes[index]) ? sizes[index] as Array<unknown> : []
            items.push({
                url: normalizeImgUrl(url),
                width: Number(size[0]) || 0,
                height: Number(size[1]) || 0
            })
        }
        this.items = items
        if (this.items.length === 0) {
            throw new Error('No image found in wnacg image list')
        }
    }

    getItems(): Array<WnacgImgListItem> {
        return this.items
    }
}

function parseInitData(scriptText: string): any {
    // the data object is wrapped in `$(document).ready(function(){ ... })`, so match its own closing brace
    // the site also emits trailing commas (e.g. `"...jpg",]`), which JSON.parse rejects
    const jsonText = extractObjectLiteral(scriptText, scriptText.indexOf('initData')).replace(/,\s*([\]}])/g, '$1')
    try {
        return JSON.parse(jsonText)
    } catch (e) {
        return { page_url: extractStringArray(jsonText, 'page_url'), page_size: [] }
    }
}

// returns the first `{...}` literal after `from`, ignoring braces inside strings
function extractObjectLiteral(text: string, from: number): string {
    const start = from < 0 ? -1 : text.indexOf('{', from)
    if (start < 0) {
        throw new Error('Image list data not found in wnacg page script')
    }
    let depth = 0
    let quote = ''
    for (let i = start; i < text.length; i++) {
        const ch = text[i]
        if (quote) {
            if (ch === '\\') {
                i++
            } else if (ch === quote) {
                quote = ''
            }
        } else if (ch === '"' || ch === '\'') {
            quote = ch
        } else if (ch === '{') {
            depth++
        } else if (ch === '}' && --depth === 0) {
            return text.slice(start, i + 1)
        }
    }
    throw new Error('Image list data is incomplete in wnacg page script')
}

function extractStringArray(text: string, key: string): Array<string> {
    const match = text.match(new RegExp(`"${key}"\\s*:\\s*\\[([\\s\\S]*?)\\]`))
    if (!match) {
        return []
    }
    return (match[1].match(/"(?:[^"\\]|\\.)*"/g) || []).map(item => JSON.parse(item))
}

function getCurrentHostname(): string {
    try {
        if (typeof window !== 'undefined' && window.location) {
            return window.location.hostname
        }
        if (typeof location !== 'undefined' && location.hostname) {
            return location.hostname
        }
    } catch (e) {
        // ignore
    }
    return ''
}

function normalizeHost(hostname: string): string {
    let host = String(hostname || '').toLowerCase().trim().replace(/:\d+$/, '').replace(/\.+$/, '')
    if (host.slice(0, 4) === 'www.') {
        host = host.slice(4)
    }
    return host
}

function fnv1a32(input: string): number {
    let hash = 2166136261 >>> 0
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i)
        hash = Math.imul(hash, 16777619) >>> 0
    }
    return hash >>> 0
}

function hex8(value: number): string {
    return (value >>> 0).toString(16).padStart(8, '0')
}

// mirrors _amDecodePath in the site's reader.m.mini.js
function decodeEncryptedPath(b64: string, key: number, index: number): string {
    const bin = atob(String(b64 || ''))
    const bytes = new Uint8Array(bin.length)
    let x = (key ^ (Math.imul(index | 0, 2654435761) >>> 0)) >>> 0
    if (x === 0) {
        x = 0x9E3779B9
    }
    for (let j = 0; j < bin.length; j++) {
        x = (x ^ ((x << 13) >>> 0)) >>> 0
        x = (x ^ (x >>> 17)) >>> 0
        x = (x ^ ((x << 5) >>> 0)) >>> 0
        bytes[j] = bin.charCodeAt(j) ^ (x & 255)
    }
    return new TextDecoder('utf-8').decode(bytes)
}

/**
 * Decrypt the tail pages carried in `p_enc`.
 *
 * Newer wnacg responses put only 3 preview urls in `page_url`; the remaining
 * pages are encrypted in `p_enc` as `[h_map_index, base64]` pairs. The key is
 * derived from the current hostname, and `h_sig` guards the host (on another
 * mirror the site itself only exposes the 3 preview pages).
 */
function decryptObfuscatedUrls(data: any, hostname: string, baseLen: number): Array<string> {
    const encrypted: Array<unknown> = Array.isArray(data.p_enc) ? data.p_enc : []
    if (encrypted.length === 0 || !data.h_sig) {
        return []
    }
    const host = normalizeHost(hostname)
    if (!host) {
        return []
    }
    const currentSig = hex8(fnv1a32(`${host}|${HOST_SIGN_SALT}`))
    if (currentSig !== String(data.h_sig).toLowerCase()) {
        return []
    }
    const key = fnv1a32(`${host}|${URL_KEY_SALT}`)
    const hostMap: Array<unknown> = Array.isArray(data.h_map) ? data.h_map : []
    const decrypted: Array<string> = []
    for (let j = 0; j < encrypted.length; j++) {
        const pair = encrypted[j]
        if (!Array.isArray(pair)) {
            decrypted.push('')
            continue
        }
        const hostIndex = pair[0] | 0
        const b64 = typeof pair[1] === 'string' ? pair[1] : ''
        const hostBase = String(hostMap[hostIndex] || '')
        if (!b64 || !hostBase) {
            decrypted.push('')
            continue
        }
        try {
            const path = decodeEncryptedPath(b64, key, baseLen + j)
            if (!path) {
                decrypted.push('')
                continue
            }
            decrypted.push(`${hostBase.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`)
        } catch (e) {
            decrypted.push('')
        }
    }
    return decrypted
}

// same as the site's reader: images are served over https even if listed as http or protocol-relative
export function normalizeImgUrl(url: string): string {
    return url.trim().replace(/^http:\/\//, 'https://').replace(/^\/\/+/, 'https://')
}
