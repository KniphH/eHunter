<template>
    <Popover :active="active" :custom-style="{ 'margin-left': '7px', 'margin-top': '4px' }" @close="$emit('close')">
        <div ref="optionsRef" class="options no-select" role="menu" :aria-label="i18n.more" @keydown="onKeydown">
            <button type="button" class="item" role="menuitem" @click="handleMoreSettings">
                <span>{{ i18n.moreSettings }}</span>
            </button>
            <button type="button" class="item" role="menuitem" @click="handleQuickPreview">
                <span>{{ i18n.quickPreview }}</span>
            </button>
            <button type="button" class="item" role="menuitem" @click="handleDownload">
                <span>{{ i18n.download }}</span>
            </button>
            <button type="button" class="item" role="menuitem" @click="handleOpenLocalFolder">
                <span>{{ i18n.openLocalFolder }}</span>
            </button>
        </div>
    </Popover>
</template>

<script setup lang="ts">
import Popover from './Popover.vue'
import { i18n } from '../../store/i18n'
import { nextTick, ref, watch } from 'vue'

const props = defineProps({
    active: Boolean,
})

const emit = defineEmits(['close', 'more-settings', 'quick-preview', 'download', 'open-local-folder'])
const optionsRef = ref<HTMLElement | null>(null)

watch(() => props.active, async active => {
    if (!active) return
    await nextTick()
    const first = optionsRef.value?.querySelector<HTMLButtonElement>('button.item')
    first?.focus()
})

function onKeydown(e: KeyboardEvent) {
    const items = Array.from(optionsRef.value?.querySelectorAll<HTMLButtonElement>('button.item') || [])
    if (items.length === 0) return
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') {
        e.preventDefault()
        items[(current + 1 + items.length) % items.length].focus()
    } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        items[(current - 1 + items.length) % items.length].focus()
    } else if (e.key === 'Home') {
        e.preventDefault()
        items[0].focus()
    } else if (e.key === 'End') {
        e.preventDefault()
        items[items.length - 1].focus()
    }
}

function handleMoreSettings() {
    emit('more-settings')
    emit('close')
}

function handleQuickPreview() {
    emit('quick-preview')
    emit('close')
}

function handleDownload() {
    emit('download')
    emit('close')
}

function handleOpenLocalFolder() {
    /*
     * 先关菜单再发事件。
     * 选文件夹会走一遍拆掉重挂阅读器的流程，菜单不能留在那儿。
     * 必须保留这次点击的事件链：文件选择框只有同步在真实点击里
     * 调 input.click() 才弹得出来，所以这里不做任何 await。
     */
    emit('close')
    emit('open-local-folder')
}
</script>

<style lang="scss" scoped>
@import '../../style/_responsive';
@import '../../style/_variables';

.options {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px;
    transition: opacity var(--eh-duration-normal, 200ms) ease, transform var(--eh-duration-normal, 200ms) ease;
    font-size: var(--eh-font-size-base, 14px);
    min-width: 132px;

    > .item {
        display: flex;
        flex-direction: row;
        align-items: center;
        min-height: 40px;
        padding: 8px 12px;
        border: 0;
        border-radius: var(--eh-radius-sm, 6px);
        background: transparent;
        white-space: nowrap;
        text-align: left;
        font: inherit;
        color: var(--eh-color-text, #1d2b3f);
        cursor: pointer;
        transition: background-color var(--eh-duration-fast, 120ms) ease, color var(--eh-duration-fast, 120ms) ease;

        > span {
            transition: transform var(--eh-duration-fast, 120ms) ease, color var(--eh-duration-fast, 120ms) ease;
        }

        &:hover {
            background: var(--eh-color-accent-soft, #e8f4ed);

            > span {
                color: var(--eh-color-accent, #18794e);
                transform: translateX(2px);
            }
        }
    }
}

@media only screen and (max-width: 767px) {
    .options {
        min-width: 148px;

        > .item {
            min-height: 44px;
            padding: 10px 14px;
        }
    }
}
</style>