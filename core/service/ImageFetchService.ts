/**
 * 图片下载通道。
 *
 * 为什么不直接用 `<img>` 加载：`<img>` 的 Referer 由浏览器按页面策略决定，
 * 碰到隐私扩展、CSP、代理分流规则时可能根本发不出去；而 pixiv 的 i.pximg.net
 * 缺 Referer 直接 403。GM_xmlhttpRequest 能自己带 Referer、不受页面策略约束，
 * 所以把它作为 `<img>` 失败后的兜底通道，顺便借它拿到真实的 HTTP 状态码。
 *
 * 拿到字节后**必须校验魔数**：CDN 偶尔会 200 返回一个错误页 / 被中间设备替换的 HTML，
 * 某些油猴管理器也可能把 arraybuffer 降级成字符串。这些数据如果直接包成 Blob 塞进
 * `<img>`，就会显示成一张"乱码"图。校验不过一律当失败，让上层回退。
 */

import { reportNet } from './StatsService'

const PIXIV_REFERER = 'https://www.pixiv.net/'

/** `<img>` 标签由浏览器自动带 Referer，GM_xmlhttpRequest 不带，必须自己补 */
export function buildImageHeaders(url: string): Record<string, string> | undefined {
    if (/pixiv|pximg/i.test(url)) {
        return { Referer: PIXIV_REFERER }
    }
    // wnacg 的签名图片域会校验来源；GM 请求不自动带 Referer，用宿主页面 origin 补齐
    if (/wnacg|qy0\.ru/i.test(url)) {
        return { Referer: `${location.origin}/` }
    }
    /*
     * nhentai 的图床（i.nhentai.net / 数字前缀.nhentai.net）同样校验来源。
     * GM_xmlhttpRequest 不会自动带 Referer，缺了会被判成盗链直接 403，
     * 于是「取本地副本」失败 —— 超分拿不到像素，只能一遍遍重试。
     */
    if (/nhentai/i.test(url)) {
        return { Referer: `${location.origin}/` }
    }
    return undefined
}

/**
 * 按 magic bytes 判断真实图片类型。
 * 返回 null 表示这批字节不是我们能识别的图片（HTML 错误页、被文本化的响应、被截断的数据）。
 */
export function sniffImageType(bytes: Uint8Array): string | null {
    if (bytes.length < 12) {
        return null
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        return 'image/png'
    }
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg'
    }
    // GIF: GIF87a / GIF89a
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
        return 'image/gif'
    }
    // WebP: RIFF....WEBP
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
        return 'image/webp'
    }
    // ISO BMFF（AVIF / HEIF）: ....ftyp
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
        return 'image/avif'
    }
    return null
}

function toBytes(raw: any): Uint8Array | null {
    if (raw instanceof ArrayBuffer) {
        return new Uint8Array(raw)
    }
    if (ArrayBuffer.isView(raw)) {
        return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    }
    // Blob 需要异步读取，这里不处理；字符串说明响应被管理器文本化了，属于坏数据
    return null
}

/** 把一批字节包成带正确 MIME 的 Blob，非图片直接拒绝 */
function toImageBlob(bytes: Uint8Array): Blob {
    const type = sniffImageType(bytes)
    if (!type) {
        throw new Error('IMAGE_MAGIC_MISSING')
    }
    // TS 5.9 把 Uint8Array 泛型化了，`Uint8Array<ArrayBufferLike>` 不被 BlobPart 接受
    // （BlobPart 要求 ArrayBuffer 视图）。运行时 Blob 接受任何 ArrayBufferView，
    // 这里只做类型断言，不复制字节。
    return new Blob([bytes as unknown as BlobPart], { type })
}

export interface ImageFetchOptions {
    /** 整个拉取流程（包含 fetch 失败后再走 GM）的总超时 */
    timeoutMs?: number
    /** 页面卸载 / 新会话接管时中止仍在飞的请求，避免旧请求继续占带宽 */
    signal?: AbortSignal
}

const DEFAULT_GM_TIMEOUT_MS = 90000

function createFetchGuard(options?: ImageFetchOptions): {
    signal: AbortSignal
    timedOut: () => boolean
    timedOutError: () => Error
    dispose: () => void
} {
    const external = options?.signal
    const controller = new AbortController()
    let timer: number | null = null
    let timedOut = false
    const onExternalAbort = () => controller.abort()
    if (external) {
        if (external.aborted) {
            controller.abort()
        } else {
            external.addEventListener('abort', onExternalAbort, { once: true })
        }
    }
    const timeoutMs = options?.timeoutMs
    if (timeoutMs && timeoutMs > 0 && !controller.signal.aborted) {
        timer = window.setTimeout(() => {
            timedOut = true
            controller.abort()
        }, timeoutMs)
    }
    return {
        signal: controller.signal,
        timedOut: () => timedOut,
        timedOutError: () => new Error('TIMEOUT'),
        dispose: () => {
            if (timer !== null) {
                window.clearTimeout(timer)
                timer = null
            }
            external?.removeEventListener('abort', onExternalAbort)
        },
    }
}

export function fetchImageByGM(url: string, options?: ImageFetchOptions): Promise<Blob> {
    const gmXhr = (globalThis as any).GM_xmlhttpRequest
    if (typeof gmXhr !== 'function') {
        return Promise.reject(new Error('GM_XHR_NOT_AVAILABLE'))
    }
    if (options?.signal?.aborted) {
        return Promise.reject(new Error('ABORTED'))
    }
    return new Promise<Blob>((resolve, reject) => {
        let settled = false
        let request: any = null
        const signal = options?.signal
        const cleanup = () => {
            signal?.removeEventListener('abort', onAbort)
        }
        const finishResolve = (blob: Blob) => {
            if (settled) { return }
            settled = true
            cleanup()
            resolve(blob)
        }
        const finishReject = (error: Error) => {
            if (settled) { return }
            settled = true
            cleanup()
            reject(error)
        }
        const onAbort = () => {
            try {
                request?.abort?.()
            } catch (e) {
                // ignore abort error
            }
            finishReject(new Error('ABORTED'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
            request = gmXhr({
                method: 'GET',
                url,
                responseType: 'arraybuffer',
                timeout: Math.max(1, options?.timeoutMs || DEFAULT_GM_TIMEOUT_MS),
                headers: buildImageHeaders(url),
                onload: (resp: any) => {
                    if (!resp || resp.status < 200 || resp.status >= 300) {
                        finishReject(new Error(`HTTP_${resp && resp.status ? resp.status : 'UNKNOWN'}`))
                        return
                    }
                    const bytes = toBytes(resp.response)
                    if (!bytes) {
                        finishReject(new Error('GM_XHR_BAD_RESPONSE'))
                        return
                    }
                    try {
                        finishResolve(toImageBlob(bytes))
                    } catch (error) {
                        finishReject(error as Error)
                    }
                },
                onerror: () => finishReject(new Error('GM_XHR_ERROR')),
                ontimeout: () => finishReject(new Error('GM_XHR_TIMEOUT')),
                onabort: () => finishReject(new Error('GM_XHR_ABORT')),
            })
        } catch (error) {
            finishReject(error instanceof Error ? error : new Error(String(error)))
        }
        if (signal?.aborted) {
            onAbort()
        }
    })
}

/**
 * @param tag 只影响状态浮层里这条请求被归到哪一类（兜底通道 / 超分），不影响行为
 */
export async function fetchImageBlob(url: string, tag: 'blob' | 'superres' = 'blob', options?: ImageFetchOptions): Promise<Blob> {
    const startedAt = performance.now()
    const report = (ok: boolean, bytes: number, note: string) => {
        reportNet({ channel: tag, url, ms: performance.now() - startedAt, bytes, ok, note })
    }
    const guard = createFetchGuard(options)
    const deadline = options?.timeoutMs ? startedAt + options.timeoutMs : 0
    const canceledByCaller = () => !!options?.signal?.aborted && !guard.timedOut()
    const throwGuarded = (fallback: Error): never => {
        if (guard.timedOut()) {
            throw guard.timedOutError()
        }
        if (guard.signal.aborted && canceledByCaller()) {
            throw new Error('ABORTED')
        }
        throw fallback
    }
    try {
        /**
         * blob:/data: 是本地文件夹那种情况生成的地址，GM_xmlhttpRequest 根本不支持，
         * 先试一遍只会多一次失败和一条日志，这里直接走 fetch。
         */
        if (url.startsWith('blob:') || url.startsWith('data:')) {
            let response: Response
            try {
                response = await fetch(url, { signal: guard.signal })
            } catch (error) {
                const fallback = error instanceof Error ? error : new Error(String(error))
                if (!canceledByCaller()) {
                    report(false, 0, guard.timedOut() ? 'TIMEOUT' : (fallback.message || 'fetch failed'))
                }
                return throwGuarded(fallback)
            }
            if (!response.ok) {
                const error = new Error(`HTTP_${response.status}`)
                report(false, 0, error.message)
                throw error
            }
            try {
                const blob = toImageBlob(new Uint8Array(await response.arrayBuffer()))
                report(true, blob.size, 'fetch')
                return blob
            } catch (error) {
                const fallback = error instanceof Error ? error : new Error(String(error))
                report(false, 0, fallback.message)
                throw fallback
            }
        }
        /*
         * 先用 fetch，失败再退回 GM。
         *
         * 之前的顺序是 GM 优先——而 GM_xmlhttpRequest **不走浏览器 HTTP 缓存**，
         * 于是页面上已经加载过的图，超分/兜底再取一次就是实打实又下了一遍，
         * 大图上每次多几 MB 流量。
         * fetch 走的是页面自己的网络栈，同源图或带 CORS 头的源会直接命中缓存，零流量；
         * 没有 CORS 头的源会在这里抛错，再交给 GM 绕过限制，行为与原来一致。
         */
        let fetchError: unknown = null
        try {
            const response = await fetch(url, { signal: guard.signal })
            if (!response.ok) {
                throw new Error(`HTTP_${response.status}`)
            }
            const blob = toImageBlob(new Uint8Array(await response.arrayBuffer()))
            report(true, blob.size, 'fetch')
            return blob
        } catch (error) {
            fetchError = error
            // 超时/外部取消时不要再往下触发一条 GM 请求
            if (guard.signal.aborted) {
                const fallback = error instanceof Error ? error : new Error(String(error))
                if (!canceledByCaller()) {
                    report(false, 0, guard.timedOut() ? 'TIMEOUT' : (fallback.message || 'fetch failed'))
                }
                return throwGuarded(fallback)
            }
        }
        try {
            const remainingMs = options?.timeoutMs
                ? Math.max(1, Math.ceil(deadline - performance.now()))
                : DEFAULT_GM_TIMEOUT_MS
            const blob = await fetchImageByGM(url, {
                timeoutMs: remainingMs,
                signal: guard.signal,
            })
            report(true, blob.size, 'GM')
            return blob
        } catch (gmError) {
            // 两边都失败时，GM 的报错更有信息量（那是我们自己发起的请求，能拿到状态码）
            if (guard.timedOut()) {
                report(false, 0, 'TIMEOUT')
                throw guard.timedOutError()
            }
            if (guard.signal.aborted && canceledByCaller()) {
                throw new Error('ABORTED')
            }
            const gmMessage = gmError instanceof Error ? gmError.message : ''
            const thrown = (gmMessage && gmMessage !== 'GM_XHR_NOT_AVAILABLE' ? gmError : fetchError) as Error
            report(false, 0, String((thrown && thrown.message) || thrown))
            throw thrown
        }
    } finally {
        guard.dispose()
    }
}

/** 拉成 blob URL，调用方负责 revokeObjectURL */
export async function fetchImageObjectUrl(url: string, options?: ImageFetchOptions): Promise<string> {
    const blob = await fetchImageBlob(url, 'blob', options)
    return URL.createObjectURL(blob)
}
