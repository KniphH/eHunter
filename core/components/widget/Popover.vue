<template>
    <!--
        fixed 模式下 teleport 到 body：脱离祖先的 overflow 裁剪。
        顶栏需要横向滚动（overflow-x: auto），而 overflow 一旦非 visible，
        另一个轴也会被强制裁剪，绝对定位的下拉面板就会被切掉一半。
    -->
    <Teleport to="body" :disabled="!fixed">
        <Transition name="slide-fade">
            <div ref="popoverRef" class="popover" :class="{ 'popover-fixed': fixed }" v-if="active" :style="mergedStyle" @click.stop="">
                <slot></slot>
            </div>
        </Transition>
    </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps({
  active: Boolean,
  customStyle: Object,
  isCloseToRight: Boolean,
  /** 用 fixed 定位并 teleport 到 body，避免被祖先 overflow 裁剪 */
  fixed: Boolean,
  /** fixed 模式下的定位锚点元素 */
  anchor: Object,
})

const emit = defineEmits(['close'])

const popoverRef = ref<HTMLElement | null>(null)
const offsetX = ref(0)
const offsetY = ref(0)

const fixedStyle = ref<Record<string, string>>({})

watch(() => props.active, (open) => {
    if (!open || !props.fixed) {
        return
    }
    const el = props.anchor as HTMLElement | null
    if (!el) {
        return
    }
    const rect = el.getBoundingClientRect()
    fixedStyle.value = {
        left: `${Math.round(rect.left)}px`,
        top: `${Math.round(rect.bottom + 4)}px`,
    }
}, { immediate: true })

const mergedStyle = computed(() => {
    const base = { ...(props.customStyle || {}) }
    if (props.fixed) {
        return { ...base, ...fixedStyle.value }
    }
    return {
        ...base,
        transform: `translate(${offsetX.value}px, ${offsetY.value}px)`,
    }
})

function adjustToViewport() {
    const elem = popoverRef.value
    if (!elem) {
        return
    }
    const getBoundaryRect = (): DOMRect => {
        let current: HTMLElement | null = elem.parentElement
        while (current && current !== document.body) {
            const style = window.getComputedStyle(current)
            const hasClipX = style.overflowX !== 'visible'
            const hasClipY = style.overflowY !== 'visible'
            const hasClip = style.overflow !== 'visible' || hasClipX || hasClipY
            if (hasClip) {
                return current.getBoundingClientRect()
            }
            current = current.parentElement
        }
        return new DOMRect(0, 0, window.innerWidth, window.innerHeight)
    }

    const rect = elem.getBoundingClientRect()
    const boundary = getBoundaryRect()
    const gap = 8
    let dx = 0
    let dy = 0
    const maxRight = Math.min(window.innerWidth, boundary.right) - gap
    const minLeft = Math.max(0, boundary.left) + gap
    const maxBottom = Math.min(window.innerHeight, boundary.bottom) - gap
    const minTop = Math.max(0, boundary.top) + gap

    if (rect.right > maxRight) {
        dx = maxRight - rect.right
    }
    if (rect.left + dx < minLeft) {
        dx += minLeft - (rect.left + dx)
    }
    if (rect.bottom > maxBottom) {
        dy = maxBottom - rect.bottom
    }
    if (rect.top + dy < minTop) {
        dy += minTop - (rect.top + dy)
    }
    offsetX.value = dx
    offsetY.value = dy
}

function handleOuterClick(e: Event) {
    if (popoverRef.value && e.target instanceof Node && popoverRef.value.contains(e.target)) {
        return
    }
    emit('close')
}

// user a timer, avoiding call 'close' when 'open'
let timer: number | undefined

function stopOuterClickWatch(): void {
    document.removeEventListener('click', handleOuterClick, true)
    if (timer) {
        clearTimeout(timer)
        timer = undefined
    }
}

// 菜单开着时切卷 / 换阅读模式会卸载组件，此时 watch 的 oldVal 不会触发，
// document 上的捕获监听会连着已卸载的实例一起残留，后续每次点击都白跑一遍。
onBeforeUnmount(stopOuterClickWatch)

// user a timer, avoiding call 'close' when 'open'
onBeforeUnmount(stopOuterClickWatch)

watch(() => props.active, async (newVal, oldVal) => {
    if (newVal) {
        offsetX.value = 0
        offsetY.value = 0
        await nextTick()
        adjustToViewport()
        timer = window.setTimeout(() => {
            document.addEventListener('click', handleOuterClick, true);
        }, 100);
    }
    if (oldVal) {
        stopOuterClickWatch()
    }
})
</script>

<style lang="scss" scoped>
.popover {
    position: absolute;
    top: 100%;
    left: 0;

    /* teleport 到 body 后必须改 fixed，否则绝对定位找不到锚点 */
    &.popover-fixed {
        position: fixed;
        top: auto;
        z-index: 30000;
        margin: 0;
    }

    background: white;
    border-radius: 2px;
    color: black;
    box-shadow: 1px 1px 5px 1px rgba(0, 0, 0, 0.1);
    transition: all 0.3s ease;
    z-index: 1;
}
</style>
