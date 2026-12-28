<template>
    <div class="drop-option">
        <button
            ref="triggerRef"
            type="button"
            class="trigger"
            aria-haspopup="listbox"
            :aria-expanded="active ? 'true' : 'false'"
            :aria-label="ariaLabel || String(curValName)"
            @click="onSelect"
            @keydown="onTriggerKeydown">
            <span class="text clickable no-select">{{ curValName }}</span>
            <DropDownIcon class="icon-drop-down clickable no-select" aria-hidden="true" />
        </button>
        <popover :active="active" :custom-style="{ 'margin-left': '7px', 'margin-top': '4px' }" @close="onClose">
            <div
                ref="optionsRef"
                class="options no-select"
                role="listbox"
                :aria-label="ariaLabel || String(curValName)"
                @keydown="onOptionsKeydown">
                <button
                    type="button"
                    class="item"
                    role="option"
                    v-for="(item, index) in list"
                    :key="item.name || item.i18nKey"
                    :aria-selected="item.val == curVal ? 'true' : 'false'"
                    @click="onClick(index)">
                    <span>{{ item.i18nKey ? i18n[item.i18nKey] : item.name }}</span>
                </button>
            </div>
        </popover>
    </div>
</template>

<script setup lang="ts">
import DropDownIcon from '../../assets/svg/drop_down.svg?component'
import Popover from './Popover.vue'
import { i18n } from '../../store/i18n'
import { ref, computed, nextTick } from 'vue'

interface ListItem {
    name?: string
    abbrName?: string
    i18nKey?: string
    abbrI18nKey?: string
    val: string | number
}

const props = withDefaults(defineProps<{
    list: Array<ListItem>,
    curVal: string | number,
    formatCurValByList?: boolean,
    useAbbrName?: boolean,
    ariaLabel?: string,
}>(), {
    formatCurValByList: false,
    useAbbrName: false
})

const emit = defineEmits(['change'])

const active = ref(false)
const triggerRef = ref<HTMLButtonElement | null>(null)
const optionsRef = ref<HTMLDivElement | null>(null)

function onSelect() {
    active.value = !active.value
    if (active.value) {
        nextTick(() => {
            const selected = optionsRef.value?.querySelector<HTMLButtonElement>('button[aria-selected="true"]')
            const first = optionsRef.value?.querySelector<HTMLButtonElement>('button.item')
            ;(selected || first)?.focus()
        })
    }
}

function onClose() {
    active.value = false
    triggerRef.value?.focus()
}

function onTriggerKeydown(e: KeyboardEvent) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        if (!active.value) onSelect()
    }
}

function moveOption(delta: number) {
    const items = Array.from(optionsRef.value?.querySelectorAll<HTMLButtonElement>('button.item') || [])
    if (items.length === 0) return
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    items[(current + delta + items.length) % items.length].focus()
}

function onOptionsKeydown(e: KeyboardEvent) {
    if (e.key === 'ArrowDown') {
        e.preventDefault()
        moveOption(1)
    } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        moveOption(-1)
    } else if (e.key === 'Home') {
        e.preventDefault()
        optionsRef.value?.querySelector<HTMLButtonElement>('button.item')?.focus()
    } else if (e.key === 'End') {
        e.preventDefault()
        const items = optionsRef.value?.querySelectorAll<HTMLButtonElement>('button.item')
        items?.[items.length - 1]?.focus()
    } else if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
    }
}

function onClick(index) {
    active.value = false
    emit('change', props.list[index].val, index)
    triggerRef.value?.focus()
}

const curValName = computed(() => {
    if (props.formatCurValByList) {
        for (let item of props.list) {
            if (item.val == props.curVal) {
                if (props.useAbbrName && item.abbrI18nKey) {
                    return i18n.value[item.abbrI18nKey]
                }
                if (item.i18nKey) {
                    return i18n.value[item.i18nKey]
                }
                if (props.useAbbrName && item.abbrName) {
                    return item.abbrName
                }
                return item.name
            }
        }
    }
    return String(props.curVal)
})
</script>

<style lang="scss" scoped>
@import "../../style/_responsive";
@import "../../style/_variables";

.drop-option {
    position: relative;
    display: flex;
    flex-direction: row;
    justify-content: center;
    align-items: center;
    overflow: visible;

    > .trigger {
        position: relative;
        display: flex;
        flex-direction: row;
        align-items: center;
        justify-content: center;
        min-height: 28px;
        padding: 0;
        border: 0;
        background: transparent;
        font: inherit;
        cursor: pointer;
        border-radius: var(--eh-radius-xs, 4px);

        &::before {
            content: '';
            position: absolute;
            inset: -8px;
        }

        > .text {
            margin-left: 7px;
            padding: 3px 5px;
            background: rgba(0, 0, 0, 0.2);
            white-space: nowrap;
            color: white;
            font-size: 14px;
            border-radius: 3px;
        }

        > .icon-drop-down {
            fill: white;
            height: 18px;
            width: 18px;
            margin-left: 2px;
            flex-shrink: 0;
        }

        &:hover > .text,
        &[aria-expanded="true"] > .text {
            background: rgba(0, 0, 0, 0.35);
        }
    }

    .options {
        display: flex;
        flex-direction: column;
        padding: 4px;
        gap: 2px;
        transition: opacity var(--eh-duration-normal, 200ms) ease, transform var(--eh-duration-normal, 200ms) ease;
        max-height: min(60vh, 320px);
        overflow-y: auto;
        overscroll-behavior: contain;

        > .item {
            display: flex;
            flex-direction: row;
            align-items: center;
            min-height: 36px;
            padding: 7px 11px;
            border: 0;
            background: transparent;
            white-space: nowrap;
            text-align: left;
            font: inherit;
            color: var(--eh-color-text, #1d2b3f);
            min-width: 64px;
            border-radius: var(--eh-radius-sm, 6px);
            cursor: pointer;
            transition: background-color var(--eh-duration-fast, 120ms) ease, color var(--eh-duration-fast, 120ms) ease;

            > span {
                transition: transform var(--eh-duration-fast, 120ms) ease, color var(--eh-duration-fast, 120ms) ease;
            }

            &:hover,
            &[aria-selected="true"] {
                background: var(--eh-color-accent-soft, #e8f4ed);

                > span {
                    color: var(--eh-color-accent, #18794e);
                }
            }
        }
    }
}
</style>