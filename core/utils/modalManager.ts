/*
 * 轻量模态管理层（无第三方依赖，也不依赖 Vue）。
 *
 * 职责：
 *  - 维护模态栈，Esc 只关闭最上层；
 *  - 初始聚焦、Tab/Shift+Tab 焦点陷阱、焦点移出时拉回；
 *  - 关闭后把焦点归还给打开前的元素；
 *  - 第一个模态打开时锁背景滚动，全部关闭后恢复。
 *
 * 所有弹窗都在 Shadow DOM 内，因此用 deepActiveElement 穿透 shadowRoot，
 * 并在 window capture 阶段处理键盘，避免被背景阅读器快捷键抢先。
 */

export interface ModalRegistration {
    id: symbol
    root: () => HTMLElement | null
    onEscape: () => void
    closeOnEsc: boolean
    initialFocus?: () => HTMLElement | null
}

const FOCUSABLE_SELECTOR = [
    'button:not([disabled])',
    'a[href]',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
    '[role="button"]:not([aria-disabled="true"])',
    '[role="switch"]:not([aria-disabled="true"])',
    '[role="menuitem"]:not([aria-disabled="true"])',
    '[role="option"]:not([aria-disabled="true"])',
].join(',')

const stack: ModalRegistration[] = []
let savedActive: HTMLElement | null = null
let savedBodyOverflow: string | null = null
let savedHtmlOverflow: string | null = null
let listenersInstalled = false

function deepActiveElement(): HTMLElement | null {
    let active = (document.activeElement as HTMLElement | null) || null
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
        active = active.shadowRoot.activeElement as HTMLElement
    }
    return active
}

function isVisible(el: HTMLElement): boolean {
    if (!el.isConnected) return false
    if (el.hidden) return false
    if (el.getAttribute('aria-hidden') === 'true') return false
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    return el.getClientRects().length > 0
}

function getFocusable(root: HTMLElement): HTMLElement[] {
    return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isVisible)
}

function focusModal(reg: ModalRegistration): void {
    const root = reg.root()
    if (!root) return
    const preferred = reg.initialFocus?.()
    if (preferred && isVisible(preferred)) {
        preferred.focus()
        return
    }
    const first = getFocusable(root)[0]
    if (first) {
        first.focus()
        return
    }
    if (!root.hasAttribute('tabindex')) {
        root.setAttribute('tabindex', '-1')
    }
    root.focus()
}

function lockScroll(): void {
    savedBodyOverflow = document.body.style.overflow
    savedHtmlOverflow = document.documentElement.style.overflow
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
}

function unlockScroll(): void {
    if (savedBodyOverflow !== null) {
        document.body.style.overflow = savedBodyOverflow
        savedBodyOverflow = null
    }
    if (savedHtmlOverflow !== null) {
        document.documentElement.style.overflow = savedHtmlOverflow
        savedHtmlOverflow = null
    }
}

function onKeydown(event: KeyboardEvent): void {
    const top = stack[stack.length - 1]
    if (!top) return
    const root = top.root()
    if (!root) return

    if (event.key === 'Escape') {
        if (top.closeOnEsc) {
            event.preventDefault()
            event.stopPropagation()
            top.onEscape()
        }
        return
    }

    if (event.key !== 'Tab') return

    const focusable = getFocusable(root)
    const active = deepActiveElement()
    if (focusable.length === 0) {
        event.preventDefault()
        focusModal(top)
        return
    }

    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const inside = active ? root.contains(active) : false
    if (!inside) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
        return
    }
    if (event.shiftKey && (active === first || active === root)) {
        event.preventDefault()
        last.focus()
    } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
    }
}

function onFocusIn(event: FocusEvent): void {
    const top = stack[stack.length - 1]
    if (!top) return
    const root = top.root()
    if (!root) return
    const target = event.composedPath?.()[0] as Node | undefined
    if (!target || !root.contains(target)) {
        focusModal(top)
    }
}

function installListeners(): void {
    if (listenersInstalled) return
    listenersInstalled = true
    window.addEventListener('keydown', onKeydown, true)
    window.addEventListener('focusin', onFocusIn, true)
}

export function registerModal(reg: ModalRegistration): () => void {
    installListeners()
    const wasEmpty = stack.length === 0
    if (wasEmpty) {
        savedActive = deepActiveElement()
        lockScroll()
    }
    stack.push(reg)
    // 等当前同步更新完成后再聚焦，保证 v-if 内容已挂载。
    queueMicrotask(() => {
        if (stack[stack.length - 1] === reg) {
            focusModal(reg)
        }
    })
    return () => unregisterModal(reg)
}

export function unregisterModal(reg: ModalRegistration): void {
    const index = stack.indexOf(reg)
    if (index === -1) return
    stack.splice(index, 1)
    if (stack.length === 0) {
        unlockScroll()
        const target = savedActive
        savedActive = null
        if (target && target.isConnected) {
            queueMicrotask(() => target.focus())
        }
        return
    }
    const top = stack[stack.length - 1]
    queueMicrotask(() => {
        if (stack[stack.length - 1] === top) {
            focusModal(top)
        }
    })
}

export function hasOpenModal(): boolean {
    return stack.length > 0
}

export function getOpenModalCount(): number {
    return stack.length
}