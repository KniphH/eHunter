import { computed, nextTick, onUnmounted, ref, watch, type ComputedRef } from 'vue'
import type { AlbumService } from '../../service/AlbumService'
import { ImgSrcMode } from '../../model/model'
import { i18n } from '../../store/i18n'
import { store, storeAction } from '../../store/app'
import Logger from '../../utils/logger'
import { buildImageRetryPlan } from '../../service/imageRetryPolicy'
import { isInSuperResWindow, superResPriority } from '../../service/renderQueue'
import { fetchImageObjectUrl } from '../../service/ImageFetchService'
import { superResolutionService } from '../../service/SuperResolutionService'
import { hostOf, reportNet, reportPage, type PageSnapshot } from '../../service/StatsService'

/** 不支持 CORS 的站点（加了 crossOrigin 会让图片直接加载失败，需按站点记忆） */
const NO_CORS_HOSTS = new Set<string>()

export enum ImgLoadStatus {
    Waiting = 0,
    Loading = 1,
    Error = 2,
    Loaded = 3,
    /** 真实图还没拿到，当前显示的是缩略图占位；后台会按退避继续重试 */
    Degraded = 4,
}

interface UsePageImageLoaderOptions {
    index: number
    albumService: AlbumService
    imgPageInfo: ComputedRef<any>
    warmMagnifierSource: (src: string) => Promise<void>
    /** 这一页当前是否可见。不可见时 <img> 根本不在 DOM 里，不能用「等不到事件」判失败 */
    isActive: () => boolean
    /** 拿到 <img> 元素，用来区分「还在下载」和「浏览器已经放弃但事件丢了」 */
    getImgElement: () => HTMLImageElement | null
}

/**
 * 一圈 = 默认源 →（换源）；绕两圈就停，剩下的交给用户手动重试。
 * **原图不参与自动重试**：e-hentai 取原图扣 GP，不能替用户自动花。只有用户点「原图」才试。
 */
const RETRY_ROUNDS = 2
/** 单次取址超时。平台接口挂住时不能把整条链拖死；wnacg 刷新签名列表也可能比较慢 */
const FETCH_TIMEOUT_MS = 20000
/**
 * 兜底通道（GM / fetch 拉字节）超时。
 * 低带宽环境（实测 ~0.02 MB/s）单张整图可能要几十秒，15s 会在图片快下完时被掐断。
 * 现在超时会真正 abort 底层请求，所以可以放心给到 120s。
 */
const DEGRADED_FETCH_TIMEOUT_MS = 120000
/** 等 `<img>` 事件的检查间隔 */
const IMG_EVENT_TICK_MS = 3000
/**
 * 最多检查几次（24 × 3s ≈ 72s）。
 * 低带宽下 `<img>` 会长时间停在「还在下载」，原来 12s 就判失败并重发，等于反复把快下完的图掐掉。
 * 正常图片/错误会立刻触发 load/error，这里只是防事件丢失的看门狗。
 */
const IMG_EVENT_MAX_TICKS = 24
/**
 * 页面不可见时最多再等几次（2 × 3s = 6s）。
 *
 * `active` 是跟着视口算的，`<img>` 又带 `v-if="active && …"`：滚动时元素会被摘掉，
 * 于是 load 事件永远不会来。旧实现「不可见就一直重排、不计数」，
 * 这一次等待就能永久停住 —— 三个平台表现一致，用户看到的就是「重试卡住不动」。
 *
 * 现在给一段宽限期（够滚过去的抖动），超了就**暂停**整条会话：
 * 状态留在加载中，但不再继续烧计划；页面重新可见时由页面层重开一轮。
 */
const IMG_EVENT_MAX_INACTIVE_TICKS = 2
/** 同一个地址最多试几次（多个模式可能指向同一张图） */
const MAX_ATTEMPTS_PER_SRC = 2
/**
 * 装上去的图和这一页应有的宽高比相差多少倍就判为「取错了图」。
 * 阈值放到 3 倍：只拦明显不是同一张的情况（比如多页拼版预览图，比例能差十几倍），
 * 不会误杀尺寸信息略微不准的正常页。
 */
const MAX_ASPECT_DEVIATION = 3
/**
 * 一次会话失败后，隔多久自动再开一轮（秒），依次用完后彻底停下。
 *
 * 原来是 [10, 30, 90, 300]，第一次就要干等 10 秒，用户反馈"重试太长、
 * 必须自己点"。现在失败后 1 秒就重试，间隔封顶 5 秒（用户明确要求），
 * 6 次机会足够扛过常见的网络抖动，也不会对站点猛打。
 * 倒计时会显示在失败提示里——是显式的，不是偷偷重试。
 * 用户手动点「刷新 / 换源 / 原图」会立即重置这套节奏。
 */
const AUTO_RETRY_DELAYS = [1, 1, 2, 3, 5, 5]

/** 退避序列用完后：固定每 5 秒重试一次，**无限重试**，不刷新页面 */
const INFINITE_RETRY_SEC = 5

/**
 * 缩略图占位后的真实图重试间隔（秒），指数退避 + 封顶 300s。
 *
 * 缩略图只是占位，不是加载成功；但也不能像普通失败那样 5 秒一次——
 * 整本几十页同时退到缩略图时，固定 5s 会立刻变成请求风暴。
 * 每次重试成功后清零；手动刷新也会清零。
 */
export const DEGRADED_RETRY_DELAYS = [10, 20, 40, 80, 160, 300]

/** 给各页加 0~4s 的确定性错峰，避免同一批退到缩略图的页同一秒一起重试 */
export function getDegradedRetryDelaySec(attempt: number, index = 0): number {
    const safeAttempt = Math.max(0, attempt)
    const base = DEGRADED_RETRY_DELAYS[Math.min(safeAttempt, DEGRADED_RETRY_DELAYS.length - 1)]
    const jitter = (Math.max(0, index) * 7 + safeAttempt * 11) % 5
    return base + jitter
}

/** 停在原地时超分重试的固定间隔（与旧 setInterval 节奏一致） */
const SUPER_RES_RETRY_INTERVAL_MS = 15000

/**
 * 共享节拍器：整本漫画所有 PageView 的「加载计时 / 自动重试倒计时 / 超分原地重试」
 * 共用**一个** 500ms interval，替代过去每页最多 3 个独立 setInterval。
 *
 * 每个 loader 注册一个 tick 回调，回调内部按时间戳判断各自任务是否到期；
 * 没有任何 loader 注册时整个 interval 自动停掉，空闲不空转。
 * 回调集合在派发时复制一份，允许回调内部注销自己（重试触发后移除注册）。
 */
const SHARED_TICK_INTERVAL_MS = 500
const sharedTickCallbacks = new Set<() => void>()
let sharedTickTimer: number | null = null

function sharedTickDispatch(): void {
    for (const callback of [...sharedTickCallbacks]) {
        callback()
    }
}

function addSharedTick(callback: () => void): void {
    sharedTickCallbacks.add(callback)
    if (sharedTickTimer === null) {
        sharedTickTimer = window.setInterval(sharedTickDispatch, SHARED_TICK_INTERVAL_MS)
    }
}

function removeSharedTick(callback: () => void): void {
    sharedTickCallbacks.delete(callback)
    if (sharedTickCallbacks.size === 0 && sharedTickTimer !== null) {
        window.clearInterval(sharedTickTimer)
        sharedTickTimer = null
    }
}

export function usePageImageLoader(options: UsePageImageLoaderOptions) {
    const { index, albumService, imgPageInfo, warmMagnifierSource, isActive, getImgElement } = options

    const reloadTimes = ref(0)
    const message = ref('')
    const curLoadStatus = ref(ImgLoadStatus.Waiting)
    const lastLoadMode = ref(ImgSrcMode.Default)
    /** 本会话剩余待尝试的模式，一次会话只构建一次，按序消费，空即放弃 */
    const autoRetryQueue = ref<ImgSrcMode[]>([])
    const isAutoRetryExhausted = ref(false)
    /** 这一页此刻是否真有一条会话在跑。用来区分「正在加载」和「加载状态残留」 */
    const isSessionRunning = ref(false)
    /** 当前这次尝试已经等了多少秒，显示在提示里——否则页面一动不动，看着就是卡死了 */
    const elapsedSec = ref(0)

    /**
     * 会话号。每次开始新会话 +1，旧会话的 await 回来发现号变了就直接退出，
     * 不写状态、不再发请求。这样用户点重试永远立刻生效，不会被进行中的自动重试吞掉。
     */
    let sessionId = 0
    /** 当前正在等 <img> 事件的那次尝试 */
    let pendingSettle: ((ok: boolean) => void) | null = null
    let watchdogTimer: number | null = null
    /** 加载计时是否在跑（替代旧的每页 1s setInterval，由共享节拍器驱动） */
    let elapsedActive = false
    let attemptStartedAt = 0
    /** 本次会话起止，给状态浮层算「这一页一共花了多久」 */
    let sessionStartedAt = 0
    let sessionFinishedAt = 0
    /** 最近一次取址（问平台要地址）耗时 */
    let lastFetchMs = 0
    /** 原图字节数：只有一次 `<img>` 加载成功时能从 Resource Timing 拿到 */
    let originalBytes = 0
    /** 本次会话最终失败的原因（HTTP 403 / timeout / network error…），显示在提示里 */
    let failReason = ''
    /** 这次会话是因为「页面不可见」中止的：状态留着，但绝不能继续往下烧计划 */
    let pausedByVisibility = false
    /** 兜底通道自己产出的 blob 地址，只有这些能由我们 revoke（超分的 blob 归超分缓存管） */
    const ownBlobUrls = new Set<string>()
    /** 自动重试倒计时（秒）；0 表示当前没有安排 */
    const autoRetrySec = ref(0)
    /** 下次自动重试的时间戳；0 表示未安排（替代旧的 500ms setInterval） */
    let autoRetryAt = 0
    /** 本次自动重试计划使用的延迟秒数，用于到期日志 */
    let autoRetryDelaySec = 0
    let autoRetryCount = 0
    /** 当前自动重试的类型：普通失败重开完整会话 / 缩略图占位后的后台补图 */
    let autoRetryKind: 'error' | 'degraded' | null = null
    let degradedRetryCount = 0
    /** 当前正在进行的后台 blob 请求；页面卸载/手动刷新/新会话时要 abort */
    let activeBlobAbort: AbortController | null = null
    /** 超分原地重试的下一次时间戳；0 表示未安排（替代旧的 15s setInterval） */
    let superResRetryDueAt = 0
    /** 本页 tick 回调是否已注册到模块级共享节拍器 */
    let tickRegistered = false

    const loadingInfo = computed(() => {
        const reloadInfo = reloadTimes.value ? `[${i18n.value.reload}-${reloadTimes.value}] ` : ''
        const retryInfo = autoRetrySec.value > 0
            ? ` · ${i18n.value.autoRetryIn.replace('{sec}', String(autoRetrySec.value))}`
            : ''
        if (message.value) {
            return reloadInfo + message.value + retryInfo
        }
        switch (curLoadStatus.value) {
            case ImgLoadStatus.Error:
                return reloadInfo + i18n.value.loadingImgFailed + retryInfo
            case ImgLoadStatus.Degraded: {
                const waited = elapsedSec.value >= 3 ? ` · ${elapsedSec.value}s` : ''
                return reloadInfo + i18n.value.loadingThumbPlaceholder + waited + retryInfo
            }
            case ImgLoadStatus.Loaded:
                return reloadInfo + i18n.value.imgLoaded
            case ImgLoadStatus.Waiting:
                return reloadInfo + i18n.value.waiting
            default: {
                // 从第 3 秒开始带秒数：真的卡住时能一眼看出「它是在等，还是死在这了」
                const waited = elapsedSec.value >= 3 ? ` · ${elapsedSec.value}s` : ''
                return reloadInfo + i18n.value.loadingImg + waited
            }
        }
    })

    function clearElapsedTimer() {
        elapsedActive = false
        syncSharedTick()
    }

    function clearAutoRetryTimer() {
        autoRetryAt = 0
        autoRetrySec.value = 0
        autoRetryKind = null
        syncSharedTick()
    }

    function abortActiveBlobFetch() {
        if (activeBlobAbort) {
            const controller = activeBlobAbort
            activeBlobAbort = null
            try {
                controller.abort()
            } catch (e) {
                // ignore abort error
            }
        }
    }

    /**
     * 按本页当前是否还有待驱动的任务，注册 / 注销共享节拍器回调。
     * 三类任务任一存在就保持注册：加载计时、自动重试倒计时、超分原地重试。
     */
    function syncSharedTick(): void {
        const needed = elapsedActive || autoRetryAt > 0 || superResRetryDueAt > 0
        if (needed && !tickRegistered) {
            addSharedTick(onSharedTick)
            tickRegistered = true
        } else if (!needed && tickRegistered) {
            removeSharedTick(onSharedTick)
            tickRegistered = false
        }
    }

    /**
     * 共享节拍器回调：500ms 一次，按时间戳驱动本页三类周期任务。
     * 与旧的三个独立 interval 行为对齐：
     * - 加载计时：秒数变化时才写 ref + 上报（旧实现每秒一次）；
     * - 自动重试：倒计时到 0 立即重开一轮（旧实现 500ms 粒度）；
     * - 超分重试：到 15s 点后按旧守卫再试一次，并安排下一轮。
     */
    function onSharedTick(): void {
        const now = Date.now()

        if (elapsedActive && attemptStartedAt) {
            const sec = Math.floor((now - attemptStartedAt) / 1000)
            if (sec !== elapsedSec.value) {
                elapsedSec.value = sec
                publishPageState()
            }
        }

        if (autoRetryAt > 0) {
            const left = Math.ceil((autoRetryAt - now) / 1000)
            if (left > 0) {
                if (left !== autoRetrySec.value) {
                    autoRetrySec.value = left
                }
            } else {
                autoRetryAt = 0
                autoRetrySec.value = 0
                const retryKind = autoRetryKind
                autoRetryKind = null
                if (retryKind === 'degraded') {
                    Logger.logText('LOADING', `degraded background retry #${degradedRetryCount} after ${autoRetryDelaySec}s`)
                    void retryDegradedImage()
                } else {
                    Logger.logText('LOADING', `auto retry #${autoRetryCount} after ${autoRetryDelaySec}s`)
                    void loadImgSrc(ImgSrcMode.Default)
                }
            }
        }

        if (superResRetryDueAt > 0 && now >= superResRetryDueAt) {
            if (curLoadStatus.value !== ImgLoadStatus.Loaded) {
                // 与旧 setInterval 一致：状态还没到 Loaded 时保留重试链，15s 后再看
                superResRetryDueAt = Date.now() + SUPER_RES_RETRY_INTERVAL_MS
                syncSharedTick()
                return
            }
            if (!imgPageInfo.value.src || imgPageInfo.value.displaySrc) {
                // 条件不再满足（无地址 / 已超分），停止这条重试链
                superResRetryDueAt = 0
                syncSharedTick()
                return
            }
            superResRetryDueAt = 0
            void upgradeBySuperResolution()
            // 保持旧 setInterval 的固定节奏：触发后 15s 再试，直到条件不再满足
            superResRetryDueAt = Date.now() + SUPER_RES_RETRY_INTERVAL_MS
        }

        syncSharedTick()
    }

    /** 用户手动重试 / 成功加载后，退避次数从头算 */
    function resetAutoRetry() {
        clearAutoRetryTimer()
        autoRetryCount = 0
        degradedRetryCount = 0
    }

    /**
     * 失败后安排下一次自动重试，倒计时写在失败提示里。
     *
     * 只在页面可见时安排：不可见时 `<img>` 会被 v-if 摘掉，重开也等不到事件，
     * 那种情况交给页面层的可见性重开逻辑。
     */
    function scheduleAutoRetry(degraded = false) {
        /*
         * 这里**不能**因为当前页不在视口就放弃重试。
         * isActive 反映的是「这页是否在视口附近」，用户滚去别页时它会变成 false；
         * 早先在这里 return，等于滚走时正在失败的页被永久放弃，
         * 滚回来只会看到一个停住的失败提示，必须手动点——
         * 这正是「NH 有时会停止重试」的来源。
         * 宁可后台多试几次，也不要让用户回来面对一个死掉的页。
         */
        clearAutoRetryTimer()
        let delay: number
        if (degraded) {
            delay = getDegradedRetryDelaySec(degradedRetryCount, index)
            degradedRetryCount++
            autoRetryKind = 'degraded'
        } else {
            // 前 6 次按退避节奏，之后固定 5 秒一次、无限重试
            delay = autoRetryCount < AUTO_RETRY_DELAYS.length
                ? AUTO_RETRY_DELAYS[autoRetryCount]
                : INFINITE_RETRY_SEC
            autoRetryCount++
            autoRetryKind = 'error'
        }
        autoRetryDelaySec = delay
        autoRetryAt = Date.now() + delay * 1000
        autoRetrySec.value = delay
        // 由模块级共享节拍器在到期时触发重试，不再为每页单独建 500ms interval
        syncSharedTick()
    }

    /** 每次开始一次尝试就重置计时，让提示里显示的是「这次」等了多久 */
    function markAttemptStart() {
        attemptStartedAt = Date.now()
        elapsedSec.value = 0
    }

    /**
     * 把这一页此刻的完整状态推给状态浮层。
     *
     * 只在**状态真的变了**的地方调用（会话开始/一次尝试结束/超分替换完成/计时器跳秒），
     * 不要放进任何会被频繁触发的路径——浮层是纯观察者，不该反过来拖累加载。
     */
    function publishPageState() {
        const info = imgPageInfo.value
        const img = getImgElement()
        const displaySrc = info.displaySrc || ''
        let displayKind: PageSnapshot['displayKind'] = 'none'
        if (displaySrc) {
            if (displaySrc === store.thumbInfos[index]?.src) {
                displayKind = 'thumb'
            } else if (superResolutionService.isOwnUrl(displaySrc)) {
                displayKind = 'superres'
            } else if (displaySrc.startsWith('blob:')) {
                displayKind = 'blob'
            } else {
                displayKind = 'url'
            }
        } else if (info.src) {
            displayKind = 'url'
        }
        const superRes = info.src ? superResolutionService.describe(info.src) : null
        const displayWidth = img && img.naturalWidth ? img.naturalWidth : 0
        const displayHeight = img && img.naturalHeight ? img.naturalHeight : 0
        // 超分生效后 `<img>` 的自然尺寸就是放大后的尺寸，原图尺寸只能从渲染记录里取；
        // 没超分时显示的就是原图。缩略图 / 兜底 blob 两侧都说不清，留 0。
        const originalWidth = superRes
            ? superRes.sourceWidth
            : (displayKind === 'url' || displayKind === 'none' ? displayWidth : 0)
        const originalHeight = superRes
            ? superRes.sourceHeight
            : (displayKind === 'url' || displayKind === 'none' ? displayHeight : 0)
        reportPage({
            index,
            status: curLoadStatus.value,
            mode: lastLoadMode.value,
            attempts: reloadTimes.value,
            running: isSessionRunning.value,
            paused: pausedByVisibility,
            elapsedSec: elapsedSec.value,
            loadMs: sessionStartedAt ? (sessionFinishedAt || Date.now()) - sessionStartedAt : 0,
            fetchMs: lastFetchMs,
            error: failReason || message.value,
            srcHost: hostOf(info.src || ''),
            displayKind,
            displayWidth,
            displayHeight,
            originalWidth,
            originalHeight,
            // 优先用超分那次自己拉的 blob 大小：跨域图片的 Resource Timing
            // 拿不到字节数（没有 Timing-Allow-Origin），那边会是 0
            originalBytes: superRes && superRes.sourceBytes ? superRes.sourceBytes : originalBytes,
            superWidth: superRes ? superRes.width : 0,
            superHeight: superRes ? superRes.height : 0,
            superBytes: superRes ? superRes.bytes : 0,
            superPasses: superRes ? superRes.params : 0,
            superMs: superRes ? Math.round(superRes.costMs) : 0,
            updatedAt: Date.now(),
        })
    }

    /**
     * 记一条 `<img>` 自己的加载：浏览器发的请求我们拿不到字节数，
     * 跨域资源的 `transferSize` 是 0，只能报「耗时 + 是否成功」。
     * 想看真实字节/速度就看兜底通道和超分那两条。
     */
    function reportImgNetwork(src: string, startedAt: number, ok: boolean) {
        let ms = performance.now() - startedAt
        let bytes = 0
        try {
            // 性能条目是用**绝对地址**登记的，而 `src` 常常是 `/01.jpg` 这种相对路径；
            // 直接拿相对路径去查会一条都查不到，字节数就永远是 0。
            //
            // 优先读 `<img>` 自己解析好的地址：页面里若有 `<base href>`，
            // 浏览器是按 base 解析的，拿 location.href 去拼会拼到另一台机器上
            const absolute = getImgElement()?.src || new URL(src, location.href).href
            const entries = performance.getEntriesByName(absolute, 'resource') as PerformanceResourceTiming[]
            const entry = entries[entries.length - 1]
            if (entry) {
                if (entry.duration > 0) {
                    ms = entry.duration
                }
                bytes = entry.transferSize > 0 ? entry.transferSize : (entry.decodedBodySize || 0)
            }
        } catch (e) {
            // 拿不到性能条目就用手表时间，别让统计把加载搞挂
        }
        if (ok && bytes) {
            originalBytes = bytes
        }
        reportNet({ channel: 'img', url: src, ms, bytes, ok, note: ok ? '' : 'img' })
    }

    function clearWatchdog() {
        if (watchdogTimer !== null) {
            window.clearTimeout(watchdogTimer)
            watchdogTimer = null
        }
    }

    function settlePending(ok: boolean) {
        const settle = pendingSettle
        pendingSettle = null
        clearWatchdog()
        const accepted = acceptsCurrentImage(ok)
        if (settle) {
            settle(accepted)
        }
        return accepted
    }

    /**
     * 等这一次的 `<img>` 出结果。
     *
     * **不能只靠事件**：元素被 `v-if` 摘掉、请求被浏览器吞掉、src 为空时，
     * load/error 永远不会来，整条重试链就永久停住（用户感知就是「卡住不继续重试」）。
     * 所以这里挂一个看门狗，定期检查元素的真实状态：
     * - 页面不可见 / 元素还没挂上 → 继续等（不判失败，否则后台页会把计划白白烧光）
     * - 元素还在下载 → 继续等
     * - 元素 complete 了却没事件 → 按 naturalWidth 判定成败，替事件做决定
     * - 超过总上限 → 判失败，继续下一个源
     */
    function waitImageSettled(): Promise<boolean> {
        return new Promise<boolean>(resolve => {
            let ticks = 0
            let inactiveTicks = 0
            let finished = false

            const finish = (rawOk: boolean) => {
                if (finished) {
                    return
                }
                finished = true
                clearWatchdog()
                if (pendingSettle === finish) {
                    pendingSettle = null
                }
                resolve(acceptsCurrentImage(rawOk))
            }

            const tick = () => {
                watchdogTimer = null
                if (finished) {
                    return
                }
                // 页面不可见时元素已经被 v-if 摘掉了，这里等不到任何事件
                if (!isActive()) {
                    inactiveTicks++
                    if (inactiveTicks > IMG_EVENT_MAX_INACTIVE_TICKS) {
                        Logger.logText('LOADING', 'page stayed invisible, pause the session instead of burning attempts')
                        pausedByVisibility = true
                        finish(false)
                        return
                    }
                    watchdogTimer = window.setTimeout(tick, IMG_EVENT_TICK_MS)
                    return
                }
                if (ticks >= IMG_EVENT_MAX_TICKS) {
                    Logger.logText('LOADING', `no image event after ${IMG_EVENT_MAX_TICKS} checks, treat as failed`)
                    finish(false)
                    return
                }
                ticks++
                const img = getImgElement()
                if (!img || !img.complete) {
                    // 元素还没挂上，或还在下载
                    watchdogTimer = window.setTimeout(tick, IMG_EVENT_TICK_MS)
                    return
                }
                const ok = img.naturalWidth > 0 && img.naturalHeight > 0
                Logger.logText('LOADING', `image settled without event, treat as ${ok ? 'loaded' : 'failed'}`)
                finish(ok)
            }

            pendingSettle = finish
            watchdogTimer = window.setTimeout(tick, IMG_EVENT_TICK_MS)
        })
    }

    /** 摘掉 displaySrc；如果那是兜底通道自己造的 blob，顺手回收，避免整本漫画堆积内存 */
    function releaseDisplaySrc() {
        const current = imgPageInfo.value.displaySrc
        if (!current) {
            return
        }
        storeAction.setImgPageInfoDisplaySrc(index, '')
        if (ownBlobUrls.delete(current)) {
            URL.revokeObjectURL(current)
        }
    }

    /** 写入地址；换地址时把上一张的超分结果摘掉，否则会继续显示那张超分图 */
    async function applyImgSrc(src: string) {
        if (imgPageInfo.value.displaySrc) {
            releaseDisplaySrc()
        }
        if (imgPageInfo.value.src === src) {
            // 同一个地址再赋一次不会触发 <img> 重新请求，必须先清空让它再走一遍
            storeAction.setImgPageInfoSrc(index, '')
            await nextTick()
        }
        storeAction.setImgPageInfoSrc(index, src)
    }

    /**
     * 试一个模式，只负责拿到地址。取址失败 / 超时 / 抛异常 / 拿到空地址都算失败，
     * 一律返回 null 让调用方直接试下一个源。
     */
    async function requestImgSrc(mode: ImgSrcMode): Promise<string | null> {
        lastLoadMode.value = mode
        const fetchStartedAt = performance.now()
        let timer: number | null = null
        try {
            const timeout = new Promise<null>(resolve => {
                timer = window.setTimeout(() => resolve(null), FETCH_TIMEOUT_MS)
            })
            const resp = await Promise.race([albumService.getImgSrc(index, mode), timeout])
            if (resp === null) {
                Logger.logText('LOADING', `get img src timeout after ${FETCH_TIMEOUT_MS}ms, mode=${mode}`)
                return null
            }
            if (resp instanceof Error) {
                Logger.logText('LOADING', `get img src failed, mode=${mode}, reason=${resp.message}`)
                if (resp.message === 'ERROR_NO_ORIGIN') {
                    message.value = i18n.value.noOriginalImg
                }
                return null
            }
            if (!resp.src) {
                Logger.logText('LOADING', `get img src returned empty src, mode=${mode}`)
                return null
            }
            if (resp.preciseHeightOfWidth && imgPageInfo.value.preciseHeightOfWidth !== resp.preciseHeightOfWidth) {
                storeAction.setImgPageInfoPreciseHeightOfWidth(index, resp.preciseHeightOfWidth)
            }
            return resp.src
        } catch (e) {
            Logger.logText('LOADING', `get img src threw, mode=${mode}, reason=${(e as Error)?.message || e}`)
            return null
        } finally {
            lastFetchMs = Math.round(performance.now() - fetchStartedAt)
            if (timer !== null) {
                window.clearTimeout(timer)
            }
        }
    }

    /**
     * 计划表跑完还取不到图，说明这个地址在当前浏览器里就是加载不出来
     * （Referer 被剥、隐私扩展、CSP、代理分流都可能）。
     *
     * 换通道：先用 GM 请求把图拉成 blob（自带 Referer、不受页面策略约束），
     * 再退化到缩略图。两者都只写 `displaySrc`，`src` 仍保留真实地址，
     * 这样预取/下载/换源都用真实地址，超分也会因为 displaySrc 已存在而跳过。
     */
    /**
     * 兜底通道本来是最容易挂住的地方：`fetchImageObjectUrl` 内部是 GM 请求或 `fetch`，
     * 两者都可能因为代理/防盗链一直不 settle，而这里没有超时就会把整条会话挂死。
     */
    async function tryDegradedSources(sid: number, triedSrc: string | null, allowBlobChannel: boolean): Promise<'loaded' | 'thumbnail' | false> {
        // 页面已经不可见了就别再发请求：兜底通道最贵（要下一次整图）
        if (!isActive()) {
            pausedByVisibility = true
            return false
        }
        // 最后一次尝试是用户点名的原图时不再走 blob 通道：那等于把原图再下一次，
        // e-hentai 会重复扣 GP。缩略图是免费的，仍然可以退。
        if (triedSrc && allowBlobChannel) {
            const controller = new AbortController()
            activeBlobAbort = controller
            try {
                markAttemptStart()
                const blobUrl = await fetchImageObjectUrl(triedSrc, {
                    timeoutMs: DEGRADED_FETCH_TIMEOUT_MS,
                    signal: controller.signal,
                })
                if (sid !== sessionId) {
                    URL.revokeObjectURL(blobUrl)
                    return false
                }
                ownBlobUrls.add(blobUrl)
                Logger.logText('LOADING', 'img tag failed, retrying through GM blob channel')
                if (await presentDisplaySrc(blobUrl)) {
                    return 'loaded'
                }
                releaseDisplaySrc()
            } catch (e) {
                if (sid !== sessionId) {
                    return false
                }
                failReason = describeFetchError(e)
                Logger.logText('LOADING', `blob channel failed: ${failReason}`)
            } finally {
                if (activeBlobAbort === controller) {
                    activeBlobAbort = null
                }
            }
        }

        if (pausedByVisibility || sid !== sessionId) {
            return false
        }

        const thumb = store.thumbInfos[index]?.src
        if (thumb && thumb !== triedSrc) {
            Logger.logText('LOADING', 'falling back to thumbnail')
            if (await presentDisplaySrc(thumb)) {
                return 'thumbnail'
            }
            releaseDisplaySrc()
            if (!failReason) {
                failReason = 'thumbnail failed'
            }
        }
        return false
    }

    async function presentDisplaySrc(src: string, status: ImgLoadStatus = ImgLoadStatus.Loading): Promise<boolean> {
        storeAction.setImgPageInfoDisplaySrc(index, src)
        curLoadStatus.value = status
        // 兜底通道同样要过比例关（在 waitImageSettled 的判定入口里做）：blob 拉的是
        // 同一个（可能就已经是错的）地址，缩略图万一指向别的页也是同一个症状
        return await waitImageSettled()
    }

    /**
     * 图装上来后按宽高比复核一次。
     *
     * 平台给的地址偶尔会指向别的东西：e-hentai 的多页拼版预览图（mpv）是把前后几页
     * 横向拼成一张长条 JPEG，宽高比能和单页差十几倍，显示出来就是「长图被压扁」。
     * 这种图能 load 成功、naturalWidth 也非 0，光看事件根本发现不了，只能拿比例对。
     *
     * 阈值 3 倍足够宽松：只拦明显不是同一张的情况，尺寸信息略不准的正常页不会误杀。
     */
    function looksLikeWrongImage(img: HTMLImageElement): boolean {
        const expected = imgPageInfo.value?.preciseHeightOfWidth
        if (!expected || !img.naturalWidth) {
            return false
        }
        const actual = img.naturalHeight / img.naturalWidth
        const ratio = actual / expected
        return ratio > MAX_ASPECT_DEVIATION || ratio < 1 / MAX_ASPECT_DEVIATION
    }

    /**
     * 唯一的成败判定入口（事件路径、看门狗路径、兜底通道都走这里）：
     * 先看图和事件层面成不成功，再复核「这张到底是不是这一页的图」。
     *
     * 判成取错图时顺手把坏地址清掉，两个地方都要清：
     * - 平台缓存：eh 的默认模式命中缓存就直接返回老地址、不再请求页面，
     *   不清就永远重试回同一张拼版图；
     * - store：不清的话那张压扁的长图会一直挂在页面上。
     * 清完下次取址会重新拉图片页——相当于自动替用户刷新了一次。
     */
    function acceptsCurrentImage(rawOk: boolean): boolean {
        if (!rawOk) {
            return false
        }
        const img = getImgElement()
        if (!img || !looksLikeWrongImage(img)) {
            return true
        }
        const expected = imgPageInfo.value?.preciseHeightOfWidth
        const actual = img.naturalHeight / img.naturalWidth
        Logger.logText('LOADING', `wrong image: aspect ${actual.toFixed(3)} vs expected ${expected}, discard and refetch`)
        albumService.invalidateImgSrc?.(index)
        storeAction.setImgPageInfoSrc(index, '')
        return false
    }

    function describeFetchError(e: unknown): string {
        const msg = e instanceof Error ? e.message : String(e)
        const http = msg.match(/HTTP_(\d{3})/)
        if (http) {
            return `HTTP ${http[1]}`
        }
        if (/TIMEOUT/i.test(msg)) {
            return 'timeout'
        }
        if (/NOT_AVAILABLE/.test(msg)) {
            return 'GM request unavailable'
        }
        if (/GM_XHR_ERROR|ABORT/.test(msg)) {
            return 'network error'
        }
        return 'fetch failed'
    }

    /** 会话主循环：取址 → 挂到 <img> → 等结果 → 失败则下一个源 */
    async function runSession(sid: number) {
        /**
         * 有的平台几种模式其实指向同一个地址（pixiv 的 Default 和 Origin 都是 original），
         * 计划表按模式走会重复请求同一张图。这里按地址计数，同一地址最多试 2 次
         * （正好对应「隔一圈回来再试」），多了直接跳过下一个模式。
         */
        const srcAttempts = new Map<string, number>()
        let lastTriedSrc: string | null = null
        let lastTriedMode = ImgSrcMode.Default

        for (;;) {
            if (sid !== sessionId) {
                return
            }
            if (pausedByVisibility) {
                // 页面不可见时中止：状态留在加载中，等页面重新可见时重开一轮。
                // 这里如果继续跑，用户根本看不到任何东西，白烧一遍请求。
                Logger.logText('LOADING', `session paused (page invisible) after ${reloadTimes.value} attempts`)
                return
            }
            const mode = autoRetryQueue.value.shift()
            if (mode === undefined) {
                const recovered = await tryDegradedSources(sid, lastTriedSrc, lastTriedMode !== ImgSrcMode.Origin)
                if (sid !== sessionId) {
                    return
                }
                if (pausedByVisibility) {
                    Logger.logText('LOADING', 'session paused before degraded fallback (page invisible)')
                    return
                }
                if (recovered === 'loaded') {
                    curLoadStatus.value = ImgLoadStatus.Loaded
                    autoRetryQueue.value = []
                    isAutoRetryExhausted.value = false
                    failReason = ''
                    resetAutoRetry()
                    message.value = ''
                    sessionFinishedAt = Date.now()
                    Logger.logText('LOADING', `recovered by fallback channel after ${reloadTimes.value} attempts`)
                    afterImageLoaded()
                    publishPageState()
                    return
                }
                if (recovered === 'thumbnail') {
                    // 缩略图只是占位，绝不能当成 Loaded 结束：否则真实图永远不会再被换回来。
                    // 保持 Degraded 状态，后台按指数退避继续拉真实图，成功后再替换 displaySrc。
                    curLoadStatus.value = ImgLoadStatus.Degraded
                    autoRetryQueue.value = []
                    isAutoRetryExhausted.value = false
                    message.value = ''
                    sessionFinishedAt = Date.now()
                    Logger.logText('LOADING', `thumbnail placeholder shown after ${reloadTimes.value} attempts; schedule background retry`)
                    scheduleAutoRetry(true)
                    publishPageState()
                    return
                }
                curLoadStatus.value = ImgLoadStatus.Error
                message.value = failReason
                    ? `${i18n.value.loadingImgFailed} · ${failReason}`
                    : (message.value || i18n.value.loadingImgFailed)
                sessionFinishedAt = Date.now()
                Logger.logText('LOADING', `retry failed after ${reloadTimes.value} attempts, reason=${failReason || 'unknown'}`)
                scheduleAutoRetry()
                publishPageState()
                return
            }

            const src = await requestImgSrc(mode)
            if (sid !== sessionId) {
                return
            }
            if (src === null) {
                continue
            }
            const tried = srcAttempts.get(src) || 0
            if (tried >= MAX_ATTEMPTS_PER_SRC) {
                Logger.logText('LOADING', `skip mode=${mode}, same src already tried ${tried} times`)
                continue
            }
            srcAttempts.set(src, tried + 1)
            lastTriedSrc = src
            lastTriedMode = mode

            reloadTimes.value++
            markAttemptStart()
            Logger.logText('LOADING', `attempt ${reloadTimes.value}, mode=${mode}`)

            const imgStartedAt = performance.now()
            await applyImgSrc(src)
            if (sid !== sessionId) {
                return
            }
            curLoadStatus.value = ImgLoadStatus.Loading
            publishPageState()

            const ok = await waitImageSettled()
            if (sid !== sessionId) {
                return
            }
            reportImgNetwork(src, imgStartedAt, ok)
            if (ok) {
                curLoadStatus.value = ImgLoadStatus.Loaded
                autoRetryQueue.value = []
                isAutoRetryExhausted.value = false
                failReason = ''
                resetAutoRetry()
                message.value = ''
                sessionFinishedAt = Date.now()
                afterImageLoaded()
                publishPageState()
                return
            }
            if (pausedByVisibility) {
                // 暂停不是失败：状态留着，页面重新可见时会重开一轮。
                // 写成 Error 的话页面会显示「加载失败」，其实只是滚走了。
                Logger.logText('LOADING', 'session paused mid-attempt (page invisible)')
                publishPageState()
                return
            }
            curLoadStatus.value = ImgLoadStatus.Error
            publishPageState()
        }
    }

    /**
     * 缩略图占位后的后台补图重试。
     *
     * 不像普通会话那样清掉 displaySrc 再重新挂 `<img>`：这里保持缩略图在页面上，
     * 用 GM/fetch 通道在后台拉真实图；拉到了再替换 displaySrc，失败则保持 Degraded
     * 并按指数退避安排下一次。期间任何新会话、手动刷新或卸载都会 abort 在途请求。
     */
    async function retryDegradedImage(): Promise<void> {
        if (isSessionRunning.value || curLoadStatus.value !== ImgLoadStatus.Degraded) {
            return
        }
        if (!isActive()) {
            scheduleAutoRetry(true)
            return
        }
        const sid = ++sessionId
        abortActiveBlobFetch()
        isSessionRunning.value = true
        pausedByVisibility = false
        isAutoRetryExhausted.value = false
        clearAutoRetryTimer()
        message.value = ''
        markAttemptStart()
        elapsedActive = true
        syncSharedTick()
        publishPageState()
        let controller: AbortController | null = null
        let succeeded = false
        try {
            const src = await requestImgSrc(ImgSrcMode.Default)
            if (sid !== sessionId) {
                return
            }
            if (!src) {
                if (!failReason) {
                    failReason = 'fetch failed'
                }
                scheduleAutoRetry(true)
                return
            }
            // 保留 displaySrc（缩略图），只更新真实地址，供下载/换源/后续重试使用
            if (imgPageInfo.value.src !== src) {
                storeAction.setImgPageInfoSrc(index, src)
            }
            reloadTimes.value++
            controller = new AbortController()
            activeBlobAbort = controller
            const blobUrl = await fetchImageObjectUrl(src, {
                timeoutMs: DEGRADED_FETCH_TIMEOUT_MS,
                signal: controller.signal,
            })
            if (activeBlobAbort === controller) {
                activeBlobAbort = null
            }
            if (sid !== sessionId) {
                URL.revokeObjectURL(blobUrl)
                return
            }
            if (!isActive()) {
                URL.revokeObjectURL(blobUrl)
                pausedByVisibility = true
                scheduleAutoRetry(true)
                return
            }
            ownBlobUrls.add(blobUrl)
            Logger.logText('LOADING', 'degraded thumbnail: real image fetched, replacing placeholder')
            const ok = await presentDisplaySrc(blobUrl, ImgLoadStatus.Degraded)
            if (sid !== sessionId) {
                return
            }
            if (ok) {
                succeeded = true
                curLoadStatus.value = ImgLoadStatus.Loaded
                autoRetryQueue.value = []
                isAutoRetryExhausted.value = false
                failReason = ''
                resetAutoRetry()
                message.value = ''
                sessionFinishedAt = Date.now()
                Logger.logText('LOADING', `thumbnail replaced by real image (${reloadTimes.value} attempts)`)
                afterImageLoaded()
                return
            }
            // blob 的像素被比例校验拒绝，或看门狗没等到事件：丢弃并恢复缩略图占位
            releaseDisplaySrc()
            await ensureDegradedThumbnail()
            if (sid !== sessionId) {
                return
            }
            if (!failReason) {
                failReason = 'blob image rejected'
            }
            if (curLoadStatus.value === ImgLoadStatus.Degraded) {
                scheduleAutoRetry(true)
            } else {
                scheduleAutoRetry(false)
            }
        } catch (e) {
            if (sid !== sessionId) {
                return
            }
            if (controller && activeBlobAbort === controller) {
                activeBlobAbort = null
            }
            failReason = describeFetchError(e)
            Logger.logText('LOADING', `degraded background retry failed: ${failReason}`)
            await ensureDegradedThumbnail()
            if (sid !== sessionId) {
                return
            }
            if (curLoadStatus.value === ImgLoadStatus.Degraded) {
                scheduleAutoRetry(true)
            } else {
                scheduleAutoRetry(false)
            }
        } finally {
            if (controller && activeBlobAbort === controller) {
                activeBlobAbort = null
            }
            if (sid === sessionId) {
                isSessionRunning.value = false
                clearElapsedTimer()
                elapsedSec.value = 0
                if (succeeded) {
                    sessionFinishedAt = Date.now()
                }
                publishPageState()
            }
        }
    }

    /** 后台补图失败后恢复缩略图占位；切回缩略图也走 waiter，避免 loaded() 把 Degraded 误写成 Loaded */
    async function ensureDegradedThumbnail(): Promise<void> {
        const thumb = store.thumbInfos[index]?.src || ''
        if (!thumb) {
            releaseDisplaySrc()
            curLoadStatus.value = ImgLoadStatus.Error
            return
        }
        if (imgPageInfo.value.displaySrc === thumb) {
            curLoadStatus.value = ImgLoadStatus.Degraded
            return
        }
        const ok = await presentDisplaySrc(thumb, ImgLoadStatus.Degraded)
        if (ok) {
            curLoadStatus.value = ImgLoadStatus.Degraded
        } else {
            releaseDisplaySrc()
            curLoadStatus.value = ImgLoadStatus.Error
        }
    }

    function startSession(mode: ImgSrcMode): Promise<void> {
        const sid = ++sessionId
        abortActiveBlobFetch()
        // 让上一个会话的等待者立刻出队（它回来时看到 sid 变了会自动退出）
        settlePending(false)
        failReason = ''
        pausedByVisibility = false
        // 重开一轮就撤掉上一次的自动重试倒计时；autoRetryCount 不在这里归零，
        // 否则自动重试会变成无限循环。归零只发生在用户手动操作或加载成功时。
        clearAutoRetryTimer()
        autoRetryQueue.value = buildImageRetryPlan({
            autoRetryByOtherSource: store.autoRetryByOtherSource,
            supportChangeSource: albumService.isSupportImgChangeSource(),
            startMode: mode,
            rounds: RETRY_ROUNDS,
        })
        isAutoRetryExhausted.value = false
        message.value = ''
        curLoadStatus.value = ImgLoadStatus.Loading
        isSessionRunning.value = true
        sessionStartedAt = Date.now()
        sessionFinishedAt = 0
        markAttemptStart()
        // 加载计时交给模块级共享节拍器（500ms 粒度，秒数变化时才推送）
        elapsedActive = true
        syncSharedTick()
        publishPageState()
        // 会话结束（无论成败）都要收掉「正在跑」标记：这个标记是页面判断
        // 「要不要重新拉一次」的唯一依据，漏清就会永久停在加载中
        return runSession(sid).finally(() => {
            if (sid !== sessionId) {
                // 已经被更新的会话接管了，别去动它的计时器和状态
                return
            }
            isSessionRunning.value = false
            clearElapsedTimer()
            elapsedSec.value = 0
            // 会话收尾之后再推一次：runSession 里那几次推送发生时
            // isSessionRunning 还是 true，直接看会显示「已加载 · 进行中」
            publishPageState()
        })
    }

    /** 首次加载（页面进入视口且还没有地址时调用） */
    async function loadImgSrc(mode: ImgSrcMode) {
        await startSession(mode)
    }

    /** 用户手动重试 / 换模式：立刻按用户选的模式重开一次会话，退避节奏也从头算 */
    async function getNewImgSrc(mode: ImgSrcMode) {
        resetAutoRetry()
        await startSession(mode)
    }

    /**
     * 清空 src 强制重发时，旧元素已经脱离 DOM，它迟到的 load/error 不该算到这一次头上，
     * 否则会把正在加载的新地址误判成成功/失败。事件没带目标时（测试/合成事件）按当前处理。
     */
    function isStaleEvent(e: Event): boolean {
        const target = e.target
        if (!(target instanceof HTMLImageElement)) {
            return false
        }
        const img = getImgElement()
        return !!img && target !== img
    }

    /*
     * CORS 探测。
     *
     * 给 <img> 加 crossOrigin="anonymous" 后，跨域图片才允许被 createImageBitmap 读取
     * （否则 canvas 被污染，超分根本拿不到像素，只能退回去重新下载一遍原图）。
     * 但有些站点不给 CORS 头，加了 crossOrigin 会让图片**直接加载失败**，
     * 所以按站点记忆：失败一次就记下来，之后该站点不再加这个属性。
     */
    const corsMode = ref(!NO_CORS_HOSTS.has(location.hostname))
    const imgReloadKey = ref(0)

    function failLoad(e: Event) {
        e.preventDefault()
        if (isStaleEvent(e)) {
            return
        }
        if (corsMode.value) {
            // 可能是站点不支持 CORS，去掉 crossOrigin 再加载一次
            NO_CORS_HOSTS.add(location.hostname)
            corsMode.value = false
            imgReloadKey.value++
            Logger.logText('LOADING', `site ${location.hostname} has no CORS, reload without it`)
            return
        }
        curLoadStatus.value = ImgLoadStatus.Error
        Logger.logText('LOADING', 'loading image failed')
        // 有会话在等这次结果就交给它继续；没有则什么都不做（不会自己重启，避免再次死循环）
        settlePending(false)
        publishPageState()
    }

    /*
     * 同一张图的本地副本只取一次。
     *
     * 取副本有两个触发点：开启超分（watch）和图片 loaded()。
     * 打开超分时页面上已经显示出来的图，这两个事件可能前后脚都来；
     * 而下面 `info.localBlobSrc` 的判空发生在 await 之前，挡不住已经在飞的那一次。
     * 结果同一页被下载两遍、泄漏一个 blob URL，`imgReloadKey` 被加两次让 <img>
     * 重建两次——表现就是「开着超分加载时偶尔黑底」。
     * 这里按 src 记住进行中的请求：同址直接复用，换页/换源（src 变了）不拦。
     */
    let pendingLocalBlob: { src: string, promise: Promise<void> } | null = null

    function ensureLocalBlobSrc(): Promise<void> {
        const info = imgPageInfo.value
        if (!store.superResEnabled || !info || info.localBlobSrc || info.displaySrc) {
            return Promise.resolve()
        }
        const original = info.src
        if (!original || original.startsWith('blob:') || original.startsWith('data:')) {
            return Promise.resolve()
        }
        if (pendingLocalBlob && pendingLocalBlob.src === original) {
            return pendingLocalBlob.promise
        }
        const promise = fetchLocalBlob(original).then(() => {
            if (pendingLocalBlob && pendingLocalBlob.src === original) {
                pendingLocalBlob = null
            }
        })
        pendingLocalBlob = { src: original, promise }
        return promise
    }

    /**
     * 取一份原图的本地 blob 副本，供显示和超分共用。
     *
     * 跨域图片在 <img> 里能显示，但 JS 读不到像素（canvas 被污染），
     * 超分拿不到数据。这里把图取成 blob、让 <img> 用它显示：
     * blob 是同源的，createImageBitmap 就能读，超分不需要再联网。
     *
     * 只在开启超分时才做，关闭超分时加载行为和以前完全一样。
     */
    async function fetchLocalBlob(original: string): Promise<void> {
        try {
            const blobUrl = await fetchImageObjectUrl(original)
            // 期间可能换页/换源/关掉超分，过期结果直接丢弃
            if (imgPageInfo.value?.src !== original || !store.superResEnabled) {
                URL.revokeObjectURL(blobUrl)
                return
            }
            storeAction.setImgPageInfoLocalBlobSrc(index, blobUrl)
            /*
             * 强制重建 <img>。
             *
             * 只改 localBlobSrc 时元素上的 src 没有跟着变：实测「本地副本 9/31」明明有值，
             * 超分拿到的 <img> 却仍是跨域原图，texImage2D 报 Tainted canvases。
             * 换 key 让 Vue 重新创建元素，确保它加载的是 blob；
             * 重建后会自然触发一次 loaded，超分在那时进行。
             */
            imgReloadKey.value++
            Logger.logText('SUPERRES', `local blob ready: page ${index}`)
        } catch (error) {
            Logger.logText('SUPERRES', `local blob failed: page ${index} ${(error as Error)?.message || error}`)
        }
    }

    /*
     * 中途打开超分：已经显示出来的页还没有本地副本，补一份。
     *
     * 这些页的图已经用 no-cors 方式加载过，缓存里那份 fetch 读不到，
     * 只能真的再请求一次——代价是当前可见的几页各多下载一遍。
     * 只对挂载中的页生效（v-if 控制的那些），翻过去的页等重新进入视口时自然补上。
     */
    watch(
        () => store.superResEnabled,
        (enabled) => {
            if (enabled) {
                void ensureLocalBlobSrc()
            }
        },
    )

    function loaded(e?: Event) {
        if (e && isStaleEvent(e)) {
            return
        }
        const display = imgPageInfo.value.displaySrc || ''
        const thumb = store.thumbInfos[index]?.src || ''
        const isThumbPlaceholder = !!display && display === thumb
        // 缩略图占位不是真实图，不能拿它的低分辨率尺寸去覆盖真实宽高比
        if (!isThumbPlaceholder) {
            syncHeightOfWidthFromImage()
        }
        // 开启超分时顺手取一份本地副本；换成 blob 后 <img> 会再触发一次 loaded，
        // 那一次超分才真正读得到像素（第一次因为跨域会被跳过）
        void ensureLocalBlobSrc()
        const hasWaiter = pendingSettle !== null
        if (!settlePending(true)) {
            // 这张不是这一页的图（比例对不上），不能算加载成功，交回会话继续换源
            curLoadStatus.value = ImgLoadStatus.Error
            return
        }
        if (isThumbPlaceholder) {
            // 缩略图 load 事件（包括页面滚回来重挂 <img> 时）绝不能把状态写成 Loaded：
            // 否则会清掉后台重试，又回到“只显示缩略图且不再重试”的老问题。
            curLoadStatus.value = ImgLoadStatus.Degraded
            if (!hasWaiter && !isSessionRunning.value && autoRetryAt === 0) {
                scheduleAutoRetry(true)
            }
            publishPageState()
            return
        }
        if (hasWaiter) {
            // 会话会接着写成功状态并触发超分，这里别重复做一遍
            return
        }
        curLoadStatus.value = ImgLoadStatus.Loaded
        autoRetryQueue.value = []
        isAutoRetryExhausted.value = false
        failReason = ''
        resetAutoRetry()
        sessionFinishedAt = Date.now()
        afterImageLoaded()
        publishPageState()
    }

    function afterImageLoaded() {
        if (imgPageInfo.value.src) {
            void warmMagnifierSource(imgPageInfo.value.displaySrc || imgPageInfo.value.src)
        }
        void upgradeBySuperResolution()
        startSuperResRetryIfNeeded()
    }

    /**
     * 超分排队优先级：按阅读方向排，后面的页先算。
     * 当前页 0、后面第 k 页 k×10、前面第 1 页 100、窗口外不排队（见 renderQueue）。
     */
    function superResPriorityOf(pageIndex: number): number {
        return superResPriority(pageIndex, store.curViewIndex, store.superResLookahead)
    }

    /**
     * 同一页同一原图的超分升级在途去重。
     *
     * loaded()、可见性 watch、原地重试、PageView 可见性补触发可能前后脚调用
     * upgradeBySuperResolution；服务层虽有 pending 去重，这里再挡一层，
     * 省掉重复的守卫检查、getImgElement 与 prefetchNeighborPages 邻居预取扇出。
     * 换源（src 变化）或上一次结束后不拦。
     */
    let pendingSuperRes: { src: string, promise: Promise<void> } | null = null

    function upgradeBySuperResolution(): Promise<void> {
        const src = imgPageInfo.value?.src || ''
        if (pendingSuperRes && pendingSuperRes.src === src) {
            return pendingSuperRes.promise
        }
        const promise = runUpgradeBySuperResolution().finally(() => {
            if (pendingSuperRes && pendingSuperRes.src === src) {
                pendingSuperRes = null
            }
        })
        if (src) {
            pendingSuperRes = { src, promise }
        }
        return promise
    }

    /**
     * 超分：先把原图正常显示出来，再在后台算超分版本，算完替换 displaySrc。
     * 不阻塞首屏，也不改 `src`（原图地址要留给预取/换源/下载用）。
     */
    async function runUpgradeBySuperResolution() {
        if (!store.superResEnabled) {
            return
        }
        const originalSrc = imgPageInfo.value.src
        if (!originalSrc) {
            return
        }
        if (lastLoadMode.value === ImgSrcMode.Origin) {
            // 这页拿的是原图，已经花过一次 GP；超分要再用 GM 下一次（不走浏览器缓存），
            // 等于再扣一次，不值当
            return
        }
        if (imgPageInfo.value.displaySrc) {
            // displaySrc 生效后会再次触发 load，这里直接结束，避免自激
            return
        }
        // 不在阅读方向上的页不排队：用户已经翻过去了，真翻回来时会由页面可见性补一次
        if (!isInSuperResWindow(index, store.curViewIndex, store.superResLookahead)) {
            return
        }
        /*
         * 直接用这一页自己的 <img>，不再比对 URL。
         *
         * getImgElement() 返回的就是当前 PageView 的元素，而 imgPageInfo.src 也已经
         * 在这条 load 链路里对齐过——再拿 currentSrc 去比 originalSrc 只会引入噪音：
         * 一个是浏览器解析后的绝对地址，一个是页面解析器给的相对地址，还可能带
         * 查询参数/编码差异，实测几乎永远比不中，结果就是每页都重新下载一遍原图。
         *
         * 唯一要排除的是 blob:：那说明这张 img 显示的是插件产出的图（超分结果或兜底图），
         * 拿它再超分一次是错的。
         */
        const imgElement = getImgElement()
        let reusable: HTMLImageElement | null = null
        if (imgElement && imgElement.complete && imgElement.naturalWidth > 0) {
            const shown = imgElement.currentSrc || imgElement.src || ''
            if (shown && !shown.startsWith('blob:')) {
                reusable = imgElement
            }
        }
        const upgraded = await superResolutionService.resolve(
            originalSrc,
            superResPriorityOf(index),
            reusable,
            imgPageInfo.value?.localBlobSrc || null,
        )
        // 这段时间里可能已经换页/换源/关掉超分，过期结果直接丢
        if (imgPageInfo.value.src !== originalSrc || !store.superResEnabled) {
            return
        }
        if (upgraded && upgraded !== originalSrc) {
            storeAction.setImgPageInfoDisplaySrc(index, upgraded)
            publishPageState()
        }
        prefetchNeighborPages(originalSrc)
    }

    /**
     * 这一页此刻是否落在阅读方向的超分窗口里。
     *
     * 加载时窗口外的页会被 upgradeBySuperResolution 直接跳过（不浪费算力），
     * 但图片只加载一次，走完 afterImageLoaded 就不会再回来了。滚动把它带进窗口时
     * 必须在这里补一次，否则这页永远不超分——卷轴模式初始预加载的那几页，
     * 窗口外的部分就是这样被永久漏掉的。
     */
    const isInSuperResView = computed(() => isInSuperResWindow(index, store.curViewIndex, store.superResLookahead))
    /**
     * 停在原地时的超分重试。
     *
     * 只靠 isInSuperResView 变化触发是不够的：用户就停在这一页不动，
     * 一旦这次超分因为网络抖动失败（服务里会短期跳过该地址），
     * 就再也没有东西把它拉回来——表现就是「这一页等了很久还是原图」。
     * 所以只要这页在窗口内且还没超分，就定期再试一次。
     */
    function clearSuperResRetry(): void {
        superResRetryDueAt = 0
        syncSharedTick()
    }

    /**
     * 用图片的真实像素修正这一页的高宽比。
     *
     * 书页模式按「高度 = 宽度 × heightOfWidth」排布，并让 img 填满容器；
     * 比例只要比真实值小一点，图就会被横向拉伸（joyacg / wnacg / 禁漫都栽在这）。
     *
     * 各平台在 init 阶段往往拿不到尺寸（懒加载、签名图、scramble 图都还没有像素），
     * 与其在每个平台上各写一套探测，不如在这里统一兜底：**图片一加载出来**就用
     * naturalWidth/naturalHeight 覆盖。这样任何平台、以后新增的平台都自动生效。
     */
    function syncHeightOfWidthFromImage(): void {
        const img = getImgElement()
        if (!img || !img.naturalWidth || !img.naturalHeight) {
            return
        }
        const ratio = img.naturalHeight / img.naturalWidth
        const info = store.imgPageInfos[index]
        if (!info || !Number.isFinite(ratio) || ratio <= 0) {
            return
        }
        // 差异小于 0.1% 就不动，避免无意义的响应式更新
        if (Math.abs(info.heightOfWidth - ratio) / ratio < 0.001) {
            return
        }
        info.heightOfWidth = ratio
    }

    /** 这页在窗口内、已加载、但还没超分时，安排一次原地重试 */
    function startSuperResRetryIfNeeded(): void {
        clearSuperResRetry()
        if (!store.superResEnabled || !isInSuperResView.value) {
            return
        }
        if (curLoadStatus.value !== ImgLoadStatus.Loaded) {
            return
        }
        if (!imgPageInfo.value.src || imgPageInfo.value.displaySrc) {
            return
        }
        // 由模块级共享节拍器在 15s 到期时触发（见 onSharedTick）
        superResRetryDueAt = Date.now() + SUPER_RES_RETRY_INTERVAL_MS
        syncSharedTick()
    }

    watch(isInSuperResView, (inside) => {
        if (!inside || !store.superResEnabled) {
            clearSuperResRetry()
            return
        }
        if (curLoadStatus.value !== ImgLoadStatus.Loaded) {
            return
        }
        if (!imgPageInfo.value.src || imgPageInfo.value.displaySrc) {
            return
        }
        void upgradeBySuperResolution()
        startSuperResRetryIfNeeded()
    })

    /** 当前页算完后预取前后各一页（后一页优先），翻过去时直接命中缓存 */
    function prefetchNeighborPages(currentSrc: string) {
        for (const offset of [-1, 1]) {
            const neighbor = store.imgPageInfos[index + offset]
            if (!neighbor || !neighbor.src || neighbor.src === currentSrc || neighbor.displaySrc) {
                continue
            }
            if (!isInSuperResWindow(index + offset, store.curViewIndex, store.superResLookahead)) {
                continue
            }
            /*
             * 必须把邻居页的本地副本一起传下去。
             * 超分只读本地位图、不联网，没给 blob 的预取会直接撞 superres_local_only
             * 然后被静默放过——等于一次都没真正预取过。
             */
            superResolutionService.prefetch(
                neighbor.src,
                superResPriorityOf(index + offset),
                neighbor.localBlobSrc || null,
            )
        }
    }

    onUnmounted(() => {
        // 组件没了就别再等事件了，否则看门狗会一直空转
        sessionId++
        abortActiveBlobFetch()
        settlePending(false)
        isSessionRunning.value = false
        if (curLoadStatus.value === ImgLoadStatus.Loading) {
            curLoadStatus.value = ImgLoadStatus.Waiting
        }
        clearElapsedTimer()
        elapsedSec.value = 0
        clearAutoRetryTimer()
        /*
         * 15 秒一次的「离开焦点页后仍再试一次超分」重试也必须停。
         * 滚动模式下 PageView 会被反复回收重建，漏掉它每回收一页就留下一个
         * 仍在跑的共享节拍注册，继续往超分队列里塞已经不可见的页，白占 GPU。
         */
        clearSuperResRetry()
        // 显式从模块级共享节拍器注销，避免残留标志导致回调 / 定时器泄漏
        if (tickRegistered) {
            removeSharedTick(onSharedTick)
            tickRegistered = false
        }
        pendingSuperRes = null
        // 卸载时把快照里的 running 收掉，否则整本进度里的「正在加载」会一直是旧的页数
        publishPageState()
        for (const url of ownBlobUrls) {
            URL.revokeObjectURL(url)
        }
        ownBlobUrls.clear()
    })

    /**
     * Cloudflare 验证通过后会递增这个令牌：把当前正在看、且加载失败的那几页
     * 立刻重来一次。不刷新整页，因为图片本身就有重试机制，重载反而会再触发验证。
     */
    watch(() => store.retryAllToken, () => {
        if (!isActive()) {
            return
        }
        if (curLoadStatus.value === ImgLoadStatus.Error || curLoadStatus.value === ImgLoadStatus.Degraded) {
            void getNewImgSrc(ImgSrcMode.Default)
        }
    })

    return {
        corsMode,
        imgReloadKey,
        curLoadStatus,
        loadingInfo,
        isSessionRunning,
        loadImgSrc,
        getNewImgSrc,
        failLoad,
        loaded,
        resetAutoRetry,
        upgradeBySuperResolution,
    }
}
