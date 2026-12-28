<template>
<button
    type="button"
    class="circle-icon-button"
    :class="{ big: size == 'big' }"
    :aria-label="ariaLabel || titleContent || iconType"
    :title="titleContent"
    @click="$emit('click')">
    <span class="glyph" aria-hidden="true">
        <MenuIcon v-if="iconType == 'menu'" :class="{ rotate }"/>
        <CloseIcon v-if="iconType == 'close'" :class="{ rotate }"/>
        <ExpandIcon v-if="iconType == 'expand'" :class="{ rotate }"/>
        <LeftArrowIcon v-if="iconType == 'up_arrow'" class="rotate90"/>
        <AppsIcon v-if="iconType == 'apps'"/>
        <MoreVertIcon v-if="iconType == 'more_vert'"/>
        <MoreIcon v-if="iconType == 'more'"/>
        <EjectIcon v-if="iconType == 'eject'" :class="{ 'rotate180': !rotate }"/>
    </span>
</button>
</template>

<script setup lang="ts">
/// <reference types="vite-svg-loader" />
import MenuIcon from '../../assets/svg/menu.svg?component'
import ExpandIcon from '../../assets/svg/expand.svg?component'
import CloseIcon from '../../assets/svg/close.svg?component'
import LeftArrowIcon from '../../assets/svg/left_arrow.svg?component'
import AppsIcon from '../../assets/svg/apps.svg?component'
import MoreVertIcon from '../../assets/svg/more_vert.svg?component'
import MoreIcon from '../../assets/svg/more.svg?component'
import EjectIcon from '../../assets/svg/eject.svg?component'

withDefaults(defineProps<{
  iconType?: string // menu/close/expand/up_arrow/apps/more_vert/more/eject
  size?: string // normal, big
  rotate?: boolean
  titleContent?: string
  ariaLabel?: string
}>(), {
  size: 'normal',
  rotate: true,
})

defineEmits(['click'])
</script>

<style lang="scss" scoped>
@import "../../style/_responsive";
@import "../../style/_variables";

.circle-icon-button {
    /* 视觉仍是 26/36px，但点击热区固定 44×44px */
    position: relative;
    width: 44px;
    height: 44px;
    padding: 0;
    border: 0;
    background: transparent;
    border-radius: 50%;
    justify-content: center;
    align-items: center;
    display: flex;
    flex: 0 0 auto;
    cursor: pointer;
    user-select: none;
    -webkit-tap-highlight-color: transparent;

    &::before {
        content: '';
        position: absolute;
        width: 26px;
        height: 26px;
        border-radius: 50%;
        background: $top_bar_float_btn_bg;
        transition: background var(--eh-duration-normal, 200ms) ease;
    }

    .glyph {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 26px;
        height: 26px;
        pointer-events: none;
    }

    &.big {
        &::before {
            width: 36px;
            height: 36px;
        }
        .glyph {
            width: 36px;
            height: 36px;
        }
    }

    > .glyph > svg {
        fill: $top_bar_float_btn_icon_color;
        height: 18px;
        width: 18px;
        transition: fill var(--eh-duration-normal, 200ms) ease, transform var(--eh-duration-normal, 200ms) ease;
        &.rotate {
            transform: rotate(90deg);
        }
        &.rotate90 {
            transform: rotate(90deg);
        }
        &.rotate180 {
            transform: rotate(180deg);
        }
        &.rotateMinus90 {
            transform: rotate(-90deg);
        }
        &.rotateMinus180 {
            transform: rotate(-180deg);
        }
    }

    &:hover {
        &::before {
            background: $top_bar_float_btn_hover_bg;
        }
        > .glyph > svg {
            fill: $top_bar_float_btn_hover_icon_color;
        }
    }

    &:active {
        &::before {
            background: $top_bar_float_btn_active_bg;
        }
        > .glyph > svg {
            fill: $top_bar_float_btn_active_icon_color;
        }
    }
}
</style>