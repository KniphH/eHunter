import { reactive, ref, computed } from 'vue'
import i18nText from '../assets/i18n'

const langMap: any = {cn: {}, en: {}, jp: {}}
for (let key in i18nText) {
    for (let langKey in i18nText[key]) {
        langMap[langKey][key] = i18nText[key][langKey]
    }
}

export const lang = ref('')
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
    /*
     * 必须有兜底。
     *
     * lang 初值是空串，langMap 里只有 cn/en/jp。一个 de/fr/ru/ko 的浏览器
     * 三个 case 全不命中，lang 就一直是 ''，`i18n.value` 因此是 undefined，
     * 任何 `i18n.value.xxx` 立刻抛 TypeError —— 整个阅读器外壳白屏，
     * 而控制台只会报一句读不到属性，完全看不出是语言没匹配上。
     */
    default:
        lang.value = 'en'
        break
}

export const i18n = computed(() => {
    // 存档里被写成别的值时也不至于炸：退到英文，再退到中文
    return langMap[lang.value] || langMap.en || langMap.cn || {}
})

export const layoutI18nKeys = {
    dockLeft: 'dockLeft',
    dockRight: 'dockRight',
    dockBottom: 'dockBottom',
    resizePanel: 'resizePanel',
} as const
