// get img page urls from album intro page
import { ReqQueue } from '../../base/request/ReqQueue'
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
        let introResultMap = await new ReqQueue([this.introUrl]).request();
        const maxPage = new IntroHtmlParser(introResultMap.get(this.introUrl), this.introUrl).getMaxPageNumber();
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
        let result = await this._request();
        return result
    }


    _getIntroPageUrls(): string[] {
        let urls: string[] = [];
        for (let i = 0; i < this.sumOfIntroPage; i++) {
            urls.push(`${this.introUrl}?p=${i}`);
        }
        return urls;
    }

    async _request(): Promise<Array<ImgPageInfo>> {
        let resultMap = await new ReqQueue(this.introPageUrls).request()    
        let result = this.introPageUrls.reduce((imgUrls, introUrl) => {
            imgUrls = imgUrls.concat(new IntroHtmlParser(resultMap.get(introUrl), introUrl).getImgUrls());
            return imgUrls;
        }, <Array<ImgPageInfo>>[]);
        let index = 0;
        result.forEach(i => {
            i.index = index++
        });
        return result
    }
}
