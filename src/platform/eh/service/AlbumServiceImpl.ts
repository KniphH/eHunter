/**
 * EH Album Service Implementation
 * 
 * Full implementation for E-Hentai/ExHentai platform
 * No caching - real-time parsing on each request
 */

import type { AlbumService } from '../../../../core/service/AlbumService'
import type { ImgPageInfo, ThumbInfo, PreviewThumbnailStyle } from '../../../../core/model/model'
import { ThumbMode, ImgSrcMode } from '../../../../core/model/model'
import { ImgHtmlParser } from '../parser/ImgHtmlParser'
import { IntroHtmlParser } from '../parser/IntroHtmlParser'
import { ImgUrlListParser } from '../parser/ImgUrlListParser'
import { TextReq } from '../../base/request/TextReq'
import type { InitializationStepUpdate } from '../../types'
import { isCloudflareChallengeDocument } from '../../cloudflare'
import {
  EH_INITIALIZATION_STEPS,
  createStepMap,
  createStepUpdate,
  markCurrentPendingStepFailed
} from '../../init-steps'

const MOCK_THUMB_PARSE_ERROR_QUERY_KEY = 'ehunterMockThumbParseError'

function shouldMockThumbParseError(): boolean {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get(MOCK_THUMB_PARSE_ERROR_QUERY_KEY) === '1'
  } catch {
    return false
  }
}

export class EHAlbumServiceImpl implements AlbumService {
  private imgHtmlParser: ImgHtmlParser
  private thumbInfos: Array<ThumbInfo> = []
  private imgPageInfos: Array<ImgPageInfo> = []
  private pageCount: number = 0
  private introUrl: string = ''
  private albumId: string = ''
  private curPageIndex: number = 0
  private title: string = ''
  private isInitialized: boolean = false
  private reportInitializationStep: (step: InitializationStepUpdate) => void = () => {}
  private initializationStepStatus: Record<string, InitializationStepUpdate['status']> = {}
  private readonly initializationStepOrder = EH_INITIALIZATION_STEPS.map(step => step.id)
  private readonly initializationStepMap = createStepMap(EH_INITIALIZATION_STEPS)

  constructor() {
    // Parse current image page HTML
    const htmlText = document.documentElement.outerHTML
    this.imgHtmlParser = new ImgHtmlParser(htmlText)
  }

  isSupportOriginImg(): boolean {
    return true
  }

  isSupportImgChangeSource(): boolean {
    return true
  }

  isSupportThumbView(): boolean {
    return true
  }

  getTitle(): string {
    return this.title
  }

  getAlbumId(): string {
    return this.albumId
  }

  getPageCount(): number {
    return this.pageCount
  }

  getCurPageIndex(): number {
    return this.curPageIndex
  }

  setInitializationStepReporter(reporter: (step: InitializationStepUpdate) => void): void {
    this.reportInitializationStep = reporter
  }

  private updateInitializationStep(step: InitializationStepUpdate): void {
    this.initializationStepStatus[step.id] = step.status
    this.reportInitializationStep(step)
  }

  private failCurrentInitializationStep(reason: string): void {
    markCurrentPendingStepFailed(
      this.initializationStepOrder,
      this.initializationStepStatus,
      this.initializationStepMap,
      reason,
      step => this.updateInitializationStep(step)
    )
  }

  async init(): Promise<Error | void> {
    this.initializationStepStatus = {}
    EH_INITIALIZATION_STEPS.forEach(step => {
      this.updateInitializationStep(createStepUpdate(step, 'pending'))
    })

    // 整页是 Cloudflare 验证页时没有站点结构，解析只会抛 null 错误。
    // main.ts 启动时已会识别整页挑战并跳过挂载，这里是兜底，给一句能看懂的提示。
    if (isCloudflareChallengeDocument()) {
      const reason = 'Blocked by Cloudflare verification. Verify on the page, then reload.'
      this.failCurrentInitializationStep(reason)
      return new Error(reason)
    }

    try {
      // Parse basic info from current image page
      this.title = this.imgHtmlParser.getTitle()
      this.pageCount = this.imgHtmlParser.getPageCount()
      this.albumId = this.imgHtmlParser.getAlbumId()
      this.introUrl = this.imgHtmlParser.getIntroUrl()
      this.curPageIndex = this.imgHtmlParser.getCurPageNum() - 1 // Convert to 0-based index
      this.updateInitializationStep(
        createStepUpdate(
          this.initializationStepMap.parseImagePageMetadata,
          'success',
          `Parsed title and ${this.pageCount} pages`
        )
      )

      // Parse thumbnail and image page info from intro pages
      const imgUrlListParser = new ImgUrlListParser(this.introUrl, this.pageCount)

      if (shouldMockThumbParseError()) {
        return new Error('MOCK_THUMB_PARSE_ERROR: failed to parse thumbnail list')
      }

      this.imgPageInfos = await imgUrlListParser.request()
      this.updateInitializationStep(
        createStepUpdate(
          this.initializationStepMap.fetchIntroPages,
          'success',
          'Intro pages fetched successfully'
        )
      )

      // Generate thumbnail info from imgPageInfos
      this.thumbInfos = this.imgPageInfos.map((imgPageInfo, index) => {
        // If thumbStyle exists, use it (new layout with sprite backgrounds)
        if (imgPageInfo.thumbStyle) {
          // Extract src URL and offset from thumbStyle
          // Format: "background:transparent url(https://...) -0px 0 no-repeat"
          const urlMatch = imgPageInfo.thumbStyle.match(/url\(([^)]+)\)/)
          const offsetMatch = imgPageInfo.thumbStyle.match(/-(\d+)px/)
          
          const src = urlMatch ? urlMatch[1] : ''
          const offset = offsetMatch ? parseInt(offsetMatch[1], 10) : 0
          
          return {
            id: imgPageInfo.id,
            src: src,
            mode: ThumbMode.SPIRIT,
            style: imgPageInfo.thumbStyle,
            height: imgPageInfo.thumbHeight || 0,
            width: imgPageInfo.thumbWidth || 0,
            offset: offset
          }
        } else {
          // Old layout or fallback
          return {
            id: imgPageInfo.id,
            src: '',
            mode: ThumbMode.IMG,
            height: imgPageInfo.thumbHeight || 0,
            width: imgPageInfo.thumbWidth || 0
          }
        }
      })
      this.updateInitializationStep(
        createStepUpdate(
          this.initializationStepMap.extractImagePagesAndThumbnails,
          'success',
          `${this.imgPageInfos.length} image pages and ${this.thumbInfos.length} thumbnails extracted`
        )
      )

      this.isInitialized = true
      console.log('EH Platform initialized successfully', {
        title: this.title,
        pageCount: this.pageCount,
        albumId: this.albumId,
        curPageIndex: this.curPageIndex,
        thumbCount: this.thumbInfos.length,
        imgPageCount: this.imgPageInfos.length
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.failCurrentInitializationStep(reason)
      console.error('EH Platform initialization failed:', error)
      return error instanceof Error ? error : new Error(String(error))
    }
  }

  getThumbInfos(isDisableCache: boolean): Array<ThumbInfo> {
    return this.thumbInfos
  }

  getImgPageInfos(): Array<ImgPageInfo> {
    return this.imgPageInfos
  }

  /**
   * 清掉这一页缓存的地址。下面 getImgSrc 对默认模式是「有地址就直接返回」，
   * 不清掉的话，解析出拼版预览图这类错误地址后重试只会拿回同一个坏地址。
   */
  invalidateImgSrc(index: number): void {
    const info = this.imgPageInfos[index]
    if (info) {
      info.src = ''
    }
  }

  async getImgSrc(index: number, mode: ImgSrcMode): Promise<ImgPageInfo | Error> {
    try {
      const imgPageInfo = this.imgPageInfos[index]
      if (!imgPageInfo) {
        return new Error(`Image page info not found for index ${index}`)
      }

      // Keep cache hit for default loading, but force re-fetch for
      // change-source/origin requests.
      if (imgPageInfo.src && mode !== ImgSrcMode.ChangeSource && mode !== ImgSrcMode.Origin) {
        return imgPageInfo
      }

      // Fetch and parse the image page
      const req = new TextReq(imgPageInfo.pageUrl)
      const htmlText = await req.request()
      const parser = new ImgHtmlParser(htmlText)

      // Get image URL based on mode
      switch (mode) {
        case ImgSrcMode.Origin:
          try {
            const originalUrl = parser.getOriginalImgUrl()
            if (!originalUrl) {
              return new Error('ERROR_NO_ORIGIN')
            }
            // 原图是按模式临时解析的地址，不能写进 imgPageInfo.src 这个「默认源缓存槽」：
            // 否则之后同一页再以 Default 取址会命中这里的原图地址、不再请求图片页，
            // 与上面「缓存只服务默认加载」的约定相悖（loader 在原图加载失败后会回退 Default）。
            // 返回副本，调用方（loader/下载）仍拿到原图地址，缓存槽保持默认源地址不变。
            return {
              ...imgPageInfo,
              src: originalUrl,
              preciseHeightOfWidth: parser.getPreciseHeightOfWidth()
            }
          } catch (e) {
            return new Error('ERROR_NO_ORIGIN')
          }

        case ImgSrcMode.ChangeSource:
          try {
            const sourceId = parser.getSourceId()
            if (!sourceId) {
              return new Error('ERROR_CHANGE_SOURCE')
            }
            const sourceReq = new TextReq(`${imgPageInfo.pageUrl}?nl=${sourceId}`)
            const sourceHtml = await sourceReq.request()
            const sourceParser = new ImgHtmlParser(sourceHtml)
            // 同上：换源地址只随本次结果返回，不覆写默认源缓存槽。
            return {
              ...imgPageInfo,
              src: sourceParser.getImgUrl(),
              preciseHeightOfWidth: sourceParser.getPreciseHeightOfWidth()
            }
          } catch (e) {
            return new Error('ERROR_CHANGE_SOURCE')
          }

        default:
          imgPageInfo.src = parser.getImgUrl()
      }

      // Update precise aspect ratio
      imgPageInfo.preciseHeightOfWidth = parser.getPreciseHeightOfWidth()

      return imgPageInfo
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error))
    }
  }

  getPreviewThumbnailStyle(index: number): PreviewThumbnailStyle {
    const thumbInfo = this.thumbInfos[index]
    if (!thumbInfo || !thumbInfo.style) {
      return {
        'background-image': '',
        'background-position': '',
        'background-size': ''
      }
    }

    // Parse the style string from IntroHtmlParser
    // Format: "background:transparent url(...) -0px 0 no-repeat"
    const styleObj: PreviewThumbnailStyle = {
      'background-image': '',
      'background-position': '',
      'background-size': ''
    }

    // Extract background URL and position
    const bgMatch = thumbInfo.style.match(/url\(([^)]+)\)\s*([-0-9px\s]+)/)
    if (bgMatch) {
      styleObj['background-image'] = `url(${bgMatch[1]})`
      styleObj['background-position'] = bgMatch[2].trim()
    }

    return styleObj
  }

  // Helper methods
  getIntroUrl(): string {
    return this.introUrl
  }

  setIntroUrl(url: string): void {
    this.introUrl = url
  }
}
