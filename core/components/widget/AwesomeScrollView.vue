<template>
    <div ref="asv" :class="['awesome-scroll-view', 'scrollbar', `axis-${axis}`, { isHidden: isHidden }]">
        <slot></slot>
    </div>
</template>

<script setup lang="ts">
// awesome scroll view for chrome(-webkit)
import BezierEasing from '../../utils/bezier-easing.js'
import { ref, onMounted, onUnmounted } from 'vue'

const emit = defineEmits(['topIn', 'topLeave'])

const props = withDefaults(defineProps<{
    color?: string,
    isHidden?: boolean,
    offsetInterval?: number,
    onScrollStopped?: (pos: number) => void,
    listenScroll?: boolean,
    axis?: 'x' | 'y',
    /**
     * 滚动交给文档（window）而不是这个 div。
     * 移动浏览器只给根滚动器地址栏收起这类原生能力，内滚容器没有，
     * 所以触屏设备上阅读器要改成这个模式。见 core/style/_doc-scroll.scss。
     */
    documentScroll?: boolean,
}>(), {
    color: 'rgba(0,0,0,0.4)',
    isHidden: false,
    offsetInterval: 150,
    onScrollStopped: (pos: number) => { },
    listenScroll: false,
    axis: 'y',
    documentScroll: false,
})

const asv = ref<HTMLDivElement | null>(null)

let isAtTop = true
let scrollRAFId = 0
/** 滚动停止判定定时器：最后一次 scroll 事件后静止 offsetInterval 才触发 */
let stopTimer = 0

function updateTopState(position: number) {
    const nextIsAtTop = position <= 0
    if (nextIsAtTop === isAtTop) {
        return
    }
    isAtTop = nextIsAtTop
    if (nextIsAtTop) {
        emit('topIn')
        return
    }
    emit('topLeave')
}

/** 当前滚动位置（统一内部滚动与文档滚动两种来源） */
function currentPosition(): number {
    if (!asv.value) {
        return 0
    }
    const inner = props.axis === 'y' ? asv.value.scrollTop : asv.value.scrollLeft
    /*
     * 内部容器滚不动时退回文档滚动。
     *
     * documentScroll 这个标志是按站点/模式推断出来的，但手机上实际由谁滚动
     * 并不总是和推断一致：有些机型/浏览器把滚动交给文档，容器的 scrollTop 恒为 0。
     * 那样容器滚动监听会一直认为「位置没变」，永远不判定为停止，
     * onScrollStopped 一次都不触发 —— 页码就冻在进入时的那一页。
     *
     * 这里以实际滚动量为准：内部有位移就用内部，否则看文档。
     */
    if (inner > 0) {
        return inner
    }
    if (props.documentScroll) {
        const top = asv.value.getBoundingClientRect().top + window.scrollY
        return Math.max(0, Math.round(window.scrollY - top))
    }
    return inner
}

/**
 * 事件驱动的停止判定：scroll 事件本身就是「正在滚动」的信号，
 * 每次触发都重置静止定时器，静止 offsetInterval 后才回调一次。
 * 空闲时没有任何定时器或轮询回调。
 */
function scheduleScrollStopped(): void {
    if (stopTimer) {
        window.clearTimeout(stopTimer)
    }
    stopTimer = window.setTimeout(() => {
        stopTimer = 0
        props.onScrollStopped(currentPosition())
    }, props.offsetInterval)
}

/** 内部容器滚动：scroll 事件不冒泡，必须直接挂在滚动容器上 */
function onInnerScroll(): void {
    if (!asv.value) {
        return
    }
    if (props.axis === 'y') {
        updateTopState(currentPosition())
    }
    scheduleScrollStopped()
}

/** 文档滚动（移动端根滚动器 / 容器滚不动时的兜底） */
function onDocumentScroll(): void {
    if (!asv.value) {
        return
    }
    if (props.axis === 'y') {
        updateTopState(currentPosition())
    }
    scheduleScrollStopped()
}

onMounted(() => {
    if (!asv.value || !props.listenScroll) {
        return
    }
    const initialPosition = currentPosition()
    if (props.axis === 'y') {
        isAtTop = initialPosition <= 0
        if (isAtTop) {
            emit('topIn')
        }
    }
    /*
     * 两种滚动来源都听，谁动都算一次，共用同一个静止定时器：
     * 1) 容器自身的 scroll 事件（内部滚动，scroll 不冒泡，必须直接挂容器）；
     * 2) window 的 scroll 事件（手机上实际滚动发生在文档、容器 scrollTop 恒为 0
     *    的兜底情况，只听容器会永远判定不出停止，页码冻住）。
     * 旧实现额外跑了一个 50ms setInterval 轮询位置，空闲时也持续产生回调；
     * scroll 事件本身就是变化信号，轮询可以整体去掉。
     */
    asv.value.addEventListener('scroll', onInnerScroll, { passive: true })
    window.addEventListener('scroll', onDocumentScroll, { passive: true })
})

onUnmounted(() => {
    if (scrollRAFId) {
        window.cancelAnimationFrame(scrollRAFId)
        scrollRAFId = 0
    }
    if (stopTimer) {
        window.clearTimeout(stopTimer)
        stopTimer = 0
    }
    asv.value?.removeEventListener('scroll', onInnerScroll)
    window.removeEventListener('scroll', onDocumentScroll)
})

function scrollTo(offset: number, duration: number, axis: 'y' | 'x' = 'y') {
    const effectiveAxis = axis || props.axis
    if (!asv.value) {
        return
    }
    if (scrollRAFId) {
        window.cancelAnimationFrame(scrollRAFId)
        scrollRAFId = 0
    }
    if (props.documentScroll) {
        // 文档模式下 offset 直接是「文档绝对 Y」：内部滚动用的是
        // 「相对本容器的距离」，两套坐标不能混用，调用方按模式分别换算。
        const target = Math.max(0, offset)
        if (duration <= 0) {
            window.scrollTo(0, target)
            return
        }
        const startValue = window.scrollY
        const diff = target - startValue
        if (Math.abs(diff) < 0.5) {
            return
        }
        let start = 0
        const easing = BezierEasing(0.61, 0.29, 0.3, 0.97)
        scrollRAFId = window.requestAnimationFrame(function step(timestamp) {
            if (!start) start = timestamp
            const time = timestamp - start
            const percent = Math.min(time / duration, 1)
            window.scrollTo(0, startValue + diff * easing(percent))
            if (time < duration) {
                scrollRAFId = window.requestAnimationFrame(step)
                return
            }
            scrollRAFId = 0
        })
        return
    }
    if (duration <= 0) {
        if (effectiveAxis === 'y') {
            asv.value.scrollTop = offset
        } else {
            asv.value.scrollLeft = offset
        }
        return
    }
    const startValue = effectiveAxis === 'y' ? asv.value.scrollTop : asv.value.scrollLeft
    const diff = offset - startValue
    if (Math.abs(diff) < 0.5) {
        return
    }
    let start = 0
    const easing = BezierEasing(0.61, 0.29, 0.3, 0.97)
    scrollRAFId = window.requestAnimationFrame(function step(timestamp) {
        if (!asv.value) {
            scrollRAFId = 0
            return
        }
        if (!start) start = timestamp
        const time = timestamp - start
        const percent = Math.min(time / duration, 1)
        const next = startValue + diff * easing(percent)
        if (effectiveAxis === 'y') {
            asv.value.scrollTop = next
        } else {
            asv.value.scrollLeft = next
        }
        if (time < duration) {
            scrollRAFId = window.requestAnimationFrame(step)
            return
        }
        scrollRAFId = 0
    })
}

defineExpose({
    scrollTo
})
</script>

<style lang="scss" scoped>
.awesome-scroll-view {
    position: relative;
    overflow-y: overlay;
    overflow-x: hidden;
    display: flex;
    flex-direction: column;

    &.axis-x {
        overflow-y: hidden;
        overflow-x: overlay;
        flex-direction: row;
    }

    &.scrollbar {
        transition: opacity 0.3s ease;

        &::-webkit-scrollbar {
            width: 8px;
            height: 8px;
            background: transparent;
        }

        &::-webkit-scrollbar-track {
            background: transparent;
        }

        &::-webkit-scrollbar-thumb {
            border-radius: 999px;
            border: 2px solid transparent;
            background-clip: padding-box;
            background-color: rgba(255, 255, 255, 0);
            transition: background-color 0.2s ease;
        }

        &:hover::-webkit-scrollbar-thumb {
            background-color: rgba(255, 255, 255, 0.46);
        }
    }

    &.axis-y {
        scrollbar-width: thin;
        scrollbar-color: rgba(255, 255, 255, 0) transparent;
    }

    &.axis-y:hover {
        scrollbar-color: rgba(255, 255, 255, 0.46) transparent;
    }

    &.axis-x {
        scrollbar-width: thin;
        scrollbar-color: rgba(255, 255, 255, 0) transparent;
    }

    &.axis-x:hover {
        scrollbar-color: rgba(255, 255, 255, 0.46) transparent;
    }
}
</style>
