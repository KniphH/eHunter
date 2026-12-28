import { computed, reactive, watch } from 'vue'
import { i18n, lang } from './i18n'
import { isMobileDevice } from '../utils/runtimeEnv'
import type { AlbumService } from '../service/AlbumService'
import { NameAlbumService } from '../service/AlbumService'
import type { ImgPageInfo, ThumbInfo } from 'core/model/model'
import { initViewportSizeUpdater, initKeyboardListener, resetAutoFlipTimer, checkInstructions, openWelcomeInstructionDialog, checkVersion } from './event'
import { clearScriptStorage, readScriptValue, writeScriptValue } from '../service/scriptStorage'
import {
    clampThumbSize,
    createDefaultLayoutPreference,
    normalizeDockSlot,
    type DockSlotId,
    type ReaderModeLayoutKey,
} from '../model/layout'
import { getAdjacentBookPageIndex } from '../model/bookSpread'
import {
    clampThumbExpandSegmentIndex,
    getThumbExpandSegmentByPage,
} from '../model/thumbExpand'
import { readLayoutPreference, writeLayoutPreference } from './layoutPreference'
import { setSuperResCacheLimit, superResolutionService, setOutputEncode, type SuperResEncode, type SuperResShaderFile } from '../service/SuperResolutionService'
import { isInSuperResWindow, superResPriority } from '../service/renderQueue'
import { resetPageSnapshots } from '../service/StatsService'
import { GalleryDownloadService } from '../service/GalleryDownloadService'
import type { DownloadStatusEvent, DownloadTaskPhase, DownloadSeverity } from '../service/GalleryDownloadService'
import {
    type ShortcutActionId,
    type ShortcutBindingMap,
    type SettingsCategory,
    quickSettingOptions,
    shortcutActionDefinitions,
    defaultShortcutBindings,
    pinnedQuickSettingId,
    defaultQuickSettingOrder,
    defaultQuickSettingSelected,
} from './settingDefinitions'
export * from './settingDefinitions'

type PageTurnAnimationMode = 'realistic' | 'slide' | 'none'



export interface DownloadStatusNotification {
    notificationId: string
    taskId: string
    title: string
    phase: DownloadTaskPhase
    severity: DownloadSeverity
    message: string
    progressCurrent?: number
    progressTotal?: number
    actions?: DownloadStatusAction[]
    createdAt: string
    updatedAt: string
}

export interface DownloadStatusAction {
    id: string
    label: string
    variant?: 'plain' | 'danger'
    onClick?: (notification: DownloadStatusNotification) => void
}

export interface DownloadTaskRecord {
    taskId: string
    albumTitle: string
    totalPages: number
    processedPages: number
    failedPages: number
    status: DownloadTaskPhase
    actions: DownloadStatusAction[]
    createdAt: string
    updatedAt: string
}

export interface InstructionDialogPayload {
    title: string
    mdText: string
    isCompulsive?: boolean
    operations?: InstructionDialogOperation[]
}

export interface InstructionDialogEntry extends InstructionDialogPayload {
    id: string
}

export interface InstructionDialogOperation {
    name: string
    btnType: string
    isCloseModal: boolean
    onClick?: () => void
}

function cloneInstructionDialogPayload(payload: InstructionDialogPayload): InstructionDialogPayload {
    return {
        title: payload.title,
        mdText: payload.mdText,
        isCompulsive: payload.isCompulsive,
        operations: payload.operations ? [...payload.operations] : [],
    }
}

let instructionDialogSeq = 0
function createInstructionDialogEntry(payload: InstructionDialogPayload): InstructionDialogEntry {
    instructionDialogSeq += 1
    const cloned = cloneInstructionDialogPayload(payload)
    return {
        ...cloned,
        id: `dialog-${Date.now()}-${instructionDialogSeq}`,
    }
}

function syncInstructionDialogState() {
    const dialogs = store.instructionDialogStack
    const topDialog = dialogs.length > 0 ? dialogs[dialogs.length - 1] : null
    if (!topDialog) {
        store.showInstructionDialog = false
        store.instructionDialogTitle = ''
        store.instructionDialogMdText = ''
        store.instructionDialogCompulsive = false
        store.instructionDialogOperations = []
        return
    }
    store.showInstructionDialog = true
    store.instructionDialogTitle = topDialog.title
    store.instructionDialogMdText = topDialog.mdText
    store.instructionDialogCompulsive = topDialog.isCompulsive !== false
    store.instructionDialogOperations = topDialog.operations ? [...topDialog.operations] : []
}


interface PageTurnAnimationPreference {
    schemaVersion: number
    updatedAt: string
    scope: 'global'
    animationMode: PageTurnAnimationMode
}

const pageTurnAnimationPreferenceKey = 'ehunter:reader:prefs:page-turn-animation'
const pageTurnAnimationPreferenceSchemaVersion = 1
const defaultPageTurnAnimationMode: PageTurnAnimationMode = 'realistic'
const unifiedSettingsPreferenceKey = 'ehunter:reader:prefs:unified-settings'
const unifiedSettingsPreferenceSchemaVersion = 3
let bookTurnSettleTimerID: number = 0
let isBookTurning = false
let pendingBookTurn: null | { val: number, updater: string } = null
let readerLayoutPreference = createDefaultLayoutPreference()
let runtimeAlbumService: AlbumService | null = null
const downloadRunnerMap: Record<string, GalleryDownloadService> = {}


interface UnifiedSettingsPreference {
    schemaVersion: number
    updatedAt: string
    settings: Record<string, any>
    quickSelection: string[]
    quickOrder: string[]
    shortcuts?: Partial<ShortcutBindingMap>
}

function normalizeShortcutToken(raw: any): string {
    if (typeof raw !== 'string') {
        return ''
    }
    return raw.trim()
}

function normalizeShortcutBindings(raw: any): ShortcutBindingMap {
    const result: ShortcutBindingMap = {
        ...defaultShortcutBindings,
    }
    if (!raw || typeof raw !== 'object') {
        return result
    }
    for (const definition of shortcutActionDefinitions) {
        const key = definition.id
        if (!Object.prototype.hasOwnProperty.call(raw, key)) {
            continue
        }
        const val = normalizeShortcutToken((raw as Record<string, any>)[key])
        if (typeof val === 'string') {
            result[key] = val
        }
    }
    return result
}

function normalizePageTurnAnimationMode(value: any): PageTurnAnimationMode {
    if (value === 'slide' || value === 'none' || value === 'realistic') {
        return value
    }
    return defaultPageTurnAnimationMode
}

function getSystemPreferredPageTurnAnimationMode(): PageTurnAnimationMode {
    try {
        if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            return 'none'
        }
    } catch (e) {
    }
    return defaultPageTurnAnimationMode
}

function readByUserscriptStorage(): any {
    return readScriptValue(pageTurnAnimationPreferenceKey, null)
}

function parsePageTurnPreference(rawData: any): PageTurnAnimationPreference | null {
    if (!rawData) {
        return null
    }
    if (typeof rawData === 'string') {
        try {
            rawData = JSON.parse(rawData)
        } catch (e) {
            return null
        }
    }
    if (typeof rawData !== 'object') {
        return null
    }
    return {
        schemaVersion: Number(rawData.schemaVersion) || pageTurnAnimationPreferenceSchemaVersion,
        updatedAt: typeof rawData.updatedAt === 'string' ? rawData.updatedAt : new Date().toISOString(),
        scope: 'global',
        animationMode: normalizePageTurnAnimationMode(rawData.animationMode),
    }
}

function buildPageTurnPreference(mode: PageTurnAnimationMode): PageTurnAnimationPreference {
    return {
        schemaVersion: pageTurnAnimationPreferenceSchemaVersion,
        updatedAt: new Date().toISOString(),
        scope: 'global',
        animationMode: mode,
    }
}

function persistPageTurnAnimationMode(mode: PageTurnAnimationMode) {
    writeScriptValue(pageTurnAnimationPreferenceKey, buildPageTurnPreference(mode))
}

function readPageTurnAnimationMode(): PageTurnAnimationMode {
    const stored = parsePageTurnPreference(readByUserscriptStorage())
    if (stored) {
        return stored.animationMode
    }
    return getSystemPreferredPageTurnAnimationMode()
}

function readUnifiedSettingsRaw(): any {
    return readScriptValue(unifiedSettingsPreferenceKey, null)
}

function writeUnifiedSettingsRaw(data: UnifiedSettingsPreference): void {
    writeScriptValue(unifiedSettingsPreferenceKey, data)
}

function sanitizeQuickSettingSelection(rawSelection: any, rawOrder: any): { selected: string[], order: string[] } {
    const validIds = new Set(quickSettingOptions.map(item => item.id))
    const orderInput = Array.isArray(rawOrder) ? rawOrder : defaultQuickSettingOrder
    const selectedInput = Array.isArray(rawSelection) ? rawSelection : defaultQuickSettingSelected

    const order: string[] = []
    for (const id of orderInput) {
        if (typeof id === 'string' && validIds.has(id) && !order.includes(id)) {
            order.push(id)
        }
    }
    for (const id of defaultQuickSettingOrder) {
        if (!order.includes(id)) {
            order.push(id)
        }
    }

    const selected: string[] = []
    for (const id of selectedInput) {
        if (typeof id === 'string' && validIds.has(id) && !selected.includes(id)) {
            selected.push(id)
        }
    }
    if (!selected.includes(pinnedQuickSettingId)) {
        selected.unshift(pinnedQuickSettingId)
    }

    const orderWithoutPinned = order.filter(id => id !== pinnedQuickSettingId)
    return {
        selected,
        order: [pinnedQuickSettingId, ...orderWithoutPinned],
    }
}

function parseUnifiedSettingsPreference(rawData: any): UnifiedSettingsPreference | null {
    if (!rawData) {
        return null
    }
    if (typeof rawData === 'string') {
        try {
            rawData = JSON.parse(rawData)
        } catch (e) {
            return null
        }
    }
    if (typeof rawData !== 'object') {
        return null
    }
    const quick = sanitizeQuickSettingSelection(rawData.quickSelection, rawData.quickOrder)
    const schemaVersion = Number(rawData.schemaVersion) || unifiedSettingsPreferenceSchemaVersion
    const shortcuts = normalizeShortcutBindings(rawData.shortcuts)
    if (schemaVersion < 2 && (!shortcuts.toggleQuickPreview || !shortcuts.toggleQuickPreview.trim())) {
        shortcuts.toggleQuickPreview = defaultShortcutBindings.toggleQuickPreview
    }
    if (schemaVersion < 3) {
        if (!shortcuts.toggleTopBar || shortcuts.toggleTopBar.trim() === '' || shortcuts.toggleTopBar === 'Escape') {
            shortcuts.toggleTopBar = defaultShortcutBindings.toggleTopBar
        }
        if (!shortcuts.toggleThumbView || shortcuts.toggleThumbView.trim() === '' || shortcuts.toggleThumbView === '~') {
            shortcuts.toggleThumbView = defaultShortcutBindings.toggleThumbView
        }
    }
    return {
        schemaVersion,
        updatedAt: typeof rawData.updatedAt === 'string' ? rawData.updatedAt : new Date().toISOString(),
        settings: typeof rawData.settings === 'object' && rawData.settings ? rawData.settings : {},
        quickSelection: quick.selected,
        quickOrder: quick.order,
        shortcuts,
    }
}

/** 设置写入的合并窗口：拖滑杆时每次 input 都会触发 setter，没必要每次都序列化整份设置 */
const SETTINGS_PERSIST_DEBOUNCE_MS = 150
let settingsPersistTimer: number | null = null
/**
 * 恢复出厂设置进行中：clearScriptStorage() 之后会立刻 reload，
 * 期间任何防抖写入 / beforeunload flush 都必须跳过，否则刚清掉的设置会被回写复活。
 */
let factoryResetting = false

/** 立即写入。只由 debounce 到期或页面隐藏/卸载时调用，setter 里请用 persistUnifiedSettingsState() */
function writeUnifiedSettingsState() {
    const payload: UnifiedSettingsPreference = {
        schemaVersion: unifiedSettingsPreferenceSchemaVersion,
        updatedAt: new Date().toISOString(),
        settings: {
            readingMode: store.readingMode,
            widthScale: store.widthScale,
            loadNum: store.loadNum,
            superResLookahead: store.superResLookahead,
            downloadChunkSize: store.downloadChunkSize,
            volumeSize: store.volumeSize,
            showThumbView: store.showThumbView,
            scrollPageMargin: store.scrollPageMargin,
            pagesPerScreen: store.pagesPerScreen,
            bookDirection: store.bookDirection,
            pageTurnAnimationMode: store.pageTurnAnimationMode,
            showBookPagination: store.showBookPagination,
            isChangeOddEven: store.isChangeOddEven,
            isReverseFlip: store.isReverseFlip,
            isAutoFlip: store.isAutoFlip,
            autoFlipFrequency: store.autoFlipFrequency,
            showBookThumbView: store.showBookThumbView,
            IsReverseBookWheeFliplDirection: store.IsReverseBookWheeFliplDirection,
            wheelSensitivity: store.wheelSensitivity,
            magnifierZoom: store.magnifierZoom,
            magnifierAreaSize: store.magnifierAreaSize,
            lang: lang.value,
            autoRetryByOtherSource: store.autoRetryByOtherSource,
            superResEnabled: store.superResEnabled,
            superResCacheLimit: store.superResCacheLimit,
            superResEncode: store.superResEncode,
            hasShownWelcomeInstruction: store.hasShownWelcomeInstruction,
            hasShownBookInstruction: store.hasShownBookInstruction,
            lastSeenVersionNotice: store.lastSeenVersionNotice,
            lastRemoteUpdateNoticeAt: store.lastRemoteUpdateNoticeAt,
        },
        quickSelection: [...store.quickSettingSelected],
        quickOrder: [...store.quickSettingOrder],
        shortcuts: {
            ...store.shortcutBindings,
        },
    }
    try {
        writeUnifiedSettingsRaw(payload)
    } catch (e) {
        // 存储写失败（配额满 / 脚本管理器拒绝）不该让设置面板卡住
        console.warn('[eHunter] 设置写入失败', e)
    }
}

/**
 * 安排一次写入：SETTINGS_PERSIST_DEBOUNCE_MS 内的多次调用合并成一次。
 * 页面隐藏或卸载时由 flushSettingsPersist() 兜底，避免最后一次改动丢失。
 */
function persistUnifiedSettingsState() {
    if (factoryResetting) {
        return
    }
    if (settingsPersistTimer !== null) {
        window.clearTimeout(settingsPersistTimer)
    }
    settingsPersistTimer = window.setTimeout(() => {
        settingsPersistTimer = null
        writeUnifiedSettingsState()
    }, SETTINGS_PERSIST_DEBOUNCE_MS)
}

function flushSettingsPersist() {
    if (factoryResetting || settingsPersistTimer === null) {
        return
    }
    window.clearTimeout(settingsPersistTimer)
    settingsPersistTimer = null
    writeUnifiedSettingsState()
}

window.addEventListener('beforeunload', flushSettingsPersist)
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
        flushSettingsPersist()
    }
})

function applyUnifiedSettingsPreference() {
    const preference = parseUnifiedSettingsPreference(readUnifiedSettingsRaw())
    if (!preference) {
        store.quickSettingSelected = [...defaultQuickSettingSelected]
        store.quickSettingOrder = [...defaultQuickSettingOrder]
        return
    }

    const setting = preference.settings || {}
    const numberFields: Array<[string, string]> = [
        ['readingMode', 'readingMode'],
        ['widthScale', 'widthScale'],
        ['loadNum', 'loadNum'],
        ['superResLookahead', 'superResLookahead'],
        ['downloadChunkSize', 'downloadChunkSize'],
        ['volumeSize', 'volumeSize'],
        ['scrollPageMargin', 'scrollPageMargin'],
        ['pagesPerScreen', 'pagesPerScreen'],
        ['bookDirection', 'bookDirection'],
        ['autoFlipFrequency', 'autoFlipFrequency'],
        ['wheelSensitivity', 'wheelSensitivity'],
        ['magnifierZoom', 'magnifierZoom'],
        ['magnifierAreaSize', 'magnifierAreaSize'],
    ]
    for (const [sourceKey, targetKey] of numberFields) {
        if (typeof setting[sourceKey] === 'number' && Number.isFinite(setting[sourceKey])) {
            ;(<any>store)[targetKey] = setting[sourceKey]
        }
    }

    const boolFields: Array<[string, string]> = [
        ['showThumbView', 'showThumbView'],
        ['showBookPagination', 'showBookPagination'],
        ['isChangeOddEven', 'isChangeOddEven'],
        ['isReverseFlip', 'isReverseFlip'],
        ['isAutoFlip', 'isAutoFlip'],
        ['showBookThumbView', 'showBookThumbView'],
        ['IsReverseBookWheeFliplDirection', 'IsReverseBookWheeFliplDirection'],
        ['autoRetryByOtherSource', 'autoRetryByOtherSource'],
        ['superResEnabled', 'superResEnabled'],
        ['hasShownWelcomeInstruction', 'hasShownWelcomeInstruction'],
        ['hasShownBookInstruction', 'hasShownBookInstruction'],
    ]
    for (const [sourceKey, targetKey] of boolFields) {
        if (typeof setting[sourceKey] === 'boolean') {
            ;(<any>store)[targetKey] = setting[sourceKey]
        }
    }

    /*
     * 数字型设置要单独恢复。
     * 早先 superResCacheLimit 被放进上面的 boolFields 列表，
     * 而那里只接受 boolean，数字永远不满足条件——于是每次重开都退回默认值，
     * 表现就是「这个值改了保存不住」。
     */
    if (typeof setting.superResCacheLimit === 'number' && Number.isFinite(setting.superResCacheLimit)) {
        store.superResCacheLimit = Math.max(2, Math.min(200, Math.floor(setting.superResCacheLimit)))
        setSuperResCacheLimit(store.superResCacheLimit)
    }

    store.pageTurnAnimationMode = normalizePageTurnAnimationMode(setting.pageTurnAnimationMode)
    if (typeof setting.lang === 'string' && ['cn', 'en', 'jp'].includes(setting.lang)) {
        lang.value = setting.lang
    }
    // 编码要同步给超分服务：存档里有合法值就用存档，没有就按设备默认（手机 JPEG / 桌面 PNG）
    const savedEncode = setting.superResEncode
    store.superResEncode = savedEncode === 'png' || savedEncode === 'webp' || savedEncode === 'jpeg'
        ? savedEncode
        : (isMobileDevice() ? 'jpeg' : 'png')
    setOutputEncode(store.superResEncode)
    if (typeof setting.hasShownWelcomeInstruction === 'boolean') {
        store.hasShownWelcomeInstruction = setting.hasShownWelcomeInstruction
    } else {
        store.hasShownWelcomeInstruction = false
    }
    if (typeof setting.hasShownBookInstruction === 'boolean') {
        store.hasShownBookInstruction = setting.hasShownBookInstruction
    } else {
        store.hasShownBookInstruction = false
    }
    if (typeof setting.lastSeenVersionNotice === 'string') {
        store.lastSeenVersionNotice = setting.lastSeenVersionNotice
    } else {
        store.lastSeenVersionNotice = ''
    }
    if (typeof setting.lastRemoteUpdateNoticeAt === 'number' && Number.isFinite(setting.lastRemoteUpdateNoticeAt)) {
        store.lastRemoteUpdateNoticeAt = setting.lastRemoteUpdateNoticeAt
    } else {
        store.lastRemoteUpdateNoticeAt = 0
    }

    const quick = sanitizeQuickSettingSelection(preference.quickSelection, preference.quickOrder)
    store.quickSettingSelected = quick.selected
    store.quickSettingOrder = quick.order
    store.shortcutBindings = normalizeShortcutBindings(preference.shortcuts)
    persistUnifiedSettingsState()
}

function getLayoutModeKey(readingMode: number): ReaderModeLayoutKey {
    return readingMode === 0 ? 'scroll' : 'book'
}

function syncThumbVisualMetrics(sizePx: number) {
    store.thumbItemWidth = Math.max(60, Math.round(sizePx))
    store.thumbImgWidth = Math.max(40, Math.round(store.thumbItemWidth * (100 / 150)))
    store.thumbItemHeight = Math.max(64, Math.round(store.thumbItemWidth * (160 / 150)))
}

function applyCurrentModeLayoutPreference() {
    const key = getLayoutModeKey(store.readingMode)
    const modeLayout = readerLayoutPreference.layouts[key]
    const slot = normalizeDockSlot(modeLayout.thumbSlot)
    store.thumbDockSlot = slot
    const clampedSize = clampThumbSize(slot, modeLayout.thumbSizePx)
    store.thumbViewWidth = clampedSize
    store.thumbViewHeight = clampThumbSize('bottom', modeLayout.thumbSizePx)
    syncThumbVisualMetrics(clampedSize)
}

function persistCurrentModeLayoutPreference() {
    const key = getLayoutModeKey(store.readingMode)
    const slot = normalizeDockSlot(store.thumbDockSlot)
    const size = slot === 'bottom' ? store.thumbViewHeight : store.thumbViewWidth
    readerLayoutPreference.layouts[key] = {
        thumbSlot: slot,
        thumbSizePx: clampThumbSize(slot, size),
        updatedAt: new Date().toISOString(),
    }
    readerLayoutPreference.updatedAt = new Date().toISOString()
    readerLayoutPreference = writeLayoutPreference(readerLayoutPreference)
}

export const computedVisibleQuickSettingIds = computed(() => {
    const selected = new Set(store.quickSettingSelected)
    return store.quickSettingOrder.filter(id => {
        if (!selected.has(id)) {
            return false
        }
        const item = quickSettingOptions.find(option => option.id === id)
        if (!item) {
            return false
        }
        if (item.modeScope === 'both') {
            return true
        }
        if (item.modeScope === 'scroll-only') {
            return store.readingMode === 0
        }
        return store.readingMode === 1
    })
})

// Helper function to get responsive default values based on viewport width
function getResponsiveDefaults() {
    const width = typeof window !== 'undefined' ? window.innerWidth : 1024
    const isMobile = width < 767
    return {
        showThumbView: !isMobile,
        showBookThumbView: !isMobile,
        pagesPerScreen: isMobile ? 1 : 2,
        showBookPagination: !isMobile,
    }
}

const responsiveDefaults = getResponsiveDefaults()

export const store = reactive({
    // common
    viewportWidth: 0,
    viewportHeight: 0,

    // env variables
    isSupportThumbView: true,

    // top bar
    showTopBar: false,
    showMoreSettings: false,
    showMoreSettingsDialog: false,
    showThumbExpandDialog: false,
    showDownloadConfirmDialog: false,
    showInstructionDialog: false,
    instructionDialogTitle: '',
    instructionDialogMdText: '',
    instructionDialogCompulsive: false,
    instructionDialogOperations: <InstructionDialogOperation[]>[],
    instructionDialogStack: <InstructionDialogEntry[]>[],
    activeSettingsCategory: <SettingsCategory['id']>'general',
    topBarHeight: 40, // px, for calc
    readingMode: 0, // 0: scroll, 1: book
    widthScale: 80, // percent, the scale of img
    loadNum: 3, // the sum of pages per loading
    /** 递增即表示「让失败的页立刻重试一次」，页面各自 watch（Cloudflare 验证通过后用） */
    retryAllToken: 0,
    superResLookahead: 3, // 超分预加载：当前页往后算几页
    downloadChunkSize: 200,
    volumeSize: 100, // default 10, the page quantity per volume
    showThumbView: responsiveDefaults.showThumbView,
    bookDirection: 0, // 0: RTL, 1: LTR
    showBookPagination: responsiveDefaults.showBookPagination, // show/hide bottom floating pagination bar
    isChangeOddEven: false,
    isReverseFlip: false, // reverse the page flipping direction
    isAutoFlip: false,
    autoFlipFrequency: 10, // sec
    showBookThumbView: responsiveDefaults.showBookThumbView,
    IsReverseBookWheeFliplDirection: false,
    wheelSensitivity: 100,
    scrollPageMargin: 70,
    autoRetryByOtherSource: true,
    magnifierZoom: 3,
    magnifierAreaSize: 80,
    superResEnabled: false,
    /** 超分结果缓存池大小（页数）。预加载只有几页时没必要压太多 */
    superResCacheLimit: 24,
    /** 最近被淘汰出超分缓存的是第几页（1 起），状态浮层显示，方便核对淘汰策略 */
    lastEvictedPage: 0,
    /** 算法文件变化计数：勾选/排序/增删后自增，用来刷新依赖它的摘要 */
    superResShaderVersion: 0,
    /** 算法文件变化计数：勾选/排序/增删后自增，用来刷新依赖它的摘要 */
    // 手机默认 JPEG：同页体积约为 PNG 的 1/12，编码也更快，避免 8 页缓存把内存撑爆
    superResEncode: <SuperResEncode>(isMobileDevice() ? 'jpeg' : 'png'),
    hasShownWelcomeInstruction: false,
    hasShownBookInstruction: false,
    lastSeenVersionNotice: '',
    lastRemoteUpdateNoticeAt: 0,
    quickSettingSelected: [...defaultQuickSettingSelected],
    quickSettingOrder: [...defaultQuickSettingOrder],
    shortcutBindings: <ShortcutBindingMap>{
        ...defaultShortcutBindings,
    },
    isFactoryResetDialogVisible: false,
    factoryResetStatus: 'idle',
    factoryResetErrorMessage: '',
    downloadNotifications: <DownloadStatusNotification[]>[],
    downloadTaskMap: <Record<string, DownloadTaskRecord>>{},

    // thumbView
    thumbDockSlot: <DockSlotId>'left',
    thumbViewWidth: 150, // px
    thumbViewHeight: 200, // px
    thumbItemWidth: 150, // px
    thumbItemHeight: 160, // px
    thumbImgWidth: 100, // px
    thumbExpandSegmentIndex: 0,

    // scroll view
    // volumePreloadCount: 2,

    // book view
    pagesPerScreen: responsiveDefaults.pagesPerScreen, // the page quantity per screen
    flipDirection: 0, // 0: next, 1: pre
    pageTurnAnimationMode: <PageTurnAnimationMode>defaultPageTurnAnimationMode,

    // gallery info
    thumbInfos: <ThumbInfo[]>[],
    imgPageInfos: <ImgPageInfo[]>[],
    pageCount: 0,
    curViewIndex: 0,
    curViewIndexUpdater: '',
    albumTitle: '',
})

export const computedCurVolNo = computed(() => {
    return Math.ceil((store.curViewIndex + 1) / store.volumeSize)
})

export const computedVolFirstIndex = computed(() => {
    return (computedCurVolNo.value - 1) * store.volumeSize
})

export const computedVolIndex = computed(() => {
    return store.curViewIndex - computedVolFirstIndex.value
})

export const computedVolumeSum = computed(() => {
    return Math.ceil(store.pageCount / store.volumeSize)
})

export const computedVolPageIndexList = computed(() => {
    let result: number[] = []
    const volLastExclusive = computedVolFirstIndex.value + store.volumeSize
    for (let i = computedVolFirstIndex.value; i < volLastExclusive && i < store.pageCount; i++) {
        result.push(i)
    }
    return result
})

export const computedVolPreloadPageIndexList = computed(() => {
    let result: number[] = []
    if (computedCurVolNo.value >= computedVolumeSum.value) {
        return result
    }
    let preloadNum = (store.curViewIndex + store.loadNum) - (computedVolFirstIndex.value + store.volumeSize)
    if (preloadNum <= 0) {
        return result
    }
    for (let i = 0; i < preloadNum; i++) {
        let index = computedVolFirstIndex.value + store.volumeSize + i
        if (index <= store.pageCount - 1) {
            result.push(index)
        }
    }
    return result
})

// the viewport width of AlbumBookView or AlbumScrollView, for calculating the page size of book view
export const computedAlbumViewportWidth = computed(() => {
    /*
     * 必须和 ReaderView 里 showThumb 的判定完全一致：没有缩略图数据时侧栏根本
     * 不渲染，这里就不能再从视口宽度里扣掉侧栏宽度。否则书页模式按「视口-200」
     * 算位置、实际可用区域却是整屏，整组页面就会右移 200px（joyacg 就是这样）。
     */
    const showThumb = ((store.readingMode == 0 && store.showThumbView) || (store.readingMode == 1 && store.showBookThumbView))
        && store.thumbInfos.length > 0
    if (showThumb && store.thumbDockSlot !== 'bottom') {
        return store.viewportWidth - store.thumbViewWidth
    }
    return store.viewportWidth
})

export const computedAlbumViewportHeight = computed(() => {
    /*
     * 必须和 ReaderView 里 showThumb 的判定完全一致：没有缩略图数据时侧栏根本
     * 不渲染，这里就不能再从视口宽度里扣掉侧栏宽度。否则书页模式按「视口-200」
     * 算位置、实际可用区域却是整屏，整组页面就会右移 200px（joyacg 就是这样）。
     */
    const showThumb = ((store.readingMode == 0 && store.showThumbView) || (store.readingMode == 1 && store.showBookThumbView))
        && store.thumbInfos.length > 0
    let height = store.viewportHeight
    /*
     * 不能因为顶栏而扣高度。
     *
     * 顶栏是浮层（absolute，见 ReaderView），覆盖在图片之上、不占文档流，
     * 可用区域本来就是整个视口。这里再减一次 topBarHeight，
     * 等于把它当成占位元素处理：
     *   可用高度少 45px → 图片按 height/2 居中，整体上移 22px 左右
     *   宽度按 height/ratio 缩放 → 图片同时变小
     *   下方因此空出一条带子，看起来像「底部冒出个顶栏把图片顶上去」。
     *
     * 这是第二处「给顶栏腾位置」的写法，第一处是 AlbumBookView 里的
     * `top += store.topBarHeight`（已删除）。
     */
    if (showThumb && store.thumbDockSlot === 'bottom') {
        height -= store.thumbViewHeight
    }
    return height
})

export const computedAlbumViewportRatio = computed(() => {
    return computedAlbumViewportHeight.value / computedAlbumViewportWidth.value
})

export const settingConf = {
    readingModeList: [
        { i18nKey: 'scrollMode', val: 0 },
        { i18nKey: 'bookMode', val: 1 },
    ],
    superResEncodeList: [
        { i18nKey: 'superResEncodePng', val: 'png' },
        { i18nKey: 'superResEncodeWebp', val: 'webp' },
        { i18nKey: 'superResEncodeJpeg', val: 'jpeg' },
    ],
    widthScale: {
        list: [40, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100],
        suffix: '%'
    },
    superResLookahead: {
        list: [1, 2, 3, 5, 8, 12, 20],
        min: 1,
        max: 30,
        suffix: ''
    },
    superResCacheLimit: {
        // 池子大小：太小回看旧页要重算，太大白占内存
        list: [3, 5, 8, 12, 16, 24, 32, 48, 64],
        min: 2,
        max: 200,
        suffix: 'P'
    },
    loadNum: {
        list: [1, 2, 3, 5, 10, 20, 30, 40, 50, 100],
        suffix: 'P'
    },
    downloadChunkSize: {
        list: [50, 100, 150, 200, 300, 500],
        suffix: 'P'
    },
    volumeSize: {
        list: [10, 20, 30, 50, 100],
        suffix: 'P'
    },
    pagesPerScreen: {
        list: [1, 2, 3, 4, 5],
        suffix: 'P',
    },
    bookDirection: {
        list: [
            { i18nKey: 'rtl', abbrI18nKey: 'rtlAbbr', val: 0 },
            { i18nKey: 'ltr', abbrI18nKey: 'ltrAbbr', val: 1 },
        ]
    },
    pageTurnAnimation: {
        list: [
            { i18nKey: 'pageTurnAnimationRealistic', val: 'realistic' },
            { i18nKey: 'pageTurnAnimationSlide', val: 'slide' },
            { i18nKey: 'pageTurnAnimationNone', val: 'none' },
        ]
    },
    autoFlipFrequency: {
        list: [3, 5, 8, 10, 15, 20, 30, 45, 60],
        suffix: ' sec'
    },
    wheelSensitivity: {
        list: [10, 30, 50, 80, 100, 120, 150, 170, 200, 220, 250],
    },
    magnifierZoom: {
        list: [2, 3, 4, 5],
        suffix: 'x'
    },
    magnifierAreaSize: {
        list: [50, 80, 120, 150],
        suffix: 'px'
    },
    scrollPageMargin: {
        list: [0, 30, 70, 100, 150],
        suffix: 'px'
    },
    langList: [
        { name: 'English', abbrName: 'EN', val: 'en' },
        { name: '简体中文', abbrName: 'CN', val: 'cn' },
        { name: '日本語', abbrName: 'JP', val: 'jp' }
    ]
}

/**
 * 打开超分开关时，把已经加载出来的页补跑一遍。
 * 图片是在 img 的 load 事件里触发超分的，已经显示在屏幕上的页不会自己重来，
 * 所以这里主动补一次，否则用户开完开关会以为没生效。
 */
/**
 * 把「每页离当前页多远」推给超分服务，供缓存淘汰挑最远的。
 *
 * 放在 setCurViewIndex 里直接调用，而不是用 watch：
 * 模块顶层的 watch 没有 effect scope，翻页时不一定触发，
 * 结果淘汰用的还是入队时的旧优先级，翻到第 4 页却把第 2 页踢掉。
 */
function updateSuperResCachePriorities(center: number): void {
    const entries: Array<{ src: string, priority: number }> = []
    store.imgPageInfos.forEach((info, index) => {
        if (info.src) {
            entries.push({ src: info.src, priority: superResPriority(index, center, store.superResLookahead) })
        }
    })
    superResolutionService.updateCachePriorities(entries)
}

/**
 * 把「每页离当前页多远」推给超分服务，供缓存淘汰挑最远的。
 *
 * 放在 setCurViewIndex 里直接调用，而不是用 watch：
 * 模块顶层的 watch 没有 effect scope，翻页时不一定触发，
 * 结果淘汰用的还是入队时的旧优先级，翻到第 4 页却把第 2 页踢掉。
 */
function upgradeAllLoadedPages(): void {
    const center = store.curViewIndex
    store.imgPageInfos.forEach((info, index) => {
        const originalSrc = info.src
        if (!originalSrc || info.displaySrc) {
            return
        }
        // 只补当前阅读方向上的页：开开关时把前面的页也算一遍纯属浪费，
        // 用户已经看过了，真翻回去它们会重新入队。
        if (!isInSuperResWindow(index, center, store.superResLookahead)) {
            return
        }
        void superResolutionService.resolve(originalSrc, superResPriority(index, center, store.superResLookahead)).then((upgraded) => {
            if (!store.superResEnabled || !upgraded || upgraded === originalSrc) {
                return
            }
            const current = store.imgPageInfos[index]
            if (current && current.src === originalSrc) {
                storeAction.setImgPageInfoDisplaySrc(index, upgraded)
            }
        })
    })
}

/**
 * 焦点页变了以后重排超分队列：当前页先算，邻居其次，越远越靠后。
 *
 * 只改**已排队任务**的优先级，不新建任务——没入队的页由各自的图片加载流程负责入队，
 * 这里替它们入队会绕过 `lastLoadMode` / `displaySrc` 等前置判断。
 */
function prioritizeSuperResAround(center: number): void {
    if (!store.superResEnabled) {
        return
    }
    const indexByUrl = new Map<string, number>()
    store.imgPageInfos.forEach((info, index) => {
        if (info.src) {
            indexByUrl.set(info.src, index)
        }
    })
    // 先裁掉窗口外的排队页：已经翻过去了，留在队里只会拖慢阅读方向
    superResolutionService.retainQueued((url) => {
        const index = indexByUrl.get(url)
        return index === undefined || isInSuperResWindow(index, center, store.superResLookahead)
    })
    // 再按「后面的页优先、前面只留一页」重排
    indexByUrl.forEach((index, url) => {
        superResolutionService.prioritize(url, superResPriority(index, center, store.superResLookahead))
    })
}

// 超分缓存淘汰（LRU 8 页）或清空时，把正显示着那张超分图的页退回原图。
// 服务侧 revoke 之后 blob 就失效了，UI 若还指着它，<img> 会先撞一次错误再回退。
// 这里直接改字段而不走 storeAction：模块初始化阶段 storeAction 还没定义。
superResolutionService.setEvictListener((url) => {
    for (const info of store.imgPageInfos) {
        if (info.displaySrc === url) {
            info.displaySrc = ''
            store.lastEvictedPage = info.index + 1
        }
    }
})

/*
 * 自动重试成功后的回写。
 *
 * 超分失败时页面已经退回原图显示，之后服务在后台退避重试。
 * 成功时必须有人把结果换到那一页上，否则用户永远看不到它——
 * 这正是「失败后直接跳过、再也不重试」的观感来源。
 */
superResolutionService.setResultListener((sourceUrl, url) => {
    const index = store.imgPageInfos.findIndex(info => info.src === sourceUrl)
    if (index < 0) {
        return
    }
    // 只替换此刻仍显示原图的那一页，避免覆盖用户已经切走的页
    const info = store.imgPageInfos[index]
    if (info && !info.displaySrc) {
        info.displaySrc = url
    }
})

// 把存储里读到的池大小同步给超分服务（服务不认识 store，避免循环依赖）
setSuperResCacheLimit(store.superResCacheLimit)

export const storeAction = {
    toggleShowMoreSettings: () => {
        storeAction.toggleShowMoreSettingsDialog()
    },
    toggleShowMoreSettingsDialog: () => {
        store.showMoreSettingsDialog = !store.showMoreSettingsDialog
        if (store.showMoreSettingsDialog) {
            store.activeSettingsCategory = 'general'
        }
    },
    openMoreSettingsDialog: () => {
        store.showMoreSettingsDialog = true
        store.activeSettingsCategory = 'general'
    },
    closeMoreSettingsDialog: () => {
        store.showMoreSettingsDialog = false
    },
    openThumbExpandDialog: () => {
        store.thumbExpandSegmentIndex = getThumbExpandSegmentByPage(store.curViewIndex)
        store.showThumbExpandDialog = true
    },
    closeThumbExpandDialog: () => {
        store.showThumbExpandDialog = false
    },
    openDownloadConfirmDialog: () => {
        store.showDownloadConfirmDialog = true
    },
    closeDownloadConfirmDialog: () => {
        store.showDownloadConfirmDialog = false
    },
    openInstructionDialog: (payload: InstructionDialogPayload) => {
        store.instructionDialogStack.push(createInstructionDialogEntry(payload))
        syncInstructionDialogState()
    },
    closeInstructionDialog: (dialogId?: string) => {
        if (dialogId) {
            const index = store.instructionDialogStack.findIndex(dialog => dialog.id === dialogId)
            if (index >= 0) {
                store.instructionDialogStack.splice(index, 1)
            }
        } else {
            store.instructionDialogStack.pop()
        }
        syncInstructionDialogState()
        if (!store.showInstructionDialog) {
            checkInstructions()
        }
    },
    openWelcomeInstructionDialog: () => {
        openWelcomeInstructionDialog(false)
    },
    markWelcomeInstructionShown: () => {
        store.hasShownWelcomeInstruction = true
        persistUnifiedSettingsState()
    },
    markBookInstructionShown: () => {
        store.hasShownBookInstruction = true
        persistUnifiedSettingsState()
    },
    markVersionNoticeSeen: (version: string) => {
        store.lastSeenVersionNotice = version
        persistUnifiedSettingsState()
    },
    markRemoteUpdateNoticeShown: (timestamp: number) => {
        store.lastRemoteUpdateNoticeAt = timestamp
        persistUnifiedSettingsState()
    },
    setThumbExpandSegmentIndex: (segmentIndex: number) => {
        store.thumbExpandSegmentIndex = clampThumbExpandSegmentIndex(segmentIndex, store.pageCount)
    },
    setActiveSettingsCategory: (val: SettingsCategory['id']) => {
        store.activeSettingsCategory = val
    },
    toggleShowTopBar: () => {
        store.showTopBar = !store.showTopBar
    },
    setTopBar: (val: boolean) => {
        store.showTopBar = val
    },
    setReadingMode: (val: number) => {
        store.readingMode = val
        applyCurrentModeLayoutPreference()
        resetAutoFlipTimer()
        checkInstructions()
        persistUnifiedSettingsState()
    },
    setThumbDockSlot: (slot: DockSlotId) => {
        const normalized = normalizeDockSlot(slot)
        const previous = store.thumbDockSlot
        store.thumbDockSlot = normalized
        if (normalized === 'bottom') {
            store.thumbViewHeight = clampThumbSize('bottom', previous === 'bottom' ? store.thumbViewHeight : store.thumbViewWidth)
            syncThumbVisualMetrics(store.thumbViewHeight)
        } else {
            store.thumbViewWidth = clampThumbSize(normalized, previous === 'bottom' ? store.thumbViewHeight : store.thumbViewWidth)
            syncThumbVisualMetrics(store.thumbViewWidth)
        }
        persistCurrentModeLayoutPreference()
    },
    setThumbPanelSize: (val: number) => {
        if (store.thumbDockSlot === 'bottom') {
            store.thumbViewHeight = clampThumbSize('bottom', val)
            syncThumbVisualMetrics(store.thumbViewHeight)
        } else {
            store.thumbViewWidth = clampThumbSize(store.thumbDockSlot, val)
            syncThumbVisualMetrics(store.thumbViewWidth)
        }
        persistCurrentModeLayoutPreference()
    },
    setWidthScale: (val: number) => {
        store.widthScale = val
        persistUnifiedSettingsState()
    },
    setLoadNum: (val: number) => {
        store.loadNum = val
        persistUnifiedSettingsState()
    },
    setSuperResCacheLimit: (val: number) => {
        const normalized = Math.max(2, Math.min(200, Math.floor(Number(val) || 24)))
        store.superResCacheLimit = normalized
        setSuperResCacheLimit(normalized)
        persistUnifiedSettingsState()
    },
    setSuperResLookahead: (val: number) => {
        const normalized = Math.max(1, Math.min(30, Math.floor(Number(val) || 3)))
        store.superResLookahead = normalized
        persistUnifiedSettingsState()
        // 改小以后窗口外的已排队页要立刻丢掉，不能等下次翻页
        prioritizeSuperResAround(store.curViewIndex)
    },
    setDownloadChunkSize: (val: number) => {
        if (!Number.isFinite(val) || val <= 0) {
            store.downloadChunkSize = 200
        } else {
            store.downloadChunkSize = Math.floor(val)
        }
        persistUnifiedSettingsState()
    },
    setVolumeSize: (val: number) => {
        store.volumeSize = val
        persistUnifiedSettingsState()
    },
    toggleShowThumbView: () => {
        store.showThumbView = !store.showThumbView
        persistUnifiedSettingsState()
    },
    setPagesPerScreen: (val: number) => {
        store.pagesPerScreen = val
        persistUnifiedSettingsState()
    },
    setBookDirection: (val: number) => {
        store.bookDirection = val
        persistUnifiedSettingsState()
    },
    setPageTurnAnimationMode: (val: string) => {
        let mode = normalizePageTurnAnimationMode(val)
        store.pageTurnAnimationMode = mode
        persistPageTurnAnimationMode(mode)
        if (mode === 'none') {
            if (bookTurnSettleTimerID) {
                window.clearTimeout(bookTurnSettleTimerID)
            }
            bookTurnSettleTimerID = 0
            isBookTurning = false
            pendingBookTurn = null
        }
        persistUnifiedSettingsState()
    },
    toggleShowBookPagination: () => {
        store.showBookPagination = !store.showBookPagination
        persistUnifiedSettingsState()
    },
    toggleIsChangeOddEven: () => {
        store.isChangeOddEven = !store.isChangeOddEven
        persistUnifiedSettingsState()
    },
    toggleOddEvenFromPageMenu: () => {
        store.isChangeOddEven = !store.isChangeOddEven
        persistUnifiedSettingsState()
    },
    toggleIsReverseFlip: () => {
        store.isReverseFlip = !store.isReverseFlip
        persistUnifiedSettingsState()
    },
    toggleIsAutoFlip: () => {
        store.isAutoFlip = !store.isAutoFlip
        resetAutoFlipTimer()
        persistUnifiedSettingsState()
    },
    setAutoFlipFrequency: (val: number) => {
        store.autoFlipFrequency = val
        persistUnifiedSettingsState()
    },
    toggleShowBookThumbView: () => {
        store.showBookThumbView = !store.showBookThumbView
        persistUnifiedSettingsState()
    },
    toggleIsReverseBookWheeFliplDirection: () => {
        store.IsReverseBookWheeFliplDirection = !store.IsReverseBookWheeFliplDirection
        persistUnifiedSettingsState()
    },
    setWheelSensitivity: (val: number) => {
        store.wheelSensitivity = val
        persistUnifiedSettingsState()
    },
    setScrollPageMargin: (val: number) => {
        store.scrollPageMargin = val
        persistUnifiedSettingsState()
    },
    setMagnifierZoom: (val: number) => {
        store.magnifierZoom = Math.max(2, Math.min(5, Math.round(val)))
        persistUnifiedSettingsState()
    },
    setMagnifierAreaSize: (val: number) => {
        store.magnifierAreaSize = Math.max(20, Math.min(300, Math.round(val)))
        persistUnifiedSettingsState()
    },
    setLang: (val: string) => {
        lang.value = val
        persistUnifiedSettingsState()
    },
    setAutoRetryByOtherSource: (val: boolean) => {
        store.autoRetryByOtherSource = val
        persistUnifiedSettingsState()
    },
    setSuperResEnabled: (val: boolean) => {
        store.superResEnabled = val
        persistUnifiedSettingsState()
        if (!val) {
            // 关掉就把替代图全部撤掉回落到原图，并释放 blob 缓存
            store.imgPageInfos.forEach((info, index) => {
                if (info.displaySrc) {
                    storeAction.setImgPageInfoDisplaySrc(index, '')
                }
            })
            superResolutionService.clearCache()
            return
        }
        upgradeAllLoadedPages()
    },
    /**
     * 换超分输出的编码。
     *
     * 已经画在图上的页是旧格式的 blob，这里让它们重新出一次，
     * 否则用户改完看不到任何变化（体积、画质都没变），会以为没生效。
     * 顺序和服务里换着色器一样：先摘 displaySrc，再让服务回收 blob。
     */
    setSuperResEncode: (val: SuperResEncode) => {
        if (store.superResEncode === val) {
            return
        }
        store.superResEncode = val
        persistUnifiedSettingsState()
        // 只重跑"正显示着超分结果"的页。别的页要么没超分过、要么早滚出屏幕了，
        // 为了一次编码切换把整本重新算一遍是浪费。
        const indexes: number[] = []
        store.imgPageInfos.forEach((info, index) => {
            if (info.displaySrc) {
                indexes.push(index)
                storeAction.setImgPageInfoDisplaySrc(index, '')
            }
        })
        setOutputEncode(val)
        if (!store.superResEnabled) {
            return
        }
        indexes.forEach((index) => {
            const originalSrc = store.imgPageInfos[index].src
            if (!originalSrc) {
                return
            }
            // 同理：只重跑当前阅读方向上的页，其余页翻到时再算
            if (!isInSuperResWindow(index, store.curViewIndex, store.superResLookahead)) {
                return
            }
            void superResolutionService.resolve(originalSrc, superResPriority(index, store.curViewIndex, store.superResLookahead)).then((upgraded) => {
                if (!store.superResEnabled || !upgraded || upgraded === originalSrc) {
                    return
                }
                /*
                 * 贴回去之前必须确认这页的源图还是发起时那张。
                 * 换编码/换算法是异步重算，期间用户可能点了换源或刷新，
                 * 源图已经变了；此时把旧算法的结果写到 displaySrc 上，
                 * 而 displaySrc 是渲染最高优先级，页面会一直显示那张旧图、不会自愈。
                 * 上面 upgradeAllLoadedPages 里同样的场景是有这层校验的，这里漏了。
                 */
                const current = store.imgPageInfos[index]
                if (current && current.src === originalSrc) {
                    storeAction.setImgPageInfoDisplaySrc(index, upgraded)
                }
            })
        })
    },
    setImgPageInfoLocalBlobSrc: (index: number, val: string) => {
        if (index >= 0 && index < store.imgPageInfos.length) {
            store.imgPageInfos[index].localBlobSrc = val
        }
    },
    setImgPageInfoDisplaySrc: (index: number, val: string) => {
        if (index >= 0 && index < store.imgPageInfos.length) {
            store.imgPageInfos[index].displaySrc = val
        }
    },
    /** 换了算法文件之后补跑已经加载出来的页（幂等，走服务端缓存） */
    /**
     * 算法勾选变化后重算已加载的页。
     *
     * 只改 shader 文件不会自动重跑：已经超分过的页 displaySrc 还在，
     * 旧逻辑会直接跳过，用户看到的就是「取消勾选倍率之后画面还是放大的」。
     * 这里先把 displaySrc 清掉退回原图，再统一补跑。
     */
    /**
     * 算法勾选变化后重算。
     *
     * 本质就是「关掉超分、再打开」：先把已超分的页退回原图并清空缓存，
     * 再按新算法重新出一遍。走的是和 setSuperResEncode 相同的路径——
     * 只重跑**当前显示着超分结果**的页，不去碰整本。
     */
    /**
     * 算法勾选变化后重算。
     *
     * 本质就是「关掉超分、再打开」：先把已超分的页退回原图并清空缓存，
     * 再按新算法重新出一遍。走的是和 setSuperResEncode 相同的路径——
     * 只重跑**当前显示着超分结果**的页，不去碰整本。
     */
    refreshSuperResAfterShaderChange: () => {
        store.superResShaderVersion++
        if (!store.superResEnabled) {
            return
        }
        // 1. 收集当前正显示超分结果的页
        const indexes: number[] = []
        store.imgPageInfos.forEach((info, index) => {
            if (info.displaySrc) {
                indexes.push(index)
            }
        })
        // 2. 全部退回原图
        indexes.forEach(index => storeAction.setImgPageInfoDisplaySrc(index, ''))
        // 3. 清掉旧算法产出的缓存
        superResolutionService.clearCache()
        // 4. 按新算法重新出图
        const center = store.curViewIndex
        indexes.forEach(index => {
            const originalSrc = store.imgPageInfos[index]?.src
            if (!originalSrc) {
                return
            }
            void superResolutionService.resolve(originalSrc, superResPriority(index, center, store.superResLookahead)).then((upgraded) => {
                if (!store.superResEnabled || !upgraded || upgraded === originalSrc) {
                    return
                }
                // 同上：源图已经换掉的话，这张是旧算法的产物，不能贴上去
                const current = store.imgPageInfos[index]
                if (current && current.src === originalSrc) {
                    storeAction.setImgPageInfoDisplaySrc(index, upgraded)
                }
            })
        })
        // 5. 还没超分但已加载的页，按新算法补跑
        upgradeAllLoadedPages()
    },
    refreshSuperResPages: () => {
        if (store.superResEnabled) {
            upgradeAllLoadedPages()
        }
    },
    /**
     * 换/清算法文件。顺序很重要：先把 displaySrc 摘掉，再让服务 revoke 旧 blob，
     * 否则 `<img>` 还指着已经被回收的地址，图会直接裂掉。
     */
    applySuperResShaders: (files: SuperResShaderFile[]) => {
        store.imgPageInfos.forEach((info, index) => {
            if (info.displaySrc) {
                storeAction.setImgPageInfoDisplaySrc(index, '')
            }
        })
        superResolutionService.setShaderFiles(files)
        if (store.superResEnabled) {
            upgradeAllLoadedPages()
        }
    },
    setShortcutBinding: (id: ShortcutActionId, val: string) => {
        store.shortcutBindings[id] = normalizeShortcutToken(val)
        persistUnifiedSettingsState()
    },
    resetShortcutBindings: () => {
        store.shortcutBindings = {
            ...defaultShortcutBindings,
        }
        persistUnifiedSettingsState()
    },
    isQuickSettingSelected: (id: string) => {
        return store.quickSettingSelected.includes(id)
    },
    toggleQuickSettingSelection: (id: string) => {
        if (id === pinnedQuickSettingId) {
            return
        }
        let index = store.quickSettingSelected.indexOf(id)
        if (index >= 0) {
            store.quickSettingSelected.splice(index, 1)
        } else {
            store.quickSettingSelected.push(id)
        }
        if (!store.quickSettingSelected.includes(pinnedQuickSettingId)) {
            store.quickSettingSelected.unshift(pinnedQuickSettingId)
        }
        persistUnifiedSettingsState()
    },
    moveQuickSettingItem: (id: string, targetIndex: number) => {
        if (id === pinnedQuickSettingId) {
            return
        }
        let from = store.quickSettingOrder.indexOf(id)
        if (from < 0) {
            return
        }
        const withoutPinned = store.quickSettingOrder.filter(item => item !== pinnedQuickSettingId)
        const currentIndex = withoutPinned.indexOf(id)
        if (currentIndex < 0) {
            return
        }
        const boundedTarget = Math.max(0, Math.min(targetIndex, withoutPinned.length - 1))
        if (boundedTarget === currentIndex) {
            return
        }
        withoutPinned.splice(currentIndex, 1)
        withoutPinned.splice(boundedTarget, 0, id)
        store.quickSettingOrder = [pinnedQuickSettingId, ...withoutPinned]
        persistUnifiedSettingsState()
    },
    showFactoryResetDialog: () => {
        store.isFactoryResetDialogVisible = true
        store.factoryResetStatus = 'confirming'
        store.factoryResetErrorMessage = ''
    },
    hideFactoryResetDialog: () => {
        store.isFactoryResetDialogVisible = false
        if (store.factoryResetStatus === 'confirming') {
            store.factoryResetStatus = 'idle'
        }
    },
    runFactoryReset: () => {
        try {
            store.factoryResetStatus = 'running'
            store.factoryResetErrorMessage = ''
            /*
             * 先停掉设置防抖写入并封住 flush：clearScriptStorage() 之后到 reload
             * 真正卸载页面前，挂起的 150ms 定时器、beforeunload/visibilitychange
             * 的 flush 都可能把整份设置重新写回存储，导致「恢复出厂设置后设置又回来了」。
             */
            factoryResetting = true
            if (settingsPersistTimer !== null) {
                window.clearTimeout(settingsPersistTimer)
                settingsPersistTimer = null
            }
            /*
             * 只清本脚本自己的键。
             *
             * 原来这里是 `localStorage.clear()`：localStorage 按 origin 共享，
             * 一句 clear 会把宿主站点（e-hentai / nhentai / pixiv …）自己的
             * 登录态、阅读进度、站点偏好一起抹掉，而且不可恢复。
             * scriptStorage 早就为此写好了 clearScriptStorage（GM 侧按 ehunter 前缀、
             * localStorage 侧按前缀扫描），这里直接复用。
             */
            clearScriptStorage()
            window.location.reload()
        } catch (e) {
            factoryResetting = false
            store.factoryResetStatus = 'failed'
            store.factoryResetErrorMessage = 'Factory reset failed'
        }
    },
    setCurViewIndex: (val: number, updater: string) => {
        const resolveBookTarget = (target: number): number => {
            if (store.readingMode !== 1) {
                return target
            }
            const step = Math.max(1, store.pagesPerScreen)
            const delta = target - store.curViewIndex
            if (Math.abs(delta) !== step) {
                return target
            }
            return getAdjacentBookPageIndex({
                pageCount: store.pageCount,
                pagesPerScreen: store.pagesPerScreen,
                isChangeOddEven: store.isChangeOddEven,
            }, store.curViewIndex, delta > 0 ? 1 : -1)
        }

        const applyCurViewIndex = (target: number, targetUpdater: string) => {
            if (target == store.curViewIndex) {
                return
            }
            let result = store.curViewIndex
            if (target < 0) {
                result = 0
            } else if (target >= store.pageCount) {
                result = store.pageCount - 1
            } else {
                result = target
            }
            if (result > store.curViewIndex) {
                store.flipDirection = 0
            } else if (result < store.curViewIndex) {
                store.flipDirection = 1
            }
            store.curViewIndex = result
            updateSuperResCachePriorities(result)
            if (targetUpdater) {
                store.curViewIndexUpdater = targetUpdater
            }
            prioritizeSuperResAround(result)
            resetAutoFlipTimer()
        }

        const getBookTurnDuration = (): number => {
            switch (store.pageTurnAnimationMode) {
                case 'none':
                    return 0
                case 'slide':
                    return 220
                default:
                    return 280
            }
        }

        const settleBookTurn = () => {
            if (!pendingBookTurn) {
                isBookTurning = false
                bookTurnSettleTimerID = 0
                return
            }
            let nextTurn = pendingBookTurn
            pendingBookTurn = null
            applyCurViewIndex(nextTurn.val, nextTurn.updater)
            let duration = getBookTurnDuration()
            if (duration <= 0) {
                settleBookTurn()
                return
            }
            bookTurnSettleTimerID = window.setTimeout(settleBookTurn, duration)
        }

        if (store.readingMode == 1 && store.pageTurnAnimationMode !== 'none') {
            if (isBookTurning) {
                pendingBookTurn = { val: resolveBookTarget(val), updater }
                return
            }
            isBookTurning = true
            applyCurViewIndex(resolveBookTarget(val), updater)
            let duration = getBookTurnDuration()
            if (duration <= 0) {
                settleBookTurn()
            } else {
                bookTurnSettleTimerID = window.setTimeout(settleBookTurn, duration)
            }
            return
        }

        if (bookTurnSettleTimerID) {
            window.clearTimeout(bookTurnSettleTimerID)
            bookTurnSettleTimerID = 0
        }
        isBookTurning = false
        pendingBookTurn = null

        applyCurViewIndex(resolveBookTarget(val), updater)
    },
    setThumbInfos: (val: Array<ThumbInfo>) => {
        store.thumbInfos = val
    },
    setImgPageInfos: (val: Array<ImgPageInfo>) => {
        store.imgPageInfos = val
    },
    setImgPageInfoSrc: (index: number, val: string) => {
        if (index < store.imgPageInfos.length) {
            const info = store.imgPageInfos[index]
            /*
             * 换源 / 刷新 / 切原图时必须丢掉本地副本。
             *
             * PageView 的 src 优先级是 displaySrc || localBlobSrc || src，
             * 旧 blob 会一直压住新地址：画面还是旧图、新地址一次都不会被请求，
             * 而且 load 事件不会触发（src 属性根本没变），状态却显示「已加载」。
             * 用户看到的就是「点了刷新没反应」。
             */
            if (info.src !== val && info.localBlobSrc) {
                info.localBlobSrc = ''
            }
            info.src = val
        }
    },
    setImgPageInfoPreciseHeightOfWidth: (index: number, val: number) => {
        if (index < store.imgPageInfos.length) {
            store.imgPageInfos[index].preciseHeightOfWidth = val
        }
    },
    setViewportWidth: (val: number) => {
        store.viewportWidth = val
    },
    setViewportHeight: (val: number) => {
        store.viewportHeight = val
    },
    getAlbumService: (): AlbumService | null => {
        return runtimeAlbumService
    },
    startDownloadTask: (taskId: string, albumTitle: string, totalPages: number) => {
        const now = new Date().toISOString()
        const terminateAction: DownloadStatusAction = {
            id: `terminate-${taskId}`,
            label: i18n.value.terminate,
            variant: 'danger',
            onClick: () => {
                const runner = downloadRunnerMap[taskId]
                if (runner) {
                    runner.abort(taskId)
                }
            },
        }
        store.downloadTaskMap[taskId] = {
            taskId,
            albumTitle,
            totalPages,
            processedPages: 0,
            failedPages: 0,
            status: 'queued',
            actions: [terminateAction],
            createdAt: now,
            updatedAt: now,
        }
    },
    registerDownloadRunner: (taskId: string, runner: GalleryDownloadService) => {
        downloadRunnerMap[taskId] = runner
    },
    clearDownloadRunner: (taskId: string) => {
        delete downloadRunnerMap[taskId]
    },
    applyDownloadStatusEvent: (taskId: string, albumTitle: string, event: DownloadStatusEvent) => {
        const now = new Date().toISOString()
        if (!store.downloadTaskMap[taskId]) {
            storeAction.startDownloadTask(taskId, albumTitle, event.totalPages)
        }
        const task = store.downloadTaskMap[taskId]
        task.status = event.phase
        task.processedPages = event.processedPages
        task.failedPages = event.failedPages
        task.totalPages = event.totalPages
        task.updatedAt = now

        const notificationId = `download:${taskId}`
        const index = store.downloadNotifications.findIndex(item => item.notificationId === notificationId)
        const payload: DownloadStatusNotification = {
            notificationId,
            taskId,
            title: albumTitle,
            phase: event.phase,
            severity: event.severity,
            message: event.message,
            progressCurrent: event.processedPages,
            progressTotal: event.totalPages,
            actions: ['completed', 'failed', 'partial'].includes(event.phase) ? [] : task.actions,
            createdAt: index >= 0 ? store.downloadNotifications[index].createdAt : now,
            updatedAt: now,
        }
        if (index >= 0) {
            store.downloadNotifications[index] = payload
            return
        }
        store.downloadNotifications.unshift(payload)
    },
    dismissDownloadNotification: (notificationId: string) => {
        const index = store.downloadNotifications.findIndex(item => item.notificationId === notificationId)
        if (index >= 0) {
            store.downloadNotifications.splice(index, 1)
        }
    },
    triggerDownloadNotificationAction: (notificationId: string, actionId: string) => {
        const notification = store.downloadNotifications.find(item => item.notificationId === notificationId)
        if (!notification || !notification.actions) {
            return
        }
        const action = notification.actions.find(item => item.id === actionId)
        if (action && action.onClick) {
            action.onClick(notification)
        }
    },
    getImgPageInfo: (val: number) => {
        return store.imgPageInfos[val]
    },
    getImgPageHeightOfWidth: (val: number) => {
        const info = storeAction.getImgPageInfo(val)
        /**
         * 卷轴模式下只用入队时的比例，不换成图片解码后的精确值。
         *
         * 这个函数的返回值直接决定 .page-container 的 padding-bottom，也就是它占的高度。
         * 一旦图片加载完把高度改掉，下面所有页都会整体位移——用户滚到接近底部时，
         * 新进视口的图一加载完，画面就「跳一下」，看起来像内容从底下冒出来。
         * EH / NH 的比例本来就取自缩略图，是准的；用图片自身尺寸居中显示，
         * 比例有极小偏差时留一点白，比整页跳动好得多。
         */
        /*
         * 必须兜底。
         *
         * 渲染层是按 store.pageCount 逐页调用这个函数的，而 imgPageInfos
         * 可能因为「后台补页还没同步」比 pageCount 短。越界时 info 是 undefined，
         * 直接取 heightOfWidth 会在渲染期抛 TypeError，整块阅读区白屏——
         * 用户的感受就是"滚到某一页之后就不加载了"。
         * 返回一个中性的漫画页比例，比抛错好。
         */
        if (!info || !Number.isFinite(info.heightOfWidth) || info.heightOfWidth <= 0) {
            return 1.4
        }
        return info.heightOfWidth
    },
}

/**
 * 把 imgPageInfos / thumbInfos 补齐到当前 pageCount。
 *
 * 只同步 pageCount 是不够的：这两个数组是 init 时 chapter 的一份快照，
 * 后台补页（wnacg 边扫边补）只改了数字，数组长度不会跟着涨。
 * 这里只**追加**缺失的尾部项，不动已有项——已有项上挂着运行时写入的
 * displaySrc / localBlobSrc，整体替换会把这些状态一起丢掉。
 */
function syncPageInfoArrays(): void {
    const svc = runtimeAlbumService
    if (!svc) {
        return
    }
    try {
        const infos = svc.getImgPageInfos()
        for (let i = store.imgPageInfos.length; i < store.pageCount && i < infos.length; i++) {
            store.imgPageInfos.push(JSON.parse(JSON.stringify(infos[i])))
        }
        const thumbs = svc.getThumbInfos(false)
        for (let i = store.thumbInfos.length; i < store.pageCount && i < thumbs.length; i++) {
            store.thumbInfos.push(JSON.parse(JSON.stringify(thumbs[i])))
        }
    } catch (e) {
        // 补页失败不该影响阅读，缺的页按兜底比例渲染
    }
}

let isInited = false
export function init(albumService: AlbumService) {
    // Always refresh album data from the (possibly new) service. This is what allows
    // SPA re-initialization on Pixiv: when the URL changes without a full reload we call
    // init() again with a fresh service instead of tearing down the app.
    // 新作品的逐页统计快照按页号索引，必须先清掉上一本的残留，否则
    // summarizeAlbum(新 pageCount) 会把旧作品未访问页的状态混进新作品汇总。
    resetPageSnapshots()
    store.pageCount = albumService.getPageCount()
    runtimeAlbumService = albumService
    // 页数可能后续增长（wnacg 边扫边补），回调里同步页数**并补齐两个数组**
    albumService.setPageCountListener?.(() => {
        const count = albumService.getPageCount()
        if (count !== store.pageCount) {
            store.pageCount = count
            syncPageInfoArrays()
        }
    })

    let thumbInfos = albumService.getThumbInfos(false)
    // console.log('[init] thumbInfos:', JSON.parse(JSON.stringify(thumbInfos)))
    store.thumbInfos = JSON.parse(JSON.stringify(thumbInfos))

    let imgPageInfos = albumService.getImgPageInfos()
    // console.log('[init] imgPageInfos:', JSON.parse(JSON.stringify(imgPageInfos)))
    store.imgPageInfos = JSON.parse(JSON.stringify(imgPageInfos))
    
    store.albumTitle = albumService.getTitle()
    /*
     * 换作品时必须把 updater 一起清掉。
     *
     * 滚动视图靠这个字段判断「这次页码变化是不是我自己滚出来的」：
     *   若 updater 属于自己 → 不做程序化滚动（否则会打架）
     *   否则 → 主动滚到当前页
     * SPA 站（pixiv）打开下一个作品时页面不刷新，这个字段还留着上一篇的
     * 'album_scroll_view'，于是新作品的起始页（比如第 11 页）不会被滚过去，
     * 视口停在旧的滚动位置（通常就是顶部）——表现正是
     * 「从第 11 页进入，却从第 1 页开始」。
     */
    store.curViewIndexUpdater = ''
    store.curViewIndex = albumService.getCurPageIndex()
    store.pageTurnAnimationMode = readPageTurnAnimationMode()
    applyUnifiedSettingsPreference()
    readerLayoutPreference = readLayoutPreference()
    applyCurrentModeLayoutPreference()

    // Listeners and one-time checks must only run once, otherwise navigating between
    // artworks on a SPA (e.g. Pixiv) would stack duplicate global listeners.
    if (!isInited) {
        initViewportSizeUpdater()
        initKeyboardListener()
        resetAutoFlipTimer()
        checkInstructions()
        checkVersion()
        isInited = true
    }
}

watch(() => lang.value, () => {
    persistUnifiedSettingsState()
})
