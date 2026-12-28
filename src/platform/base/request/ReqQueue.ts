// a service for limiting num of async requests, avoiding too many concurrent requests
import { TextReq } from './TextReq'

export class ReqQueue {
    private urls: Array<string> = [];
    private maxConcurrentedNum = 5;
    private resultMap: Map<string, string> = new Map();
    private fetchSetting = null;

    constructor(urls) {
        this.urls = urls;
    }

    setNumOfConcurrented(num: number) {
        this.maxConcurrentedNum = num;
        return this;
    }

    setFetchSetting(setting) {
        this.fetchSetting = setting;
        return this;
    }

    request(): Promise<Map<string, string>> {
        return new Promise((resolve, reject) => {
            const urls = this.urls || [];
            if (urls.length === 0) {
                resolve(this.resultMap);
                return;
            }

            // 并发上限至少为 1：传 0/负数会让窗口永远不发请求
            const limit = Math.max(1, Math.floor(this.maxConcurrentedNum) || 1);
            let nextIndex = 0;
            let active = 0;
            let remaining = urls.length;
            let settled = false;

            const settleResolve = (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(this.resultMap);
            };
            const settleReject = (err: any): void => {
                if (settled) {
                    return;
                }
                settled = true;
                // 失败后不再补位发新请求；在途请求的结果在各自回调里因 settled 被丢弃
                reject(err);
            };

            /*
             * 滚动并发窗口：始终保持最多 limit 个在途请求，谁先完成就立刻补下一个。
             *
             * 旧实现把 URL 按 5 个切成一批，一批全部结束（等最慢的那个）才开始下一批，
             * 多介绍页时批次之间存在明显的串行等待。这里改成滑动窗口，并发上限、
             * 重试/超时（都在 TextReq 内）、失败即整体 reject、以及 url -> html 的
             * 结果映射都与旧实现一致；调用方仍按自己的 URL 顺序 reduce，不依赖 Map 迭代序。
             */
            const pump = (): void => {
                if (settled) {
                    return;
                }
                while (active < limit && nextIndex < urls.length) {
                    const url = urls[nextIndex++];
                    active++;
                    new TextReq(url)
                        .setFetchSetting(this.fetchSetting)
                        .request()
                        .then(html => {
                            if (settled) {
                                return;
                            }
                            this.resultMap.set(url, html);
                            active--;
                            remaining--;
                            if (remaining === 0) {
                                settleResolve();
                                return;
                            }
                            pump();
                        })
                        .catch(err => {
                            // 与旧实现一致：任一 URL 最终失败即 reject 整个队列。
                            // 每个 promise 都挂了 catch，在途请求后续 reject 不会变成 unhandledrejection。
                            settleReject(err);
                        });
                }
            };

            pump();
        });
    }
}
