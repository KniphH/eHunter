<template>
    <teleport :to="teleportTarget">
        <transition name="slow-opacity-fade" appear>
            <div v-if="active" class="simple-modal">
                <div ref="dialogRef" class="simple-dialog" role="dialog" aria-modal="true" :aria-labelledby="titleId"
                    @click.stop="" @wheel.stop="">
                    <div class="background" aria-hidden="true" @click="onClickBackground"></div>
                    <article>
                        <h4 :id="titleId">{{ title }}</h4>
                        <p class="markdown" aria-live="polite" v-if="mdText != undefined" v-html="MdRenderer.render(mdText)"></p>
                        <div class="operation-bar">
                            <flat-button class="operation" v-for="operation in actualOperations" :key="operation.name"
                                :label="operation.name" :type="operation.btnType" mode="inline"
                                :disabled="operation.disabled || operation.loading"
                                @click="onClick(operation)">
                            </flat-button>
                        </div>
                    </article>
                </div>
            </div>
        </transition>
    </teleport>
</template>

<script setup lang="ts">
import { getMountPoint } from '../../store/shadow'

/** teleport 目标必须是元素：选择器穿透不了 shadow 边界 */
const teleportTarget = computed(() => getMountPoint() || document.body)

import FlatButton from './FlatButton.vue'
import MdRenderer from '../../utils/MdRenderer'
import { i18n } from '../../store/i18n'
import { computed, ref, watch, onBeforeUnmount, useId } from 'vue'
import { useModal } from '../composables/useModal'

interface Operation {
    name: string
    btnType: string // plain, positive...
    isCloseModal: boolean
    disabled?: boolean
    loading?: boolean
    onClick?: () => void
}

const props = withDefaults(defineProps<{
    active: boolean,
    title: string,
    isCompulsive?: boolean,
    mdText?: string
    operations?: Operation[]
}>(), {
    isCompulsive: false,
})

const emit = defineEmits(['close'])

const dialogRef = ref<HTMLDivElement | null>(null)
const titleId = useId()

const actualOperations = computed((): Operation[] => {
    if (props.operations != undefined && props.operations.length > 0) {
        return props.operations
    }
    return [{
        name: i18n.value.confirm,
        btnType: 'plain',
        isCloseModal: true,
    }]
})

function onClickBackground() {
    if (!props.isCompulsive) {
        emit('close')
    }
}

function onClick(operation: Operation) {
    if (operation.disabled || operation.loading) {
        return
    }
    if (operation.onClick) {
        operation.onClick()
    }
    if (operation.isCloseModal) {
        emit('close')
    }
}

function enter(e) {
    if (e.key === 'Enter' && actualOperations.value.length === 1) {
        /*
         * 只在「最顶层那个对话框」上响应 Enter。
         *
         * 原来用 document.querySelectorAll('.simple-modal')：插件整体挂在 Shadow DOM 里，
         * 这条查询永远返回空数组，`modals.length <= 1` 恒为真 —— 多弹窗叠加时
         * 一次 Enter 会把所有单按钮对话框一起确认掉。
         * 查询范围必须落在 teleport 的那个根上（就是挂载点本身）。
         */
        const scope: ParentNode = getMountPoint() || document
        const modals = scope.querySelectorAll('.simple-modal')
        if (modals.length <= 1 || (dialogRef.value && modals[modals.length - 1]?.contains(dialogRef.value))) {
            onClick(actualOperations.value[0])
        }
    }
    e.stopPropagation()
    return true
}

/*
 * Enter 键监听必须能真正解绑。
 *
 * 原来只有一个裸 setTimeout，没有保存 id、也没有 onBeforeUnmount：
 *   1. 200ms 内关掉对话框时，removeEventListener 先跑、定时器后跑，
 *      结果是在**关闭之后**才把监听装上，之后按 Enter 会执行一个已关闭对话框的确认动作；
 *   2. 组件被 v-if 销毁（比如 PopSlider 里的这个提示）时监听留在 document 上，
 *      每次按键都白跑一遍，且可能作用到早已不存在的对话框。
 */
let enterTimer: number | undefined

function bindEnter(): void {
    window.clearTimeout(enterTimer)
    enterTimer = window.setTimeout(() => {
        enterTimer = undefined
        document.addEventListener('keydown', enter)
    }, 200)
}

function unbindEnter(): void {
    if (enterTimer !== undefined) {
        window.clearTimeout(enterTimer)
        enterTimer = undefined
    }
    document.removeEventListener('keydown', enter)
}

watch(() => props.active, newVal => {
    if (newVal) {
        bindEnter()
    } else {
        unbindEnter()
    }
}, { immediate: true })

onBeforeUnmount(unbindEnter)

useModal({
    isOpen: () => props.active,
    root: () => dialogRef.value,
    onEscape: () => {
        if (!props.isCompulsive) emit('close')
    },
    closeOnEsc: !props.isCompulsive,
})
</script>

<style lang="scss" scoped>
@import "../../style/_responsive";
@import "../../style/_variables";

div {
    display: flex;
}

.simple-modal {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: var(--eh-z-modal, 600);
    overflow-y: auto;
    overscroll-behavior: contain;
}

.simple-dialog {
    box-shadow: var(--eh-shadow-md);
    position: absolute;
    width: 100%;
    height: 100%;
    top: 0;
    left: 0;

    >.background {
        flex: 1;
        background: var(--eh-color-overlay, rgba(15, 23, 42, 0.58));
    }

    >article {
        display: flex;
        flex-direction: column;
        position: absolute;
        background: var(--eh-color-surface, #fff);
        border-radius: var(--eh-radius-lg, 12px);
        min-width: 430px;
        min-height: 110px;
        max-width: min(640px, 50%);
        max-height: 88%;
        left: 50%;
        top: 50%;
        transform: translate(-50%, -50%);
        padding: 19px 22px;
        box-shadow: var(--eh-shadow-lg);

        >h4 {
            box-sizing: border-box;
            font-size: var(--eh-font-size-title, 22px);
            text-align: left;
            margin: 2px 0px;
            padding-bottom: 10px;
            color: var(--eh-color-text, #1d2b3f);
            font-weight: 600;
        }

        >p {
            color: var(--eh-color-text-secondary, #44546a);
            text-align: left;
            font-size: var(--eh-font-size-md, 16px);
            line-height: var(--eh-line-height-base, 1.5);
            overflow: auto;
            overscroll-behavior: contain;
            flex: 1;
        }

        >.operation-bar {
            flex-direction: row-reverse;
            margin-top: 10px;
            flex-shrink: 0;
        }
    }
}

@media only screen and (max-width: 767px) {
    .simple-dialog {
        >article {
            min-width: 280px;
            max-width: 90%;
            padding: 16px 18px;

            >h4 {
                font-size: 18px;
                padding-bottom: 8px;
            }

            >p {
                font-size: 14px;
            }

            :deep(.flat-button.operation) {
                min-height: 44px;
                min-width: 64px;
            }
        }
    }
}
</style>
