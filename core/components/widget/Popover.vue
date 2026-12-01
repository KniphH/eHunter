<template>
    <Transition name="slide-fade">
        <div ref="popoverRef" class="popover" v-if="active" :style="mergedStyle" @click.stop="">
                <slot></slot>
        </div>
    </Transition>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps({
  active: Boolean,
  customStyle: Object,
  isCloseToRight: Boolean,
})

const emit = defineEmits(['close'])

const popoverRef = ref<HTMLElement | null>(null)
const offsetX = ref(0)
const offsetY = ref(0)

const mergedStyle = computed(() => {
    return {
        ...(props.customStyle || {}),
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
    /*
     * 判断"点在内部"必须走 composedPath，不能只看 e.target。
     *
     * 整个 UI 挂在 Shadow DOM 里（src/main.ts 的 attachShadow）。事件跨出 shadow
     * 边界时，外层监听看到的 e.target 会被**重定向成宿主元素**，
     * `popoverRef.contains(宿主)` 永远是 false —— 于是点 popover 内部的任何东西
     * 都被判成"点了外面"，下拉立刻 emit('close')。
     *
     * 最直接的受害者是 PopSlider 的数字输入框：点一下就被卸载，数字永远输不进去。
     * composedPath() 会给出未重定向的原始路径，里面能找到 popover 本身。
     */
    const path = typeof e.composedPath === 'function' ? e.composedPath() : []
    if (popoverRef.value && path.indexOf(popoverRef.value) >= 0) {
        return
    }
    if (popoverRef.value && e.target instanceof Node && popoverRef.value.contains(e.target)) {
        return
    }
    emit('close')
}

// user a timer, avoiding call 'close' when 'open'
let timer: number | undefined

function stopOuterClickWatch(): void {
    document.removeEventListener('click', handleOuterClick, false)
    if (timer) {
        clearTimeout(timer)
        timer = undefined
    }
}

// 菜单开着时切卷 / 换阅读模式会卸载组件，此时 watch 的 oldVal 不会触发，
// document 上的监听会连着已卸载的实例一起残留，后续每次点击都白跑一遍。
onBeforeUnmount(stopOuterClickWatch)

watch(() => props.active, async (newVal, oldVal) => {
    if (newVal) {
        offsetX.value = 0
        offsetY.value = 0
        await nextTick()
        adjustToViewport()
        timer = window.setTimeout(() => {
            /*
             * 用冒泡阶段（false）而不是捕获阶段（true）。
             *
             * 捕获阶段的监听先于触发按钮自己的 @click 执行，于是"再点一次按钮想收起来"
             * 会变成：捕获里 emit close（active=false）→ 事件继续到按钮 → onSelect 取反
             * → active 又变回 true。Vue 批量更新后 newVal === oldVal，watch 不触发，
             * 结果就是第二下点击毫无反应，只能点别处才能关。
             * 冒泡阶段让按钮先处理自己，document 再兜底关掉"点在别处"的情况。
             */
            document.addEventListener('click', handleOuterClick, false);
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
    background: white;
    border-radius: 2px;
    color: black;
    box-shadow: 1px 1px 5px 1px rgba(0, 0, 0, 0.1);
    transition: all 0.3s ease;
    z-index: 1;
}
</style>
