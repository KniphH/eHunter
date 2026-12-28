import { ref } from 'vue'

export default {
    install: (app: any, options: any) => {
        const lang = ref('en')
        let uaLang = navigator.language.toLowerCase()
        switch (true) {
            case uaLang.startsWith('en'):
                lang.value = 'en'
                break
            case uaLang.startsWith('zh'):
                lang.value = 'cn'
                break
            case uaLang.endsWith('jp') || uaLang.startsWith('ja'):
                lang.value = 'jp'
                break
            default:
                // 未识别语言回退英文，而不是保留空串导致 $i18n 取到 undefined
                lang.value = 'en'
                break
        }
        app.config.globalProperties.$i18n = (key: string) => {
            let text = options[key]
            if (text) {
                // 当前语言缺该键时逐级回退到英文、中文，避免界面出现 undefined
                return text[lang.value] ?? text.en ?? text.cn
            }
        }
    }
}