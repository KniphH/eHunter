import { store, storeAction } from './app'
import { i18n, lang } from './i18n'
import config from '../../src/config'
import { getWelcomeInstructionText } from '../assets/instructions'
import { getVersionNotesText } from '../assets/versionNotes'
import { TextReq } from '../../src/platform/base/request/TextReq'
import { EHUNTER_HOST_ID } from './shadow'
import pkgJson from '../../package.json'
import { hasOpenModal } from '../utils/modalManager'

interface UpdateDialogOperation {
    name: string
    url: string
}

interface UpdateMessage {
    title: string
    version: string
    text: string
    operations: UpdateDialogOperation[]
    time: number
    duration: number
}

function getEhunterElem(): HTMLDivElement | null {
    /*
     * 取宿主里那个全屏浮层容器 #ehunter-app（position: fixed、宽高 100%）。
     *
     * 原来查的是 `.ehunter-container`：这个 class 只有测试页 core/TestApp.vue 才有，
     * 真实站点上恒为 null。于是 updateViewportSize 里的宽度永远走 innerWidth 兜底，
     * 注释里写的「宽度仍用容器，因为浮层可能不是全宽」这条路径从来没生效过——
     * 一旦容器真的不是全宽（比如以后做成侧边停靠），宽度就会算错。
     */
    return document.getElementById(EHUNTER_HOST_ID) as HTMLDivElement | null
}

let resizeTimeoutId: number = 0
function updateViewportSize() {
    let elem = getEhunterElem()
    /*
     * 高度一律取 window.innerHeight，不取容器 offsetHeight。
     *
     * 容器是全屏 fixed 浮层，理论上两者相等；但只要容器里有元素参与布局
     * （顶栏一出现就会占掉一条高度），offsetHeight 就会缩水，
     * 图片「按视口高度的一半居中」的基准跟着变——
     * 表现就是顶栏一开，图片上移、下方凭空多出一条空白。
     *
     * 实测把顶栏改成 fixed、内联 !important 都没能让这个值稳定下来，
     * 与其继续纠缠谁在占位，不如让高度彻底脱离容器：innerHeight 只反映真实视口。
     * 宽度仍用容器，因为浮层可能不是全宽（侧边目录栏）。
     */
    storeAction.setViewportHeight(window.visualViewport?.height || window.innerHeight)
    if (elem && elem.offsetWidth > 0) {
        storeAction.setViewportWidth(elem.offsetWidth)
    } else {
        // The eHunter reader is always a fullscreen fixed overlay, so the real viewport size
        // is exactly window.innerWidth/innerHeight. Fall back to this when the container
        // isn't measurable yet (e.g. right after a page reload, before its CSS is applied or
        // layout has settled) — otherwise viewportWidth/Height stay at 0 and the reader
        // renders blank until a resize/zoom event forces a re-measure.
        storeAction.setViewportWidth(window.innerWidth)
    }
}

export function initViewportSizeUpdater() {
    updateViewportSize()
    // Re-measure after layout/CSS has settled. This covers the fresh-reload race where the
    // container's size cannot be read synchronously at init (it would otherwise be measured
    // as 0, leaving the reader blank until the first resize/zoom).
    requestAnimationFrame(() => requestAnimationFrame(updateViewportSize))
    const scheduleViewportUpdate = () => {
        window.clearTimeout(resizeTimeoutId)
        resizeTimeoutId = window.setTimeout(() => {
            updateViewportSize()
        }, 50)
    }
    window.addEventListener('resize', scheduleViewportUpdate)
    window.visualViewport?.addEventListener('resize', scheduleViewportUpdate)
}

function handleKeyboardEvent(e: any) {
    const keyboardUpdater = 'keyboard'
    const rawKey = typeof e.key === 'string' ? e.key : ''
    if (e.metaKey || (e.ctrlKey && rawKey !== 'Control')) {
        return
    }
    // 模态弹窗打开期间，阅读器快捷键全部让位给弹窗（Esc/Tab 由 modalManager 处理）。
    if (hasOpenModal()) {
        return
    }
    const target = e.target as HTMLElement | null
    if (target) {
        const tagName = (target.tagName || '').toLowerCase()
        if (tagName === 'input' || tagName === 'textarea' || tagName === 'select' || target.isContentEditable) {
            return
        }
    }

    const key = rawKey.length === 1 ? rawKey.toLowerCase() : rawKey
    const shortcutMap = buildShortcutLookup()
    const actionList = shortcutMap[key]
    if (!actionList || actionList.length === 0) {
        return
    }

    // 同一按键理论上只对应一个动作：即使偏好设置里存在历史重复绑定，
    // 也只执行第一个动作，避免一次按键同时翻页/开弹窗。
    const action = actionList[0]
    if (action) {
        switch (action) {
        case 'goPrev':
            if (store.readingMode == 0) {
                storeAction.setCurViewIndex(store.curViewIndex - 1, keyboardUpdater)
            } else if (store.readingMode == 1) {
                storeAction.setCurViewIndex(store.curViewIndex - store.pagesPerScreen, keyboardUpdater)
            }
            break
        case 'goNext':
            if (store.readingMode == 0) {
                storeAction.setCurViewIndex(store.curViewIndex + 1, keyboardUpdater)
            } else if (store.readingMode == 1 && store.curViewIndex + store.pagesPerScreen < store.pageCount) {
                storeAction.setCurViewIndex(store.curViewIndex + store.pagesPerScreen, keyboardUpdater)
            }
            break
        case 'toggleMoreSettings':
            storeAction.toggleShowMoreSettingsDialog()
            break
        case 'toggleTopBar':
            storeAction.toggleShowTopBar()
            break
        case 'toggleThumbView':
            if (store.readingMode == 0) {
                storeAction.toggleShowThumbView()
            } else {
                storeAction.toggleShowBookThumbView()
            }
            break
        case 'toggleQuickPreview':
            if (store.showThumbExpandDialog) {
                storeAction.closeThumbExpandDialog()
            } else {
                storeAction.openThumbExpandDialog()
            }
            break
        case 'increaseWidthScale':
            storeAction.setWidthScale(Math.min(100, store.widthScale + 5))
            break
        case 'decreaseWidthScale':
            storeAction.setWidthScale(Math.max(30, store.widthScale - 5))
            break
        case 'togglePagination':
            if (store.readingMode == 1) {
                storeAction.toggleShowBookPagination()
            }
            break
        case 'toggleAutoFlip':
            storeAction.toggleIsAutoFlip()
            break
        case 'toggleOddEven':
            storeAction.toggleIsChangeOddEven()
            break
        }
    }
}

function normalizeShortcutToken(token: string): string {
    const trimmed = token.trim()
    if (trimmed.length === 1) {
        return trimmed.toLowerCase()
    }
    return trimmed
}

function buildShortcutLookup(): Record<string, string[]> {
    const result: Record<string, string[]> = {}
    const shortcutBindings = store.shortcutBindings
    for (const actionName of Object.keys(shortcutBindings)) {
        const keyList = (shortcutBindings as Record<string, string>)[actionName]
            .split(',')
            .map(item => normalizeShortcutToken(item))
            .filter(item => item.length > 0)
        for (const key of keyList) {
            if (!result[key]) {
                result[key] = []
            }
            result[key].push(actionName)
        }
    }
    return result
}

export function initKeyboardListener() {
    document.addEventListener('keydown', handleKeyboardEvent)
}


let autoFlipTimerID: number = 0
function handleAutoFlipEvent() {
    if (store.curViewIndex < store.pageCount - 1) {
        let step = store.readingMode == 1 ? store.pagesPerScreen : 1
        storeAction.setCurViewIndex(store.curViewIndex + step, 'autoflip')
    }
}

export function resetAutoFlipTimer() {
    if (autoFlipTimerID) {
        window.clearTimeout(autoFlipTimerID)
    }
    if (store.readingMode == 1 && store.isAutoFlip && store.autoFlipFrequency > 0) {
        autoFlipTimerID = window.setTimeout(handleAutoFlipEvent, store.autoFlipFrequency * 1000)
    }
}

let wheelDelta = 0
let wheelDeltaTimer = 0
export function handleWheelFlipEvent(e: any) {
    if (typeof e.deltaY === 'undefined') {
        e.deltaY = e.wheelDeltaY;
    }
    if (e.metaKey || e.ctrlKey || e.deltaY === 0) {
        return;
    }
    wheelDelta += e.deltaY
    if (wheelDeltaTimer > 0) {
        window.clearTimeout(wheelDeltaTimer)
    }
    wheelDeltaTimer = window.setTimeout(() => {
        wheelDelta = 0
    }, 100)
    if (Math.abs(wheelDelta) < store.wheelSensitivity) {
        return
    }
    // action
    let isToNext = false
    if ((wheelDelta > 0 && !store.IsReverseBookWheeFliplDirection) || wheelDelta < 0 && store.IsReverseBookWheeFliplDirection) {
        isToNext = true
    }
    if (isToNext && store.curViewIndex + store.pagesPerScreen < store.pageCount) {
        storeAction.setCurViewIndex(store.curViewIndex + store.pagesPerScreen, 'wheel')
    }
    if (!isToNext) {
        storeAction.setCurViewIndex(store.curViewIndex - store.pagesPerScreen, 'wheel')
    }
    wheelDelta = 0
    window.clearTimeout(wheelDeltaTimer)
}

export function checkInstructions() {
    if (store.showInstructionDialog) {
        return
    }
    if (!store.hasShownWelcomeInstruction) {
        let uaLang = navigator.language.toLowerCase()
        if (uaLang.startsWith('zh')) {
            storeAction.setLang('cn')
        } else if (uaLang.startsWith('ja') || uaLang.includes('jp')) {
            storeAction.setLang('jp')
        } else {
            storeAction.setLang('en')
        }
        storeAction.markWelcomeInstructionShown()
        openWelcomeInstructionDialog(true)
        return
    }
}

export function openWelcomeInstructionDialog(isCompulsive = false) {
    storeAction.openInstructionDialog({
        title: i18n.value.instructionsAndAbouts,
        mdText: getWelcomeInstructionText(lang.value, config.homePage),
        isCompulsive,
    })
}

function normalizeUpdateMessage(data: any): UpdateMessage | null {
    if (!data || typeof data !== 'object') {
        return null
    }
    const langKey = lang.value === 'cn' || lang.value === 'jp' ? lang.value : 'en'
    const localized = data[langKey]
    if (!localized || typeof localized !== 'object') {
        return null
    }
    const operations = Array.isArray(localized.operations)
        ? localized.operations
            .filter((item: any) => item && typeof item.name === 'string' && typeof item.url === 'string')
            .map((item: any) => ({ name: item.name, url: item.url }))
        : []
    return {
        title: typeof localized.title === 'string' ? localized.title : '',
        version: typeof localized.version === 'string' ? localized.version : '',
        text: typeof localized.text === 'string' ? localized.text : '',
        operations,
        time: Number(localized.time) || 0,
        duration: Number(localized.duration) || 0,
    }
}

async function fetchRemoteUpdateMessage(): Promise<UpdateMessage | null> {
    const requestList = [config.updateServer1, config.updateServer2]
        .filter(url => typeof url === 'string' && url.length > 0)
        .map(url => new TextReq(url, true, true).setCredentials('omit').request())
    if (requestList.length === 0) {
        return null
    }
    try {
        // 两个更新服务器是互为备份的镜像（当前配置里两个 URL 相同，也会并发发两份请求）。
        // 不能用 Promise.race：它在「第一个请求失败」时就 reject，哪怕另一个请求随后成功，
        // 于是网络抖动时只要有一份请求先失败，更新提示就被整体丢弃。
        // 这里等所有请求 settle，取第一个成功的结果；全部失败才返回 null。
        const settled = await Promise.all(
            requestList.map(promise =>
                promise.then(
                    rawText => ({ ok: true as const, rawText }),
                    () => ({ ok: false as const, rawText: '' }),
                ),
            ),
        )
        const rawText = settled.find(item => item.ok)?.rawText
        if (typeof rawText !== 'string' || rawText.length === 0) {
            return null
        }
        const parsed = JSON.parse(rawText)
        return normalizeUpdateMessage(parsed)
    } catch (e) {
        return null
    }
}

function checkNewVersionNotice() {
    const appVersion = pkgJson.version
    if (store.lastSeenVersionNotice === appVersion) {
        return
    }
    storeAction.openInstructionDialog({
        title: `${i18n.value.versionUpdate} v${appVersion}`,
        mdText: getVersionNotesText(lang.value),
        isCompulsive: true,
        operations: [{
            name: i18n.value.confirm,
            btnType: 'plain',
            isCloseModal: true,
            onClick: () => storeAction.markVersionNoticeSeen(appVersion),
        }],
    })
}

async function checkRemoteUpdateNotice() {
    const message = await fetchRemoteUpdateMessage()
    if (!message) {
        return
    }
    const appVersion = pkgJson.version
    const now = Date.now()
    const isNewVersion = message.version !== appVersion
    const isReleaseTime = now > message.time
    const isOverDuration = (now - store.lastRemoteUpdateNoticeAt) > message.duration
    if (!isNewVersion || !isReleaseTime || !isOverDuration) {
        return
    }
    storeAction.markRemoteUpdateNoticeShown(now)
    const operations = [{
        name: i18n.value.later,
        btnType: 'plain',
        isCloseModal: true,
    }, ...message.operations.map(item => ({
        name: item.name,
        btnType: 'plain',
        isCloseModal: true,
        onClick: () => window.open(item.url, '_blank'),
    }))]
    storeAction.openInstructionDialog({
        title: message.title,
        mdText: message.text,
        isCompulsive: true,
        operations,
    })
}

let hasStartedVersionCheck = false
export function checkVersion() {
    if (hasStartedVersionCheck) {
        return
    }
    hasStartedVersionCheck = true
    window.setTimeout(async () => {
        await checkRemoteUpdateNotice()
        checkNewVersionNotice()
    }, 5000)
}
