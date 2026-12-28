<template>
    <nav class="top-bar">
        <div class="float-content">
            <div class="more-button-wrapper">
                <CircleIconButton class="button tips tips-left tips-down" icon-type="more"
                    :title-content="i18n.more" @click="toggleMoreMenu" size="normal"/>
                <MoreMenuPopover 
                    :active="showMoreMenu"
                    @close="showMoreMenu = false"
                    @more-settings="storeAction.openMoreSettingsDialog()"
                    @quick-preview="storeAction.openThumbExpandDialog()"
                    @download="storeAction.openDownloadConfirmDialog()"
                    @open-local-folder="openLocalFolder" />
            </div>
            <CircleIconButton class="button tips tips-left tips-down" icon-type="menu"
                :title-content="i18n.toggleTopBar" :rotate="store.showTopBar" @click="storeAction.toggleShowTopBar()" size="normal"/>
            <CircleIconButton class="button tips tips-left tips-down" icon-type="close"
                :title-content="i18n.closeEHunter" @click="closeEHunter" size="normal"/>
        </div>
        <div :class="['inner-content', { hide: !store.showTopBar }]">
            <div class="item" v-for="(field, index) in topBarFields" :key="field.id" 
                :class="{ 'less-margin': field.id === 'lang' }">
                <span
                    class="label tips tips-down tips-right"
                    :title-content="field.tipI18nKey ? i18n[field.tipI18nKey] : ''">
                    {{ i18n[field.labelI18nKey] }}:
                </span>
                <DropOption
                    v-if="field.control === 'drop'"
                    :list="getDropList(field.id)"
                    :cur-val="getFieldValue(field.id)"
                    :format-cur-val-by-list="true"
                    :use-abbr-name="!!field.useAbbrName"
                    :aria-label="i18n[field.labelI18nKey]"
                    @change="(val) => handleFieldChange(field.id, val)" />
                <NumDropOption
                    v-else-if="field.control === 'num'"
                    :quick-options="getNumList(field.id)"
                    :cur-val="getFieldValue(field.id)"
                    :suffix="getNumSuffix(field.id)"
                    :min="field.min || 0"
                    :max="field.max || 999"
                    :is-float="!!field.isFloat"
                    :aria-label="i18n[field.labelI18nKey]"
                    @change="(val) => handleFieldChange(field.id, val)" />
                <SimpleSwitch
                    v-else-if="field.control === 'switch'"
                    :active="!!getFieldValue(field.id)"
                    :aria-label="i18n[field.labelI18nKey]"
                    @change="(val) => handleFieldChange(field.id, val)" />
            </div>
        </div>
        <MoreSettingsDialog />
        <DownloadConfirmDialog />
    </nav>
</template>

<script setup lang="ts">
/// <reference types="vite-svg-loader" />
import DropOption from './widget/DropOption.vue'
import NumDropOption from './widget/NumDropOption.vue'
import SimpleSwitch from './widget/SimpleSwitch.vue'
import CircleIconButton from './widget/CircleIconButton.vue'
import MoreMenuPopover from './widget/MoreMenuPopover.vue'
import { i18n } from '../store/i18n'
import { store, storeAction, computedVisibleQuickSettingIds, settingFieldMap } from '../store/app'
import MoreSettingsDialog from './MoreSettingsDialog.vue'
import DownloadConfirmDialog from './dialog/DownloadConfirmDialog.vue'
import { computed, ref } from 'vue'
import { getFieldValue, setFieldValue, getDropList, getNumList, getNumSuffix } from '../store/settingFieldRuntime'

const emit = defineEmits(['closeEHunter'])

const showMoreMenu = ref(false)

const topBarFields = computed(() => {
    return computedVisibleQuickSettingIds.value
        .map(id => settingFieldMap[id])
        .filter((field): field is NonNullable<typeof field> => !!field)
        .filter(field => {
            if (!field.showInTopBar) {
                return false
            }
            if (field.modeScope === 'scroll-only' && store.readingMode !== 0) {
                return false
            }
            if (field.modeScope === 'book-only' && store.readingMode !== 1) {
                return false
            }
            if (field.requireThumbSupportInTopBar && !store.isSupportThumbView) {
                return false
            }
            return true
        })
})

function handleFieldChange(id: string, val: any) {
    setFieldValue(id, val)
}

function toggleMoreMenu() {
    showMoreMenu.value = !showMoreMenu.value
}

function closeEHunter() {
    emit('closeEHunter')
}

/**
 * 打开本地文件夹。
 *
 * 走 window 上的桥接对象，而不是直接 import main.ts 里的函数：
 * 这里必须整条链路都是同步的，才能保住这次点击的用户激活，
 * 否则 pickFolder() 里的 input.click() 会被浏览器拦掉。
 */
function openLocalFolder() {
    const win = window as Window & {
        __EHUNTER_UI__?: { openLocalFolder?: () => void }
    }
    win.__EHUNTER_UI__?.openLocalFolder?.()
}

</script>

<style lang="scss" scoped>
@import '../style/_responsive';
@import '../style/_variables';

div {
    display: flex;
}

.top-bar {
    width: 100%;
    padding: 0;
    margin: 0;
    background: transparent;
    /* 显式声明 flex 方向，与全局 div/nav 默认 flex 行布局保持一致 */
    display: flex;
    flex-direction: row;
    /*
     * 必须是 absolute。
     * 这里原本是 relative，顶栏因此在正常流里占掉一条高度，
     * 顶栏出现时会把图片整体往下推一截。
     * 外部（ReaderView）虽然也写过 absolute，但那是跨组件覆盖，
     * 优先级靠不住；直接写在这里最稳。
     * absolute 同样会建立定位上下文，内部的 .float-content 不受影响。
     */
    position: absolute;
    top: 0;
    left: 0;

    >.float-content {
        position: absolute;
        top: 0;
        right: 0;
        display: flex;
        flex-direction: row;
        align-items: center;
        z-index: 20000;
        height: v-bind('store.topBarHeight+"px"');
        padding-left: 10px;
        background: $accent_color;

        >.more-button-wrapper {
            position: relative;
            display: flex;
            flex-direction: row;
            align-items: center;
        }

        >.button, >.more-button-wrapper {
            margin-right: 2px;
        }
    }

    >.inner-content {
        color: white;
        flex-grow: 1;
        background: $accent_color;
        font-size: 14px;
        transition: transform 0.3s ease;
        /*
         * 高度自适应 + 换行。
         *
         * 窄屏下选项排到第二行，而不是被藏掉。min-height 保持单行时的观感，
         * 避免只有一两个选项时顶栏变得过薄。
         * padding-right 给右侧那组浮动按钮（更多/开关/关闭）让位，
         * 否则换行后的第二行末尾会被它们盖住。
         */
        height: auto;
        min-height: v-bind('store.topBarHeight + "px"');
        display: flex;
        flex-direction: row;
        flex-wrap: wrap;
        padding-right: 150px;
        row-gap: 2px;
        overflow: visible;

        >.item {
            /* 不许压缩：文字被挤掉、下拉变形，同样表现为「只显示一部分」 */
            flex-shrink: 0;
            margin-left: 18px;
            position: relative;
            height: 40px;

            &.less-margin {
                margin-left: 10px;
            }

            &.icon-margin {
                margin-left: 15px;
            }

            >.label {
                display: flex;
                align-items: center;
                font-size: 14px;
                margin: auto;
                white-space: nowrap;
                cursor: default;

                &.icon {
                    >svg {
                        fill: white;
                        height: 18px;
                        width: 18px;

                        &.reset {
                            height: 18px;
                            width: 18px;
                        }

                        &.info {
                            height: 20px;
                            width: 20px;
                        }

                        &.github {
                            height: 17px;
                            height: 17px;
                        }
                    }
                }

                &.clickable {
                    cursor: pointer;
                }
            }
        }

        &.hide {
            transform: translateY(-100%);
        }

    }
}

@media only screen and (max-width: 767px), only screen and (max-height: 520px) {
    .top-bar {
        > .float-content {
            height: 48px;
        }

        > .inner-content {
            flex-wrap: nowrap;
            overflow-x: auto;
            overflow-y: hidden;
            height: 48px;
            min-height: 48px;
            max-height: 48px;
            padding: 0 150px 0 4px;
            row-gap: 0;
            scrollbar-width: none;
            -webkit-overflow-scrolling: touch;

            &::-webkit-scrollbar {
                display: none;
            }

            > .item {
                height: 48px;
                margin-left: 6px;
                align-items: center;

                > .label {
                    display: none;
                }
            }
        }
    }
}
</style>
