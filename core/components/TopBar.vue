<template>
    <nav class="top-bar">
        <div class="float-content" ref="floatContentRef">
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
        <div :class="['inner-content', { hide: !store.showTopBar }]" ref="innerContentRef">
            <div class="item" v-for="(field, index) in topBarFields" :key="field.id" 
                :class="{ 'less-margin': field.id === 'lang' }"
                :style="getItemStyle(index)">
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
                    @change="(val) => handleFieldChange(field.id, val)" />
                <NumDropOption
                    v-else-if="field.control === 'num'"
                    :quick-options="getNumList(field.id)"
                    :cur-val="getFieldValue(field.id)"
                    :suffix="getNumSuffix(field.id)"
                    :min="field.min || 0"
                    :max="field.max || 999"
                    :is-float="!!field.isFloat"
                    @change="(val) => handleFieldChange(field.id, val)" />
                <SimpleSwitch
                    v-else-if="field.control === 'switch'"
                    :active="!!getFieldValue(field.id)"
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
import { computed, ref, onMounted, onUnmounted, nextTick, watch, type CSSProperties } from 'vue'
import { getFieldValue, setFieldValue, getDropList, getNumList, getNumSuffix } from '../store/settingFieldRuntime'

const emit = defineEmits(['closeEHunter'])

const showMoreMenu = ref(false)
const innerContentRef = ref<HTMLElement | null>(null)
const floatContentRef = ref<HTMLElement | null>(null)
const itemVisibility = ref<boolean[]>([])
const isMeasuring = ref(false)

// 防抖定时器
let checkOverlapTimer: number | null = null

// 获取元素的样式
function getItemStyle(_index: number): CSSProperties {
    /*
     * 不再按「放不放得下」隐藏选项。
     *
     * 原来 checkOverlap 会算出哪些项和右侧浮动按钮重叠，然后把它们设成
     * display: none。窄屏（手机竖屏、竖放的副屏）下大部分选项因此直接消失，
     * 用户既看不到、也无法通过横向滚动找回来——因为元素根本不在页面里。
     *
     * 现在改为容器换行（flex-wrap），所有选项都渲染；顶栏高度自适应，
     * 放不下的排到第二行。会多占一点画面，但设置项真正可及。
     */
    return {}
}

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

function checkOverlap() {
    if (!innerContentRef.value || !floatContentRef.value) {
        return
    }

    // 如果 TopBar 被隐藏，不进行检查（避免闪烁）
    if (!store.showTopBar) {
        return
    }

    // 进入测量模式：显示所有元素但使用 visibility: hidden
    isMeasuring.value = true
    itemVisibility.value = new Array(topBarFields.value.length).fill(true)

    // 使用 nextTick 确保 DOM 更新后再测量
    nextTick(() => {
        const items = innerContentRef.value?.querySelectorAll('.item')
        if (!items || items.length === 0) {
            isMeasuring.value = false
            return
        }

        const floatRect = floatContentRef.value?.getBoundingClientRect()
        if (!floatRect) {
            isMeasuring.value = false
            return
        }

        const floatLeft = floatRect.left

        // 检查每个元素是否与 float-content 重叠
        const visibility: boolean[] = []
        for (let i = 0; i < items.length; i++) {
            const itemRect = items[i].getBoundingClientRect()
            const itemRight = itemRect.right
            
            // 如果元素右边界超过了 float-content 的左边界（留 10px 间距），则隐藏
            visibility[i] = itemRight + 10 <= floatLeft
        }

        // 退出测量模式，应用真实的可见性
        isMeasuring.value = false
        itemVisibility.value = visibility
    })
}

let resizeObserver: ResizeObserver | null = null

// 防抖版本的 checkOverlap
function debouncedCheckOverlap(immediate = false) {
    if (checkOverlapTimer) {
        clearTimeout(checkOverlapTimer)
    }
    
    if (immediate) {
        checkOverlap()
    } else {
        checkOverlapTimer = window.setTimeout(() => {
            checkOverlap()
            checkOverlapTimer = null
        }, 100)
    }
}

// 保存事件处理器引用，用于正确移除监听器
const handleResize = () => debouncedCheckOverlap()

onMounted(() => {
    nextTick(() => {
        checkOverlap()
    })

    // 监听窗口大小变化
    window.addEventListener('resize', handleResize)

    // 使用 ResizeObserver 监听内容变化
    if (innerContentRef.value) {
        resizeObserver = new ResizeObserver(() => {
            debouncedCheckOverlap()
        })
        resizeObserver.observe(innerContentRef.value)
    }
})

onUnmounted(() => {
    window.removeEventListener('resize', handleResize)
    if (resizeObserver) {
        resizeObserver.disconnect()
    }
    if (checkOverlapTimer) {
        clearTimeout(checkOverlapTimer)
    }
})

// 监听 topBarFields 变化，重新检查重叠
watch(topBarFields, () => {
    nextTick(() => {
        checkOverlap()
    })
}, { deep: true })

// 监听 showTopBar 变化，当显示时重新检查
watch(() => store.showTopBar, (newVal) => {
    if (newVal) {
        // 使用 setTimeout 确保动画完成后再检查
        setTimeout(() => {
            checkOverlap()
        }, 350) // 动画时间是 0.3s，加上一点缓冲
    }
})

// 监听 readingMode 变化，重新检查重叠（切换阅读模式时触发）
watch(() => store.readingMode, () => {
    // 使用 setTimeout 确保 DOM 完全更新后再检查
    setTimeout(() => {
        checkOverlap()
    }, 500)
})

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
        align-items: center;
        z-index: 20000;
        height: v-bind('store.topBarHeight+"px"');

        >.more-button-wrapper {
            position: relative;
            display: flex;
            flex-direction: row;
            align-items: center;
        }

        >.button, >.more-button-wrapper {
            margin-right: 13px;
        }
    }

    >.inner-content {
        color: white;
        flex-grow: 1;
        background: $accent_color;
        font-size: 14px;
        transition: all 0.3s ease;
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
        flex-wrap: wrap;
        padding-right: 132px;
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
</style>
