<template>
    <button
        type="button"
        :class="['flat-button', mode, type]"
        :disabled="disabled"
        @click="handleClick">{{ label }}</button>
</template>

<script setup lang="ts">
withDefaults(defineProps<{
    label?: string
    mode?: string // mode: [inline, default]
    type?: string // mode: [plain, negative, positive, warning]
    disabled?: boolean
}>(), {
    mode: 'default',
    type: 'plain',
    disabled: false,
})

const emit = defineEmits(['click'])

function handleClick(e: MouseEvent) {
    emit('click', e)
}
</script>

<style lang="scss" scoped>
@import "../../style/_responsive";
@import "../../style/_variables";
$color: $flat_button_plain_color;

.flat-button {
    display: inline-flex;
    flex-direction: row;
    align-items: center;
    justify-content: center;
    border: 0;
    background: transparent;
    font: inherit;
    font-size: 14px;
    line-height: 1.2;
    min-height: 36px;
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
    border-radius: var(--eh-radius-sm, 6px);
    transition: color var(--eh-duration-fast, 120ms) ease, background-color var(--eh-duration-fast, 120ms) ease;

    &:disabled,
    &[aria-disabled="true"] {
        opacity: 0.5;
        cursor: not-allowed;
        pointer-events: none;
    }

    &.default {
        padding: 8px 12px;
    }

    &.inline {
        margin-left: 10px;
        padding: 8px 10px;
    }

    &.plain {
        color: $flat_button_plain_color;

        &:hover {
            color: $flat_button_plain_light_color;
            background: var(--eh-color-accent-soft, #e8f4ed);
        }

        &:active {
            color: $flat_button_plain_dark_color;
        }
    }

    &.positive {
        color: $flat_button_positive_color;

        &:hover {
            color: $flat_button_positive_light_color;
        }

        &:active {
            color: $flat_button_positive_dark_color;
        }
    }

    &.negative {
        color: $flat_button_negative_color;

        &:hover {
            color: $flat_button_negative_light_color;
        }

        &:active {
            color: $flat_button_negative_dark_color;
        }
    }

    &.warning {
        color: $flat_button_warning_color;

        &:hover {
            color: $flat_button_warning_light_color;
            background: var(--eh-color-danger-soft, #fdecea);
        }

        &:active {
            color: $flat_button_warning_dark_color;
        }
    }
}

@media only screen and (max-width: 767px) {
    .flat-button {
        min-height: 40px;
    }
}
</style>