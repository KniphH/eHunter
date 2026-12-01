//  a service for sync multi asynchronous text requests
import { TextReq } from './TextReq'

export class MultiAsyncReq {
    private urls: Array<string> = [];
    private resultMap: Map<string, string> = new Map();
    private fetchSetting = null;
    private gen;
    /** 只结算一次：success 与 fail 谁先到算谁 */
    private settled = false;
    private rejectFn: ((err: any) => void) | null = null;

    constructor(urls) {
        this.urls = urls;
        this.fetchSetting = null;
    }

    request(): Promise<Map<string, string>> {
        return new Promise((resolve, reject) => {
            this._initGenerator(resolve, reject);
            this._request();
        });
    }

    setFetchSetting(setting) {
        this.fetchSetting = setting;
        return this;
    }

    _initGenerator(resolve, reject) {
        let self = this;
        this.rejectFn = (err: any) => {
            if (self.settled) {
                return;
            }
            self.settled = true;
            reject(err);
        };
        this.gen = (function* () {
            try {
                for (let url of self.urls) {
                    let item = yield url;
                    self.resultMap.set(item.url, item.html);
                }
                if (!self.settled) {
                    self.settled = true;
                    resolve(self.resultMap);
                }
            } catch (err) {
                self.rejectFn?.(err);
            }
        })();
        this.gen.next(); // run to first yield
    }

    _request() {
        for (let url of this.urls) {
            (new TextReq(url))
                .setFetchSetting(this.fetchSetting)
                .request()
                .then(html => {
                    /*
                     * 只能给 gen.next 传一个参数。
                     *
                     * 原来写成 `gen.next(value, err => gen.throw(err))`——
                     * Generator.prototype.next 只接受第一个实参，第二个会被规范直接忽略，
                     * 那个箭头函数只是被求值成一个对象就丢掉。于是 TextReq 三次重试后
                     * reject 时，没有任何人把错误送进生成器：生成器永远停在 yield，
                     * resolve 不可达，Promise 永久 pending，
                     * 上层初始化一直转圈直到超时（EH 整站挂死，且没有任何失败提示）。
                     */
                    if (this.settled) {
                        return;
                    }
                    try {
                        this.gen.next({ url: url, html: html });
                    } catch (err) {
                        this.rejectFn?.(err);
                    }
                })
                .catch(err => {
                    // 真正的错误通道：直接 reject，别再指望生成器
                    this.rejectFn?.(err);
                });
        }
    }

}
