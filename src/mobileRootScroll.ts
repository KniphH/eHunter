/**
 * 移动端「文档滚动」模式开关。
 *
 * 背景：移动浏览器只把「下滑收起地址栏 / 点状态栏回顶 / 前后退恢复滚动位置」
 * 这些原生能力交给唯一的根滚动器（document.scrollingElement）。阅读器默认是
 * position:fixed 的全屏层，滚动发生在内部 .scroll-view，根滚动器一动不动，
 * 于是地址栏永远不收。
 *
 * 试过「让 body 可滚 + 把内部 scrollTop 同步到 window.scrollTo」——无效。
 * 浏览器只认用户手势直接驱动的根滚动，程序滚动不算数。所以要真正解决，
 * 必须把阅读器放回文档流，让手势作用在根滚动器上。
 *
 * 这里只负责给 html 加/去 .ehunter-doc-scroll（布局覆盖在 core/style/_doc-scroll.scss），
 * 并保存/恢复被改动的内联样式。只在触屏设备启用，桌面完全走原路径。
 */

import { ref } from 'vue'

interface SavedInlineStyle {
    element: HTMLElement
    overflow: string
    height: string
}

const DOC_SCROLL_CLASS = 'ehunter-doc-scroll'

let saved: SavedInlineStyle[] = []
let savedScrollY = 0
let savedBodyMinHeight = ''
let heightObserver: ResizeObserver | null = null

/**
 * 必须是响应式的：ReaderView / AlbumScrollView 在 enableDocumentScroll() 之前
 * 就已经创建好了，组件直接读一个布尔值会拿到 false，之后不会再更新。
 */
export const documentScrollActive = ref(false)

export const isCoarsePointer = (): boolean => {
    if (typeof window.matchMedia !== 'function') {
        return false
    }
    return window.matchMedia('(pointer: coarse)').matches
}

/** 当前是否处于文档滚动模式（组件用它决定滚动坐标怎么算） */
export function isDocumentScrollActive(): boolean {
    return documentScrollActive.value
}

/**
 * 返回是否真的启用（非触屏设备返回 false，调用方按原逻辑处理 body.overflow）
 *
 * **已停用，恒返回 false。**
 *
 * 这个模式的初衷是让手机的地址栏能收起：把阅读器放回文档流，
 * 让手势滚动作用于根滚动器。但原版的当前页判定全部建立在
 * 「内部滚动容器」这套坐标上（offsetTop 与 scrollTop 同一坐标系），
 * 改用文档滚动后容器 scrollTop 恒为 0，页码判定彻底失效
 * （手机上页码永远停在进入时那一页、后续页也不加载）。
 *
 * 用户在手机上已改用全屏模式来获得沉浸感，地址栏是否收起不再是问题，
 * 不值得为它牺牲页码。
 */
export function enableDocumentScroll(): boolean {
    return false
}


/** 让 body 至少和阅读器一样高，根滚动器才有可滚内容 */
function syncBodyHeight(): void {
    const app = document.getElementById('ehunter-app')
    if (!app) {
        return
    }
    const height = Math.ceil(app.getBoundingClientRect().height)
    if (height > 0 && document.body.style.minHeight !== `${height}px`) {
        document.body.style.minHeight = `${height}px`
    }
}

export function disableDocumentScroll(): void {
    if (!documentScrollActive.value) {
        return
    }
    documentScrollActive.value = false
    document.documentElement.classList.remove(DOC_SCROLL_CLASS)
    if (heightObserver) {
        heightObserver.disconnect()
        heightObserver = null
    }
    document.body.style.minHeight = savedBodyMinHeight
    savedBodyMinHeight = ''
    for (const item of saved) {
        item.element.style.overflow = item.overflow
        item.element.style.height = item.height
    }
    saved = []
    // 还给宿主页面它原来的滚动位置
    window.scrollTo(0, savedScrollY)
}
