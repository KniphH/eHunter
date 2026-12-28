export interface GestureStartPayload {
    clientX: number
    clientY: number
    pointerType: 'mouse' | 'touch' | 'pen'
    sourceEvent: Event
}

interface ActivatorOptions {
    longPressMs: number
    moveTolerance?: number
    onActivate: (payload: GestureStartPayload) => void
}

export function createGestureActivator(options: ActivatorOptions) {
    let timer = 0
    let startX = 0
    let startY = 0
    let active = false
    const moveTolerance = options.moveTolerance ?? 8

    const clearTimer = () => {
        if (timer) {
            window.clearTimeout(timer)
            timer = 0
        }
    }

    const cancel = () => {
        clearTimer()
        active = false
    }

    const activate = (clientX: number, clientY: number, pointerType: 'mouse' | 'touch' | 'pen', sourceEvent: Event) => {
        active = true
        options.onActivate({ clientX, clientY, pointerType, sourceEvent })
    }

    const onPointerDown = (event: PointerEvent) => {
        // 新的一次按下即新手势：先清掉上一次长按可能残留的 active，
        // 否则长按激活后若 pointerup 未走到 cancel，后续快速点按会带着旧 active。
        active = false
        const pointerType = (event.pointerType as 'mouse' | 'touch' | 'pen') || 'mouse'
        startX = event.clientX
        startY = event.clientY
        if (pointerType === 'mouse') {
            activate(event.clientX, event.clientY, 'mouse', event)
            return
        }
        clearTimer()
        timer = window.setTimeout(() => {
            timer = 0
            activate(event.clientX, event.clientY, pointerType, event)
        }, options.longPressMs)
    }

    const onPointerMove = (event: PointerEvent) => {
        if (active || !timer) {
            return
        }
        const moved = Math.abs(event.clientX - startX) > moveTolerance || Math.abs(event.clientY - startY) > moveTolerance
        if (moved) {
            cancel()
        }
    }

    const onPointerEnd = () => {
        // 无论是否已激活都要取消：长按激活后 active=true，旧实现因此跳过 cancel，
        // 下一次快速点按重新 arm 的定时器在 pointerup 后不会被清掉，到点会再触发一次
        // 多余的 onActivate（表现为长按拖动手柄后，紧接着的一次轻点也被当成长按）。
        cancel()
    }

    return {
        onPointerDown,
        onPointerMove,
        onPointerUp: onPointerEnd,
        onPointerCancel: onPointerEnd,
        cancel,
    }
}
