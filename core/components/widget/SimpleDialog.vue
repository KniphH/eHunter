<template>
    <teleport :to="teleportTarget">
        <transition name="slow-opacity-fade" appear>
            <div v-if="active" ref="modal" class="simple-modal">
                <div class="simple-dialog" @click.stop="" @wheel.stop="">
                    <div class="background" @click="onClickBackground"></div>
                    <article>
                        <h4>{{ title }}</h4>
                        <p class="markdown" v-if="mdText != undefined" v-html="MdRenderer.render(mdText)"></p>
                        <div class="operation-bar">
                            <flat-button class="operation" v-for="operation in actualOperations" :key="operation.name"
                                :label="operation.name" :type="operation.btnType" mode="inline"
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
import { computed, ref, watch, onBeforeUnmount } from 'vue'

interface Operation {
    name: string
    btnType: string // plain, positive...
    isCloseModal: boolean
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

const modal = ref<HTMLDivElement | null>(null)

const actualOperations = computed((): Operation[] => {
    if (props.operations != undefined && props.operations.length > 0) {
        return props.operations
    }
    return [{
        name: 'CONFIRM',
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
    if (operation.onClick) {
        operation.onClick()
    }
    if (operation.isCloseModal) {
        emit('close')
    }
}

function enter(e) {
    if (e.key === 'Enter' && actualOperations.value.length === 1) {
        let modals = document.querySelectorAll('.simple-modal')
        if (modals.length <= 1 || modals[modals.length - 1] === modal.value) {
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
})

onBeforeUnmount(unbindEnter)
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
    z-index: 10030;
    overflow-y: auto;
}

.simple-dialog {
    box-shadow: 1px 1px 5px 1px rgba(0, 0, 0, 0.1);
    position: absolute;
    width: 100%;
    height: 100%;
    top: 0;
    left: 0;

    >.background {
        flex: 1;
        background: $modal_view_bg;
    }

    >article {
        display: flex;
        flex-direction: column;
        position: absolute;
        background: white;
        border-radius: 3px;
        min-width: 430px;
        min-height: 110px;
        max-width: 50%;
        max-height: 88%;
        left: 50%;
        top: 50%;
        transform: translate(-50%, -50%);
        padding: 19px 22px;

        >h4 {
            box-sizing: border-box;
            font-size: 22px;
            text-align: left;
            margin: 2px 0px;
            padding-bottom: 10px;
            color: #000000;
            font-weight: lighter;
        }

        >p {
            color: rgba(0, 0, 0, 0.8);
            text-align: left;
            font-size: 16px;
            overflow: auto;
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
        }
    }
}
</style>
