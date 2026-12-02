/**
 * 「打开本地文件夹」的入口提示层。
 *
 * ## 为什么需要它
 *
 * 弹系统文件选择框必须由**页面上的真实点击**触发。浏览器要求
 * 「transient user activation」，而油猴菜单项（GM_registerMenuCommand）
 * 的回调是扩展进程发消息转过来的，跑在页面里时没有用户激活，
 * 里面的 `input.click()` 会被静默拦掉 —— 表现就是
 * 「点了菜单，什么都不发生，也不报错」。
 *
 * 所以菜单回调只能做一件事：把这个提示层挂出来。
 * 用户在上面点「选择文件夹」时，那次点击是真的页面点击，
 * 在它的事件链里同步调用 pickFolder() 才能弹出选择框。
 */

const OVERLAY_FLAG = 'data-ehunter-folder-prompt'

const OVERLAY_HTML = `
<style>
    .mask {
        position: fixed;
        top: 0;
        right: 0;
        bottom: 0;
        left: 0;
        background: rgba(0, 0, 0, 0.45);
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
    }
    .card {
        min-width: 260px;
        max-width: 340px;
        background: #2b2b2b;
        color: #f2f2f2;
        border-radius: 8px;
        padding: 18px 18px 14px;
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
        box-sizing: border-box;
    }
    .title {
        font-size: 15px;
        font-weight: 600;
        margin-bottom: 8px;
    }
    .desc {
        font-size: 13px;
        line-height: 1.6;
        color: #b9b9b9;
        margin-bottom: 16px;
        word-break: break-word;
    }
    .actions {
        display: flex;
        flex-direction: row;
        justify-content: flex-end;
        gap: 10px;
    }
    button {
        font: inherit;
        font-size: 13px;
        line-height: 1.2;
        padding: 7px 14px;
        border: 0;
        border-radius: 4px;
        cursor: pointer;
    }
    .cancel {
        background: #3d3d3d;
        color: #dddddd;
    }
    .confirm {
        background: #2ecc71;
        color: #10301c;
        font-weight: 600;
    }
</style>
<div class="mask">
    <div class="card">
        <div class="title">打开本地文件夹</div>
        <div class="desc">选择一个装着图片的文件夹，插件会把里面的图片当作一本漫画打开。</div>
        <div class="actions">
            <button type="button" class="cancel">取消</button>
            <button type="button" class="confirm">选择文件夹</button>
        </div>
    </div>
</div>
`

/**
 * 弹出提示层。用户点「选择文件夹」时同步执行 onConfirm，
 * 调用方要在 onConfirm 里直接调 pickFolder()（不能先 await 别的东西）。
 */
export function promptPickFolder(onConfirm: () => void): void {
    // 已经开着就别叠一层
    if (document.querySelector(`[${OVERLAY_FLAG}]`)) {
        return
    }

    const host = document.createElement('div')
    host.setAttribute(OVERLAY_FLAG, '1')
    /*
     * 宿主站点的全局样式会漏进来，这层壳钉死；内部的卡片再放进 shadow root，
     * 里面的选择器和宿主彻底隔离，不用一处处 !important。
     */
    host.style.setProperty('position', 'fixed', 'important')
    host.style.setProperty('top', '0', 'important')
    host.style.setProperty('left', '0', 'important')
    host.style.setProperty('width', '0', 'important')
    host.style.setProperty('height', '0', 'important')
    host.style.setProperty('z-index', '2147483647', 'important')
    host.style.setProperty('display', 'block', 'important')

    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = OVERLAY_HTML

    const mask = shadow.querySelector('.mask') as HTMLElement
    const cancelBtn = shadow.querySelector('.cancel') as HTMLElement
    const confirmBtn = shadow.querySelector('.confirm') as HTMLElement

    let closed = false
    const close = (): void => {
        if (closed) {
            return
        }
        closed = true
        document.removeEventListener('keydown', onKeydown, true)
        host.remove()
    }

    function onKeydown(e: KeyboardEvent): void {
        if (e.key === 'Escape') {
            e.stopPropagation()
            close()
        }
    }

    cancelBtn.addEventListener('click', close)
    mask.addEventListener('click', (e) => {
        // 只有点遮罩本身才关，点卡片内部不关
        if (e.target === mask) {
            close()
        }
    })
    confirmBtn.addEventListener('click', () => {
        close()
        /*
         * 同步调用：要保住这次点击的用户激活。
         * 一旦先 await 任何东西，激活就可能已经过期，选择框又弹不出来。
         */
        onConfirm()
    })

    document.addEventListener('keydown', onKeydown, true)
    document.body.appendChild(host)
    confirmBtn.focus()
}
