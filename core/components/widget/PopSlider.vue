<template>
  <popover class="PopSlider" :active="active" :custom-style="{ maxWidth: 'min(92vw, 360px)' }" :ignore-outer-click="showErrDialog" @close="emit('close')">
    <div class="content" @keydown="stopArrowEvent">
      <input ref="inputElem" class="value" type="number" inputmode="decimal" :aria-label="ariaLabel || i18n.valueInputLabel" @keydown="watchKeyboard" v-model="value">
      <slider class="slider" :min="min" :max="max" :step="step" :precision="precision" :init="init" :aria-label="ariaLabel || i18n.valueInputLabel"
        @change="emitChange"></slider>
      <flat-button class="button" :label="i18n.confirm" type="positive" @click="handleClick"></flat-button>
    </div>
    <SimpleDialog :title="i18n.tips" :active="showErrDialog" :md-text="errText" @close="() => showErrDialog = false" />
  </popover>
</template>

<script setup lang="ts">
import Popover from './Popover.vue'
import Slider from './Slider.vue'
import FlatButton from './FlatButton.vue'
import SimpleDialog from './SimpleDialog.vue'
import { i18n } from '../../store/i18n'
import { ref, watch, computed } from 'vue'

const props = withDefaults(defineProps<{
  active: boolean
  min: number
  max: number
  step: number
  init: number
  isFloat: boolean
  precision?: number
  ariaLabel?: string
}>(), {
  step: 1,
  isFloat: false
})

const emit = defineEmits(['close', 'change'])

const value = ref(props.init)
const inputElem = ref<HTMLInputElement | null>(null)
const showErrDialog = ref(false)
const errText = computed(() => {
  return i18n.value.numberInputTip.replace('{{min}}', props.min).replace('{{max}}', props.max)
})

watch(() => props.init, (newVal) => {
  value.value = newVal
})

function handleClick() {
  // 只有输入合法、成功提交后才关闭弹层；越界时保留弹层并弹出错误提示。
  // 否则错误 SimpleDialog 嵌在 popover 默认插槽里，会随 popover 一起被 v-if 销毁，永远不可见。
  if (handleInput()) {
    emit('close')
  }
}

function emitChange(val) {
  emit('change', val)
}

// 返回是否校验通过并已提交。越界 / 非有限数时回写初始值并展示错误，返回 false。
function handleInput(): boolean {
  inputElem.value!.blur()
  const num = Number(value.value)
  if (!Number.isFinite(num)) {
    value.value = props.init
    showErrDialog.value = true
    return false
  }
  const normalized = props.isFloat ? num : Math.floor(num)
  if (normalized < props.min || normalized > props.max) {
    value.value = props.init
    showErrDialog.value = true
    return false
  }
  value.value = normalized
  emitChange(normalized)
  return true
}

function watchKeyboard(e) {
  if (e.key === 'Enter') {
    handleInput()
  }
}

function stopArrowEvent(e) {
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.stopPropagation()
  }
}
</script>

<style lang="scss" scoped>
input::-webkit-outer-spin-button,
input::-webkit-inner-spin-button {
  /* display: none; <- Crashes Chrome on hover */
  -webkit-appearance: none;
  margin: 0;
  /* <-- Apparently some margin are still there even though it's hidden */
}

input[type=number] {
  -moz-appearance: textfield;
  /* Firefox */
}

div {
  display: flex;
}

.PopSlider {
  >.content {
    padding: 7px 10px 7px 15px;
    align-items: center;

    >.button {
      margin-left: 8px;
    }

    >.value {
      background: transparent;
      border: 1px solid transparent;
      border-radius: var(--eh-radius-xs, 4px);
      min-width: 44px;
      width: 44px;
      min-height: 32px;
      padding: 2px 4px;
      color: #18794e;
      margin-right: 7px;
      font-size: var(--eh-font-size-sm, 13px);
      text-align: center;

      &:focus {
        border-color: var(--eh-color-border-strong, #b8c6d5);
        color: var(--eh-color-text, #1d2b3f);
      }
    }
  }
}
</style>
