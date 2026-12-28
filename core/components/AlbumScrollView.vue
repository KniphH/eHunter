<template>
    <div class="album-scroll-view">
        <div class="preload">
            <div class="preload-item" v-for="i of computedVolPreloadPageIndexList" :key="i">
                <PageView :active="true" :index="i" />
            </div>
        </div>
        <!-- scroll view -->
        <awesome-scroll-view ref="scrollView" class="scroll-view" v-if="store.imgPageInfos && store.imgPageInfos.length > 0"
            :on-scroll-stopped="onScrollStopped" @topIn="storeAction.setTopBar(true)" :listen-scroll="true"
            @topLeave="storeAction.setTopBar(false)">
            <h1>{{ store.albumTitle }}</h1>

            <div class="page-container" ref="pageContainers" v-for="i of renderedPageIndexList"
                :key="i"
                :data-page-index="i"
                :style="{ 'width': `${store.widthScale}%`, 'padding-bottom': `${store.widthScale * storeAction.getImgPageHeightOfWidth(i)}%`, 'margin': `${store.scrollPageMargin}px auto` }">
                <PageView v-if="renderedPageViewIndexes.has(i)" :index="i" :active="activePageIndexes.has(i)" :thumb-active="thumbNearIndexes.has(i)"/>
            </div>

        </awesome-scroll-view>
    </div>
</template>

<script setup lang="ts">
import AwesomeScrollView from './widget/AwesomeScrollView.vue'
import Pagination from './widget/Pagination.vue'
import PageView from './PageView.vue'
import { store, storeAction, computedVolFirstIndex, computedVolPageIndexList, computedVolumeSum, computedCurVolNo, computedVolPreloadPageIndexList } from '../store/app'
import { ref, computed, watch, inject, onMounted, nextTick, onUnmounted } from 'vue'

const updater = 'album_scroll_view'
const animationTime = 800
const scrollPosition = ref(0)
const scrollView: any = ref(null)
const pageContainers: any = ref(null)

/**
 * 外部跳页（缩略图总览 / 分页 / 键盘 / 自动翻页）触发的程序化滚动期间，
 * 滚动停止回调会按几何位置反推当前页。跨卷深跳时目标卷可能尚未渲染，
 * 旧逻辑在找不到目标容器时兜底 scrollTo(0) 滚到顶部，停止回调随即把页码
 * 回写成第 1 页，吞掉这次跳页（store 已更新、视图却停在顶部）。
 * 用该标记钉住本次程序化滚动的目标页：停止回调以它为准，跳过几何回写。
 */
let programmaticJumpIndex: number | null = null
let programmaticJumpTimer = 0

function armProgrammaticJump(index: number): void {
    programmaticJumpIndex = index
    if (programmaticJumpTimer) {
        window.clearTimeout(programmaticJumpTimer)
    }
    // 平滑滚动 animationTime + 停止判定 150ms + 余量；超时自动解除，
    // 防止滚动因位移不足（diff<0.5 不启动）等极端情况永久屏蔽用户滚动回写。
    programmaticJumpTimer = window.setTimeout(() => {
        programmaticJumpIndex = null
        programmaticJumpTimer = 0
    }, animationTime + 500)
}

function disarmProgrammaticJump(): void {
    programmaticJumpIndex = null
    if (programmaticJumpTimer) {
        window.clearTimeout(programmaticJumpTimer)
        programmaticJumpTimer = 0
    }
}
/**
 * 触屏设备上滚动交给文档（根滚动器），地址栏才会收起。
 * 两套坐标要分别处理：内部滚动用 offsetTop（相对 offsetParent），
 * 文档滚动用「元素绝对 Y」。用响应式 ref：组件可能在 enable 之前就建好了。
 */

function onScrollStopped(position: number) {
    scrollPosition.value = position
}

// watch scrollPosition to calculate curIndex
watch(scrollPosition, position => {
    // 视口变了就要重新决定哪些页该加载
    updateActivePageIndexes()
    void maybeSlideWindow(position)
    if (!pageContainers.value) {
        return
    }
    // sort again, because if changing volume size, it may be out-of-order
    let cons = pageContainers.value.sort((a, b) => a.offsetTop - b.offsetTop)
    if (!cons) {
        return
    }
    let index
    /*
     * 与上游原版一致：页顶部越过视口底部就算当前页。
     *
     * 这里曾经有一整套「移动端文档滚动」分支（为了让地址栏收起），
     * 它把滚动交给根滚动器，导致内部容器 scrollTop 恒为 0，
     * 这套基于 offsetTop/scrollTop 的判定彻底失效。
     * 该模式已整体移除，逻辑回归原版。
     */
    if (scrollPosition.value !== 0) {
        /*
         * 判据改成：哪一页盖住了屏幕中心。
         *
         * 之前用 item.offsetTop 和 scrollPosition 比大小。这两个量的坐标系不一定一致
         * （offsetTop 相对 offsetParent，scrollPosition 相对滚动容器），
         * 在手机上直接失效：判出来的当前页永远停在第二页，往下滑既不更新页码、
         * 也不会触发下一页的预加载。
         *
         * getBoundingClientRect 给的是屏幕坐标，和容器结构无关，手机和桌面都成立。
         */
        /*
         * 与上游原版保持一致：页顶部越过视口底部就算当前页。
         *
         * 之前几轮把这里改成过「屏幕中心」判定，也试过 getBoundingClientRect，
         * 但都绕开了真正的问题——上游这套 offsetTop + scrollTop 的算法
         * 在「内部滚动容器」下是自洽的，之所以在手机上失效，
         * 是因为移动端把滚动交给了文档（见 src/mobileRootScroll.ts）。
         * 那部分已停用，这里恢复原公式即可。
         */
        const _cons = cons.concat().reverse()
        const result = cons.indexOf(
            _cons.find((item: HTMLElement) => item.offsetTop <= scrollPosition.value + window.innerHeight)
        )
        const volIndex = result === -1 ? cons.length - 1 : result
        index = renderedPageIndexList.value[volIndex] ?? 0
    } else {
        index = renderedPageIndexList.value[0] ?? 0
    }
    if (programmaticJumpIndex !== null) {
        // 程序化跳页的滚动已停止：以跳页目标为准，不采用几何反推的页码，
        // 避免跨卷深跳在目标卷未渲染 / 页高估算偏差时被回写成第 1 页。
        const jumpTarget = programmaticJumpIndex
        disarmProgrammaticJump()
        if (jumpTarget !== store.curViewIndex) {
            storeAction.setCurViewIndex(jumpTarget, updater)
        }
        return
    }
    if (index !== store.curViewIndex) {
        storeAction.setCurViewIndex(index, updater)
    }
})

async function scrollToCurIndex() {
    const targetIndex = store.curViewIndex
    /*
     * 外部跳页可能落到当前渲染窗口之外的卷（缩略图总览一段 200 页、跨卷深跳、
     * 快速连按翻页键）。先把目标卷及相邻卷挂进 renderedVolumes，否则
     * renderedPageIndexList 里找不到目标页，旧逻辑会兜底 scrollTo(0) 滚到顶部，
     * 随后被停止回调回写成第 1 页。
     */
    const volumesChanged = ensureVolumesForIndex(targetIndex)
    if (volumesChanged) {
        await nextTick()
        // 新卷容器刚挂载，再等两帧让 padding-bottom 占位与 offsetTop 稳定后再定位。
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    } else {
        await nextTick()
    }
    if (!pageContainers.value) {
        return
    }
    /*
     * 目标容器必须按「跨卷展开后的真实 DOM」定位，不能用卷内偏移 computedVolIndex
     * （它只是当前卷内位置，跨卷时与摊平后的容器下标差整整一个 volumeSize，
     * 会把"从第 250 页进入"滚到第 150 页），也不能用可能滞后的 v-for ref 数组。
     * 旧逻辑还有一处 `computedVolIndex == 0 → 滚到顶部`：卷内第一页正好命中它，
     * 第 100 页（volumeSize=100）会被直接滚到最顶，同样是错的。
     */
    const scroller = scrollView.value?.$el as HTMLElement | undefined
    // 直接从实时 DOM 按 data-page-index 取目标容器。v-for 的模板 ref 数组在整卷窗口
    // 被整体替换（例如运行时改 volumeSize，renderedVolumes 由 [1,2,3] 换成 [0,1,2]）
    // 的同一帧可能滞后/错位，pageContainers[localIndex] 会取到别的页（实测滚到顶部 83）。
    const target = scroller
        ? (scroller.querySelector(`.page-container[data-page-index="${targetIndex}"]`) as HTMLElement | null)
        : null
    if (!target) {
        // ensureVolumesForIndex 后理论上必然命中；仍找不到时不要滚到顶部
        // （那会触发停止回调把页码回写），保持当前位置，等下一次跳页/滚动。
        return
    }
    const offset = Math.max(0, target.offsetTop - 100)
    const currentTop = scroller ? scroller.scrollTop : 0
    if (Math.abs(offset - currentTop) < 0.5) {
        // 已在目标位置：AwesomeScrollView 不会启动滚动、也就不会有停止回调，
        // 此时不能武装守卫，否则会在接下来 1.3s 内吞掉用户的手动滚动回写。
        return
    }
    armProgrammaticJump(targetIndex)
    scrollView.value.scrollTo(offset, animationTime)
}

onMounted(() => {
    resetVolumesAroundCurrent()
    nextTick(() => syncThumbObserver())
    setTimeout(() => {
        scrollToCurIndex()
    }, 200)
})

onUnmounted(() => {
    disarmProgrammaticJump()
    if (thumbObserver) {
        thumbObserver.disconnect()
        thumbObserver = null
    }
})

// return a indexes array. the index is index of page, determining the show of pages.
/*
 * 哪些页真正需要加载。
 *
 * 早先用「curViewIndex ± loadNum」算，但相邻卷的页完全不在这个区间里，
 * 于是 v-if 直接把它们摘掉——表现为「第三卷根本没加载出来」。
 * 改成按元素实际位置和视口比较：视口上下各留一屏的余量。
 */
const activePageIndexes = ref<Set<number>>(new Set())

function updateActivePageIndexes(): void {
    const containers = pageContainers.value
    if (!containers || containers.length === 0) {
        return
    }
    const scroller = scrollView.value?.$el as HTMLElement | undefined
    const viewportHeight = scroller && scroller.clientHeight ? scroller.clientHeight : window.innerHeight
    const indexes = renderedPageIndexList.value
    const next = new Set<number>()
    for (let i = 0; i < containers.length; i++) {
        const element = containers[i] as HTMLElement
        if (!element) {
            continue
        }
        /*
         * 用屏幕坐标判断可见性，不再用 offsetTop 与 scrollPosition 比较。
         *
         * offsetTop 相对 offsetParent、scrollPosition 相对滚动容器，
         * 两者坐标系不一致时（手机上很常见），算出来的范围会严重偏小——
         * 表现就是「加载页数设 10P，实际只加载到第 4 页，第 5 页永远不开始」。
         * getBoundingClientRect 给的是屏幕坐标，和容器结构无关。
         */
        const rect = element.getBoundingClientRect()
        if (rect.height > 0 && rect.bottom > -viewportHeight && rect.top < viewportHeight * 2) {
            const pageIndex = indexes[i]
            if (pageIndex !== undefined) {
                next.add(pageIndex)
            }
        }
    }

    /*
     * 兜底：把「当前页 ± 加载页数」范围内的页也算作活跃。
     *
     * 上面只看屏幕坐标有个死循环：没渲染的页 rect 高度是 0，
     * 永远不满足可见条件，于是永远不渲染，也就永远不加载。
     * 表现就是「只加载开头几页就停住，翻到后面的页也不开始加载」。
     * 用索引范围兜底之后，cursurViewIndex 往前推进时能自动把后续页拉进来。
     */
    const from = Math.max(0, store.curViewIndex - store.loadNum)
    const to = Math.min(store.pageCount - 1, store.curViewIndex + store.loadNum)
    for (let i = 0; i < indexes.length; i++) {
        const pageIndex = indexes[i]
        if (pageIndex !== undefined && pageIndex >= from && pageIndex <= to) {
            next.add(pageIndex)
        }
    }

    activePageIndexes.value = next
}

/**
 * 近屏缩略图窗口：只有窗口内的页才挂载完整 ThumbView（图片/雪碧图 + 尺寸观察），
 * 远离视口的页只保留黑色预览层和页码，降低首屏挂载长任务与常驻 ResizeObserver 数量。
 * 首次渲染前先用索引窗口播种，避免首屏先出占位再补缩略图的闪烁；
 * 之后由一个共享 IntersectionObserver 按元素实际位置维护（rootMargin 预留约两屏预载）。
 */
const THUMB_NEAR_INDEX_MARGIN = 2
const thumbNearIndexes = ref<Set<number>>(new Set())

function seedThumbNearIndexes(): void {
    const next = new Set<number>()
    const addRange = (from: number, to: number) => {
        const start = Math.max(0, from)
        const end = Math.min(store.pageCount - 1, to)
        for (let i = start; i <= end; i++) {
            next.add(i)
        }
    }
    // 挂载瞬间滚动位置还在顶部（scrollToCurIndex 尚未执行），先保证首屏几页
    addRange(0, THUMB_NEAR_INDEX_MARGIN)
    // 同时覆盖恢复阅读位置附近，避免深页进入时先闪占位
    addRange(store.curViewIndex - THUMB_NEAR_INDEX_MARGIN, store.curViewIndex + THUMB_NEAR_INDEX_MARGIN)
    thumbNearIndexes.value = next
}
seedThumbNearIndexes()

let thumbObserver: IntersectionObserver | null = null

function ensureThumbObserver(): IntersectionObserver | null {
    if (thumbObserver) {
        return thumbObserver
    }
    if (typeof IntersectionObserver === 'undefined') {
        return null
    }
    const scroller = scrollView.value?.$el as HTMLElement | undefined
    if (!scroller) {
        return null
    }
    const preloadMarginPx = Math.max(1200, Math.round(window.innerHeight * 2))
    thumbObserver = new IntersectionObserver((entries) => {
        const next = new Set(thumbNearIndexes.value)
        let changed = false
        for (const entry of entries) {
            const pageIndex = Number((entry.target as HTMLElement).dataset.pageIndex)
            if (!Number.isInteger(pageIndex)) {
                continue
            }
            if (entry.isIntersecting) {
                if (!next.has(pageIndex)) {
                    next.add(pageIndex)
                    changed = true
                }
            } else if (next.has(pageIndex)) {
                next.delete(pageIndex)
                changed = true
            }
        }
        if (changed) {
            thumbNearIndexes.value = next
        }
    }, {
        root: scroller,
        rootMargin: `${preloadMarginPx}px 0px`,
        threshold: 0,
    })
    return thumbObserver
}

/** 首次挂载 / 卷窗口变化后，把新出现的 page-container 纳入观察（observe 幂等） */
function syncThumbObserver(): void {
    const observer = ensureThumbObserver()
    if (!observer) {
        return
    }
    const containers = pageContainers.value as HTMLElement[] | null
    if (!containers) {
        return
    }
    for (const element of containers) {
        if (element && element.dataset.pageIndex !== undefined) {
            observer.observe(element)
        }
    }
}

const nearbyIndexList = computed(() => {
    let start = store.curViewIndex - store.loadNum
    if (start < 0) {
        start = 0
    }
    let end = store.curViewIndex + store.loadNum
    if (end > store.pageCount - 1) {
        end = store.pageCount - 1
    }
    let result: number[] = []
    for (let i = start; i <= end; i++) {
        result.push(i)
    }
    return result
})

/**
 * 真正挂载 PageView 的页窗口：近屏缩略图窗口 ∪ 当前活跃页 ∪ 当前页 ± loadNum。
 * 页面占位容器（.page-container + padding-bottom）仍然覆盖整卷，滚动高度/页码定位不变；
 * 只是远离视口的页不再创建完整 PageView 组件实例、事件监听与浮层 DOM。
 * 近屏窗口由 IntersectionObserver 提前约两屏维护，滚进视口前组件已挂好。
 */
const renderedPageViewIndexes = computed(() => {
    const set = new Set<number>(thumbNearIndexes.value)
    for (const index of activePageIndexes.value) {
        set.add(index)
    }
    for (const index of nearbyIndexList.value) {
        set.add(index)
    }
    return set
})

watch(() => store.curViewIndex, (newVal, oldVal) => {
    // sync pagination
    if (store.curViewIndexUpdater !== updater) {
        scrollToCurIndex()
    }
})

// 运行时改变卷大小（顶栏「每卷页数」设置，1..200）后，renderedVolumes 里的卷号仍按
// 旧 size 摊平，批量摘除/新增容器还会让滚动条被浏览器钳制，停止回调据此把当前页
// 几何回写成相邻页（实测深页 150 改 50 后被改成 149、目标页掉到视口外）。
// 以当前页为中心重建窗口，并用程序化跳页守卫压住钳制期间的错误回写，再重新定位。
watch(() => store.volumeSize, () => {
    const target = store.curViewIndex
    armProgrammaticJump(target)
    resetVolumesAroundCurrent()
    void nextTick()
        .then(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        .then(() => scrollToCurIndex())
})

function selectVol(volIndex: number) {
    storeAction.setCurViewIndex(volIndex * store.volumeSize, 'scroll_view_vol')
}

/*
 * 两卷窗口。
 *
 * 用户要的效果：往下滚时新内容从下面长出来、上面的卷收缩掉；往上滚时反过来。
 * 必须同时存在两卷，否则「滑到底」那一刻目标卷还没渲染，只能整卷替换，
 * 视觉上就是「瞬移到下一卷第一页」。
 *
 * 卸载上方卷时必须补偿 scrollTop，否则内容一消失，视口会瞬间往下窜一整个卷的高度。
 */
const renderedVolumes = ref<number[]>([])

/** 当前渲染的页（按已加载的卷展开） */
const renderedPageIndexList = computed(() => {
    const result: number[] = []
    for (const vol of renderedVolumes.value) {
        const startIndex = vol * store.volumeSize
        for (let i = startIndex; i < startIndex + store.volumeSize && i < store.pageCount; i++) {
            result.push(i)
        }
    }
    return result
})

watch(renderedPageIndexList, () => {
    // 卷窗口变了，新卷的页要按当前视口重新判定
    nextTick(() => {
        updateActivePageIndexes()
        syncThumbObserver()
    })
})

/** 用「当前卷 - 1」起步，保证上下都有余量 */
function resetVolumesAroundCurrent(): void {
    const cur = Math.max(0, computedCurVolNo.value - 1)
    const total = computedVolumeSum.value
    const list = [cur]
    if (cur + 1 < total) {
        list.push(cur + 1)
    }
    if (cur - 1 >= 0) {
        list.unshift(cur - 1)
    }
    renderedVolumes.value = list
}

/**
 * 外部跳页前确保目标页所在卷（含相邻一卷余量）已在渲染窗口内。
 * 只增不删，与 maybeSlideWindow 的追加式窗口策略（性能轮刻意不卸载卷）一致，
 * 避免跨卷深跳时目标容器不存在而走「滚到顶部」的错误兜底。
 * 返回是否新增了卷（调用方据此等待新容器布局完成）。
 */
function ensureVolumesForIndex(index: number): boolean {
    const total = computedVolumeSum.value
    if (total <= 0 || index < 0 || index >= store.pageCount) {
        return false
    }
    const targetVol = Math.floor(index / store.volumeSize)
    const wanted = new Set<number>()
    for (const v of [targetVol - 1, targetVol, targetVol + 1]) {
        if (v >= 0 && v < total) {
            wanted.add(v)
        }
    }
    const current = new Set(renderedVolumes.value)
    let changed = false
    for (const v of wanted) {
        if (!current.has(v)) {
            current.add(v)
            changed = true
        }
    }
    if (changed) {
        renderedVolumes.value = Array.from(current).sort((a, b) => a - b)
    }
    return changed
}

const SLIDE_TRIGGER_PX = 200
let sliding = false

/**
 * 窗口滑动：向下滚到底部时接下一卷并丢掉最上面的卷，向上滚到顶时反向。
 */
async function maybeSlideWindow(position: number): Promise<void> {
    const containers = pageContainers.value
    if (!containers || containers.length === 0 || sliding) {
        return
    }
    const first = containers[0] as HTMLElement
    const last = containers[containers.length - 1] as HTMLElement
    if (!first || !last) {
        return
    }
    const scroller = scrollView.value?.$el as HTMLElement | undefined
    const viewportHeight = scroller && scroller.clientHeight ? scroller.clientHeight : window.innerHeight
    const contentTop = first.offsetTop
    const contentBottom = last.offsetTop + last.offsetHeight
    const vols = renderedVolumes.value
    if (vols.length === 0) {
        return
    }
    const firstVol = vols[0]
    const lastVol = vols[vols.length - 1]
    const total = computedVolumeSum.value

    /*
     * 向下：视口接近末尾 → **追加**下一卷，不卸载任何已渲染的卷。
     *
     * 之前是「追加下一卷 + 丢掉最上面那卷」，靠 scrollTop 补偿来维持视觉位置。
     * 但补偿量极难算准（padding、重排时机、v-if 摘除元素都会影响），
     * 实测表现为：第三卷长出来之后一碰底部就被拽回第二卷，
     * 而且第一二卷再也不回收。与其在补偿上继续试错，不如先只追加：
     * 滚动位置天然稳定，页码也不会回退。
     *
     * 内存这边有另一道闸——activePageIndexes 只让视口附近的页真正持有 <img>，
     * 所以卸载卷对「图片内存」的收益其实有限，主要省的是 DOM 节点。
     */
    if (lastVol + 1 < total && position + viewportHeight >= contentBottom - SLIDE_TRIGGER_PX) {
        sliding = true
        renderedVolumes.value = [...vols, lastVol + 1]
        window.setTimeout(() => { sliding = false }, 300)
        return
    }

    // 向上：视口接近开头 → 在前面补上一卷（同样不卸载）
    if (firstVol - 1 >= 0 && position <= contentTop + SLIDE_TRIGGER_PX) {
        sliding = true
        renderedVolumes.value = [firstVol - 1, ...vols]
        window.setTimeout(() => { sliding = false }, 300)
    }
}

</script>

<style lang="scss" scoped>
@import '../style/_responsive';
@import '../style/_variables';

.album-scroll-view {
    position: relative;
    flex-direction: column;
    align-items: center;
    height: 100%;
    width: 100%;

    >.preload {
        position: absolute;
        top: 0;
        left: 0;
        width: 200px;
        height: 144px;
        z-index: -10;
        opacity: 0;
        display: flex;
        flex-direction: row;

        .preload-item {
            width: 200px;
            height: 144px;
            position: relative;
        }
    }

    >.scroll-view {
        height: 100%;
        width: 100%;

        h1 {
            color: #c9cacf;
            padding: 10px 20px;
            font-size: 18px;
            text-align: center;
            margin-top: 60px;
        }

        >.top-pagination {
            margin-top: 15px;
            margin-bottom: 15px;
        }

        >.bottom-pagination {
            margin-top: 15px;
            margin-bottom: 30px;
        }

        .page-container {
            transition: height 0.3s ease, opacity 0.3s ease;
            height: 0;
            position: relative;
            /* 远屏页只保留占位容器，黑底与 PageView 的预览层一致，避免闪烁 */
            background-color: black;

            &:first-of-type {
                margin-top: 35px;
            }

            &:last-of-type {
                margin-bottom: 35px;
            }
        }
    }
}
</style>
