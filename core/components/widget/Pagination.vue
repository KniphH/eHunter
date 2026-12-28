<template>
    <nav class="ehunter-pagination" :aria-label="i18n.paginationNav" @click.stop @touchstart.stop @touchend.stop>
        <button
            type="button"
            class="item"
            :class="{ disable: curIndex <= 0 }"
            :disabled="curIndex <= 0"
            :aria-label="i18n.paginationPrev"
            @click="prev()">
            <LeftArrowIcon class="icon" aria-hidden="true" />
        </button>
        <button
            type="button"
            v-for="n in pages"
            :key="`page-${n}`"
            class="item page-item"
            :class="{ active: n === curIndex }"
            :aria-label="pageLabel(n)"
            :aria-current="n === curIndex ? 'page' : undefined"
            @click="selectPage(n)">
            {{ showNum(n) }}
        </button>
        <button
            type="button"
            class="item"
            :class="{ disable: curIndex >= pageSum - 1 }"
            :disabled="curIndex >= pageSum - 1"
            :aria-label="i18n.paginationNext"
            @click="next()">
            <RightArrowIcon class="icon" aria-hidden="true" />
        </button>
    </nav>
</template>

<script setup>
import LeftArrowIcon from '../../assets/svg/left_arrow.svg?component'
import RightArrowIcon from '../../assets/svg/right_arrow.svg?component'
import { ref, computed } from 'vue'
import { i18n } from '../../store/i18n'

const props = defineProps({
    curIndex: Number,
    pageSum: Number,
})

const emit = defineEmits(['change'])
const pageRange = ref(3)

const safePageSum = computed(() => Math.max(1, Number(props.pageSum) || 1))
const safeCurIndex = computed(() => Math.min(safePageSum.value - 1, Math.max(0, Number(props.curIndex) || 0)))

const pages = computed(() => {
    const cur = safeCurIndex.value
    const sum = safePageSum.value
    let list = [];
    for (let i = 1; i <= pageRange.value; i++) {
        if (cur - i > 0) {
            list.push(cur - i);
        }
    }
    for (let i = 1; i <= pageRange.value; i++) {
        if (cur + i < sum - 1) {
            list.push(cur + i);
        }
    }
    list.push(0);
    list.push(cur);
    list.push(sum - 1);
    list = [...new Set(list)].sort((a, b) => { return a - b }); // sort and remove duplicated items
    if (list.length > 1 && list[1] - list[0] > 1) {
        let centerNum1 = Math.floor((list[1] - list[0]) / 2 + list[0]);
        list.unshift(centerNum1);
    }
    if (list.length > 1 && list[list.length - 1] - list[list.length - 2] > 1) {
        let centerNum2 = Math.floor((list[list.length - 1] - list[list.length - 2]) / 2 + list[list.length - 2]);
        list.push(centerNum2);
    }
    return [...new Set(list)].sort((a, b) => { return a - b }); // sort and remove duplicated items again
})

function showNum(val) {
    if (Math.abs(val - safeCurIndex.value) <= pageRange.value) {
        return val + 1;
    } else if (val === 0 || val === safePageSum.value - 1) {
        return val + 1;
    } else {
        return '...';
    }
}

function pageLabel(n) {
    if (showNum(n) === '...') {
        return i18n.value.paginationPageLabel.replace('{n}', String(n + 1));
    }
    return i18n.value.paginationPageLabel.replace('{n}', String(n + 1));
}

function selectPage(n) {
    if (n >= 0 && n < safePageSum.value) {
        emit('change', n);
    }
}

function prev() {
    if (safeCurIndex.value > 0) {
        emit('change', safeCurIndex.value - 1);
    }
}

function next() {
    if (safeCurIndex.value < safePageSum.value - 1) {
        emit('change', safeCurIndex.value + 1);
    }
}
</script>

<style lang="scss" scoped>
@import "../../style/_responsive";
@import "../../style/_variables";

$font_size: 14px;
$item_size: 32px;
$icon_size: 22px;
$item_margin: 1px;
$transition: color 0.2s ease, background-color 0.2s ease, transform 0.2s ease;

nav {
    display: flex;
    flex-direction: row;
}

.ehunter-pagination {
    justify-content: center;
    align-items: center;
    transition: $transition;

    > .item {
        position: relative;
        margin: 0 $item_margin;
        padding: 0;
        width: $item_size;
        height: $item_size;
        min-width: $item_size;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: var(--eh-radius-sm, 6px);
        background: transparent;
        color: $pagination_item_text_normal_color;
        font: inherit;
        font-size: $font_size;
        line-height: 1;
        text-align: center;
        cursor: pointer;
        user-select: none;
        transition: $transition;

        /* 视觉保持 32px，透明热区扩到 44px */
        &::before {
            content: '';
            position: absolute;
            inset: -6px;
        }

        &:hover:not(:disabled) {
            color: $pagination_item_text_hovered__color;
            background: $pagination_item_background_hovered__color;
        }

        &.active {
            color: $pagination_item_text_actived__color;
            background: $pagination_item_background_actived__color;
            font-weight: 600;
        }

        > .icon {
            fill: $pagination_icon_active_color;
            width: $icon_size;
            height: $icon_size;
        }

        &:hover:not(:disabled) > .icon {
            fill: $pagination_icon_hovered_color;
        }

        &.disable,
        &:disabled {
            cursor: not-allowed;
            opacity: 1;
            background: transparent;

            > .icon {
                fill: $pagination_icon_disabled_color;
            }
        }
    }
}

@media only screen and (max-width: 767px) {
    .ehunter-pagination {
        > .item {
            width: 30px;
            min-width: 30px;
            height: 36px;
            margin: 0;
        }
    }
}
</style>