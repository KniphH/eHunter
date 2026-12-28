<template>
    <Transition name="slide-fade">
        <div ref="popoverRef" class="popover" v-if="active" :style="mergedStyle" :data-modal-ignore="true" @click.stop="">
                <slot></slot>
        </div>
    </Transition>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch, type CSSProperties } from 'vue'
import { hasOpenModal } from '../../utils/modalManager'

const props = defineProps({
  active: Boolean,
  customStyle: Object,
  isCloseToRight: Boolean,
  // 弹窗内部又 teleport 出一个模态对话框（如 PopSlider 的校验错误提示）时，
  // 该对话框在 DOM 上位于 popoverRef 之外，点它会被误判成「点了外面」而关掉 popover。
  // 对话框打开期间置 true，临时挂起外部点击关闭。
  ignoreOuterClick: Boolean,
})

const emit = defineEmits(['close'])

const popoverRef = ref<HTMLElement | null>(null)
const offsetX = ref(0)
const offsetY = ref(0)
const anchorLeft = ref(0)
const anchorTop = ref(0)

function marginValue(style: Record<string, any> | undefined, key: string): number {
    const raw = style?.[key]
    if (typeof raw === 'number') return raw
    const parsed = parseFloat(String(raw || '0'))
    return Number.isFinite(parsed) ? parsed : 0
}

const mergedStyle = computed<CSSProperties>(() => {
    const custom = { ...(props.customStyle || {}) } as Record<string, any>
    const marginLeft = marginValue(custom, 'margin-left')
    const marginTop = marginValue(custom, 'margin-top')
    delete custom['margin-left']
    delete custom['margin-top']
    return {
        ...custom,
        position: 'fixed',
        left: `${anchorLeft.value}px`,
        top: `${anchorTop.value}px`,
        transform: `translate(${offsetX.value + marginLeft}px, ${offsetY.value + marginTop}px)`,
    } as CSSProperties
})

function adjustToViewport() {
    const elem = popoverRef.value
    if (!elem) {
        return
    }
    const rect = elem.getBoundingClientRect()
    const gap = 8
    let dx = 0
    let dy = 0
    const maxRight = window.innerWidth - gap
    const minLeft = gap
    const maxBottom = (window.visualViewport?.height || window.innerHeight) - gap
    const minTop = gap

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
    if (props.ignoreOuterClick) {
        return
    }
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

function handleEscape(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
        // 模态弹窗打开时由模态栈优先处理 Esc（例如 PopSlider 的校验错误弹窗），
        // 避免连带关闭下层 popover。
        if (hasOpenModal()) {
            return
        }
        e.stopPropagation()
        emit('close')
    }
}

watch(() => props.active, async (newVal, oldVal) => {
    if (newVal) {
        offsetX.value = 0
        offsetY.value = 0
        window.addEventListener('keydown', handleEscape, true)
        await nextTick()
        const anchor = popoverRef.value?.parentElement
        if (anchor) {
            const rect = anchor.getBoundingClientRect()
            anchorLeft.value = rect.left
            anchorTop.value = rect.bottom
        }
        // 先让 fixed 的 left/top 落到 DOM，再量实际尺寸做视口夹取，
        // 否则读到的是旧位置，移动端右侧/底部菜单会直接溢出屏幕。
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
        window.removeEventListener('keydown', handleEscape, true)
        stopOuterClickWatch()
    }
})
onBeforeUnmount(() => window.removeEventListener('keydown', handleEscape, true))
</script>

<style lang="scss" scoped>
.popover {
    position: fixed;
    top: 0;
    left: 0;
    background: var(--eh-color-surface, #fff);
    border-radius: var(--eh-radius-sm, 6px);
    color: var(--eh-color-text, #1d2b3f);
    box-shadow: var(--eh-shadow-md);
    transition: opacity var(--eh-duration-normal, 200ms) ease;
    z-index: var(--eh-z-dropdown, 300);
    max-width: calc(100vw - 24px);
}
</style>
