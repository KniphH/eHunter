// get img page urls from album intro page
import { ReqQueue } from '../../base/request/ReqQueue'
import { TextReq } from '../../base/request/TextReq'
import { IntroHtmlParser } from './IntroHtmlParser'
import type { ImgPageInfo } from '../../../../core/model/model'

export class ImgUrlListParser {
    private introUrl: string;
    private sumOfIntroPage: number;
    private introPageUrls: string[];

    constructor(introUrl, sumOfImgPage) {
        this.introUrl = introUrl;
        this.sumOfIntroPage = 0;
        this.introPageUrls = [];
    }

    async request(): Promise<Array<ImgPageInfo>> {
        /*
         * 首屏 introUrl（不带 query）就是第 0 页。旧实现先请求它读分页条，
         * 随后 _request 又把 ?p=0..N-1 全部请求一遍——?p=0 与首屏是同一页，
         * 多一次请求、还把这页（缩略图最多的大页）整页解析两遍。
         * 这里首屏 HTML 直接作为 ?p=0 的结果复用：
         *   - 解析器 reqUrl 仍传 `?p=0`，_isValidIntroPage 的页码校验与旧实现一致；
         *   - 其余 ?p=1..N-1 走 ReqQueue 滚动并发窗口。
         */
        const firstHtml = await new TextReq(this.introUrl).request();
        const firstParser = new IntroHtmlParser(firstHtml, `${this.introUrl}?p=0`);
        const maxPage = firstParser.getMaxPageNumber();
        /*
         * 至少请求一页。
         *
         * getMaxPageNumber 在分页条选择器失配时返回 0，而 0 意味着
         * 「一个分页都不请求」——下面 _getIntroPageUrls 直接给出空数组，
         * ReqQueue 空跑，最终 imgPageInfos 是空列表，阅读区白屏。
         * 但 pageCount 是从别处拿的，所以界面还会理直气壮写着「共 20 页」，
         * 而且初始化步骤全绿、一句报错都没有。
         * 请求第 0 页最多是多拿一次，漏掉则是整本空白，两害相权取其轻。
         */
        this.sumOfIntroPage = Math.max(1, maxPage);
        this.introPageUrls = this._getIntroPageUrls();

        // ?p=0 复用首屏；其余页并发拉取后合并进同一张 map
        const resultMap = new Map<string, string>();
        resultMap.set(this.introPageUrls[0], firstHtml);
        const restUrls = this.introPageUrls.slice(1);
        if (restUrls.length > 0) {
            const restMap = await new ReqQueue(restUrls).request();
            restMap.forEach((html, introUrl) => {
                resultMap.set(introUrl, html);
            });
        }

        // 严格按 introPageUrls 的顺序解析拼接，保证页序与改动前一致
        let result = this.introPageUrls.reduce((imgUrls, introUrl, pageIndex) => {
            // 第 0 页复用首屏解析器（reqUrl 已是 ?p=0）；其余页按原逻辑新建
            const parser = pageIndex === 0
                ? firstParser
                : new IntroHtmlParser(resultMap.get(introUrl), introUrl);
            imgUrls = imgUrls.concat(parser.getImgUrls());
            return imgUrls;
        }, <Array<ImgPageInfo>>[]);
        let index = 0;
        result.forEach(i => {
            i.index = index++
        });
        return result
    }


    _getIntroPageUrls(): string[] {
        let urls: string[] = [];
        for (let i = 0; i < this.sumOfIntroPage; i++) {
            urls.push(`${this.introUrl}?p=${i}`);
        }
        return urls;
    }
}
