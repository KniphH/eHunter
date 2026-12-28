export interface BookSpreadConfig {
    pageCount: number
    pagesPerScreen: number
    isChangeOddEven: boolean
}

export type BookSpreadPageIndex = number

export function getBookCoverPlaceholderHeightOfWidth(): number {
    return 1.45
}

function normalizeConfig(config: BookSpreadConfig): BookSpreadConfig {
    return {
        pageCount: Math.max(0, Math.floor(config.pageCount || 0)),
        pagesPerScreen: Math.max(1, Math.floor(config.pagesPerScreen || 1)),
        isChangeOddEven: !!config.isChangeOddEven,
    }
}

export function buildBookSpreadPageList(config: BookSpreadConfig): BookSpreadPageIndex[] {
    const normalized = normalizeConfig(config)
    const pages: BookSpreadPageIndex[] = []
    if (!normalized.isChangeOddEven) {
        pages.push(-1)
    }
    for (let i = 0; i < normalized.pageCount; i++) {
        pages.push(i)
    }
    pages.push(normalized.pageCount)
    return pages
}

export function buildBookSpreads(config: BookSpreadConfig): BookSpreadPageIndex[][] {
    const normalized = normalizeConfig(config)
    const pages = buildBookSpreadPageList(normalized)
    const spreads: BookSpreadPageIndex[][] = []
    for (let i = 0; i < pages.length; i += normalized.pagesPerScreen) {
        spreads.push(pages.slice(i, i + normalized.pagesPerScreen))
    }
    if (spreads.length === 0) {
        spreads.push([normalized.pageCount])
    }
    return spreads
}

export function findBookSpreadIndexByPage(spreads: BookSpreadPageIndex[][], pageIndex: number): number {
    const target = Math.floor(pageIndex)
    const index = spreads.findIndex(spread => spread.includes(target))
    return index >= 0 ? index : 0
}

export function pickBookSpreadAnchorPage(spread: BookSpreadPageIndex[] | undefined, fallback: number): number {
    if (!spread || spread.length === 0) {
        return fallback
    }
    const realPages = spread.filter(page => page >= 0)
    if (realPages.length === 0) {
        return fallback
    }
    return realPages[0]
}

export function getAdjacentBookPageIndex(config: BookSpreadConfig, curPageIndex: number, spreadDelta: number): number {
    const normalized = normalizeConfig(config)
    const spreads = buildBookSpreads(normalized)
    const currentSpreadIndex = findBookSpreadIndexByPage(spreads, curPageIndex)
    const targetSpreadIndex = Math.max(0, Math.min(spreads.length - 1, currentSpreadIndex + spreadDelta))
    // 尾部哨兵页 pageCount（末屏空白/封底占位）会被 pickBookSpreadAnchorPage 的
    // `page >= 0` 过滤当成真实页返回；这里统一收敛到合法真实页区间 [0, pageCount-1]，
    // 与同函数「目标 spread 未变化」分支的 clamp 保持一致，避免跨页导航返回越界下标。
    const clampToRealPage = (value: number): number =>
        Math.max(0, Math.min(normalized.pageCount - 1, value))
    if (targetSpreadIndex === currentSpreadIndex) {
        return clampToRealPage(curPageIndex)
    }
    const targetSpread = spreads[targetSpreadIndex]
    return clampToRealPage(pickBookSpreadAnchorPage(targetSpread, curPageIndex))
}
