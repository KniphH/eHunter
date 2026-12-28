import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import Logger from '../../utils/logger'

function clamp(val: number, min: number, max: number) {
    return Math.max(min, Math.min(max, val))
}

interface UseMagnifierOptions {
    pageViewRef: Ref<HTMLElement | null>
    imgRef: Ref<HTMLImageElement | null>
    magnifierCanvasRef: Ref<HTMLCanvasElement | null>
    imgSrc: ComputedRef<string>
    isDesktopPointer: ComputedRef<boolean>
    magnifierZoom: ComputedRef<number>
    magnifierAreaSize: ComputedRef<number>
    pendingRevealDelayMs: number
    lensGap: number
    onSyncEnabled?: (enabled: boolean) => void
}

export function useMagnifier(options: UseMagnifierOptions) {
    const {
        pageViewRef,
        imgRef,
        magnifierCanvasRef,
        imgSrc,
        isDesktopPointer,
        magnifierZoom,
        magnifierAreaSize,
        pendingRevealDelayMs,
        lensGap,
        onSyncEnabled,
    } = options

    const magnifierEnabled = ref(false)
    const pointerX = ref(0)
    const pointerY = ref(0)
    const hasPointerInView = ref(false)
    // lensSide 只在定位计算内部使用，不进模板 / 不对外暴露，用普通变量即可，
    // 避免每次 mousemove 都写一次响应式 ref。
    let lensSide: 'left' | 'right' = 'right'
    const lensX = ref(0)
    const lensY = ref(0)
    const lensWarmState = ref<'pending' | 'ready'>('pending')
    const magnifierReady = ref(false)
    const showPendingIndicator = ref(false)
    const pendingRevealTimerId = ref<number | null>(null)
    const magnifierWarmToken = ref(0)

    /**
     * 页面矩形的响应式快照：两个 style computed 直接读它，
     * 不在渲染期调用 getBoundingClientRect（那会强制同步布局）。
     * 每次定位 / 绘制只查一次 DOM，同一批同步调用内复用。
     */
    const pageRect = ref<DOMRect | null>(null)
    let rectBatchDepth = 0
    let rectBatch: DOMRect | null = null
    /** mousemove 合并到 rAF：一帧内多次事件只做一次定位 + 绘制 */
    let pointerFrameId: number | null = null
    let pendingPointer: { x: number, y: number } | null = null

    const focusBoxSize = computed(() => magnifierAreaSize.value)
    const lensSize = computed(() => magnifierAreaSize.value * magnifierZoom.value)

    const showFocusIndicator = computed(() => {
        return isDesktopPointer.value && magnifierEnabled.value && hasPointerInView.value && lensWarmState.value === 'ready'
    })

    const showMagnifierLens = computed(() => {
        return isDesktopPointer.value && magnifierEnabled.value && hasPointerInView.value
    })

    const showMagnifierPending = computed(() => {
        return showMagnifierLens.value && lensWarmState.value === 'pending' && showPendingIndicator.value
    })

    /**
     * 供 style computed 使用：只读响应式快照，不在渲染期触发同步布局。
     * 快照由 refreshPageRect() 在每帧定位 / 外部缩放时刷新。
     */
    function getPageRect() {
        return pageRect.value
    }

    /**
     * 查一次页面矩形并同步到 pageRect；同一批同步调用（定位 → 绘制）内复用，
     * 避免一帧内重复 getBoundingClientRect。矩形没变就不写 ref，
     * 避免 style computed 无意义重算。
     */
    function refreshPageRect(): DOMRect | null {
        if (rectBatchDepth > 0 && rectBatch) {
            return rectBatch
        }
        const rect = pageViewRef.value?.getBoundingClientRect() || null
        rectBatch = rect
        const prev = pageRect.value
        if (rect && prev && rect.left === prev.left && rect.top === prev.top
            && rect.width === prev.width && rect.height === prev.height) {
            // 位置 / 尺寸都没变，保留旧引用，不触发 computed
        } else {
            pageRect.value = rect
        }
        return rect
    }

    function beginRectBatch() {
        if (rectBatchDepth === 0) {
            rectBatch = null
        }
        rectBatchDepth++
    }

    function endRectBatch() {
        rectBatchDepth = Math.max(0, rectBatchDepth - 1)
        if (rectBatchDepth === 0) {
            rectBatch = null
        }
    }

    const focusIndicatorStyle = computed(() => {
        const rect = getPageRect()
        if (!rect) {
            return {}
        }
        const half = focusBoxSize.value / 2
        const x = clamp(pointerX.value - rect.left - half, 0, rect.width - focusBoxSize.value)
        const y = clamp(pointerY.value - rect.top - half, 0, rect.height - focusBoxSize.value)
        return {
            width: `${focusBoxSize.value}px`,
            height: `${focusBoxSize.value}px`,
            transform: `translate(${x}px, ${y}px)`,
        }
    })

    const magnifierLensStyle = computed(() => {
        const rect = getPageRect()
        if (!rect) {
            return {}
        }
        return {
            width: `${lensSize.value}px`,
            height: `${lensSize.value}px`,
            transform: `translate(${lensX.value}px, ${lensY.value}px)`,
        }
    })

    function clearPendingRevealTimer() {
        if (pendingRevealTimerId.value !== null) {
            window.clearTimeout(pendingRevealTimerId.value)
            pendingRevealTimerId.value = null
        }
    }

    function waitForImageLoad(imgEl: HTMLImageElement) {
        if (imgEl.complete && imgEl.naturalWidth > 0) {
            return Promise.resolve()
        }
        return new Promise<void>((resolve, reject) => {
            const onLoad = () => {
                cleanup()
                resolve()
            }
            const onError = () => {
                cleanup()
                reject(new Error('IMG_LOAD_FAILED'))
            }
            const cleanup = () => {
                imgEl.removeEventListener('load', onLoad)
                imgEl.removeEventListener('error', onError)
            }
            imgEl.addEventListener('load', onLoad, { once: true })
            imgEl.addEventListener('error', onError, { once: true })
        })
    }

    async function warmMagnifierSource(expectedSrc: string) {
        const warmToken = ++magnifierWarmToken.value
        magnifierReady.value = false
        lensWarmState.value = 'pending'
        await nextTick()
        const imgEl = imgRef.value
        if (!imgEl || imgSrc.value !== expectedSrc) {
            return
        }
        try {
            await waitForImageLoad(imgEl)
            if (typeof imgEl.decode === 'function') {
                try {
                    await imgEl.decode()
                } catch (decodeError) {
                    Logger.logText('MAGNIFIER', `image decode failed: ${String(decodeError)}`)
                }
            }
            if (warmToken !== magnifierWarmToken.value || imgSrc.value !== expectedSrc) {
                return
            }
            magnifierReady.value = true
            lensWarmState.value = 'ready'
            if (showMagnifierLens.value) {
                renderMagnifierCanvas()
            }
        } catch (warmError) {
            Logger.logText('MAGNIFIER', `warm magnifier source failed: ${String(warmError)}`)
            if (warmToken !== magnifierWarmToken.value) {
                return
            }
            magnifierReady.value = false
            lensWarmState.value = 'pending'
        }
    }

    function renderMagnifierCanvas() {
        const canvas = magnifierCanvasRef.value
        const imgEl = imgRef.value
        const rect = refreshPageRect()
        if (!canvas || !imgEl || !rect || !magnifierReady.value) {
            return
        }
        const zoom = magnifierZoom.value
        const areaSize = magnifierAreaSize.value
        const outputSize = areaSize * zoom
        const dpr = window.devicePixelRatio || 1
        const targetWidth = Math.max(1, Math.round(outputSize * dpr))
        const targetHeight = Math.max(1, Math.round(outputSize * dpr))
        if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
            canvas.width = targetWidth
            canvas.height = targetHeight
        }

        const ctx = canvas.getContext('2d')
        if (!ctx) {
            return
        }

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, outputSize, outputSize)
        ctx.imageSmoothingEnabled = true

        const localX = clamp(pointerX.value - rect.left, 0, rect.width)
        const localY = clamp(pointerY.value - rect.top, 0, rect.height)
        const sourceWidthCss = Math.min(areaSize, rect.width)
        const sourceHeightCss = Math.min(areaSize, rect.height)
        const sourceLeftCss = clamp(localX - sourceWidthCss / 2, 0, Math.max(0, rect.width - sourceWidthCss))
        const sourceTopCss = clamp(localY - sourceHeightCss / 2, 0, Math.max(0, rect.height - sourceHeightCss))

        const scaleX = imgEl.naturalWidth / Math.max(1, rect.width)
        const scaleY = imgEl.naturalHeight / Math.max(1, rect.height)
        const sourceX = sourceLeftCss * scaleX
        const sourceY = sourceTopCss * scaleY
        const sourceWidth = sourceWidthCss * scaleX
        const sourceHeight = sourceHeightCss * scaleY

        ctx.drawImage(imgEl, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, outputSize, outputSize)
    }

    function updateLensPosition() {
        // 定位 + 绘制共用同一次 rect 查询（renderMagnifierCanvas 嵌套在本批内）
        beginRectBatch()
        try {
            const rect = refreshPageRect()
            if (!rect) {
                return
            }
            const viewportPadding = 8
            const localPointerX = clamp(pointerX.value - rect.left, 0, rect.width)
            const localPointerY = clamp(pointerY.value - rect.top, 0, rect.height)
            const focusHalf = focusBoxSize.value / 2
            const rightCandidate = localPointerX + focusHalf + lensGap
            const leftCandidate = localPointerX - focusHalf - lensGap - lensSize.value
            const rightOverflowViewport = rect.left + rightCandidate + lensSize.value > window.innerWidth - viewportPadding
            const leftOverflowViewport = rect.left + leftCandidate < viewportPadding

            if (rightOverflowViewport && !leftOverflowViewport) {
                lensSide = 'left'
            } else {
                lensSide = 'right'
            }

            const candidateX = lensSide === 'right' ? rightCandidate : leftCandidate
            // 与 Y 轴一致：镜头比可用空间宽、或左右两侧都放不下时（高 zoom + 大 area，
            // 例如 lensSize=750 且指针居中），把 X 也钳回视口内；否则默认选右侧会让
            // 镜头整体跑出屏幕右缘。镜头宽于视口时退化为贴左显示，至少保证可见。
            const minLensX = viewportPadding - rect.left
            const maxLensX = window.innerWidth - viewportPadding - rect.left - lensSize.value
            const nextLensX = clamp(candidateX, Math.min(minLensX, maxLensX), Math.max(minLensX, maxLensX))
            if (lensX.value !== nextLensX) {
                lensX.value = nextLensX
            }
            const topCandidate = localPointerY - lensSize.value / 2
            const minLensY = viewportPadding - rect.top
            const maxLensY = window.innerHeight - viewportPadding - rect.top - lensSize.value
            const nextLensY = clamp(topCandidate, Math.min(minLensY, maxLensY), Math.max(minLensY, maxLensY))
            if (lensY.value !== nextLensY) {
                lensY.value = nextLensY
            }
            if (lensWarmState.value === 'ready') {
                renderMagnifierCanvas()
            }
        } finally {
            endRectBatch()
        }
    }

    function hideMagnifierPointerArtifacts() {
        hasPointerInView.value = false
    }

    /** 帧回调：用本帧最后一个坐标做一次定位 + 绘制，合并高刷屏 / 合成事件 */
    function flushPointerFrame() {
        pointerFrameId = null
        const point = pendingPointer
        pendingPointer = null
        if (!point || !isDesktopPointer.value || !magnifierEnabled.value) {
            return
        }
        if (pointerX.value !== point.x) {
            pointerX.value = point.x
        }
        if (pointerY.value !== point.y) {
            pointerY.value = point.y
        }
        if (!hasPointerInView.value) {
            hasPointerInView.value = true
        }
        updateLensPosition()
    }

    function onMouseMove(e: MouseEvent) {
        if (!isDesktopPointer.value || !magnifierEnabled.value) {
            return
        }
        pendingPointer = { x: e.clientX, y: e.clientY }
        if (pointerFrameId === null) {
            pointerFrameId = requestAnimationFrame(flushPointerFrame)
        }
    }

    function onMouseLeave() {
        // 离开时取消尚未执行的帧，避免旧坐标把放大镜又显示出来
        if (pointerFrameId !== null) {
            cancelAnimationFrame(pointerFrameId)
            pointerFrameId = null
        }
        pendingPointer = null
        hideMagnifierPointerArtifacts()
    }

    function applyEnabled(enabled: boolean) {
        magnifierEnabled.value = enabled
        onSyncEnabled?.(enabled)
        if (enabled && imgSrc.value && lensWarmState.value !== 'ready') {
            void warmMagnifierSource(imgSrc.value)
        }
        if (!enabled) {
            // 关闭时取消尚未执行的定位帧，避免旧坐标把放大镜又画出来
            if (pointerFrameId !== null) {
                cancelAnimationFrame(pointerFrameId)
                pointerFrameId = null
            }
            pendingPointer = null
            hideMagnifierPointerArtifacts()
        }
        // 开启时不主动量矩形：放大镜要等指针进入（hasPointerInView）才显示，
        // 而首个 pointer 帧的 updateLensPosition 会先 refreshPageRect 再写样式，
        // 避免给每个 PageView 的挂载 / 会话恢复额外增加一次 getBoundingClientRect。
    }

    function onMagnifierToggleSync(e: CustomEvent<{ enabled?: boolean }>) {
        applyEnabled(!!e.detail?.enabled)
    }

    function broadcastEnabled(enabled: boolean) {
        document.dispatchEvent(new CustomEvent('ehunter:magnifier-toggle', {
            detail: { enabled },
        }))
    }

    function toggleMagnifier() {
        const nextEnabled = !magnifierEnabled.value
        broadcastEnabled(nextEnabled)
        applyEnabled(nextEnabled)
    }

    function setEnabledFromSession(enabled: boolean) {
        applyEnabled(enabled)
    }

    watch([showMagnifierLens, lensWarmState], ([showLens, warmState]) => {
        clearPendingRevealTimer()
        showPendingIndicator.value = false
        if (showLens && warmState === 'pending') {
            pendingRevealTimerId.value = window.setTimeout(() => {
                if (showMagnifierLens.value && lensWarmState.value === 'pending') {
                    showPendingIndicator.value = true
                }
            }, pendingRevealDelayMs)
        }
    })

    watch([magnifierZoom, magnifierAreaSize, showMagnifierLens], () => {
        if (showMagnifierLens.value && lensWarmState.value === 'ready') {
            renderMagnifierCanvas()
        }
    })

    watch(imgSrc, (newSrc, oldSrc) => {
        if (newSrc === oldSrc) {
            return
        }
        magnifierReady.value = false
        lensWarmState.value = 'pending'
        if (!newSrc) {
            return
        }
        void warmMagnifierSource(newSrc)
    })

    onMounted(() => {
        document.addEventListener('ehunter:magnifier-toggle', onMagnifierToggleSync as EventListener)
    })

    onBeforeUnmount(() => {
        clearPendingRevealTimer()
        if (pointerFrameId !== null) {
            cancelAnimationFrame(pointerFrameId)
            pointerFrameId = null
        }
        pendingPointer = null
        document.removeEventListener('ehunter:magnifier-toggle', onMagnifierToggleSync as EventListener)
    })

    return {
        magnifierEnabled,
        lensWarmState,
        showFocusIndicator,
        showMagnifierLens,
        showMagnifierPending,
        focusIndicatorStyle,
        magnifierLensStyle,
        warmMagnifierSource,
        updateLensPosition,
        hideMagnifierPointerArtifacts,
        onMouseMove,
        onMouseLeave,
        toggleMagnifier,
        setEnabledFromSession,
    }
}
