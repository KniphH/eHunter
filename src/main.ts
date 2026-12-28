import { createApp, ref, h } from 'vue'
import { setMountPoint } from '../core/store/shadow'
import { superResolutionService } from '../core/service/SuperResolutionService'
import TestApp from '../core/TestApp.vue'
import LoadingView from '../core/components/LoadingView.vue'
import '../core/style/_normalize.scss'
import { NameAlbumService, type AlbumService } from '../core/service/AlbumService'
import { init as initAlbumStore, store } from '../core/store/app'
import { detectPlatform } from './platform/detector'
import { createPlatformService } from './platform/factory'
import { initializeWithTimeout } from './platform/initializer'
import { applyPlatformHostActions } from './platform/hostActions'
import { isChallengeFrame, isCloudflareChallengeDocument } from './platform/cloudflare'
import { challengeState } from '../core/store/challenge'
import { hasNhentaiPageStructure } from './platform/nh/structure'
import { LocalFolderAlbumService, pickFolder } from './local/folderService'
import { promptPickFolder } from './local/folderPrompt'
import PlatformService from './platform/base/service/PlatformService.js'
import { Platform, type InitializationError } from './platform/types'

/// <reference types="vite-svg-loader" />

// Module-scope shared state. The reader's Vue app is mounted ONCE; on SPA navigation we only
// refresh the store (via initAlbumStore), never tear the app down — tearing it down would
// re-register global listeners and reset the store singleton.
let ehunterApp: ReturnType<typeof createApp> | null = null
/**
 * Shadow DOM 边界。
 *
 * 插件以前直接挂在宿主文档上，宿主的全局 CSS（Bootstrap 的 button/div 规则、
 * 各种 * 选择器）会漏进来，只能一处处打 !important，永远补不完，而且每遇到
 * 一个新站点就要再适配一次。
 *
 * 把 Vue 挂到 Shadow Root 里，宿主样式**完全无法穿透**，插件样式只由自己的
 * CSS 决定。这是从根上解决，不是逐站适配。
 */
let ehunterShadowRoot: ShadowRoot | null = null
let ehunterShadowMount: HTMLElement | null = null


let isMounted = false
let hostActionsApplied = false
let hideTimerId: number | null = null
let originalViewportContent: string | null = null
let hadViewportMeta = false
let viewportAdjusted = false
// Platform the currently mounted reader was built for.
let mountedPlatform: Platform | null = null
/** 「打开本地文件夹」选中的那个 service，Platform.LOCAL 时用它替代网络实现 */
let pendingLocalService: LocalFolderAlbumService | null = null
/**
 * 当前挂载着的平台服务。
 *
 * 以前没有任何地方持有它，`JmAlbumServiceImpl.dispose()` 因此成了死代码：
 * 关掉阅读器或切到另一个作品后，它还原出来的 blob URL 一直没人 revoke，
 * 要等整个页面卸载才释放。stopEHunter 里靠这个引用补上回收。
 */
let activeAlbumService: AlbumService | null = null
// Incremented every time an artwork load starts. Only the newest load may apply its result
// to the store — the initial fetch is async, so without this a slow first artwork could
// finish AFTER a newer one and overwrite the reader with the wrong (older) artwork.
let reloadGeneration = 0

type EHunterUiBridge = {
  open: () => void
  close: () => void
  toggle: (show: boolean) => void
  /** 由插件界面里的点击调用：只有真实点击才能弹出系统文件选择框 */
  openLocalFolder: () => void
}

type WindowWithEHunterBridge = Window & {
  __EHUNTER_UI__?: EHunterUiBridge
}

const EHUNTER_STATUS_KEY = 'ehunter:reader:open'
const EHUNTER_SWITCH_ID = 'ehunter-switch'
const EHUNTER_CONTAINER_ID = 'ehunter-app'
/** 验证窗口的 window.name，和 challenge store 里保持一致 */
const VERIFY_WINDOW_NAME = 'ehunter-cf-verify'
/** 「刚打开过验证窗口」的标记键，与 challenge store 保持一致 */
const VERIFY_POPUP_KEY = 'ehunter:verify-popup-at'
/** 验证窗口写、父窗口读的 localStorage 键 */
const VERIFY_READY_KEY = 'ehunter:verify-ready'
const EHUNTER_OPEN_DURATION_MS = 720
const EHUNTER_CLOSE_DURATION_MS = 580
const EHUNTER_OPEN_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const EHUNTER_CLOSE_EASING = 'cubic-bezier(0.55, 0.08, 0.68, 0.53)'

function readEHunterStatus(): boolean {
  // 存储层统一按结构化值返回后，这里不用再兼容 'true'/'false' 字符串
  const value = PlatformService.storageGet(EHUNTER_STATUS_KEY, true)
  return typeof value === 'boolean' ? value : true
}

function writeEHunterStatus(open: boolean): void {
  PlatformService.storageSet(EHUNTER_STATUS_KEY, open)
}

function createEhunterSwitch(onOpen: () => void): void {
  const existing = document.getElementById(EHUNTER_SWITCH_ID)
  if (existing) {
    existing.remove()
  }

  /*
   * 这个"拉绳"会被宿主样式影响（Bootstrap 站点尤其明显：容器被压在下面、
   * 或者 span 的尺寸被全局规则改掉）。用 setProperty + important 钉死，
   * z-index 直接顶到最大值，保证任何站点都盖不住它。
   */
  const container = document.createElement('div')
  const pin = (prop: string, value: string): void => {
    container.style.setProperty(prop, value, 'important')
  }
  pin('display', 'flex')
  pin('flex-direction', 'column')
  pin('justify-content', 'center')
  pin('align-items', 'center')
  pin('position', 'fixed')
  pin('right', '100px')
  pin('top', '-150px')
  pin('z-index', '2147483647')
  pin('cursor', 'pointer')
  pin('visibility', 'visible')
  pin('opacity', '1')
  pin('pointer-events', 'auto')
  container.style.transition = 'all 0.2s cubic-bezier(.46,-0.23,.37,2.38)'
  container.setAttribute('title', 'open eHunter')
  container.setAttribute('id', EHUNTER_SWITCH_ID)
  container.addEventListener('click', () => {
    container.style.top = '-50px'
    window.setTimeout(() => {
      container.style.top = '-150px'
    }, 2000)
    onOpen()
  })

  const line = document.createElement('span')
  line.style.setProperty('display', 'block', 'important')
  line.style.setProperty('width', '2px', 'important')
  line.style.setProperty('height', '200px', 'important')
  line.style.setProperty('background', '#2ecc71', 'important')
  line.style.setProperty('box-shadow', '0 1px 6px rgba(0,0,0,.117647), 0 1px 4px rgba(0,0,0,.117647)', 'important')
  container.appendChild(line)

  const ring = document.createElement('span')
  ring.style.setProperty('display', 'block', 'important')
  ring.style.setProperty('border', '2px solid #2ecc71', 'important')
  ring.style.setProperty('border-radius', '50%', 'important')
  ring.style.setProperty('width', '15px', 'important')
  ring.style.setProperty('height', '15px', 'important')
  ring.style.setProperty('box-shadow', '0 1px 6px rgba(0,0,0,.117647), 0 1px 4px rgba(0,0,0,.117647)', 'important')
  container.appendChild(ring)

  document.body.appendChild(container)
}

const isMobileLike = (): boolean => {
  return window.matchMedia('(pointer: coarse)').matches || /iphone|ipad|ipod|android|mobile/i.test(navigator.userAgent)
}

const ensureEHViewportForOpen = (): void => {
  if (mountedPlatform !== Platform.EH || !isMobileLike()) {
    return
  }

  let viewportMeta = document.querySelector('meta[name="viewport"]') as HTMLMetaElement | null
  const desiredContent = 'width=device-width, initial-scale=1, viewport-fit=cover'

  if (!viewportAdjusted) {
    hadViewportMeta = Boolean(viewportMeta)
    originalViewportContent = viewportMeta
      ? viewportMeta.getAttribute('content')
      : null
    viewportAdjusted = true
  }

  if (!viewportMeta) {
    viewportMeta = document.createElement('meta')
    viewportMeta.name = 'viewport'
    viewportMeta.setAttribute('data-ehunter-managed', '1')
    ;(document.head || document.documentElement).appendChild(viewportMeta)
  }

  viewportMeta.setAttribute('content', desiredContent)
}

const restoreEHViewportOnClose = (): void => {
  if (!viewportAdjusted) {
    return
  }

  const viewportMeta = document.querySelector('meta[name="viewport"]') as HTMLMetaElement | null
  if (!hadViewportMeta) {
    if (viewportMeta?.getAttribute('data-ehunter-managed') === '1') {
      viewportMeta.remove()
    }
  } else if (viewportMeta) {
    if (originalViewportContent === null) {
      viewportMeta.removeAttribute('content')
    } else {
      viewportMeta.setAttribute('content', originalViewportContent)
    }
  }

  originalViewportContent = null
  hadViewportMeta = false
  viewportAdjusted = false
}

const clearHideTimer = (): void => {
  if (hideTimerId !== null) {
    window.clearTimeout(hideTimerId)
    hideTimerId = null
  }
}

const scheduleHideContainer = (container: HTMLElement, delayMs: number): void => {
  clearHideTimer()
  hideTimerId = window.setTimeout(() => {
    container.style.visibility = 'hidden'
    container.style.pointerEvents = 'none'
    hideTimerId = null
  }, delayMs)
}

const ensureMounted = (platform: Platform): HTMLElement => {
  let container = document.getElementById(EHUNTER_CONTAINER_ID)
  if (!container) {
    container = document.createElement('div')
    container.id = EHUNTER_CONTAINER_ID
    container.classList.add('normalize')
    container.style.position = 'fixed'
    container.style.height = '100%'
    container.style.width = '100%'
    container.style.transitionProperty = 'top'
    container.style.transitionDuration = `${EHUNTER_OPEN_DURATION_MS}ms`
    container.style.transitionTimingFunction = EHUNTER_OPEN_EASING
    container.style.background = '#333333'
    container.style.zIndex = '2147483647'
    container.style.top = '-100%'
    container.style.left = '0'
    container.style.visibility = 'hidden'
    container.style.pointerEvents = 'none'
    document.body.appendChild(container)
  }

  if (!isMounted) {
    const app = createApp({
      setup() {
        const isLoading = ref(true)
        const error = ref<InitializationError | null>(null)

        const init = async () => {
          const gen = ++reloadGeneration
          try {
            if (!hostActionsApplied && platform !== Platform.LOCAL) {
              applyPlatformHostActions(platform)
              hostActionsApplied = true
            }

            const albumService = platform === Platform.LOCAL && pendingLocalService
              ? pendingLocalService
              : createPlatformService(platform)
            activeAlbumService = albumService
            app.provide(NameAlbumService, albumService)
            await initializeWithTimeout(albumService, platform)
            // Apply only when no newer load has started: the initial fetch is async, so if
            // the user navigated to another artwork meanwhile, a late result here would
            // overwrite the newer artwork with the older one.
            if (gen === reloadGeneration) {
              // Push data into the store. On first load this fixes the Pixiv fetch race
              // (App.vue's onMounted may run before the async fetch resolves); on SPA
              // re-initialization this is the only path that refreshes the store.
              initAlbumStore(albumService)
            }
            isLoading.value = false
          } catch (err) {
            isLoading.value = false
            const initError = err as InitializationError
            // 正在走验证流程时不甩红色错误面板，弹层里的提示已经说明情况
            if (!challengeState.active) {
              error.value = initError
            }
            console.error('eHunter initialization failed:', {
              message: initError.message,
              stack: initError.stack,
              platform: initError.platform,
              url: initError.url,
              timestamp: initError.timestamp
            })
          }
        }

        init()

        const handleClose = () => {
          writeEHunterStatus(false)
          restoreEHViewportOnClose()
          document.body.style.overflow = ''
          const root = document.getElementById(EHUNTER_CONTAINER_ID)
          if (root) {
            root.style.top = '-100%'
            scheduleHideContainer(root, EHUNTER_CLOSE_DURATION_MS)
          }
        }

        return () => h(LoadingView, {
          isLoading: isLoading.value,
          error: error.value,
          onClose: handleClose
        }, {
          default: () => h(TestApp)
        })
      },
    })

    // 建立 shadow 边界并把样式与挂载点放进去
    if (!ehunterShadowRoot) {
      try {
        ehunterShadowRoot = container.attachShadow({ mode: 'open' })
      } catch {
        // 极少数环境不允许 attachShadow（比如容器已被挂过），退回到普通挂载
        ehunterShadowRoot = null
      }
    }
    if (ehunterShadowRoot && !ehunterShadowMount) {
      const style = document.createElement('style')
      style.textContent = String((window as unknown as Record<string, unknown>).__EHUNTER_CSS__ || '')
      ehunterShadowRoot.appendChild(style)

      ehunterShadowMount = document.createElement('div')
      ehunterShadowMount.id = 'ehunter-shadow-mount'
      ehunterShadowMount.style.height = '100%'
      ehunterShadowMount.style.width = '100%'
      ehunterShadowRoot.appendChild(ehunterShadowMount)
      setMountPoint(ehunterShadowMount)
    }

    if (ehunterShadowMount) {
      app.mount(ehunterShadowMount)
    } else {
      // 降级：样式注入 <head>，直接挂在容器上
      const fallbackStyle = document.createElement('style')
      fallbackStyle.textContent = String((window as unknown as Record<string, unknown>).__EHUNTER_CSS__ || '')
      document.head.appendChild(fallbackStyle)
      setMountPoint(container)
      app.mount(container)
    }
    ehunterApp = app
    isMounted = true
    mountedPlatform = platform
    /*
     * 桥接对象在这里挂，不只挂在 mountPlatform 里。
     * 「打开本地文件夹」可能在没有任何平台挂载的情况下把阅读器拉起来
     * （用户在随便一个页面点了菜单），那时 mountPlatform 根本没跑过，
     * 阅读器里的"打开本地文件夹"菜单项就点不出东西。
     */
    ;(window as WindowWithEHunterBridge).__EHUNTER_UI__ = {
      open: openEHunter,
      close: closeEHunter,
      toggle: toggleEHunterView,
      openLocalFolder: () => {
        void openLocalFolder()
      }
    }
  }

  return container
}

/**
 * 插件开着的时候，把宿主页面的图片加载停掉。
 *
 * 否则同一张图会被加载两遍：宿主页面自己拉一遍（它并不显示），插件再拉一遍。
 * 做法是把 img 的 src 摘下来暂存到 data 属性里——不删节点、不动 iframe，
 * 这样 Cloudflare 的 Turnstile 容器仍然完好，只是不再白下载图片。
 * 关掉插件时原样恢复。
 */
let hostImageObserver: MutationObserver | null = null

function stripHostImage(node: ParentNode): void {
  const imgs = node instanceof HTMLImageElement ? [node] : Array.from(node.querySelectorAll?.('img') || [])
  for (const img of imgs) {
    if (img.closest(`#${EHUNTER_CONTAINER_ID}`) || img.closest(`#${EHUNTER_SWITCH_ID}`)) {
      continue
    }
    const src = img.getAttribute('src')
    if (src && !src.startsWith('data:') && !src.startsWith('blob:')) {
      img.setAttribute('data-ehunter-saved-src', src)
      img.removeAttribute('src')
    }
  }
}

function blockHostImageLoading(): void {
  if (hostImageObserver) {
    return
  }
  stripHostImage(document)
  hostImageObserver = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      for (const node of Array.from(mutation.addedNodes)) {
        if (node instanceof HTMLElement || node instanceof HTMLImageElement) {
          stripHostImage(node as ParentNode)
        }
      }
    }
  })
  hostImageObserver.observe(document.documentElement, { childList: true, subtree: true })
}

function restoreHostImageLoading(): void {
  hostImageObserver?.disconnect()
  hostImageObserver = null
  document.querySelectorAll('img[data-ehunter-saved-src]').forEach(img => {
    const saved = img.getAttribute('data-ehunter-saved-src')
    if (saved) {
      img.setAttribute('src', saved)
    }
    img.removeAttribute('data-ehunter-saved-src')
  })
}

/*
 * 页面生命周期的兜底。
 *
 * 摘掉宿主图片 src 之后，如果用户**没有点关闭**而是直接后退/关闭标签页，
 * 我们就收不到「关闭插件」的信号，那些 src 会一直空着。
 * 尤其是从漫画页后退到列表页：走 BFCache 时文档被冻结再恢复，
 * 列表页的图片全都加载不出来，用户必须手动刷新才能恢复。
 *
 * 所以：页面被隐藏时先把图片还回去；从 BFCache 恢复时再按当前插件状态决定
 * 是否重新阻断。
 */
window.addEventListener('pagehide', () => {
  restoreHostImageLoading()
})

window.addEventListener('pageshow', event => {
  if (!event.persisted) {
    return
  }
  // BFCache 恢复：插件是关着的就把图片放回去；开着才继续阻断
  if (readEHunterStatus()) {
    blockHostImageLoading()
  } else {
    restoreHostImageLoading()
  }
})

const toggleEHunterView = (show: boolean): void => {
  const container = ensureMounted(mountedPlatform!)
  // 阅读器打开时不显示那个"拉绳"：它只用来在关闭状态下把插件叫出来。
  // 之前一直挂着，打开后会叠在页面上。
  const switchEl = document.getElementById(EHUNTER_SWITCH_ID)
  if (switchEl) {
    switchEl.style.setProperty('display', show ? 'none' : 'flex', 'important')
  }
  clearHideTimer()
  container.style.transitionProperty = 'top'
  container.style.transitionDuration = show
    ? `${EHUNTER_OPEN_DURATION_MS}ms`
    : `${EHUNTER_CLOSE_DURATION_MS}ms`
  container.style.transitionTimingFunction = show
    ? EHUNTER_OPEN_EASING
    : EHUNTER_CLOSE_EASING
  if (show) {
    // 只锁 body 不够：宿主页面的滚动容器可能在 html 上，
    // 右侧那条滚动条会留着、还能拖，但拖动对插件没有任何作用。
    document.documentElement.style.overflow = 'hidden'
    document.body.style.overflow = 'hidden'
  } else {
    document.documentElement.style.overflow = ''
    document.body.style.overflow = ''
  }

  if (show) {
    // 插件接管显示：宿主页面的图片不用再下载了
    blockHostImageLoading()
    ensureEHViewportForOpen()
    container.style.visibility = 'visible'
    container.style.pointerEvents = 'auto'
    requestAnimationFrame(() => {
      container.style.top = '0'
    })
    return
  }

  // 关掉插件：把宿主页面的图片放回去，让它自己继续加载
  restoreHostImageLoading()
  restoreEHViewportOnClose()
  container.style.top = '-100%'
  scheduleHideContainer(container, EHUNTER_CLOSE_DURATION_MS)
}

const openEHunter = (): void => {
  writeEHunterStatus(true)
  toggleEHunterView(true)
}

const closeEHunter = (): void => {
  writeEHunterStatus(false)
  toggleEHunterView(false)
}

/**
 * Tear the reader down so it can be re-bootstrapped for another artwork.
 *
 * This is the key to SPA re-initialization: components such as PageView capture the album
 * service via `inject(NameAlbumService)` at setup time, so refreshing the store alone is
 * NOT enough — they would keep calling `getImgSrc()` on the PREVIOUS artwork's service and
 * keep loading the first artwork's images. Re-mounting gives them the new service.
 *
 * Re-mounting is safe because app.ts init() registers the global keyboard/resize listeners
 * and runs the one-time checks only on the FIRST call (guarded by `isInited`), while the
 * album data is refreshed on every call.
 */
function stopEHunter(): void {
  /*
   * 平台服务自己产出的 blob（JM 还原后的图）在这里回收。
   *
   * 顺序注意：本地文件夹那个 service 既是 pendingLocalService 也可能是
   * activeAlbumService，它下面有专门的 dispose，这里先比一下别重了。
   */
  if (activeAlbumService && activeAlbumService !== pendingLocalService) {
    activeAlbumService.dispose?.()
  }
  activeAlbumService = null

  // 本地文件夹的图片是 blob 地址，切走后必须释放，否则选过大文件夹会一直占内存
  if (pendingLocalService) {
    pendingLocalService.dispose()
    pendingLocalService = null
  }
  if (ehunterApp) {
    ehunterApp.unmount()
    ehunterApp = null
  }
  isMounted = false

  // Clear the previous artwork so nothing lingers while the new one is being fetched.
  store.pageCount = 0
  store.imgPageInfos = []
  store.thumbInfos = []
  store.curViewIndex = 0

  /*
   * 离开作品页时必须把宿主图片还回去。
   * 之前在 stopEHunter 里漏了这一步：侧键后退到列表页时会走到这里，
   * 插件确实卸载了，但被摘掉的 <img> src 没人恢复，
   * 列表页就一片空白，只能手动刷新。
   */
  restoreHostImageLoading()

  /*
   * 关掉阅读器就把超分的重试定时器和缓存一起清掉。
   * 失败重试是 1 秒一次、不设上限的，如果换作品或离开后还留着，
   * 会对着早就没人看的页一直重算。
   */
  superResolutionService.clearCache()

  document.body.style.overflow = ''
  document.documentElement.style.overflow = ''
  restoreEHViewportOnClose()

  const container = document.getElementById(EHUNTER_CONTAINER_ID)
  if (container) {
    container.style.top = '-100%'
    container.style.visibility = 'hidden'
    container.style.pointerEvents = 'none'
  }
}

/**
 * 把本地文件夹当漫画看。
 *
 * 浏览器不允许脚本直接按路径读盘，必须由用户用文件选择器选一个目录，
 * 之后浏览器把里面的 File 对象交给脚本。选中后用文件里的图片构造一个
 * LocalFolderAlbumService，走和线上作品完全一样的阅读链路（含超分）。
 */
async function openLocalFolder(): Promise<void> {
  const picked = await pickFolder()
  if (!picked) {
    return
  }

  const service = new LocalFolderAlbumService(picked.files, picked.folderName)
  if (service.getPageCount() === 0) {
    // 建 service 的时候已经为每个文件 createObjectURL 了，直接返回要还回去
    service.dispose()
    console.warn('eHunter: 选中的文件夹里没有图片')
    return
  }

  // 当前可能正挂载着别的平台，先彻底卸掉再换成本地作品
  stopEHunter()
  if (pendingLocalService) {
    pendingLocalService.dispose()
  }
  pendingLocalService = service

  ensureMounted(Platform.LOCAL)
  openEHunter()
}

/** 注册脚本管理器菜单项（Tampermonkey 右键图标可见） */
function registerLocalFolderMenu(): void {
  const register = (globalThis as any).GM_registerMenuCommand
  if (typeof register !== 'function') {
    return
  }
  register('📁 打开本地文件夹', () => {
    /*
     * 这里**不能**直接 openLocalFolder()。
     *
     * 这个回调是脚本管理器从扩展进程发消息触发的，不属于页面上的用户手势，
     * 浏览器不会给它用户激活，里面 pickFolder() 的 input.click() 会被静默拦截
     * （既不弹框也不报错，看着就是"菜单点了没反应"）。
     *
     * 所以先挂一个提示层，真正由用户在页面上点一下按钮再开选择框。
     */
    promptPickFolder(() => {
      void openLocalFolder()
    })
  })
}

// Pixiv is a Next.js SPA: clicking another artwork triggers history.pushState + a React
// re-render of <main> WITHOUT a full page reload, so the userscript never re-runs and the
// reader keeps showing the previous artwork. We watch the URL and re-initialize accordingly.
function installSpaNavigationWatcher(): void {
  let lastKey = location.pathname + location.search + location.hash

  const onUrlMaybeChanged = (): void => {
    const key = location.pathname + location.search + location.hash
    if (key === lastKey) {
      return
    }
    lastKey = key

    const detectionResult = detectPlatform()
    if (!detectionResult.platform) {
      console.log('eHunter: navigated away from album page, hiding reader')
      stopEHunter()
      const switchEl = document.getElementById(EHUNTER_SWITCH_ID)
      if (switchEl) {
        switchEl.remove()
      }
      return
    }

    console.log(`eHunter: URL changed -> ${location.href}, re-initializing reader`)
    // Re-mount the reader for the new artwork (see stopEHunter): this is what makes
    // PageView & friends pick up the new album service instead of the previous one.
    // The bootstrap inside ensureMounted() creates the service, provides it, fetches the
    // artwork and refreshes the store, and shows the loading view until it is ready.
    stopEHunter()
    ensureMounted(detectionResult.platform)
    createEhunterSwitch(openEHunter)
    if (readEHunterStatus()) {
      openEHunter()
    }
  }

  // Intercept client-side routing used by SPAs (Pixiv uses pushState/replaceState).
  const wrap = (type: 'pushState' | 'replaceState'): void => {
    const original = history[type]
    history[type] = function (this: History, ...args: any[]): void {
      const result = (original as (...a: any[]) => void).apply(this, args)
      onUrlMaybeChanged()
      return result
    } as typeof history[typeof type]
  }
  wrap('pushState')
  wrap('replaceState')
  window.addEventListener('popstate', onUrlMaybeChanged)
  window.addEventListener('hashchange', onUrlMaybeChanged)
  /*
   * 不再用 400ms 轮询兜底。
   *
   * 空闲时它每 400ms 醒一次（4 秒约 10 次回调），而 Pixiv/Next.js 这类 SPA
   * 的路由切换全部走上面四个事件，轮询纯属空转。改成零空闲开销的事件补漏：
   *   - pageshow：BFCache 恢复或前进/后退恢复时，URL 可能已经变了；
   *   - visibilitychange：标签页重新可见时补查一次（后台期间发生的导航）。
   * 极端情况下真有不触发任何事件的路由 API，整页跳转后脚本会重新执行，仍能兜底。
   */
  window.addEventListener('pageshow', onUrlMaybeChanged)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      onUrlMaybeChanged()
    }
  })
}

/**
 * 是否是「验证窗口」（由本脚本 window.open 打开，加载站点首页）。
 *
 * 只认 window.name。window.opener 在 Edge 上可能因为 noopener 策略是 null，
 * 拿它做条件会让验证窗口里的脚本什么都不做，父窗口永远等不到完成信号。
 */
function isVerifyPopup(): boolean {
  /*
   * 识别「这是验证小窗」的三条线索，任一成立即可：
   *   1. window.name —— 同源跳转时保留（跨域会丢）
   *   2. sessionStorage 里「刚开过验证窗口」的标记 —— 跨域也能读到
   *   3. 有 opener 且当前是首页 —— 普通浏览几乎不会命中
   *
   * 不能用 URL 参数：带 query 的首页会让 Cloudflare 反复挑战。
   */
  if (window.name === VERIFY_WINDOW_NAME) {
    return true
  }
  try {
    const markedAt = Number(window.sessionStorage.getItem(VERIFY_POPUP_KEY) || 0)
    if (markedAt > 0 && Date.now() - markedAt < 10 * 60 * 1000) {
      const hasOpener = (() => {
        try {
          return window.opener !== null
        } catch {
          return false
        }
      })()
      if (hasOpener || window.name !== '') {
        return true
      }
    }
  } catch {
    // 忽略
  }
  return false
}

/**
 * 验证窗口里：确认页面已经正常，就通知父窗口。
 *
 * 挑战页结构还在就不通知——那说明用户还没验证完，等页面跳转后脚本重跑。
 */
function announceVerifyReadyIfPossible(): void {
  const announce = () => {
    if (isCloudflareChallengeDocument()) {
      return
    }
    try {
      window.localStorage.setItem(VERIFY_READY_KEY, String(Date.now()))
    } catch {
      // localStorage 不可用就算了，父窗口会退回自己的判断
    }
  }
  if (document.readyState === 'complete') {
    announce()
  } else {
    window.addEventListener('load', announce, { once: true })
  }
}

/** 创建容器、挂 UI 桥、按上次状态决定是否自动打开 */
function mountPlatform(platform: Platform): void {
  ensureMounted(platform)
  createEhunterSwitch(openEHunter)
  if (readEHunterStatus()) {
    openEHunter()
  }
}

/**
 * 等 nhentai 的站点结构出现再挂载。
 *
 * 挑战页上这个结构永远不会出现——那是用户完成后整页跳转的事，
 * 所以超时以后安静退出即可，不要报错：用户此刻正看着验证页。
 */
function waitForNhentaiStructure(platform: Platform): void {
  const startedAt = Date.now()
  const timer = window.setInterval(() => {
    if (hasNhentaiPageStructure()) {
      window.clearInterval(timer)
      console.log('eHunter: nhentai page structure ready, mounting')
      mountPlatform(platform)
      return
    }
    if (Date.now() - startedAt > 20000) {
      window.clearInterval(timer)
      console.log('eHunter: gave up waiting for nhentai structure (likely a challenge page)')
    }
  }, 500)
}

// ---- Initial boot ----
if (isVerifyPopup()) {
  /**
   * 这是「验证窗口」——由 window.open 打开、用来完成 Cloudflare 验证的独立小窗口。
   *
   * 它加载的是站点首页。如果首页已经能正常渲染（没有挑战页结构），说明
   * cf_clearance 生效了，往 localStorage 写个记号，父窗口的 storage 事件会收到。
   *
   * 用 localStorage 而不是 window.opener.postMessage：Edge 上 window.open
   * 常常返回 null（即使窗口确实开着），父窗口根本拿不到引用去读状态；
   * 而两个窗口同源，storage 事件一定能送达。
   */
  announceVerifyReadyIfPossible()
} else if (isChallengeFrame()) {
  /**
   * 这个 iframe 是验证覆盖层里用来给用户完成 Cloudflare 验证的。
   * 它加载的仍是站点的 URL，@match 同样会命中，如果不在这里退出，
   * iframe 里会再跑一遍插件、再弹一次覆盖层，就是无限套娃。
   */
  console.log('eHunter: inside challenge frame, skipping initialization')
} else if (isCloudflareChallengeDocument()) {
  /**
   * 整个页面就是 Cloudflare 的验证页（打开 nh 时最常见）。
   * 这种情况下页面上本来就有"请验证您是真人"，用户直接点就行；
   * 插件再弹一层、里面再套一个同样的页面才是多余的。
   * 所以这里完全不挂载，把页面原样交给用户，验证通过后 Cloudflare
   * 会整页跳转到真实内容，脚本重新执行时自然就正常了。
   */
  console.log('eHunter: cloudflare challenge page, leaving it to the user')
} else {
  // 菜单入口：选本地文件夹当漫画看，不依赖当前站点
  registerLocalFolderMenu()

  const initialDetection = detectPlatform()
  if (initialDetection.platform) {
    if (initialDetection.platform === Platform.NH && !hasNhentaiPageStructure()) {
      /**
       * 首次打开 nhentai 时可能先落到 Cloudflare 挑战页：框架在、站点结构不在。
       * 这时候挂载只会撞解析器的 null 错误。先等着，结构一出现就挂载；
       * 如果是挑战页，用户完成后 Cloudflare 整页跳转，脚本会重新执行。
       */
      console.log('eHunter: nhentai page structure not ready, waiting')
      waitForNhentaiStructure(initialDetection.platform)
    } else {
      mountPlatform(initialDetection.platform)
    }
  } else {
    console.log('eHunter: No platform detected (non-album page), skipping initialization')
  }

  // Watch for SPA navigations in all cases so entering/leaving an album page (re)initializes.
  installSpaNavigationWatcher()
}
