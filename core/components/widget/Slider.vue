<template>
    <div
        class="slider"
        ref="slider"
        role="slider"
        tabindex="0"
        :aria-label="ariaLabel"
        :aria-valuemin="min"
        :aria-valuemax="max"
        :aria-valuenow="val"
        :aria-valuetext="`${val}${suffix || ''}`"
        @pointerdown="handlePointerDown"
        @pointermove="handlePointerMove"
        @pointerup="handlePointerEnd"
        @pointercancel="handlePointerEnd"
        @keydown="handleKeydown">
        <div class="track" aria-hidden="true"></div>
        <div class="fill" aria-hidden="true" :style="{ 'width': fillScale + '%' }"></div>
        <div
            class="thumb"
            aria-hidden="true"
            :style="{ 'left': fillScale + '%', 'width': isHolding ? '15px' : undefined, 'height': isHolding ? '15px' : undefined }">
        </div>
    </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'

const props = withDefaults(defineProps<{
    min: number
    max: number
    step?: number
    init: number
    ariaLabel?: string
    suffix?: string
    precision?: number
}>(), {
    step: 1,
    suffix: '',
})

const emit = defineEmits(['change'])

function decimalPlaces(value: number): number {
    if (!Number.isFinite(value)) return 0
    const text = String(value)
    if (text.includes('e-')) {
        return Number(text.split('e-')[1]) || 0
    }
    const dot = text.indexOf('.')
    return dot === -1 ? 0 : text.length - dot - 1
}

const precision = computed(() => {
    if (typeof props.precision === 'number' && Number.isFinite(props.precision)) {
        return Math.max(0, Math.min(6, props.precision))
    }
    return Math.max(decimalPlaces(props.step), decimalPlaces(props.init), decimalPlaces(props.min))
})

const val = ref(normalize(props.init))
const isHolding = ref(false)
const slider = ref<HTMLDivElement | null>(null)
let activePointerId: number | null = null

const fillScale = computed(() => {
    const span = props.max - props.min
    if (!Number.isFinite(span) || span <= 0) return 0
    return Math.max(0, Math.min(100, ((val.value - props.min) / span) * 100))
})

function normalize(raw: number): number {
    if (!Number.isFinite(raw)) return props.min
    const step = props.step > 0 ? props.step : 1
    const clamped = Math.min(props.max, Math.max(props.min, raw))
    const steps = Math.round((clamped - props.min) / step)
    const snapped = Math.min(props.max, Math.max(props.min, props.min + steps * step))
    return Number(snapped.toFixed(precision.value))
}

watch(() => props.init, newVal => {
    val.value = normalize(newVal)
})

watch(() => [props.min, props.max, props.step], () => {
    val.value = normalize(val.value)
})

function valueFromClientX(clientX: number): number {
    const rect = slider.value?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return val.value
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return props.min + ratio * (props.max - props.min)
}

function onChange(raw: number) {
    const next = normalize(raw)
    if (next === val.value) return
    val.value = next
    emit('change', next)
}

function handlePointerDown(e: PointerEvent) {
    if (e.button !== undefined && e.button !== 0) return
    activePointerId = e.pointerId
    isHolding.value = true
    slider.value?.focus()
    slider.value?.setPointerCapture?.(e.pointerId)
    onChange(valueFromClientX(e.clientX))
    e.preventDefault()
}

function handlePointerMove(e: PointerEvent) {
    if (!isHolding.value || activePointerId !== e.pointerId) return
    onChange(valueFromClientX(e.clientX))
    e.preventDefault()
}

function handlePointerEnd(e: PointerEvent) {
    if (activePointerId !== null && e.pointerId === activePointerId) {
        slider.value?.releasePointerCapture?.(e.pointerId)
    }
    activePointerId = null
    isHolding.value = false
}

function handleKeydown(e: KeyboardEvent) {
    const step = props.step > 0 ? props.step : 1
    let next: number | null = null
    switch (e.key) {
    case 'ArrowRight':
    case 'ArrowUp':
        next = val.value + step
        break
    case 'ArrowLeft':
    case 'ArrowDown':
        next = val.value - step
        break
    case 'PageUp':
        next = val.value + step * 10
        break
    case 'PageDown':
        next = val.value - step * 10
        break
    case 'Home':
        next = props.min
        break
    case 'End':
        next = props.max
        break
    default:
        return
    }
    e.preventDefault()
    e.stopPropagation()
    onChange(next)
}
</script>

<style lang="scss" scoped>
@import "../../style/_responsive";
@import "../../style/_variables";

.slider {
    position: relative;
    width: 200px;
    height: 20px;
    cursor: pointer;
    touch-action: none;
    user-select: none;
    border-radius: var(--eh-radius-xs, 4px);

    /* 视觉高度 20px，透明热区扩到 44px */
    &::before {
        content: '';
        position: absolute;
        left: 0;
        right: 0;
        top: -12px;
        bottom: -12px;
    }

    >.track {
        position: absolute;
        left: 0;
        height: 2px;
        width: 100%;
        top: 50%;
        transform: translateY(-50%);
        background: $slider_track_bg;
        border-radius: 2px;
    }

    >.fill {
        position: absolute;
        left: 0;
        height: 2px;
        width: 20%;
        top: 50%;
        transform: translateY(-50%);
        background: $slider_track_fill_color;
        border-radius: 2px;
    }

    >.thumb {
        position: absolute;
        width: 12px;
        height: 12px;
        top: 50%;
        border-radius: 50%;
        transform: translate(-50%, -50%);
        background: $slider_thumb_color;
        pointer-events: none;
        transition: width 0.1s ease, height 0.1s ease;
    }
}
</style>