import type { ImgPageInfo, ThumbInfo } from '../../../../core/model/model'
import { ThumbMode } from '../../../../core/model/model'

/** 缩略图内联样式里的宽高。新旧两种布局一个带空格一个不带，这里都容忍 */
const SIZE_REGEX = /width:\s*(\d+(?:\.\d+)?)px\s*;\s*height:\s*(\d+(?:\.\d+)?)px/i
/** 缩略图的 background 简写，用来给预览层铺一张底图 */
const THUMB_STYLE_REGEX = /background:\s*transparent\s+url\(([^)]+)\)\s*([-0-9px\s]+)no-repeat/i
/** 页面比例拿不到时的中性值，与 store 里的兜底保持一致 */
const FALLBACK_RATIO = 1.4

/**
 * 读缩略图宽高。
 *
 * **必须用本次 match 的结果。** 原代码是
 *     html.match(/width:(.*?)px;height:(.*?)px;/g);
 *     const thumbHeight = Number(RegExp.$2);
 *     const thumbWidth = Number(RegExp.$1);
 * 而 RegExp.$1/$2 是全局静态属性，只反映「最近一次成功的匹配」：
 *   - 本元素没匹配上 → 读到的是**上一个元素**的数字，宽高串味；
 *   - 整页一次都没匹配上 → 是空串，Number('') = 0，
 *     heightOfWidth = 0/0 = NaN。
 * 这个 NaN 会传到 `.page-container { padding-bottom: NaN% }`，
 * CSS 判为无效值，高度塌成 0，预览层只剩背景的黑底；
 * 等 <img> 真正加载完把画面撑开，看起来就「恢复正常」了——
 * 也就是「打开插件时偶发黑底，加载后正常」。
 */
function readThumbSize(source: string): { width: number, height: number } {
    const match = (source || '').match(SIZE_REGEX)
    if (!match) {
        return { width: 0, height: 0 }
    }
    return { width: Number(match[1]) || 0, height: Number(match[2]) || 0 }
}

/** href → 页地址。取不到时返回空串，不要拿 null 拼出 "null" 这种地址 */
function readPageUrl(href: string | null): string {
    const match = (href || '').match(/\/s.*$/)
    return match ? match[0] : ''
}

/** 宽高都有效才用真实比例，否则给中性值（绝不允许 NaN 流出去） */
function ratioOf(width: number, height: number): number {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return FALLBACK_RATIO
    }
    const ratio = height / width
    return Number.isFinite(ratio) && ratio > 0 ? ratio : FALLBACK_RATIO
}

// a parser for album's intro page
export class IntroHtmlParser {
    private html: HTMLElement;
    private reqUrl: string;

    constructor(html, reqUrl) {
        this.html = document.createElement('html');
        this.reqUrl = reqUrl; // the request url. It's maybe different with introUrl in more thumbs mode
        this.html.innerHTML = html.replace(/src=/g, 'x-src='); // avoid load assets
        // this.document = this.html.ownerDocument!;
    }

    getImgUrls(): Array<ImgPageInfo> {
        if (!this._isValidIntroPage()) {
            return []
        }
        const container = this.html.querySelector('#gdt')
        let isNew = this.html.querySelectorAll('#gdt>.gdtm').length == 0
        if (isNew) {
            /*
             * 没有 #gdt 时不能崩。
             *
             * 原写法是 querySelector('#gdt')!.children —— 那个 `!` 只对编译器有效，
             * 运行时该是 null 还是 null。验证页、未登录页、移动版布局都会命中这里，
             * 一旦崩掉整本初始化失败，报的还是一个跟真实原因无关的空指针。
             * 这里退化成"这页没有图"，让调用方拿到空列表而不是异常。
             */
            if (!container) {
                console.warn('eHunter: EH intro page has no #gdt, treated as empty')
                return []
            }
            return Array.prototype.slice.call(container.children).map(item => {
                // innerHTML 序列化不便宜（1000 个节点时占新布局解析的近一半），
                // 宽高和背景图都从同一份序列化结果里取，只序列化一次。
                const innerHtml = item.innerHTML
                const { width: thumbWidth, height: thumbHeight } = readThumbSize(innerHtml)
                let pageUrl = readPageUrl(item.getAttribute('href'))

                const thumbStyleMatch = innerHtml.match(THUMB_STYLE_REGEX)
                const thumbStyle = thumbStyleMatch
                    ? `background:transparent url(${thumbStyleMatch[1]}) ${thumbStyleMatch[2].trim()} no-repeat`
                    : ''

                return {
                    id: pageUrl,
                    index: 0,
                    pageUrl,
                    src: '',
                    thumbHeight,
                    thumbWidth,
                    heightOfWidth: ratioOf(thumbWidth, thumbHeight),
                    thumbStyle: thumbStyle,
                };
            })
        }
        return Array.prototype.slice.call(this.html.getElementsByClassName('gdtm'), 0).map(item => {
            const first = item.children[0]
            const { width: thumbWidth, height: thumbHeight } = readThumbSize(first ? (first.getAttribute('style') || '') : '')
            const anchor = item.getElementsByTagName('a')[0]
            let pageUrl = readPageUrl(anchor ? anchor.getAttribute('href') : '')
            return {
                id: pageUrl,
                index: 0,
                pageUrl,
                src: '',
                thumbHeight,
                thumbWidth,
                heightOfWidth: ratioOf(thumbWidth, thumbHeight),
                thumbStyle: ''
            }
        })
    }

    getThumbObjList(sumOfPage, albumId): Array<ThumbInfo> {
        return this._computeThumbList(this._getThumbImgList(albumId, sumOfPage), sumOfPage);
    }

    _getThumbKeyId() {
        /*
         * 原来这一行连着三个 `!`：容器、children[0]、match 结果。
         * 任何一个不成立都是运行期 TypeError，而缩略图列表在 init 链路里，
         * 抛出去会把整本初始化一起带走。拿不到就返回空串，
         * 退化成「没有缩略图」，不连累正文加载。
         */
        const first = this.html.querySelector('#gdt')?.children[0]
        const urlMatch = first ? first.innerHTML.match(/url\(https.*?\)/g) : null
        if (!urlMatch || !urlMatch[0]) {
            return ''
        }
        const url = urlMatch[0].replace('url(', '').replace(')', '')
        const idMatch = url.match(/[0-9-]{3,20}\./)
        if (!idMatch || !idMatch[0]) {
            return ''
        }
        return url.replace(idMatch[0], '__PLACE_HOLDER__')
    }

    _getThumbPageCount(sumOfPage) {
        // 20 is the img sum per spirit in small thumb model
        if (sumOfPage < 20) {
            return 1;
        }
        let reminder = sumOfPage % 20;
        if (reminder > 1) {
            return (sumOfPage - reminder) / 20 + 1;
        } else {
            return sumOfPage / 20;
        }
    }

    _getThumbImgList(albumId, sumOfPage): string[] {
        let thumbKeyId = this._getThumbKeyId();
        let imgList: string[] = [];
        // 拿不到 sprite 模板就别拼地址了，否则会生成 `/0-00.jpg` 这种必然 404 的链接
        if (!thumbKeyId) {
            return imgList
        }
        for (let i = 0; i < this._getThumbPageCount(sumOfPage); i++) {
            if (thumbKeyId.includes('__PLACE_HOLDER__')) { // new
                let url = thumbKeyId.replace('__PLACE_HOLDER__', `${albumId}-${i < 10 ? '0' + i : i}.`)
                imgList.push(url);
            } else {
                imgList.push(`${thumbKeyId}/${albumId}-${i < 10 ? '0' + i : i}.jpg`);
            }
        }
        return imgList;
    }

    _getTruePageIndex() {
        const element = this.html.getElementsByClassName('ptds')[0]
        if (!element) {
            return -1
        }
        const value = Number(element.textContent)
        return Number.isFinite(value) ? value - 1 : -1
    }

    _isValidIntroPage() {
        // In more thumbs mode, it will have many repeated intro page requests because the error of count of intro pages.
        // For the speed first, I don't fix the bug of the error, but discard the repeated intro page requests by validating
        // index.
        if (this.reqUrl && this.reqUrl.includes('?p=')) {
            const reqMatch = this.reqUrl.match(/\?p=[0-9]+/)
            if (reqMatch) {
                const reqIndex = Number(reqMatch[0].replace('?p=', ''))
                const trueIndex = this._getTruePageIndex()
                /*
                 * 读不到真实页码时**放行**。
                 *
                 * 这个校验的本意只是"丢弃重复请求"（站点会重复返回同一页），
                 * 它不该反过来把正常页挡掉。原来 `.ptds` 不存在时直接
                 * `undefined.textContent` 抛错，整本初始化失败；
                 * 就算改成返回 -1，拿 -1 去比 reqIndex 也会把每一页都判成无效，
                 * 结果是"一页都没有"。所以这里选择放行。
                 */
                if (trueIndex >= 0 && trueIndex !== reqIndex) {
                    return false
                }
            }
        }
        return true
    }

    _computeThumbList(imgList, sumOfPage): Array<ThumbInfo> {
        let thumbObjList: Array<ThumbInfo> = [];
        for (let i = 0; i < imgList.length; i++) {
            for (let t = 0; t < 20; t++) {
                if (i !== imgList.length - 1 ||
                    (t < (sumOfPage % 20 || 20))
                ) {
                    thumbObjList.push({
                        id: imgList[i] + t,
                        src: imgList[i],
                        mode: ThumbMode.SPIRIT,
                        offset: t * 100,
                        style: '',
                        height: 0,
                        width: 0,
                    })
                }
            }
        }
        return thumbObjList;
    }

    getMaxPageNumber(): number {
        const pageElements = this.html.querySelectorAll('body>.gtb .ptb td a');    
        let maxPageNumber = 0;
        pageElements.forEach(element => {
            const pageNumber = parseInt(element.textContent!, 10);
                if (!isNaN(pageNumber) && pageNumber > maxPageNumber) {
                maxPageNumber = pageNumber;
            }
        });
        return maxPageNumber;
    }
}