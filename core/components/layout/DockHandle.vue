<template>
  <button
    type="button"
    class="dock-handle"
    :class="{ armed }"
    :aria-label="ariaLabel"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @keydown="onKeydown"
  >
    <slot>{{ label }}</slot>
  </button>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { createGestureActivator, type GestureStartPayload } from '../../utils/layoutGesture'

const props = withDefaults(defineProps<{
    label?: string
    ariaLabel?: string
    longPressMs?: number
}>(), {
    label: 'EHUNTER',
    ariaLabel: 'Dock handle',
    longPressMs: 500,
})

const emit = defineEmits<{
    (e: 'drag-start', payload: GestureStartPayload): void
    (e: 'dock-step', delta: number): void
}>()

const armed = ref(false)

const activator = createGestureActivator({
    longPressMs: props.longPressMs,
    onActivate: (payload) => {
        armed.value = true
        emit('drag-start', payload)
    },
})

function onPointerDown(event: PointerEvent) {
    armed.value = false
    const target = event.currentTarget as HTMLElement | null
    if (target && typeof target.setPointerCapture === 'function') {
        target.setPointerCapture(event.pointerId)
    }
    activator.onPointerDown(event)
}

function onPointerMove(event: PointerEvent) {
    activator.onPointerMove(event)
}

function onPointerUp(event?: PointerEvent) {
    armed.value = false
    if (event) {
        const target = event.currentTarget as HTMLElement | null
        if (target && target.hasPointerCapture?.(event.pointerId)) {
            target.releasePointerCapture(event.pointerId)
        }
    }
    activator.onPointerUp()
}

function onPointerCancel(event?: PointerEvent) {
    armed.value = false
    if (event) {
        const target = event.currentTarget as HTMLElement | null
        if (target && target.hasPointerCapture?.(event.pointerId)) {
            target.releasePointerCapture(event.pointerId)
        }
    }
    activator.onPointerCancel()
}

function onKeydown(event: KeyboardEvent) {
    // 键盘替代：方向键/Enter/Space 在左→右→底之间循环停靠位置
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        emit('dock-step', 1)
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault()
        emit('dock-step', -1)
    }
}
</script>

<style lang="scss" scoped>
@import '../../style/_variables';

.dock-handle {
  appearance: none;
  border: 0;
  color: white;
  background: transparent;
  width: 100%;
  height: 100%;
  min-height: 40px;
  font-weight: 700;
  letter-spacing: 0.08em;
  cursor: grab;
  touch-action: none;
  transition: background-color 0.2s ease;
  &:hover {
    background: rgba(255, 255, 255, 0.08);
  }
  &.armed {
    background: rgba(0, 0, 0, 0.2);
  }
  &:active {
    cursor: grabbing;
  }
}
</style>
