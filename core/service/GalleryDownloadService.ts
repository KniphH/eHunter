import type { AlbumService } from './AlbumService'
import { createStoreZip, encodeUtf8 } from '../utils/zipStore'
import { i18n } from '../store/i18n'
import { getImageRetryStages } from './imageRetryPolicy'
import { buildImageHeaders, sniffImageType } from './ImageFetchService'
import { isTestEnvironment } from '../utils/runtimeEnv'

declare const __EHUNTER_VERSION__: string | undefined

export type DownloadTaskPhase = 'queued' | 'fetching' | 'compressing' | 'completed' | 'partial' | 'failed'
export type DownloadSeverity = 'info' | 'success' | 'warning' | 'error'

export interface DownloadStatusEvent {
    phase: DownloadTaskPhase
    severity: DownloadSeverity
    message: string
    processedPages: number
    totalPages: number
    failedPages: number
}

export interface DownloadFailureInfo {
    pageNumber: number
    reason: string
}

export interface DownloadChunkResult {
    chunkIndex: number
    totalChunks: number
    zipFileName: string
    successCount: number
    failedCount: number
    failedPageNumbers: number[]
}

export interface GalleryDownloadRunOptions {
    taskId: string
    albumService: AlbumService
    galleryTitle: string
    introUrl: string
    pageCount: number
    chunkSize: number
    autoRetryByOtherSource: boolean
    eHunterVersion: string
    onStatus: (event: DownloadStatusEvent) => void
}

export interface GalleryDownloadRunResult {
    status: 'completed' | 'partial' | 'failed'
    totalPages: number
    processedPages: number
    failedPages: number
    chunks: DownloadChunkResult[]
    failures: DownloadFailureInfo[]
}

interface ResolvedImage {
    pageNumber: number
    /**
     * 图片原始字节。下载链路直接把它放进 zipFiles，避免「Blob → arrayBuffer() → Uint8Array」
     * 的整页拷贝与 Blob 包装；GM 通道下它就是响应 ArrayBuffer 的视图，不额外复制。
     */
    data: Uint8Array
    extension: string
}

const defaultChunkSize = 200
function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, code: string): Promise<T> {
    return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
            window.setTimeout(() => reject(new Error(code)), timeoutMs)
        }),
    ])
}

function normalizeChunkSize(raw: number): number {
    if (!Number.isFinite(raw) || raw <= 0) {
        return defaultChunkSize
    }
    return Math.floor(raw)
}

function getEHunterVersion(): string {
    if (typeof __EHUNTER_VERSION__ === 'string' && __EHUNTER_VERSION__) {
        return __EHUNTER_VERSION__
    }
    const raw = (globalThis as any).__EHUNTER_VERSION__
    if (typeof raw === 'string' && raw) {
        return raw
    }
    return 'unknown'
}

function t(key: string, vars?: Record<string, string | number>): string {
    const dict = i18n.value as any
    let text = typeof dict[key] === 'string' ? dict[key] : key
    if (!vars) {
        return text
    }
    for (const varKey of Object.keys(vars)) {
        // 占位符是固定字面量，split/join 等价于全局替换，且避免每次调用都新建正则
        text = text.split(`{{${varKey}}}`).join(String(vars[varKey]))
    }
    return text
}

function sanitizeFileBaseName(raw: string): string {
    const cleaned = raw
        .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
        .replace(/[.\s]+$/g, '')
        .trim()
    if (cleaned.length > 0) {
        return cleaned
    }
    return 'gallery'
}

function inferExtension(src: string, blobType: string): string {
    const typeMap: Record<string, string> = {
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'image/bmp': 'bmp',
        'image/avif': 'avif',
    }
    if (blobType && typeMap[blobType]) {
        return typeMap[blobType]
    }
    const fromUrl = src.match(/\.([a-zA-Z0-9]{2,5})(?:$|\?)/)
    if (fromUrl && fromUrl[1]) {
        return fromUrl[1].toLowerCase()
    }
    return 'jpg'
}

function isDevRuntimeForDownload(): boolean {
    return isTestEnvironment()
}

/**
 * 下载通道要带的请求头。
 *
 * 必须复用阅读链路的 buildImageHeaders，而不是各写一份：
 * 之前这里只认 pixiv，于是 nhentai / wnacg 的图床（会校验来源）
 * 在批量下载时逐页 403 —— 阅读正常、下载全失败，看着像两个不相干的问题。
 */
function buildDownloadHeaders(url: string): Record<string, string> | undefined {
    return buildImageHeaders(url)
}

interface FetchedImageBytes {
    data: Uint8Array
    mimeType: string
}

async function fetchImageBytesByGMXhr(url: string, timeoutMs = 30000): Promise<FetchedImageBytes> {
    const gmXhr = (globalThis as any).GM_xmlhttpRequest
    if (typeof gmXhr !== 'function') {
        throw new Error('GM_XHR_NOT_AVAILABLE')
    }
    return await new Promise<FetchedImageBytes>((resolve, reject) => {
        gmXhr({
            method: 'GET',
            url,
            responseType: 'arraybuffer',
            timeout: timeoutMs,
            headers: buildDownloadHeaders(url),
            onload: (resp: any) => {
                if (!resp || resp.status < 200 || resp.status >= 300 || !resp.response) {
                    reject(new Error(`GM_XHR_HTTP_${resp?.status || 'UNKNOWN'}`))
                    return
                }
                /*
                 * 必须校验魔数。
                 *
                 * 图床在图片失效时常返回 200 + 一张 HTML 错误页，GM 拿到的仍是
                 * 200 状态码和一堆字节。原来直接 `new Blob([...])` 包起来，
                 * 这页 HTML 就被当成 .jpg 压进压缩包——整包里混几个打不开的文件，
                 * 用户只会以为是图床的问题。阅读链路的 ImageFetchService 早就这么做了，
                 * 下载链路一直漏着。认不出图片就按失败处理，交给重试/换源。
                 */
                const bytes = resp.response instanceof ArrayBuffer
                    ? new Uint8Array(resp.response)
                    : (ArrayBuffer.isView(resp.response)
                        ? new Uint8Array(resp.response.buffer, resp.response.byteOffset, resp.response.byteLength)
                        : null)
                if (!bytes) {
                    reject(new Error('GM_XHR_NOT_BINARY'))
                    return
                }
                const type = sniffImageType(bytes)
                if (!type) {
                    reject(new Error('IMAGE_MAGIC_MISSING'))
                    return
                }
                // 直接把响应字节交给打包链路，不再包一层 Blob（避免后续 arrayBuffer 再拷一次）
                resolve({ data: bytes, mimeType: type })
            },
            onerror: () => reject(new Error('GM_XHR_ERROR')),
            ontimeout: () => reject(new Error('GM_XHR_TIMEOUT')),
            onabort: () => reject(new Error('GM_XHR_ABORT')),
        })
    })
}

async function resolveImageBlob(
    albumService: AlbumService,
    pageIndex: number,
    pageNumber: number,
    autoRetryByOtherSource: boolean,
): Promise<ResolvedImage> {
    const stages = getImageRetryStages({
        autoRetryByOtherSource,
        supportChangeSource: albumService.isSupportImgChangeSource(),
    })

    let lastError: unknown = null
    for (const stage of stages) {
        for (let attempt = 1; attempt <= stage.attempts; attempt++) {
            try {
                const imgInfo = await albumService.getImgSrc(pageIndex, stage.mode)
                if (imgInfo instanceof Error) {
                    throw imgInfo
                }
                if (!imgInfo.src) {
                    throw new Error('empty_image_src')
                }
                if (typeof imgInfo.src === 'string' && imgInfo.src.startsWith('//')) {
                    imgInfo.src = `${window.location.protocol}${imgInfo.src}`
                }
                // 逐页对象日志只在本地/测试环境输出：生产站点每页 3 条会持续构造对象、
                // 占用控制台序列化与 GC，几百页下载时是纯负担；localhost 集成测试仍可看到。
                if (isDevRuntimeForDownload()) {
                    console.log('[GalleryDownloadService] image load begin', {
                        pageIndex,
                        pageNumber,
                        mode: stage.mode,
                        attempt,
                        src: imgInfo.src,
                    })
                }
                const beginAt = Date.now()
                /*
                 * blob:/data: 只能用 fetch 读。
                 *
                 * JM（解密还原后的图）和「打开本地文件夹」的 getImgSrc 返回的都是
                 * blob: 地址，而 GM_xmlhttpRequest 根本不支持这种协议 ——
                 * 每一页都会 reject，走完所有 stage 之后整本失败。
                 * 阅读链路的 ImageFetchService 早就为这个协议单独开了 fetch 分支，
                 * 下载链路一直漏着，表现就是「能看不能下」。
                 */
                const local = imgInfo.src.startsWith('blob:') || imgInfo.src.startsWith('data:')
                let data: Uint8Array
                let mimeType: string
                if (local) {
                    // 直接读成 ArrayBuffer：避免先 blob() 再 arrayBuffer() 的二次缓冲
                    const response = await fetch(imgInfo.src)
                    data = new Uint8Array(await response.arrayBuffer())
                    mimeType = (response.headers.get('content-type') || '').split(';')[0].trim()
                } else {
                    const fetched = await fetchImageBytesByGMXhr(imgInfo.src, 30000)
                    data = fetched.data
                    mimeType = fetched.mimeType
                }
                const elapsed = Date.now() - beginAt
                if (isDevRuntimeForDownload()) {
                    console.log('[GalleryDownloadService] image load done', {
                        pageIndex,
                        pageNumber,
                        mode: stage.mode,
                        attempt,
                        src: imgInfo.src,
                        blobSize: data.byteLength,
                        blobType: mimeType,
                        elapsedMs: elapsed,
                    })
                }
                return {
                    pageNumber,
                    data,
                    extension: inferExtension(imgInfo.src, mimeType),
                }
            } catch (e) {
                const reason = e instanceof Error ? e.message : String(e)
                if (isDevRuntimeForDownload()) {
                    console.log('[GalleryDownloadService] image load failed', {
                        pageIndex,
                        pageNumber,
                        mode: stage.mode,
                        attempt,
                        reason,
                    })
                }
                lastError = e
                if (attempt < stage.attempts) {
                    await delay(350)
                }
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || 'resolve_image_failed'))
}

function downloadBlob(fileName: string, blob: Blob) {
    const url = URL.createObjectURL(blob)
    const gmDownload = (globalThis as any).GM_download
    console.log('[GalleryDownloadService] download trigger start', { fileName, size: blob.size })

    if (!isDevRuntimeForDownload() && typeof gmDownload === 'function') {
        try {
            gmDownload({
                url,
                name: fileName,
                saveAs: false,
                onload: () => {
                    console.log('[GalleryDownloadService] download trigger done (GM_download onload)', { fileName })
                    URL.revokeObjectURL(url)
                },
                onerror: () => {
                    console.log('[GalleryDownloadService] download trigger done (GM_download onerror)', { fileName })
                    URL.revokeObjectURL(url)
                },
                ontimeout: () => {
                    console.log('[GalleryDownloadService] download trigger done (GM_download ontimeout)', { fileName })
                    URL.revokeObjectURL(url)
                },
                onabort: () => {
                    console.log('[GalleryDownloadService] download trigger done (GM_download onabort)', { fileName })
                    URL.revokeObjectURL(url)
                },
            })
            console.log('[GalleryDownloadService] download trigger done (GM_download submitted)', { fileName })
            return
        } catch (e) {
            URL.revokeObjectURL(url)
        }
    }

    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    link.style.display = 'none'
    try {
        document.body.appendChild(link)
        link.click()
    } catch (e) {
        // 同步异常时后面的 setTimeout 不会执行，必须立即回收 Blob URL
        link.remove()
        URL.revokeObjectURL(url)
        throw e
    }
    document.body.removeChild(link)
    console.log('[GalleryDownloadService] download trigger done (anchor click)', { fileName })
    window.setTimeout(() => URL.revokeObjectURL(url), 500)
}

export class GalleryDownloadService {
    private abortedTaskSet = new Set<string>()

    abort(taskId: string) {
        this.abortedTaskSet.add(taskId)
    }

    private assertNotAborted(taskId: string) {
        if (this.abortedTaskSet.has(taskId)) {
            throw new Error('DOWNLOAD_ABORTED')
        }
    }

    async run(rawOptions: GalleryDownloadRunOptions): Promise<GalleryDownloadRunResult> {
        const options = {
            ...rawOptions,
            chunkSize: normalizeChunkSize(rawOptions.chunkSize),
        }
        this.abortedTaskSet.delete(options.taskId)
        const totalPages = Math.max(0, options.pageCount)
        const totalChunks = Math.max(1, Math.ceil((totalPages || 1) / options.chunkSize))
        const failures: DownloadFailureInfo[] = []
        const chunkResults: DownloadChunkResult[] = []
        const width = Math.max(4, String(totalPages).length)
        const fileBaseName = sanitizeFileBaseName(options.galleryTitle)
        const downloadTime = new Date().toISOString()

        options.onStatus({
            phase: 'queued',
            severity: 'info',
            message: t('downloadQueued'),
            processedPages: 0,
            totalPages,
            failedPages: 0,
        })

        if (totalPages <= 0) {
            options.onStatus({
                phase: 'failed',
                severity: 'error',
                message: t('downloadNoPages'),
                processedPages: 0,
                totalPages,
                failedPages: 0,
            })
            return {
                status: 'failed',
                totalPages,
                processedPages: 0,
                failedPages: 0,
                chunks: [],
                failures: [{ pageNumber: 0, reason: 'no_pages' }],
            }
        }

        let currentChunkIndex = 1
        let processedPages = 0
        let currentChunkFailures: number[] = []
        let currentChunkSuccessCount = 0

        const finalizeChunk = async (chunkImages: ResolvedImage[]) => {
            this.assertNotAborted(options.taskId)
            const chunkMeta = {
                introUrl: options.introUrl,
                galleryTitle: options.galleryTitle,
                totalPages,
                downloadTime,
                eHunterVersion: options.eHunterVersion || getEHunterVersion(),
                totalChunks,
                chunkIndex: currentChunkIndex,
            }
            const zipFiles: Record<string, Uint8Array> = {
                'metadata.json': encodeUtf8(`${JSON.stringify(chunkMeta, null, 2)}\n`),
            }

            // 原地排序即可：chunkImages 是本 chunk 的局部数组，排序后不再需要原顺序，
            // 省去一份 200 项的浅拷贝。zip 内条目顺序仍严格按页码升序。
            chunkImages.sort((a, b) => a.pageNumber - b.pageNumber)
            for (const image of chunkImages) {
                try {
                    const stem = String(image.pageNumber).padStart(width, '0')
                    const fileName = `${stem}.${image.extension}`
                    // 直接引用已取到的字节，不再 arrayBuffer() 复制；createStoreZip 会自行读取
                    zipFiles[fileName] = image.data
                } catch (e) {
                    const reason = e instanceof Error ? e.message : String(e)
                    failures.push({ pageNumber: image.pageNumber, reason: `ZIP_PREP_FAILED:${reason}` })
                    currentChunkFailures.push(image.pageNumber)
                    currentChunkSuccessCount = Math.max(0, currentChunkSuccessCount - 1)
                }
            }

            options.onStatus({
                phase: 'compressing',
                severity: 'info',
                message: t('downloadCompressing', { chunk: currentChunkIndex, totalChunks }),
                processedPages,
                totalPages,
                failedPages: failures.length,
            })

            if (isDevRuntimeForDownload()) {
                console.log('[GalleryDownloadService] zip compress start', {
                    chunkIndex: currentChunkIndex,
                    totalChunks,
                    fileCount: chunkImages.length,
                })
            }
            const zipBytes = createStoreZip(zipFiles)
            // createStoreZip 返回的是长度精确的全新 Uint8Array，无需再整包复制一份；
            // Blob 直接引用它（类型断言仅为兼容 TS 5.9 的 Uint8Array 泛型，不复制字节）。
            const zipBlob = new Blob([zipBytes as unknown as BlobPart], { type: 'application/zip' })
            if (isDevRuntimeForDownload()) {
                console.log('[GalleryDownloadService] zip compress done', {
                    chunkIndex: currentChunkIndex,
                    totalChunks,
                    zipSize: zipBlob.size,
                })
            }
            this.assertNotAborted(options.taskId)
            const zipFileName = totalChunks > 1
                ? `${fileBaseName}_part-${String(currentChunkIndex).padStart(2, '0')}-of-${String(totalChunks).padStart(2, '0')}.zip`
                : `${fileBaseName}.zip`
            downloadBlob(zipFileName, zipBlob)

            chunkResults.push({
                chunkIndex: currentChunkIndex,
                totalChunks,
                zipFileName,
                successCount: currentChunkSuccessCount,
                failedCount: currentChunkFailures.length,
                failedPageNumbers: [...currentChunkFailures],
            })

            currentChunkIndex += 1
            currentChunkFailures = []
            currentChunkSuccessCount = 0
        }

        for (let chunkStart = 1; chunkStart <= totalPages; chunkStart += options.chunkSize) {
            this.assertNotAborted(options.taskId)
            const chunkEnd = Math.min(totalPages, chunkStart + options.chunkSize - 1)
            const pageNumbers: number[] = []
            for (let page = chunkStart; page <= chunkEnd; page++) {
                pageNumbers.push(page)
            }

            const chunkImages: ResolvedImage[] = []
            const queue = [...pageNumbers]

            const runWorker = async () => {
                while (queue.length > 0) {
                    this.assertNotAborted(options.taskId)
                    const pageNumber = queue.shift()
                    if (!pageNumber) {
                        return
                    }
                    // 不再在“开始抓取”时单独发一次状态事件：3 个 worker 并发时这些事件
                    // 只反映瞬时页码，且每页 2 次 onStatus 会让 store 重复做响应式更新。
                    // 每页落定（成功或失败）后统一发一次进度事件，processedPages 单调递增，
                    // 终态/压缩/失败等阶段事件保持不变。
                    const pageIndex = pageNumber - 1
                    try {
                        const resolved = await resolveImageBlob(
                            options.albumService,
                            pageIndex,
                            pageNumber,
                            options.autoRetryByOtherSource,
                        )
                        this.assertNotAborted(options.taskId)
                        chunkImages.push(resolved)
                        currentChunkSuccessCount += 1
                    } catch (e) {
                        // 取消后本 worker 可能仍在 await 图片；结算时若任务已取消，直接抛
                        // DOWNLOAD_ABORTED 退出：不能再记失败、更不能发 fetching 进度事件。
                        // run() 已因首个 worker 的取消而 reject，迟到的 onStatus 会把调用方
                        // 刚写入的终态通知覆盖回「下载中」，导致已取消任务的通知复活。
                        if (this.abortedTaskSet.has(options.taskId)) {
                            throw new Error('DOWNLOAD_ABORTED')
                        }
                        const reason = e instanceof Error ? e.message : String(e)
                        failures.push({ pageNumber, reason })
                        currentChunkFailures.push(pageNumber)
                    }

                    // 发进度事件前再确认一次取消状态，避免取消信号在结算间隙到达时仍上报。
                    if (this.abortedTaskSet.has(options.taskId)) {
                        return
                    }

                    processedPages += 1
                    options.onStatus({
                        phase: 'fetching',
                        severity: 'info',
                        message: t('downloadFetching', { current: processedPages, total: totalPages }),
                        processedPages,
                        totalPages,
                        failedPages: failures.length,
                    })
                }
            }

            await Promise.all([runWorker(), runWorker(), runWorker()])
            try {
                await finalizeChunk(chunkImages)
            } catch (e) {
                const reason = e instanceof Error ? e.message : String(e)
                failures.push({ pageNumber: chunkStart, reason: `CHUNK_FINALIZE_FAILED:${reason}` })
                options.onStatus({
                    phase: 'partial',
                    severity: 'warning',
                    message: t('downloadChunkFailed', { chunk: currentChunkIndex, reason }),
                    processedPages,
                    totalPages,
                    failedPages: failures.length,
                })
                currentChunkIndex += 1
                currentChunkFailures = []
                currentChunkSuccessCount = 0
            }
        }

        this.assertNotAborted(options.taskId)

        const finalStatus: 'completed' | 'partial' | 'failed' = failures.length === 0
            ? 'completed'
            : failures.length === totalPages
                ? 'failed'
                : 'partial'

        options.onStatus({
            phase: finalStatus,
            severity: finalStatus === 'completed' ? 'success' : finalStatus === 'partial' ? 'warning' : 'error',
            message: finalStatus === 'completed'
                ? t('downloadCompleted')
                : finalStatus === 'partial'
                    ? t('downloadPartial', { failed: failures.length })
                    : t('downloadFailed'),
            processedPages,
            totalPages,
            failedPages: failures.length,
        })

        return {
            status: finalStatus,
            totalPages,
            processedPages,
            failedPages: failures.length,
            chunks: chunkResults,
            failures,
        }
    }
}
