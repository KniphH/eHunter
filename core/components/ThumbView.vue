<template>
    <div ref="root" class="thumb-view">
        <div
            v-if="thumbInfo"
            class="thumb-stage"
            :class="isSpirit ? 'thumb-stage-spirit' : 'thumb-stage-image'"
            :style="stageStyle">
            <div
                v-if="isSpirit"
                class="thumb-sprite"
                :style="spriteStyle"></div>
            <img v-else class="thumb-image" :src="thumbInfo.src" alt="" draggable="false" />
        </div>
        <div v-else-if="fallbackText" class="thumb-fallback">{{ fallbackText }}</div>
    </div>
</template>

<script lang="ts">
/*
 * 模块级共享 ResizeObserver 必须放在普通 <script> 块里：
 * <script setup> 的顶层声明会被编译进每个组件实例的 setup()，
 * 写在那里的「单例」变量每个 ThumbView 实例都会重新初始化，无法跨实例共享。
 * 所有 SPIRIT 缩略图共用这一个观察者，回调按 root 元素分发。
 */
let sharedResizeObserver: ResizeObserver | null = null
const resizeCallbacks = new WeakMap<HTMLElement, () => void>()

function getSharedResizeObserver(): ResizeObserver | null {
    if (sharedResizeObserver || typeof ResizeObserver === 'undefined') {
        return sharedResizeObserver
    }
    sharedResizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
            const callback = resizeCallbacks.get(entry.target as HTMLElement)
            if (callback) {
                callback()
            }
        }
    })
    return sharedResizeObserver
}

function observeThumbRoot(root: HTMLElement, onResize: () => void): void {
    const observer = getSharedResizeObserver()
    if (!observer) {
        return
    }
    resizeCallbacks.set(root, onResize)
    observer.observe(root)
}

function unobserveThumbRoot(root: HTMLElement): void {
    sharedResizeObserver?.unobserve(root)
    resizeCallbacks.delete(root)
}
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ThumbMode, type ThumbInfo } from '../model/model'

const defaultThumbWidth = 100
const defaultThumbHeight = 144

const props = defineProps<{
    thumbInfo: ThumbInfo | null | undefined
    fallbackText?: string
}>()

const root = ref<HTMLElement | null>(null)
const containerWidth = ref(0)
const containerHeight = ref(0)

const isSpirit = computed(() => props.thumbInfo?.mode === ThumbMode.SPIRIT)

const thumbWidth = computed(() => {
    const width = props.thumbInfo?.width || 0
    return width > 0 ? width : defaultThumbWidth
})

const thumbHeight = computed(() => {
    const height = props.thumbInfo?.height || 0
    return height > 0 ? height : defaultThumbHeight
})

const stageScale = computed(() => {
    if (containerWidth.value <= 0 || containerHeight.value <= 0) {
        return 1
    }
    const widthScale = containerWidth.value / thumbWidth.value
    const heightScale = containerHeight.value / thumbHeight.value
    const scale = Math.min(widthScale, heightScale)
    return Number.isFinite(scale) && scale > 0 ? scale : 1
})

// SPIRIT 雪碧图需要按容器尺寸做 transform 缩放裁切；
// IMG 模式舞台直接铺满容器，由 <img> 的 object-fit 适配，不依赖测量。
const stageStyle = computed(() => {
    if (!isSpirit.value) {
        return {}
    }
    return {
        width: `${thumbWidth.value}px`,
        height: `${thumbHeight.value}px`,
        transform: `scale(${stageScale.value})`,
    }
})

const spriteStyle = computed(() => {
    const offset = props.thumbInfo?.offset || 0
    const src = props.thumbInfo?.src || ''
    return {
        background: `transparent url(${src}) -${offset}px 0 no-repeat`,
    }
})

function updateContainerSize() {
    if (!root.value) {
        return
    }
    containerWidth.value = root.value.clientWidth
    containerHeight.value = root.value.clientHeight
}

// SPIRIT 模式的尺寸观察走普通 <script> 块里的模块级共享 RO（见文件顶部）；
// IMG 模式不注册任何观察。
function observeRoot() {
    if (!root.value || !isSpirit.value) {
        return
    }
    observeThumbRoot(root.value, updateContainerSize)
}

function unobserveRoot() {
    if (!root.value) {
        return
    }
    unobserveThumbRoot(root.value)
}

onMounted(() => {
    // 先同步量一次，避免首帧 scale=1 闪一下；随后交给共享 RO 跟随变化
    updateContainerSize()
    observeRoot()
})

// 同一实例的模式在运行时切换时，重新决定是否需要观察
watch(isSpirit, () => {
    unobserveRoot()
    observeRoot()
})

onBeforeUnmount(() => {
    unobserveRoot()
})
</script>

<style lang="scss" scoped>
.thumb-view {
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;

    > .thumb-stage {
        flex-shrink: 0;
        transform-origin: center center;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;

        > .thumb-sprite,
        > .thumb-image {
            width: 100%;
            height: 100%;
            display: block;
        }

        > .thumb-image {
            object-fit: contain;
        }

        // IMG 模式不做 JS 缩放：舞台直接铺满，图片 object-fit 居中适配
        &.thumb-stage-image {
            width: 100%;
            height: 100%;
        }
    }

    > .thumb-fallback {
        width: 100%;
        height: 100%;
        display: flex;
        flex-direction: row;
        align-items: center;
        justify-content: center;
        text-align: center;
    }
}
</style>
