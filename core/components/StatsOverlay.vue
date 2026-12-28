<template>
<div
    v-if="stats.visible"
    ref="panelRef"
    class="ehunter-stats"
    role="dialog"
    aria-modal="false"
    :aria-label="i18n.statsTitle"
    :style="panelStyle"
    tabindex="-1"
    @contextmenu.prevent>
    <header class="ehunter-stats-bar" @pointerdown="onDragStart">
        <span class="ehunter-stats-title">{{ i18n.statsTitle }}</span>
        <span class="ehunter-stats-actions">
            <button type="button" @click.stop="copyReport">{{ i18n.statsCopy }}</button>
            <button type="button" @click.stop="resetStats">{{ i18n.statsReset }}</button>
            <button type="button" class="close" :title="i18n.statsClose" :aria-label="i18n.close" @click.stop="closeStats">×</button>
        </span>
    </header>

    <div class="ehunter-stats-body">
        <section class="ehunter-stats-section">
            <h6 class="ehunter-stats-head">{{ i18n.statsSectionPage }}</h6>
            <div class="ehunter-stats-row" v-for="row in pageRows" :key="row.key">
                <span class="ehunter-stats-k">{{ row.key }}</span>
                <span class="ehunter-stats-v" :class="{ warn: row.warn }">{{ row.value }}</span>
            </div>
        </section>

        <section class="ehunter-stats-section">
            <h6 class="ehunter-stats-head">{{ i18n.statsSectionAlbum }}</h6>
            <div
                class="ehunter-stats-progress"
                role="progressbar"
                :aria-label="i18n.statsSectionAlbum"
                aria-valuemin="0"
                aria-valuemax="100"
                :aria-valuenow="progressValue">
                <span class="ehunter-stats-progress-fill" :style="{ width: progressPercent }"></span>
            </div>
            <div class="ehunter-stats-row" v-for="row in albumRows" :key="row.key">
                <span class="ehunter-stats-k">{{ row.key }}</span>
                <span class="ehunter-stats-v" :class="{ warn: row.warn }">{{ row.value }}</span>
            </div>
        </section>

        <section class="ehunter-stats-section">
            <h6 class="ehunter-stats-head">{{ i18n.statsSectionNet }}</h6>
            <div class="ehunter-stats-row" v-for="row in netRows" :key="row.key">
                <span class="ehunter-stats-k">{{ row.key }}</span>
                <span class="ehunter-stats-v" :class="{ warn: row.warn }">{{ row.value }}</span>
            </div>
            <div class="ehunter-stats-spark" v-if="netSamples.length">
                <span
                    v-for="item in netSamples"
                    :key="item.id"
                    class="ehunter-stats-bar-cell"
                    :class="{ bad: !item.ok }"
                    :style="{ height: item.bar }"
                    :title="item.tip"></span>
            </div>
            <div class="ehunter-stats-list" v-if="netLines.length">
                <div class="ehunter-stats-line" v-for="item in netLines" :key="item.id">
                    <span class="ehunter-stats-tag" :class="[`is-${item.channel}`, { bad: !item.ok }]">{{ channelLabel(item.channel) }}</span>
                    <span class="ehunter-stats-host">{{ item.host }}</span>
                    <span class="ehunter-stats-ms">{{ item.msText }}</span>
                    <span class="ehunter-stats-speed">{{ item.speedText }}</span>
                </div>
            </div>
        </section>

        <section class="ehunter-stats-section">
            <h6 class="ehunter-stats-head">{{ i18n.statsSectionSuperRes }}</h6>
            <div class="ehunter-stats-row" v-for="row in superRows" :key="row.key">
                <span class="ehunter-stats-k">{{ row.key }}</span>
                <span class="ehunter-stats-v" :class="{ warn: row.warn }">{{ row.value }}</span>
            </div>
            <!-- 实时超分分布：只列「已算好」和「正在算」的页序号 -->
            <div v-if="superResMap.length" class="ehunter-stats-map">
                <span
                    v-for="item in superResMap"
                    :key="item.index"
                    class="ehunter-stats-cell"
                    :class="item.state"
                    :title="i18n.statsPageTitle.replace('{n}', String(item.index + 1))">{{ item.index + 1 }}</span>
            </div>
        </section>

        <section class="ehunter-stats-section">
            <h6 class="ehunter-stats-head">{{ i18n.statsSectionEnv }}</h6>
            <div class="ehunter-stats-row" v-for="row in envRows" :key="row.key">
                <span class="ehunter-stats-k">{{ row.key }}</span>
                <span class="ehunter-stats-v">{{ row.value }}</span>
            </div>
        </section>
    </div>

    <footer class="ehunter-stats-foot">
        <span>{{ i18n.statsHint }}</span>
        <span class="ehunter-stats-uptime">{{ uptimeText }}</span>
    </footer>
</div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { store } from '../store/app'
import { i18n } from '../store/i18n'
import { getOutputEncode, superResolutionService } from '../service/SuperResolutionService'
import {
    closeStats,
    formatBytes,
    formatDuration,
    formatMs,
    formatSpeed,
    resetStats,
    startProbe,
    stats,
    summarizeAlbum,
} from '../service/StatsService'

/** 单页从解码到编码超过这个时长，就在「超分」分区里标一条警告（手机上 3s 已经明显卡顿） */
const SUPER_RES_SLOW_MS = 3000

const panelRef = ref<HTMLElement | null>(null)
const pos = ref({ x: 16, y: 16 })
const dragging = ref(false)
let dragOrigin = { x: 0, y: 0, px: 0, py: 0 }

const panelStyle = computed(() => ({
    left: `${pos.value.x}px`,
    top: `${pos.value.y}px`,
}))

const STAT_STATUS_KEY: Record<number, string> = {
    0: 'statsStatusWaiting',
    1: 'statsStatusLoading',
    2: 'statsStatusError',
    3: 'statsStatusLoaded',
    4: 'statsStatusDegraded',
}

const KIND_KEY: Record<string, string> = {
    none: 'statsKindNone',
    url: 'statsKindUrl',
    thumb: 'statsKindThumb',
    blob: 'statsKindBlob',
    superres: 'statsKindSuperres',
}

const MODE_KEY: Record<number, string> = {
    0: 'statsModeDefault',
    1: 'statsModeFast',
    2: 'statsModeOrigin',
    3: 'statsModeChangeSource',
}

/** shader 链只在打开时读一次：它要在对话框里才能改，而对话框是模态的 */
const shaderSummary = ref({ files: [] as Array<{ name: string, passes: number }>, total: 0 })

function refreshShaderSummary() {
    try {
        shaderSummary.value = superResolutionService.describeShaders()
    } catch (e) {
        shaderSummary.value = { files: [], total: 0 }
    }
}

function t(key: string): string {
    const dict = i18n.value as any
    return typeof dict[key] === 'string' ? dict[key] : key
}

/** 体积变化。两边都有数才算，否则宁可显示 — 也不编一个百分比 */
function sizeDelta(original: number, upgraded: number): string {
    if (!original || !upgraded) {
        return ''
    }
    const delta = (upgraded / original - 1) * 100
    const sign = delta >= 0 ? '+' : ''
    return ` (${sign}${delta.toFixed(0)}%)`
}

const currentPage = computed(() => stats.pages[store.curViewIndex] || null)

const pageRows = computed(() => {
    // 不用 tick 驱动：currentPage 来自 reactive 的 stats.pages，加载中的页每秒
    // 会被 publishPageState 替换一次快照，引用变了自然重算。
    const page = currentPage.value
    if (!page) {
        return [{ key: t('statsStatus'), value: t('statsNoData') }]
    }
    const rows: Array<{ key: string, value: string, warn?: boolean }> = []
    const modeText = store.readingMode === 1 ? t('bookMode') : t('scrollMode')
    rows.push({
        key: t('statsPageIndex'),
        value: `${page.index + 1} / ${store.pageCount} · ${modeText}`,
    })
    const flags: string[] = []
    if (page.running) {
        flags.push(t('statsRunning'))
    }
    if (page.paused) {
        flags.push(t('statsPaused'))
    }
    rows.push({
        key: t('statsStatus'),
        value: `${t(STAT_STATUS_KEY[page.status] || 'statsStatusWaiting')}${flags.length ? ` · ${flags.join(' · ')}` : ''}`,
        warn: page.status === 2 || page.status === 4,
    })
    rows.push({
        key: t('statsSession'),
        value: `${formatMs(page.loadMs)} · ${t('statsAttempts')} ${page.attempts}`,
    })
    rows.push({ key: t('statsFetchMs'), value: page.fetchMs ? formatMs(page.fetchMs) : '—' })

    const originalSize = page.originalWidth && page.originalHeight
        ? `${page.originalWidth}×${page.originalHeight}`
        : '—'
    rows.push({ key: t('statsOriginalSize'), value: originalSize })
    if (page.superWidth && page.superHeight) {
        const ratio = page.originalWidth ? (page.superWidth / page.originalWidth) : 0
        rows.push({
            key: t('statsSuperSize'),
            value: `${page.superWidth}×${page.superHeight}${ratio ? ` (${ratio.toFixed(2)}x)` : ''}`,
        })
    }
    rows.push({ key: t('statsOriginalBytes'), value: page.originalBytes ? formatBytes(page.originalBytes) : '—' })
    if (page.superBytes) {
        rows.push({
            key: t('statsSuperBytes'),
            value: `${formatBytes(page.superBytes)}${sizeDelta(page.originalBytes, page.superBytes)}`,
        })
    }
    rows.push({ key: t('statsDisplayKind'), value: t(KIND_KEY[page.displayKind] || 'statsKindNone') })
    rows.push({ key: t('statsSrcHost'), value: page.srcHost || '—' })
    rows.push({ key: t('statsMode'), value: t(MODE_KEY[page.mode] || 'statsModeDefault') })
    if (page.error) {
        rows.push({ key: t('statsLastError'), value: page.error, warn: true })
    }
    return rows
})

const albumTotals = computed(() => {
    // summarizeAlbum 内部读 stats.pages 的每个值，本身就能追踪到变化
    return summarizeAlbum(store.pageCount)
})

const progressPercent = computed(() => {
    const totals = albumTotals.value
    if (!totals.total) {
        return '0%'
    }
    return `${Math.min(100, Math.round((totals.loaded / totals.total) * 100))}%`
})

const progressValue = computed(() => {
    const totals = albumTotals.value
    if (!totals.total) {
        return 0
    }
    return Math.min(100, Math.round((totals.loaded / totals.total) * 100))
})

const albumRows = computed(() => {
    const totals = albumTotals.value
    const percent = totals.total ? Math.round((totals.loaded / totals.total) * 100) : 0
    const rows: Array<{ key: string, value: string, warn?: boolean }> = [
        { key: t('statsLoadedPages'), value: `${totals.loaded} / ${totals.total} (${percent}%)` },
        { key: t('statsLoadingPages'), value: `${totals.loading}` },
        { key: t('statsFailedPages'), value: `${totals.failed}`, warn: totals.failed > 0 },
        { key: t('statsPendingPages'), value: `${totals.untouched}` },
    ]
    if (totals.degraded > 0) {
        rows.push({
            key: t('statsDegradedPages'),
            value: `${totals.degraded}`,
            warn: true,
        })
    }
    if (totals.loaded) {
        rows.push({ key: t('statsAvgLoadMs'), value: totals.avgLoadMs ? formatMs(totals.avgLoadMs) : '—' })
    }
    if (totals.originalBytes) {
        rows.push({ key: t('statsOriginalTotal'), value: formatBytes(totals.originalBytes) })
    }
    if (totals.superPages) {
        rows.push({
            key: t('statsSuperTotal'),
            value: `${formatBytes(totals.superBytes)} · ${totals.superPages} ${t('statsPagesUnit')}`,
        })
    }
    return rows
})

const netRows = computed(() => {
    // reqCount / bytesTotal / failCount 都是 reactive 字段，写入即触发
    let sumBytes = 0
    let sumMs = 0
    for (const item of stats.net) {
        if (item.ok && item.bytes) {
            sumBytes += item.bytes
            sumMs += item.ms
        }
    }
    return [
        { key: t('statsTotal'), value: `${stats.reqCount} ${t('statsTimes')} · ${formatBytes(stats.bytesTotal)}` },
        { key: t('statsFailCount'), value: `${stats.failCount} ${t('statsTimes')}`, warn: stats.failCount > 0 },
        { key: t('statsAvgSpeed'), value: sumBytes ? formatSpeed(sumBytes, sumMs) : '—' },
    ]
})

/** 最近 5 条明细，新的在右；柱状图仍然画 12 条，用来看整体节奏 */
const netSamples = computed(() => {
    // stats.net 是 reactive 数组，push/shift 自带触发
    const recent = stats.net.slice(-12)
    let fastest = 1
    for (const item of recent) {
        if (item.ok && item.bytes && item.ms) {
            fastest = Math.max(fastest, item.bytes / item.ms)
        }
    }
    return recent.map((item) => {
        const speed = item.ok && item.bytes && item.ms ? item.bytes / item.ms : 0
        const bar = `${Math.max(6, Math.round((speed / fastest) * 100))}%`
        return {
            id: item.id,
            channel: item.channel,
            host: item.host,
            ok: item.ok,
            msText: formatMs(item.ms),
            speedText: item.ok ? formatSpeed(item.bytes, item.ms) : (item.note || '—'),
            bar,
            tip: `${item.channel} ${item.host} ${formatMs(item.ms)} ${formatBytes(item.bytes)}${item.note ? ` ${item.note}` : ''}`,
        }
    })
})

/** 明细只留最后 5 条：柱状图已经表达了节奏，再列 12 行只会把面板撑长 */
const netLines = computed(() => netSamples.value.slice(-5))

/**
 * 实时超分分布：页序号 + 状态。
 *
 * 依赖 stats.tick 刷新——超分服务内部是普通字段，不会触发响应式更新。
 * 只收「缓存里已有」和「正在渲染」两种；排队中的不算，否则一开开关就是一整片。
 */
const superResMap = computed(() => {
    void stats.tick
    const { cached, rendering } = superResolutionService.getLiveState()
    const cachedSet = new Set(cached)
    const renderingSet = new Set(rendering)
    const items: Array<{ index: number, state: 'done' | 'running' | 'loaded' }> = []
    store.imgPageInfos.forEach((info, index) => {
        const src = info.src
        if (!src) {
            return
        }
        /*
         * 这张图不是只统计超分，而是整本的进度：
         *   黄色 = 正在超分
         *   绿色 = 已超分（在缓存里）
         *   灰色 = 已加载出图片，但还没超分
         * 没加载出来的不显示。
         */
        if (renderingSet.has(src)) {
            items.push({ index, state: 'running' })
        } else if (cachedSet.has(src)) {
            items.push({ index, state: 'done' })
        } else if (stats.pages[index]?.status === 3) {
            // 3 = ImgLoadStatus.Loaded（StatsService 的约定），即「这张图已经加载出来了」
            items.push({ index, state: 'loaded' })
        }
    })
    return items.sort((a, b) => a.index - b.index)
})

const superRows = computed(() => {
    // 必须依赖 tick：getStats() 读的是超分服务内部的普通字段（非 reactive），
    // 缓存命中/排队数变化只有靠 tick 才能刷出来。
    void stats.tick
    const rows: Array<{ key: string, value: string, warn?: boolean }> = []
    rows.push({
        key: t('statsEnabled'),
        value: store.superResEnabled ? t('statsEnabled') : t('statsDisabled'),
    })
    const files = shaderSummary.value.files
    rows.push({
        key: t('statsShaderCount'),
        value: `${files.length} · ${shaderSummary.value.total} ${t('statsPassUnit')}`,
        warn: files.length === 0 && store.superResEnabled,
    })
    // 编码直接影响"超分体积"那行和整本缓存占用，摆在超分分区里最容易被找到
    const encode = getOutputEncode()
    rows.push({
        key: t('statsOutEncode'),
        value: encode === 'png' ? 'PNG' : `${encode === 'webp' ? 'WebP' : 'JPEG'} 0.9`,
    })
    if (files.length) {
        rows.push({
            key: t('statsChain'),
            value: files
                .map((file, index) => `${index + 1}. ${file.name.replace(/\.(glsl|hook|txt)$/i, '')}(${file.passes})`)
                .join(' → '),
        })
    }
    const counters = superResolutionService.getStats()
    const attempts = counters.hits + counters.misses
    rows.push({
        key: t('statsCache'),
        value: `${counters.cacheSize} · ${t('statsHit')} ${counters.hits} / ${t('statsMiss')} ${counters.misses}`
            + (attempts ? ` (${Math.round((counters.hits / attempts) * 100)}%)` : '')
            + (counters.queued ? ` · ${t('statsQueued')} ${counters.queued}` : ''),
    })
    if (store.lastEvictedPage > 0) {
        rows.push({ key: i18n.value.statsLastEvicted, value: i18n.value.statsLastEvictedPage.replace('{n}', String(store.lastEvictedPage)) })
    }
    const withBlob = store.imgPageInfos.filter(info => info.localBlobSrc).length
    if (store.superResEnabled) {
        rows.push({
            key: i18n.value.statsLocalCopy,
            value: `${withBlob} / ${store.imgPageInfos.length}`,
        })
    }
    if (superResolutionService.lastFailure) {
        // 直接摊在浮层上：用户不该为了看一个错误去开控制台
        rows.push({
            key: i18n.value.statsLastFailed,
            value: superResolutionService.lastFailure.slice(0, 90),
        })
    }
    const last = stats.renders[stats.renders.length - 1]
    if (last) {
        rows.push({
            key: t('statsLastRender'),
            value: `${last.sourceWidth}×${last.sourceHeight} → ${last.width}×${last.height} · ${last.passes} ${t('statsPassUnit')}`
                + (last.skippedPasses ? ` · ${t('statsSkippedPasses')} ${last.skippedPasses}` : ''),
        })
        rows.push({
            key: t('statsLastRenderSize'),
            value: `${formatBytes(last.sourceBytes)} → ${formatBytes(last.bytes)}${sizeDelta(last.sourceBytes, last.bytes)}`,
        })
        rows.push({
            key: t('statsBreakdown'),
            value: `${t('statsFetchMs')} ${formatMs(last.fetchMs)} · ${t('statsDecode')} ${formatMs(last.decodeMs)}`
                + ` · ${t('statsGpu')} ${formatMs(last.gpuMs)} · ${t('statsEncode')} ${formatMs(last.encodeMs)}`
                + ` · ${t('statsTotalMs')} ${formatMs(last.totalMs)}`,
        })
        // 「解码 → 渲染 → 编码」这一段超过阈值：多半是手机在跑大图，提示一下别以为是卡死。
        // 不用 totalMs：那还包含取图（网络），网络慢不该被算成超分慢。
        const processMs = last.decodeMs + last.gpuMs + last.encodeMs
        if (processMs >= SUPER_RES_SLOW_MS) {
            rows.push({
                key: t('statsSuperResSlow'),
                value: formatMs(processMs),
                warn: true,
            })
        }
    }
    return rows
})

const envRows = computed(() => {
    // heapUsed / fps / nodes 由探针每 500ms 写入 reactive stats
    const heap = stats.heapLimit
        ? `${formatBytes(stats.heapUsed)} / ${formatBytes(stats.heapLimit)}`
        : formatBytes(stats.heapUsed)
    // 合并成四行：环境这块信息密度低，逐行摊开会把整块撑到滚动区外
    return [
        {
            key: t('statsVersion'),
            value: `v${eHunterVersion()}${eHunterBuildStamp()} · ${platformName()}`,
        },
        { key: t('statsViewport'), value: `${window.innerWidth}×${window.innerHeight} · DPR ${window.devicePixelRatio}` },
        { key: t('statsFps'), value: stats.fps ? `${stats.fps}` : '—' },
        { key: t('statsHeap'), value: `${heap} · ${stats.nodes} ${t('statsNodeUnit')}` },
    ]
})

const uptimeText = computed(() => {
    // 必须依赖 tick：这里唯一的数据源是 Date.now()，没有别的变化能驱动它
    void stats.tick
    if (!stats.openedAt) {
        return ''
    }
    return formatDuration(Date.now() - stats.openedAt)
})

function eHunterBuildStamp(): string {
    return typeof __BUILD_STAMP__ === 'string' && __BUILD_STAMP__ ? ` (${__BUILD_STAMP__})` : ''
}

function eHunterVersion(): string {
    const direct = typeof __EHUNTER_VERSION__ === 'string' ? __EHUNTER_VERSION__ : ''
    if (direct) {
        return direct
    }
    const raw = (globalThis as any).__EHUNTER_VERSION__
    return typeof raw === 'string' && raw ? raw : 'unknown'
}

function platformName(): string {
    const host = location.hostname
    if (/pixiv/.test(host)) {
        return 'pixiv'
    }
    if (/nhentai/.test(host)) {
        return 'nhentai'
    }
    if (/exhentai|e-hentai/.test(host)) {
        return 'e-hentai'
    }
    return host || '—'
}

function channelLabel(channel: string): string {
    if (channel === 'superres') {
        return 'SR'
    }
    if (channel === 'blob') {
        return 'GM'
    }
    return 'IMG'
}

// ---------------------------------------------------------------- 交互

function onDragStart(e: PointerEvent) {
    if ((e.target as HTMLElement).closest('button')) {
        return
    }
    dragging.value = true
    dragOrigin = { x: pos.value.x, y: pos.value.y, px: e.clientX, py: e.clientY }
    window.addEventListener('pointermove', onDragMove)
    window.addEventListener('pointerup', onDragEnd, { once: true })
}

function onDragMove(e: PointerEvent) {
    if (!dragging.value) {
        return
    }
    const panel = panelRef.value
    const width = panel ? panel.offsetWidth : 480
    const height = panel ? panel.offsetHeight : 260
    pos.value = {
        x: Math.max(0, Math.min(window.innerWidth - Math.min(width, window.innerWidth), dragOrigin.x + e.clientX - dragOrigin.px)),
        y: Math.max(0, Math.min(window.innerHeight - Math.min(height, window.innerHeight), dragOrigin.y + e.clientY - dragOrigin.py)),
    }
}

function onDragEnd() {
    dragging.value = false
    window.removeEventListener('pointermove', onDragMove)
}

function buildReport(): string {
    const lines: string[] = [`eHunter v${eHunterVersion()} · ${location.href}`]
    const sections: Array<[string, Array<{ key: string, value: string }>]> = [
        [t('statsSectionPage'), pageRows.value],
        [t('statsSectionAlbum'), albumRows.value],
        [t('statsSectionNet'), netRows.value],
        [t('statsSectionSuperRes'), superRows.value],
        [t('statsSectionEnv'), envRows.value],
    ]
    for (const [title, rows] of sections) {
        lines.push('', `[${title}]`)
        for (const row of rows) {
            lines.push(`${row.key}: ${row.value}`)
        }
    }
    if (netSamples.value.length) {
        lines.push('', '[recent]')
        for (const item of netSamples.value) {
            lines.push(`${item.channel} ${item.host} ${item.msText} ${item.speedText}`)
        }
    }
    return lines.join('\n')
}

async function copyReport() {
    const text = buildReport()
    try {
        await navigator.clipboard.writeText(text)
        return
    } catch (e) {
        // 剪贴板权限被拒（非安全上下文 / 油猴沙箱）时退到 textarea，
        // 否则这个按钮在最需要它的时候恰好用不了
    }
    try {
        const area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        document.execCommand('copy')
        document.body.removeChild(area)
    } catch (e) {
        // 两条路都走不通就什么都不做：状态浮层不该为了复制弹报错
    }
}

/** 入口是右键和页面菜单，只用 Esc 做关闭 */
function onKeyDown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || !stats.visible) {
        return
    }
    const target = e.target as HTMLElement | null
    if (target) {
        const tag = (target.tagName || '').toLowerCase()
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable) {
            return
        }
    }
    closeStats()
}

let stopProbe: (() => void) | null = null
let previousFocus: HTMLElement | null = null

watch(() => stats.visible, (visible) => {
    if (visible) {
        const active = document.activeElement
        previousFocus = active instanceof HTMLElement && active !== document.body ? active : null
        refreshShaderSummary()
        pos.value = { x: 16, y: 16 }
        stopProbe = startProbe()
        nextTick(() => panelRef.value?.focus({ preventScroll: true }))
    } else if (stopProbe) {
        stopProbe()
        stopProbe = null
        const target = previousFocus
        previousFocus = null
        if (target && target.isConnected) {
            nextTick(() => target.focus({ preventScroll: true }))
        }
    }
})

onMounted(() => {
    document.addEventListener('keydown', onKeyDown, true)
})

onBeforeUnmount(() => {
    document.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('pointermove', onDragMove)
    window.removeEventListener('pointerup', onDragEnd)
    dragging.value = false
    if (stopProbe) {
        stopProbe()
        stopProbe = null
    }
})
</script>

<style lang="scss" scoped>
@import '../style/_variables';

// 这个浮层故意不跟随主题：它是对照 mpv 的 stats 做的，
// 深底浅字在任何页面上都可读，浅色主题下反而会被漫画的白色背景吃掉。
.ehunter-stats {
    position: fixed;
    // 阅读器自己的层都用小 z-index，浮层必须盖在菜单和放大镜之上
    z-index: 2147483000;
    width: 480px;
    max-width: calc(100vw - 24px);
    max-height: calc(100vh - 24px);
    max-height: calc(100dvh - 24px);
    display: flex;
    flex-direction: column;
    // 不透明：漫画页是白底，留 6% 透明度就能看见底下的分格线透过来
    background: #0f1013;
    color: #e6edf3;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 6px;
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.55);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'Cascadia Mono', 'Microsoft YaHei', monospace;
    font-size: 12px;
    line-height: 1.45;
    user-select: none;

    > .ehunter-stats-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 6px 8px 6px 10px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.10);
        cursor: move;
        touch-action: none;
        background: rgba(255, 255, 255, 0.04);

        > .ehunter-stats-title {
            font-weight: 600;
            letter-spacing: 0.04em;
            color: #9be3ff;
        }

        > .ehunter-stats-actions {
            display: flex;
            align-items: center;
            gap: 6px;

            > button {
                background: rgba(255, 255, 255, 0.08);
                color: #cfd8e3;
                border: 1px solid rgba(255, 255, 255, 0.10);
                border-radius: 4px;
                font-size: 12px;
                min-height: 30px;
                padding: 2px 9px;
                cursor: pointer;
                font-family: inherit;

                &:hover {
                    background: rgba(255, 255, 255, 0.16);
                    color: #fff;
                }

                &.close {
                    min-width: 32px;
                    font-size: 14px;
                    line-height: 1;
                    padding: 0 6px 1px;
                }
            }
        }
    }

    > .ehunter-stats-body {
        display: flex;
        flex-direction: column;
        overflow-y: auto;
        overscroll-behavior: contain;
        -webkit-overflow-scrolling: touch;
        padding: 3px 0 2px;
        // 内容超长时要能看出「下面还有」：面板是深色，默认滚动条几乎看不见
        scrollbar-width: thin;
        scrollbar-color: rgba(255, 255, 255, 0.22) transparent;

        > .ehunter-stats-section {
            display: flex;
            flex-direction: column;
            padding: 1px 10px 4px;

            & + .ehunter-stats-section {
                border-top: 1px dashed rgba(255, 255, 255, 0.09);
                padding-top: 3px;
            }

            > .ehunter-stats-head {
                color: #7f8b99;
                font-size: 11px;
                font-weight: 600;
                letter-spacing: 0.08em;
                margin: 1px 0 2px;
                text-transform: uppercase;
            }

            > .ehunter-stats-progress {
                display: flex;
                height: 3px;
                margin: 2px 0 5px;
                background: rgba(255, 255, 255, 0.10);
                border-radius: 2px;
                overflow: hidden;

                > .ehunter-stats-progress-fill {
                    display: block;
                    height: 100%;
                    background: #4c9be8;
                    transition: width 0.2s ease;
                }
            }

            > .ehunter-stats-map {
                display: flex;
                flex-wrap: wrap;
                gap: 3px;
                margin-top: 8px;
                padding-top: 8px;
                border-top: 1px dashed rgba(255, 255, 255, 0.08);
            }

            > .ehunter-stats-row {
                display: flex;
                align-items: baseline;
                gap: 8px;

                > .ehunter-stats-k {
                    flex: 0 0 92px;
                    color: #8b949e;
                    white-space: nowrap;
                }

                > .ehunter-stats-v {
                    flex: 1 1 auto;
                    color: #e6edf3;
                    // 优先在空格处断行：`1. A(4) → 2. B(17)` 这样换行比在
                    // `GAN_x` / `2_S(17)` 中间劈开好读
                    word-break: normal;
                    overflow-wrap: anywhere;

                    &.warn {
                        color: #ffb86b;
                    }
                }
            }
        }

        > .ehunter-stats-section > .ehunter-stats-spark {
            display: flex;
            align-items: flex-end;
            gap: 2px;
            height: 18px;
            margin: 3px 0 1px 100px;

            > .ehunter-stats-bar-cell {
                flex: 1 1 0;
                min-width: 2px;
                background: #4c9be8;
                border-radius: 1px 1px 0 0;

                &.bad {
                    background: #d9544d;
                }
            }
        }

        > .ehunter-stats-section > .ehunter-stats-list {
            display: flex;
            flex-direction: column;
            margin-top: 2px;

            > .ehunter-stats-line {
                display: flex;
                align-items: baseline;
                gap: 6px;
                color: #b8c2cc;

                > .ehunter-stats-tag {
                    flex: 0 0 34px;
                    margin-right: 4px;
                    font-size: 10px;
                    text-align: center;
                    border-radius: 2px;
                    background: rgba(255, 255, 255, 0.10);
                    color: #9aa7b4;

                    &.is-superres {
                        color: #d6b3ff;
                    }

                    &.is-blob {
                        color: #9be3ff;
                    }

                    &.bad {
                        color: #ff9b93;
                    }
                }

                > .ehunter-stats-host {
                    flex: 1 1 auto;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                }

                > .ehunter-stats-ms {
                    flex: 0 0 58px;
                    text-align: right;
                    color: #8b949e;
                }

                > .ehunter-stats-speed {
                    flex: 0 0 78px;
                    text-align: right;
                    color: #8b949e;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                }
            }
        }
    }

    > .ehunter-stats-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 3px 10px 5px;
        border-top: 1px solid rgba(255, 255, 255, 0.10);
        color: #6f7b88;
        font-size: 11px;

        > .ehunter-stats-uptime {
            color: #8b949e;
        }
    }
}

.ehunter-stats-cell {
    display: inline-block;
    min-width: 20px;
    padding: 2px 4px;
    font-size: 10px;
    line-height: 1.3;
    font-variant-numeric: tabular-nums;
    text-align: center;
    border-radius: 3px;

    &.running {
        color: #2a1f00;
        background: #e0b34a;
    }

    &.done {
        color: #06270d;
        background: #5cb96a;
    }

    &.loaded {
        color: #e6edf3;
        background: #4a5462;
    }

    &.loaded {
        color: #e6edf3;
        background: #4a5462;
    }
}

@media only screen and (max-width: 767px) {
    .ehunter-stats {
        width: calc(100vw - 16px);
        max-width: calc(100vw - 16px);
        max-height: calc(100dvh - 32px - var(--eh-safe-top, 0px) - var(--eh-safe-bottom, 0px));
        font-size: 13px;
        line-height: 1.5;
        border-radius: 10px;

        > .ehunter-stats-bar {
            padding: 6px 6px 6px 12px;

            > .ehunter-stats-title {
                font-size: 14px;
            }

            > .ehunter-stats-actions {
                gap: 4px;

                > button {
                    min-width: 44px;
                    min-height: 44px;
                    padding: 0 8px;
                    font-size: 12px;
                    border-radius: 8px;

                    &.close {
                        font-size: 18px;
                        padding: 0;
                    }
                }
            }
        }

        > .ehunter-stats-body > .ehunter-stats-section {
            padding: 5px 12px 8px;

            & + .ehunter-stats-section {
                padding-top: 6px;
            }

            > .ehunter-stats-head {
                font-size: 12px;
                margin-bottom: 4px;
            }

            > .ehunter-stats-row {
                gap: 10px;
                min-height: 24px;

                > .ehunter-stats-k {
                    flex: 0 0 80px;
                    font-size: 12px;
                }

                > .ehunter-stats-v {
                    font-size: 13px;
                    line-height: 1.5;
                }
            }

            > .ehunter-stats-list > .ehunter-stats-line {
                gap: 5px;
                min-height: 22px;

                > .ehunter-stats-tag {
                    flex: 0 0 38px;
                    font-size: 11px;
                }

                > .ehunter-stats-ms {
                    flex: 0 0 54px;
                }

                > .ehunter-stats-speed {
                    flex: 0 0 68px;
                }
            }
        }

        > .ehunter-stats-foot {
            flex-direction: column;
            align-items: flex-start;
            gap: 2px;
            padding: 6px 12px 8px;
            font-size: 11px;
            line-height: 1.4;
            color: #a8b3c2;
        }
    }
}
</style>
