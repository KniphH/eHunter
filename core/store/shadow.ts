/**
 * Shadow DOM 挂载点。
 *
 * 单独成模块是为了避免 main.ts 与各个组件之间互相 import 造成循环依赖：
 * main.ts 建好 shadow 后把节点登记进来，组件用 getMountPoint() 作为 teleport 目标。
 * teleport 必须传**元素**而不是选择器——选择器走 document.querySelector，
 * 穿透不了 shadow 边界。
 */
let mountPoint: HTMLElement | null = null

/**
 * 宿主页面上那个全屏浮层容器的 id（与 src/main.ts 的 EHUNTER_CONTAINER_ID 同值）。
 *
 * 组件里凡是需要「拿到阅读器容器」的地方都要用它：容器在文档层，
 * 里面的 `.ehunter-app` 等节点在 shadow root 里，两者查询方式完全不同。
 */
export const EHUNTER_HOST_ID = 'ehunter-app'

export function setMountPoint(element: HTMLElement | null): void {
    mountPoint = element
}

export function getMountPoint(): HTMLElement | null {
    return mountPoint
}
