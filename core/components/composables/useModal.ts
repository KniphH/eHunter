import { nextTick, onBeforeUnmount, watch } from 'vue'
import { registerModal, type ModalRegistration } from '../../utils/modalManager'

export interface UseModalOptions {
    /** 当前弹窗是否打开（getter 或 computed） */
    isOpen: () => boolean
    /** 焦点陷阱与滚动锁定的根元素 */
    root: () => HTMLElement | null
    /** Esc 或关闭请求 */
    onEscape: () => void
    /** 是否允许 Esc 关闭（强制弹窗传 false） */
    closeOnEsc?: boolean
    /** 初始聚焦元素兜底；不传则聚焦根内第一个可聚焦控件 */
    initialFocus?: () => HTMLElement | null
}

/**
 * Vue 适配层：监听 open 变化，把弹窗注册/注销到全局模态栈。
 */
export function useModal(options: UseModalOptions): void {
    const registration: ModalRegistration = {
        id: Symbol('ehunter-modal'),
        root: options.root,
        onEscape: options.onEscape,
        closeOnEsc: options.closeOnEsc !== false,
        initialFocus: options.initialFocus,
    }
    let unregister: (() => void) | null = null

    function mount(): void {
        if (unregister) return
        nextTick(() => {
            if (!options.isOpen() || unregister) return
            if (!options.root()) return
            unregister = registerModal(registration)
        })
    }

    function unmount(): void {
        if (!unregister) return
        const fn = unregister
        unregister = null
        fn()
    }

    watch(
        () => options.isOpen(),
        open => {
            if (open) mount()
            else unmount()
        },
        { immediate: true },
    )

    onBeforeUnmount(unmount)
}