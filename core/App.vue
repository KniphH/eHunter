<template>
    <div class="ehunter-app normalize">
        <div v-if="isInited" style="display:flex; flex-direction: row;width: 100%;height: 100%;">
            <ReaderView />
            <StatusNotificationStack />
        </div>
        <!-- 常驻挂载：Shift+I 的监听在组件内部，用 v-if 会让浮层关着时收不到按键 -->
        <StatsOverlay />
        <!-- 看漫画途中被要求验证时，就地弹出，验证完带着进度重载 -->
        <CloudflareChallenge />
        <!-- <LoadingView style="width: 100%; height: 500px;"/>
        <AwesomeScrollView>
            <div>aaa</div>
            <div>aaa</div>
            <div>aaa</div>
            <div>aaa</div>
            <div>aaa</div>
            <div>aaa</div>
            <div>bbb</div>
            <div>bbb</div>
            <div>bbb</div>
            <div>ccc</div>
        </AwesomeScrollView>
        <div style="margin-top: 100px;">
            <CircleIconButton icon-type="close" :rotate="store.rotate" @click="store.rotate = !store.rotate" />
            <CircleIconButton icon-type="expand" :rotate="store.rotate" @click="store.rotate = !store.rotate" />
            <CircleIconButton icon-type="menu" :rotate="store.rotate" @click="store.rotate = !store.rotate" />
            <DropOption :list="settingConf.readingModeList" :cur-val="store.readingMode" :format-cur-val-by-list="true"
                @change="(val) => storeAction.setReadingMode(val)" />
            <FlatButton label="test" @click="lang = 'jp'" />
            <Pagination :page-sum="store.pageSum" :cur-index="store.pageCurIndex" @change="(n) => store.pageCurIndex = n" />
            <NumDropOption 
                    :quick-options="settingConf.widthScale.list"
                    :cur-val="store.widthScale"
                    suffix="%"
                    :min="30"
                    :max="100"
                    :is-float="true"
                    @change="(val) => storeAction.setWidthScale(val)" />
            <SimpleSwitch :active="store.switchActive" @change="val => store.switchActive = val" />
            <NumDropOption 
                    :quick-options="settingConf.loadNum.list"
                    :cur-val="store.loadNum"
                    :suffix="settingConf.loadNum.suffix"
                    :min="1"
                    :max="100"
                    @change="(val) => storeAction.setLoadNum(val)" />
            <SimpleSwitch
                :active="store.showThumbView"
                @change="() => storeAction.toggleShowThumbView()" />
            <NumDropOption 
                :quick-options="settingConf.pagesPerScreen.list"
                :cur-val="store.pagesPerScreen"
                :suffix="settingConf.pagesPerScreen.suffix"
                :min="1"
                :max="10"
                @change="(val) => storeAction.setPagesPerScreen(val)" />
            <DropOption 
                :list="settingConf.bookDirection.list"
                :cur-val="store.bookDirection"
                :format-cur-val-by-list="true"
                :use-abbr-name="true"
                @change="(val) => storeAction.setBookDirection(val)" />
        </div> -->
    </div>
</template>

<script setup lang="ts">
/// <reference types="vite-svg-loader" />
/*
 * 只保留模板真正用到的组件。
 * 这里原先还 import 着十来个只在**注释掉**的调试模板里出现的组件
 * （TopBar / AlbumScrollView / PageView / 各种 widget 等），
 * 它们不会被渲染，但 import 语句是真的，会把模块图一起拉进产物。
 */
import { init } from './store/app'
import ReaderView from './components/ReaderView.vue'
import StatusNotificationStack from './components/status/StatusNotificationStack.vue'
import StatsOverlay from './components/StatsOverlay.vue'
import CloudflareChallenge from './components/CloudflareChallenge.vue'
import { inject, onMounted, ref } from 'vue'
import { NameAlbumService } from './service/AlbumService'
import type { AlbumService } from './service/AlbumService'

const isInited = ref(false)
const albumService = <AlbumService>inject(NameAlbumService)
onMounted(() => {
    init(albumService)
    isInited.value = true
})

</script>

<style lang="scss">
// global common css
@import './style/_tokens';
@import './style/_responsive';
@import './style/_variables';
@import './style/_markdown';
@import './style/_normalize';

/*
 * 统一键盘焦点环：放在顶层，覆盖 .ehunter-app 内以及 teleport 到挂载点的弹窗/浮层。
 * 使用 outline（不参与布局）保证滚动容器、按钮、自定义 role 控件都有可见焦点。
 */
:where(button, a, input, select, textarea, [tabindex]):focus-visible {
    outline: 2px solid var(--eh-focus-color) !important;
    outline-offset: 2px !important;
    box-shadow: var(--eh-focus-ring) !important;
}

.ehunter-app {
    /*
     * 样式隔离边界。
     *
     * 宿主站点（joyacg / 18comic 这些 Bootstrap 站）的全局规则会漏进插件：
     * 给 div/button/span 设 margin、padding、font、line-height、text-align，
     * 甚至 box-sizing。之前在单个组件上一条条钉 !important，永远补不完。
     *
     * all: initial 把容器自身重置为浏览器默认值，切断所有从宿主继承来的属性
     * （font / line-height / text-align / direction / color / letter-spacing…），
     * 再用下面几行显式声明插件真正需要的布局属性。
     */
    all: initial !important;
    direction: ltr !important;
    font-family: PingFang SC, Microsoft YaHei, 微软雅黑, Arial, Hiragino Sans GB, Heiti SC, Droid Sans,
        WenQuanYi Micro Hei, sans-serif !important;
    font-size: 16px !important;
    line-height: 1.15 !important;
    color: #fff !important;
    text-align: left !important;
    box-sizing: border-box !important;
    display: flex !important;
    height: 100% !important;

    /*
     * 容器内部：把宿主可能用全局选择器打进来的几个属性也钉住。
     * 不整体用 all: unset——那会把插件自己所有组件的样式一起废掉，
     * 只重置这几个跨站点最容易出问题的继承/盒模型属性。
     */
    box-sizing: border-box;

    *,
    *::before,
    *::after {
        box-sizing: border-box;
    }

    section,
    header,
    nav {
        display: flex;
    }

    p {
        padding: 0;
        margin: 0;
    }

    h1,
    h2,
    h3,
    h4,
    h5,
    h6 {
        margin: 0;
    }

    .clickable {
        cursor: pointer;
    }

    .no-select {
        user-select: none;
    }

    div {
        display: flex;
    }

    // float tips
    .tips {
        position: relative;
        &:hover {
            &:after {
                content: attr(title-content);
                position: absolute;
                top: -110%;
                left: 50%;
                transform: translate(-50%, 0);
                font-size: 12px;
                white-space: nowrap;
                padding: 4px 6px 5px 6px;
                border-radius: 2px;
                min-width: 50px;
                text-align: center;
                background: rgba(0, 0, 0, 0.8);
                box-shadow: 0 1px 6px rgba(0, 0, 0, 0.117647), 0 1px 4px rgba(0, 0, 0, 0.117647);
                color: white;
            }
        }
        &.tips-down {
            &:hover {
                &:after {
                    top: 130%;
                }
            }
        }
        &.tips-right {
            &:hover {
                &:after {
                    left: -10%;
                    transform: initial;
                }
            }
        }
        &.tips-left {
            &:hover {
                &:after {
                    right: -20%;
                    left: initial;
                    transform: initial;
                }
            }
        }
    }

    // global transition style
    $change_mode_time: 0.8s;
    $fast_change_mode_time: 0.4s;
    $general_animtation_time: 0.2s;

    .slide-fade-enter-active,
    .slide-fade-leave-active {
        transition: transform $general_animtation_time ease, opacity $general_animtation_time ease;
    }

    .slide-fade-enter-from,
    .slide-fade-leave-to {
        transform: translateX(10px);
        opacity: 0;
    }

    .center-horizontal-fade-enter-active,
    .center-horizontal-fade-leave-active {
        transition: transform $change_mode_time ease, opacity $change_mode_time ease;
    }

    .center-horizontal-fade-enter-from,
    .center-horizontal-fade-leave-to {
        transform: translateX(-40%) !important;
        opacity: 0 !important;
    }

    .slow-horizontal-fade-enter-active,
    .slow-horizontal-fade-leave-active {
        transition: transform $change_mode_time ease, opacity $change_mode_time ease;
    }

    .slow-horizontal-fade-enter-from,
    .slow-horizontal-fade-leave-to {
        transform: translateX(20%);
        opacity: 0;
    }

    .loading-horizontal-fade-enter-active,
    .loading-horizontal-fade-leave-active {
        transition: transform 0.5s ease, opacity 0.5s ease;
    }

    .loading-horizontal-fade-enter-from,
    .loading-horizontal-fade-leave-to {
        transform: translateX(20%);
        opacity: 0;
    }

    .fast-horizontal-fade-enter-active,
    .fast-horizontal-fade-leave-active {
        transition: transform $fast_change_mode_time ease, opacity $fast_change_mode_time ease;
    }

    .fast-horizontal-fade-enter-from,
    .fast-horizontal-fade-leave-to {
        transform: translateX(20%);
        opacity: 0;
    }

    .slow-vertical-fade-enter-active,
    .slow-vertical-fade-leave-active {
        transition: transform $change_mode_time ease, opacity $change_mode_time ease;
    }

    .slow-vertical-fade-enter-from,
    .slow-vertical-fade-leave-to {
        transform: translate(-20%, 20%);
        opacity: 0;
    }

    .slow-opacity-fade-enter-active,
    .slow-opacity-fade-leave-active {
        transition: opacity 0.3s ease;
    }

    .slow-opacity-fade-enter-from,
    .slow-opacity-fade-leave-to {
        opacity: 0;
    }

    .vertical-list-enter-active,
    .vertical-list-leave-active {
        transition: transform 0.5s ease, opacity 0.5s ease;
    }

    .vertical-list-enter-from,
    .vertical-list-leave-to {
        opacity: 0;
        transform: translateY(10%);
    }
}

/* 全局减少动态偏好兜底，覆盖组件内的旋转、过渡和弹层动画 */
@media (prefers-reduced-motion: reduce) {
    .ehunter-app *,
    .ehunter-app *::before,
    .ehunter-app *::after {
        animation-duration: 0.01ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: 0.01ms !important;
        scroll-behavior: auto !important;
    }
}
</style>
