<template>
<div
    class="reader-view"
    :class="{
        'pointer-mode': pointerMode,
        'hover-top': hoverTop,
        'hover-bottom': hoverBottom,
        'hover-thumb': hoverThumb,
        'touch-immersive': touchImmersive,
    }">
    <DockWorkspace
        ref="dockWorkspaceRef"
        :thumb-slot="store.thumbDockSlot"
        :thumb-size-px="store.thumbDockSlot === 'bottom' ? store.thumbViewHeight : store.thumbViewWidth"
        :show-thumb="showThumb"
        :long-press-ms="500"
        @request-dock="(slot) => storeAction.setThumbDockSlot(slot)"
        @request-resize="(size) => storeAction.setThumbPanelSize(size)">
        <template #thumb>
            <ThumbScrollView @dock-drag-start="onThumbDockDragStart" @open-thumb-expand="onOpenThumbExpand" />
        </template>
        <template #main>
            <div class="main-content">
                <transition name="slow-horizontal-fade">
                    <AlbumScrollView class="content scroll-mode" v-if="store.readingMode === 0" />
                </transition>
                <transition name="slow-vertical-fade">
                    <AlbumBookView class="content book-mode" v-if="store.readingMode === 1" />
                </transition>
            </div>
        </template>
    </DockWorkspace>
    <!-- 顶栏放在 DockWorkspace 外面：它原先在 .main-content 里，
         即便设了 absolute 也会受那个容器的 flex 布局影响，实测仍会把图片顶下去 -->
    <!--
        不用 Teleport：挂到 body 会丢失插件内的样式作用域，按钮直接不显示。
        改回 absolute —— 它相对最近的 positioned 祖先（.reader-view，已设 relative），
        位置正确，而且不占文档流。
        之前 absolute 看着「没用」，是因为同时存在两处干扰，现在都已清除：
          1) AlbumBookView 里 top += topBarHeight 的主动偏移
          2) 视口高度取自被顶栏挤小的容器 offsetHeight
    -->
    <!-- pageCount 为 0 表示还没载入漫画（脚本注入但没点启动）：不渲染顶栏 -->
    <div v-if="store.pageCount > 0" class="top-bar-layer" :style="topBarLayerStyle">
        <TopBar class="top-bar" @closeEHunter="closeReader"/>
    </div>
    <div v-if="store.pageCount > 0" class="status-pannel">
        <button
            class="full-screen"
            :aria-label="i18n.fullScreen"
            @click="toggleFullscreen"
            type="button">
            <FullScreenIcon />
        </button>
        <div class="progress">{{ `${store.curViewIndex + 1} / ${store.pageCount}` }}</div>
    </div>
    <ThumbExpandDialog @select-page="onThumbExpandSelectPage" />
    <InstructionDialog />
</div>
</template>

<script lang="ts" setup>
import AlbumScrollView from './AlbumScrollView.vue';
import ThumbScrollView from './ThumbScrollView.vue';
import TopBar from './TopBar.vue';
import AlbumBookView from './AlbumBookView.vue';
import ThumbExpandDialog from './dialog/ThumbExpandDialog.vue'
import InstructionDialog from './dialog/InstructionDialog.vue'
import DockWorkspace from './layout/DockWorkspace.vue'
import FullScreenIcon from '../assets/svg/full_screen.svg?component'
import { i18n } from '../store/i18n'
import { store, storeAction } from '../store/app'
import { computed, ref, onMounted, onUnmounted, watch } from 'vue'
import type { GestureStartPayload } from '../utils/layoutGesture'

type FullscreenTarget = HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void
    webkitRequestFullScreen?: () => Promise<void> | void
    mozRequestFullScreen?: () => Promise<void> | void
}

const isFullscreen = ref(false)
const dockWorkspaceRef = ref<null | { startDockDrag: (payload: GestureStartPayload) => void }>(null)
const showThumb = computed(() => {
    // 没有缩略图数据就别展开侧栏：它一旦展开就固定占 thumbSizePx，
    // 空白栏会把漫画整体推向右（joyacg 就是这样偏右的）。
    if (!store.thumbInfos.length) {
        return false
    }
    if (store.readingMode === 0) {
        return store.showThumbView
    }
    return store.showBookThumbView
})

function syncFullscreenState() {
    const doc = document as Document & {
        webkitFullscreenElement?: Element | null
        mozFullScreenElement?: Element | null
    }
    isFullscreen.value = !!(doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement)
}

function closeReader() {
    const win = window as Window & {
        __EHUNTER_UI__?: { close: () => void }
    }

    if (win.__EHUNTER_UI__) {
        win.__EHUNTER_UI__.close()
        return
    }

    const container = document.querySelector('#ehunter-app .ehunter-container') as HTMLElement | null
    if (container) {
        container.style.top = '-100%'
        document.body.style.overflow = ''
    }
}

function toggleFullscreen() {
    const doc = document as Document & {
        webkitExitFullscreen?: () => Promise<void> | void
        mozCancelFullScreen?: () => Promise<void> | void
        webkitFullscreenElement?: Element | null
        mozFullScreenElement?: Element | null
    }
    const isFullScreen = !!(doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement)

    if (isFullScreen) {
        if (doc.exitFullscreen) {
            doc.exitFullscreen()
            return
        }
        if (doc.webkitExitFullscreen) {
            doc.webkitExitFullscreen()
            return
        }
        if (doc.mozCancelFullScreen) {
            doc.mozCancelFullScreen()
        }
        return
    }

    const elem = document.querySelector('.ehunter-container') as FullscreenTarget | null
    const target: FullscreenTarget = elem || (document.documentElement as FullscreenTarget)

    if (target.requestFullscreen) {
        target.requestFullscreen()
        return
    }
    if (target.webkitRequestFullscreen) {
        target.webkitRequestFullscreen()
        return
    }
    if (target.webkitRequestFullScreen) {
        target.webkitRequestFullScreen()
        return
    }
    if (target.mozRequestFullScreen) {
        target.mozRequestFullScreen()
    }
}

function onThumbDockDragStart(payload: GestureStartPayload) {
    dockWorkspaceRef.value?.startDockDrag(payload)
}

function onOpenThumbExpand() {
    storeAction.openThumbExpandDialog()
}

function onThumbExpandSelectPage(pageNumber: number) {
    storeAction.closeThumbExpandDialog()
    storeAction.setCurViewIndex(pageNumber - 1, 'thumb-expand')
}

/*
 * 沉浸模式：鼠标靠近右上角 / 右下角才浮出对应按钮，移开就收起。
 *
 * 只在「有精确指针」的设备上启用（桌面鼠标）。触屏没有 hover 概念，
 * 强制开启会导致按钮永远看不见，所以 pointerMode 为 false 时保持常显、行为不变。
 */
/*
 * 用内联样式，不用 CSS 类。
 *
 * 嵌套的 `> .top-bar-layer` 规则没有出现在构建产物里（scoped + 嵌套选择器的问题），
 * 试了几轮 CSS 都没能真正让顶栏脱离文档流——视口被它挤小，图片居中位置就跟着动
 * （顶栏一开，图片往上蹿）。内联样式优先级最高，也不经过 CSS 编译，最可靠。
 */
const topBarLayerStyle = {
    position: 'absolute',
    top: '0',
    left: '0',
    width: '100%',
    zIndex: 10001,
    pointerEvents: 'none',
} as const

const pointerMode = ref(false)
/*
 * 触屏设备的沉浸方式：用「是否全屏」代替 hover。
 *
 * 触屏没有鼠标悬停，所以之前让按钮常显。
 * 但手机退出全屏很容易（左右滑返回），所以更自然的做法是：
 *   没进全屏 → 按钮常显（方便操作）
 *   进了全屏 → 按钮全部隐藏（完全沉浸）
 * 想操作时退出全屏即可，按钮立刻回来。
 */
const touchImmersive = ref(false)
const hoverTop = ref(false)
const hoverBottom = ref(false)
const hoverThumb = ref(false)

/**
 * 顶栏热区高度。
 *
 * **不能写死。** TopBar 已经改成 flex-wrap + height:auto：
 * 窄屏（手机竖屏、竖放的副屏、小窗口）下 7 个选项会折成 3~7 行，
 * 实测可达 200~300px。写死 96 的后果是：鼠标移到第 2 行以后就判定
 * "离开顶边"，整条顶栏立刻 opacity:0 + pointer-events:none，
 * 既看不见也点不到，下拉面板（必然落在 96px 以下）一移进去就整块消失。
 * 桌面上表现为「无端只能看到一部分」，手机上因为走 touchImmersive 反而正常。
 *
 * 所以这里按顶栏真实高度算，并用 ResizeObserver 跟随换行变化。
 */
let topHotZonePx = 96
let topBarObserver: ResizeObserver | null = null

function measureTopHotZone(): void {
    const layer = document.querySelector('.top-bar-layer') as HTMLElement | null
    const height = layer ? layer.getBoundingClientRect().height : 0
    // 顶栏没渲染时也要能从顶边唤出，保底 96
    topHotZonePx = Math.max(96, Math.round(height) + 12)
}

function handlePointerMove(e: PointerEvent): void {
    if (!pointerMode.value) {
        return
    }
    const w = window.innerWidth
    const h = window.innerHeight
    // 顶栏热区：按顶栏实测高度（会换行），不是固定的一条边
    hoverTop.value = e.clientY <= topHotZonePx
    hoverBottom.value = e.clientX >= w - 220 && e.clientY >= h - 130
    // 页目录（缩略图栏）在底部，热区给宽一点：整条底边都算
    hoverThumb.value = e.clientY >= h - 150
}

function handlePointerLeave(): void {
    hoverTop.value = false
    hoverBottom.value = false
    hoverThumb.value = false
}

onMounted(() => {
    /*
     * 只有「明确是触摸设备」才关闭沉浸模式。
     * 之前用 (hover: hover) and (pointer: fine) 反向判断，条件过严：
     * 某些桌面环境（外接触控板、远程桌面、混合设备）不满足就会一直是 false，
     * 结果按钮永远不隐藏，看起来像「这个功能没做」。
     */
    const coarsePointer = window.matchMedia('(hover: none) and (pointer: coarse)').matches
    pointerMode.value = !coarsePointer
    touchImmersive.value = coarsePointer && isFullscreen.value
    /*
     * 直接给顶栏容器写 !important。
     *
     * CSS 和 :style 都没能让它脱离文档流（容器 offsetHeight 仍随顶栏变化，
     * 图片居中位置跟着上移——表现就是「底部像多了个顶栏把图片往上推」）。
     * style.setProperty 的第三个参数 'important' 是浏览器里优先级最高的写法，
     * 任何样式表都压不过它。
     */
    const layer = document.querySelector('.top-bar-layer') as HTMLElement | null
    if (layer) {
        layer.style.setProperty('position', 'absolute', 'important')
        layer.style.setProperty('top', '0', 'important')
        layer.style.setProperty('left', '0', 'important')
        layer.style.setProperty('width', '100%', 'important')
        layer.style.setProperty('z-index', '10001', 'important')
        layer.style.setProperty('pointer-events', 'none', 'important')
        layer.style.setProperty('margin', '0', 'important')
        layer.style.setProperty('height', 'auto', 'important')
    }
    /*
     * 跟着顶栏的真实高度调整热区：换行数变了（窗口缩放、副屏、旋转）
     * 热区必须一起变，否则又会退化成"只能看到一部分"。
     */
    measureTopHotZone()
    if (layer && typeof ResizeObserver !== 'undefined') {
        topBarObserver = new ResizeObserver(() => measureTopHotZone())
        topBarObserver.observe(layer)
    }
    window.addEventListener('pointermove', handlePointerMove, { passive: true })
    document.addEventListener('pointerleave', handlePointerLeave)
    syncFullscreenState()
    document.addEventListener('fullscreenchange', syncFullscreenState)
    document.addEventListener('webkitfullscreenchange', syncFullscreenState as EventListener)
    document.addEventListener('mozfullscreenchange', syncFullscreenState as EventListener)
})

/*
 * 触屏：全屏进来就隐藏按钮，退出就恢复。
 * 只在非精确指针设备上生效，桌面仍走 hover 那一套。
 */
watch(isFullscreen, (full) => {
    if (!pointerMode.value) {
        touchImmersive.value = full
    }
})

onUnmounted(() => {
    topBarObserver?.disconnect()
    topBarObserver = null
    window.removeEventListener('pointermove', handlePointerMove)
    document.removeEventListener('pointerleave', handlePointerLeave)
    document.removeEventListener('fullscreenchange', syncFullscreenState)
    document.removeEventListener('webkitfullscreenchange', syncFullscreenState as EventListener)
    document.removeEventListener('mozfullscreenchange', syncFullscreenState as EventListener)
})
</script>

<style lang="scss" scoped>
@import '../style/_responsive';
@import '../style/_variables';

div {
    display: flex;
}

.reader-view {
    position: relative;

    /*
     * 沉浸模式：鼠标不在热区时收起顶栏和右下状态条。
     * 只在 pointer-mode（有精确指针的桌面环境）下生效，触屏保持常显。
     * 隐藏时同时关掉 pointer-events，避免看不见的按钮挡住翻页点击。
     */
    /* 触屏全屏：所有浮层按钮一律隐藏，直到用户退出全屏 */
    &.touch-immersive {
        :deep(.top-bar),
        :deep(.thumb-panel.bottom),
        :deep(.bottom-pagination),
        > .top-bar-layer,
        > .status-pannel {
            opacity: 0 !important;
            pointer-events: none !important;
            transition: opacity 0.22s ease;
        }
    }

    &.pointer-mode {
        :deep(.top-bar),
        :deep(.thumb-panel.bottom),
        :deep(.bottom-pagination),
        > .status-pannel {
            transition: opacity 0.22s ease, transform 0.22s ease;
        }

        &:not(.hover-top) > .top-bar-layer {
            opacity: 0 !important;
            transform: translateY(-10px);
            pointer-events: none !important;
        }

        /* 底部页码条与页目录一致：靠近底边才浮出 */
        &:not(.hover-thumb) :deep(.bottom-pagination) {
            opacity: 0 !important;
            pointer-events: none !important;
        }

        /* 页目录（底部缩略图栏）同样只在靠近底边时浮出 */
        &:not(.hover-thumb) :deep(.thumb-panel.bottom) {
            opacity: 0 !important;
            transform: translateY(100%);
            pointer-events: none !important;
        }

        &:not(.hover-bottom) > .status-pannel {
            opacity: 0 !important;
            transform: translateY(10px);
            pointer-events: none !important;
        }
    }

    /*
     * 沉浸模式：鼠标不在热区时收起顶栏和右下状态条。
     * 只在 pointer-mode（有精确指针的桌面环境）下生效，触屏保持常显。
     * 隐藏时同时关掉 pointer-events，避免看不见的按钮挡住翻页点击。
     */
    position: relative;
    flex-direction: row;
    align-items: center;
    height: 100%;
    width: 100%;

    :deep(.main-content) {
        height: 100%;
        width: 100%;
        flex-grow: 1;
        position: relative;
        display: flex;
        flex-direction: column;



        > .content {
            position: absolute;
            left: 0;
            top: 0;
            width: 100%;
            height: 100%;
        }
    }
    /*
     * 顶栏现在是 .reader-view 的直接子级，绝对定位，浮在内容之上。
     * TopBar 自己根样式是 position: relative，在绝对定位父级内部不影响外部布局。
     */
    /*
     * 顶栏外面强制套一层绝对定位。
     *
     * 直接给 .top-bar 写 absolute 反复失效（成因没查透：可能是组件内样式、
     * 也可能是别处 !important 覆盖）。这里让**外层**绝对定位，内层无论
     * relative / sticky / static 都只能落在这层内部，不可能再占外部文档流。
     */
    > .top-bar-layer {
        /*
         * fixed，不是 absolute。
         * absolute 仍然挂在本容器里，视口高度会被它挤小，图片居中位置随之变化
         * （表现：顶栏一出现，图片往上蹿）。fixed 相对视口定位，彻底脱离文档流，
         * 不参与任何容器的尺寸计算，图片位置自然不动。
         */
        position: fixed !important;
        top: 0;
        left: 0;
        right: 0;
        width: 100%;
        z-index: 10001;
        pointer-events: none;

        /* 层本身不接收事件，但里面的按钮要能点 */
        > :deep(.top-bar) {
            pointer-events: auto;
        }
    }

    > .panel {
        display: flex;
        align-items: center;
        justify-content: center;
        position: absolute;
        bottom: 2vh;
        right: 2vh;
        z-index: 10000;
        opacity: 0.5;
        transition: all 0.2s ease;
        &:hover {
            opacity: 1;
        }
        > .location {
            color: $reader_view_location_color;
            display: inline-block;
            font-size: 16px;
            line-height: 16px;
            margin-top: 2px;
        }
        .icon-container {
            position: relative;
            display: inline-block;
        }
        > .full-screen {
            cursor: pointer;
            margin-left: 5px;
            > svg {
                fill: $reader_view_full_screen_color;
                width: 26px;
                height: 26px;
            }
        }
    }
    
    /*
     * 右下角这一条（页码 + 放大）同样会被宿主的全局样式影响：
     * 18comic / joyacg 这类 Bootstrap 站点会给 div / span 设字体、行高、
     * 甚至 background，导致黑底没了、字号不对、间距错乱。
     * 这里和全屏按钮一样，把关键属性全部钉死。
     */
    > .status-pannel {
        z-index: 10000 !important;
        position: absolute !important;
        bottom: 0 !important;
        right: 0 !important;
        display: flex !important;
        flex-direction: row !important;
        align-items: center !important;
        opacity: 0.5 !important;
        background-color: black !important;
        background-image: none !important;
        padding: 3px 5px !important;
        margin: 0 !important;
        gap: 3px !important;
        border: 0 !important;
        border-radius: 0 !important;
        box-shadow: none !important;
        width: auto !important;
        height: auto !important;
        min-width: 0 !important;
        min-height: 0 !important;
        line-height: 1 !important;
        text-align: left !important;
        overflow: visible !important;
        pointer-events: auto !important;
        > .progress {
            display: flex !important;
            flex-direction: row !important;
            align-items: center !important;
            font-size: 11px !important;
            line-height: 11px !important;
            color: white !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
            font-weight: normal !important;
            letter-spacing: normal !important;
            white-space: nowrap !important;
        }
        /*
         * 宿主站点会对 <button> 施加全局样式（Bootstrap 的边框/内边距/字体、
         * 以及各种 button:not(:disabled) 规则）。nh / eh 上没有这类规则所以看着正常，
         * 到了 18comic / joyacg 就会变形：按钮被撑大、图标偏移、出现多余边框。
         * 这里把可能被覆盖的属性全部显式钉死。
         */
        > .full-screen {
            display: flex !important;
            flex-direction: row;
            align-items: center;
            justify-content: center;
            box-sizing: content-box !important;
            border: 0 !important;
            border-radius: 0 !important;
            background: transparent !important;
            padding: 0 !important;
            margin: 0 0 0 5px !important;
            min-width: 0 !important;
            min-height: 0 !important;
            width: 12px !important;
            height: 12px !important;
            font: inherit !important;
            line-height: 1 !important;
            text-transform: none !important;
            appearance: none !important;
            -webkit-appearance: none !important;
            box-shadow: none !important;
            outline: none !important;
            cursor: pointer;
            color: white;
            transition: color 0.2s ease;
            &:hover {
                color: $accent_color;
            }
            > svg {
                display: block !important;
                fill: currentColor;
                width: 12px !important;
                height: 12px !important;
            }
        }
    }
}
</style>
