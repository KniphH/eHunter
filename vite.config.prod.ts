import { fileURLToPath, URL } from 'node:url'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import cssInjectedByJsPlugin from 'vite-plugin-css-injected-by-js'
import svgLoader from 'vite-svg-loader'
import { minify as minifyWithTerser } from 'terser'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')) as {
  version: string
}

const userscriptBanner = `// ==UserScript==
// @name         eHunter Enhanced
// @namespace    https://github.com/KniphH/eHunter
// @version      ${pkg.version}
// @description  Enhanced fork of eHunter: scroll/book reader for e-hentai/exhentai/nhentai/pixiv/wnacg with Anime4K super-resolution, output encoding and stats overlay.  eHunter 增强版：卷轴/书本阅读，附超分放大、输出编码与状态浮层.
// @supportURL   https://github.com/KniphH/eHunter/issues
// @author       Alex Chen; enhanced by KniphH
// @match        https://exhentai.org/*
// @match        https://e-hentai.org/*
// @match        https://nhentai.net/*
// @match        https://www.pixiv.net/*
// @match        https://pixiv.net/*
// @match        https://wnacg.com/*
// @match        https://*.wnacg.com/*
// @match        https://wnacg.ru/*
// @match        https://*.wnacg.ru/*
// @match        https://wnacg.net/*
// @match        https://*.wnacg.net/*
// @match        https://wnacg.org/*
// @match        https://*.wnacg.org/*
// @match        https://18comic.vip/*
// @match        https://18comic.ink/*
// @match        https://jmcomic-zzz.one/*
// @match        https://jmcomic-zzz.org/*
// @match        https://comic18j-susu.com/*
// @match        https://comic18j-nico.work/*
// @match        https://comic18j-neo.com/*
// @match        https://joyacg.cc/*
// @match        https://joyacg.top/*
// @connect      hath.network
// @connect      nhentai.net
// @connect      wnacg.com
// @connect      wnacg.ru
// @connect      wnacg.net
// @connect      wnacg.org
// @connect      joyacg.cc
// @connect      joyacg.top
// @connect      cdn-msp.18comic.vip
// @connect      cdn-msp2.18comic.vip
// @connect      cdn-msp3.18comic.vip
// @connect      18comic.vip
// @connect      i0.wp.com
// @connect      i1.wp.com
// @connect      i2.wp.com
// @connect      i3.wp.com
// @connect      qy0.ru
// @connect      www.pixiv.net
// @connect      pixiv.net
// @connect      i.pximg.net
// @connect      githubusercontent.com
// @connect      jp.animesales.xyz
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_registerMenuCommand
// @grant        GM_openInTab
// @license      MIT
// ==/UserScript==`

// Single-byte CSS token markers: C0 controls that cannot appear in minified CSS
// (and are not JS line terminators). The two-byte markers use DEL + a safe char.
const CSS_SINGLE_MARKERS: string[] = []
for (let code = 1; code <= 31; code++) {
  if (code !== 10 && code !== 13) CSS_SINGLE_MARKERS.push(String.fromCharCode(code))
}
const CSS_EXTRA_MARKERS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+,-./:;<=>?@[]^_`{|}~'
const CSS_MAX_TOKENS = CSS_SINGLE_MARKERS.length + CSS_EXTRA_MARKERS.length

function decodeJsStringLiteral(literal: string): string {
  let out = ''
  for (let i = 1; i < literal.length - 1; i++) {
    let ch = literal[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    ch = literal[++i]
    if (ch === 'n') out += '\n'
    else if (ch === 'r') out += '\r'
    else if (ch === 't') out += '\t'
    else if (ch === 'b') out += '\b'
    else if (ch === 'f') out += '\f'
    else if (ch === 'v') out += '\v'
    else if (ch === '0') out += '\0'
    else if (ch === 'x') {
      out += String.fromCharCode(parseInt(literal.slice(i + 1, i + 3), 16))
      i += 2
    } else if (ch === 'u') {
      if (literal[i + 1] === '{') {
        const end = literal.indexOf('}', i + 2)
        out += String.fromCodePoint(parseInt(literal.slice(i + 2, end), 16))
        i = end
      } else {
        out += String.fromCharCode(parseInt(literal.slice(i + 1, i + 5), 16))
        i += 4
      }
    } else if (ch === '\n') {
      // Line continuation.
    } else if (ch === '\r') {
      if (literal[i + 1] === '\n') i++
    } else {
      out += ch
    }
  }
  return out
}

function encodeJsStringLiteral(value: string): string {
  let out = "'"
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if (ch === '\\') out += '\\\\'
    else if (ch === "'") out += "\\'"
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (code === 0x2028 || code === 0x2029) out += '\\u' + code.toString(16)
    else out += ch
  }
  return out + "'"
}

function buildCssDecoder(tokenCount: number): string {
  if (tokenCount <= CSS_SINGLE_MARKERS.length) {
    return '((t,d,o="",i=0)=>{for(;i<t.length;i++){const c=t.charCodeAt(i);o+=c<32?d[c<10?c-1:c<13?c-2:c-3]:t[i]}return o})'
  }
  const alphabet = JSON.stringify(CSS_EXTRA_MARKERS)
  return `((t,d,q=${alphabet},o="",i=0)=>{for(;i<t.length;i++){const c=t.charCodeAt(i);o+=c<32?d[c<10?c-1:c<13?c-2:c-3]:c===127?d[29+q.indexOf(t[++i])]:t[i]}return o})`
}

function decodeCompressedCss(encoded: string, dict: string[]): string {
  let out = ''
  for (let i = 0; i < encoded.length; i++) {
    const code = encoded.charCodeAt(i)
    if (code < 32) {
      out += dict[code < 10 ? code - 1 : code < 13 ? code - 2 : code - 3]
    } else if (code === 127) {
      out += dict[29 + CSS_EXTRA_MARKERS.indexOf(encoded[++i])]
    } else {
      out += encoded[i]
    }
  }
  return out
}

// The injector puts the whole CSS bundle into one JS string literal. Replacing
// frequently repeated selectors/declarations with raw control bytes shrinks that
// literal substantially; the decoder below restores the exact original CSS at runtime.
function compressEmbeddedCss(code: string): string {
  const markerIndex = code.indexOf('__EHUNTER_CSS__')
  if (markerIndex < 0) {
    throw new Error('CSS injection marker not found in production bundle')
  }
  const match = /(['"])@charset/.exec(code.slice(markerIndex))
  if (!match) {
    throw new Error('CSS injection literal not found in production bundle')
  }
  const start = markerIndex + match.index
  const quote = code[start]
  let end = start + 1
  while (end < code.length) {
    if (code[end] === '\\') {
      end += 2
      continue
    }
    if (code[end] === quote) {
      end++
      break
    }
    end++
  }
  if (code[end - 1] !== quote) {
    throw new Error('Unterminated CSS injection literal in production bundle')
  }

  const css = decodeJsStringLiteral(code.slice(start, end))
  for (const ch of css) {
    const control = ch.charCodeAt(0)
    if (control < 32 || control === 127) {
      throw new Error(`Unexpected control character ${control} in CSS bundle`)
    }
  }

  const poolSet = new Set<string>()
  for (const m of css.matchAll(/\[data-v-[0-9a-f]+\]/g)) poolSet.add(m[0])
  for (const m of css.matchAll(/[a-z-]+:[^;{}]+;/g)) poolSet.add(m[0])
  for (const m of css.matchAll(/\.[a-zA-Z0-9_-]+(?:\[data-v-[0-9a-f]+\])?/g)) poolSet.add(m[0])
  const pool = [...poolSet]
  let compressed = css
  const dict: string[] = []
  for (let k = 0; k < CSS_MAX_TOKENS; k++) {
    let best: { token: string, gain: number } | null = null
    for (const token of pool) {
      if (token.length < 5) continue
      let count = 0
      let pos = 0
      while ((pos = compressed.indexOf(token, pos)) >= 0) {
        count++
        pos += 1
      }
      if (count < 2) continue
      const markerLength = k < CSS_SINGLE_MARKERS.length ? 1 : 2
      const gain = count * (token.length - markerLength) - (token.length + 3)
      if (gain < 10) continue
      if (!best || gain > best.gain) best = { token, gain }
    }
    if (!best) break
    const marker = k < CSS_SINGLE_MARKERS.length
      ? CSS_SINGLE_MARKERS[k]
      : String.fromCharCode(127) + CSS_EXTRA_MARKERS[k - CSS_SINGLE_MARKERS.length]
    compressed = compressed.split(best.token).join(marker)
    dict.push(best.token)
    pool.splice(pool.indexOf(best.token), 1)
  }

  if (decodeCompressedCss(compressed, dict) !== css) {
    throw new Error('CSS token compression failed round-trip verification')
  }

  const expression = `${buildCssDecoder(dict.length)}(${encodeJsStringLiteral(compressed)},${JSON.stringify(dict)})`
  return code.slice(0, start) + expression + code.slice(end)
}

const prependUserscriptBannerPlugin = (): Plugin => ({
  name: 'prepend-userscript-banner',
  apply: 'build',
  enforce: 'post',
  async writeBundle(outputOptions, bundle) {
    const output = bundle['ehunter.iife.js']

    if (!output) {
      return null
    }

    const outputDir = outputOptions.dir ?? 'dist'
    const outputPath = join(outputDir, 'ehunter.iife.js')
    const code = readFileSync(outputPath, 'utf-8')

    if (code.startsWith('// ==UserScript==')) {
      return null
    }

    // Vite's esbuild pass leaves measurable headroom; a second Terser pass
    // (with the same license comments preserved) shaves both raw and gzip bytes.
    const minified = await minifyWithTerser(code, {
      ecma: 2020,
      compress: { passes: 3 },
      mangle: true,
      format: { comments: 'some' },
    })
    if (!minified.code) {
      throw new Error('Terser produced no output for production bundle')
    }

    const optimizedCode = compressEmbeddedCss(minified.code)
    writeFileSync(outputPath, `${userscriptBanner}\n${optimizedCode}`, 'utf-8')

    return null
  }
})

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [vue(), cssInjectedByJsPlugin({
    /*
     * 不往 <head> 里插样式：插件跑在 Shadow DOM 里，样式必须在 shadow root
     * 内才生效，而且这样才能彻底隔绝宿主站点的影响。
     * 这里只把 CSS 字符串暂存到全局，由 main.ts 在建好 shadow 后写入。
     */
    injectCodeFunction: function (cssCode: string) {
      if (typeof window !== 'object') {
        return
      }
      const w = window as unknown as Record<string, unknown>
      w.__EHUNTER_CSS__ = String(w.__EHUNTER_CSS__ || '') + cssCode
    },
  }), svgLoader(), prependUserscriptBannerPlugin()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    // 全部 SFC 使用 <script setup>，根组件也在 setup 中返回渲染函数；
    // 关闭 Vue 的 Options API 生产分支以精简运行时（行为不变）。
    __VUE_OPTIONS_API__: JSON.stringify(false),
    __VUE_PROD_DEVTOOLS__: JSON.stringify(false),
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: JSON.stringify(false),
    __EHUNTER_VERSION__: JSON.stringify(pkg.version),
    // 本地时间 MM-DD HH:mm，用来一眼确认装的是哪次构建
    // 显式用东八区：构建机的 node 时区不一定和浏览器一致
    __BUILD_STAMP__: JSON.stringify(new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date()).replace('/', '-'))
  },
  appType: 'custom',
  server: {
    host: true,
    middlewareMode: true,
  },
  build: {
    target: 'es2020',
    modulePreload: false,
    lib: { // add 30kb size
      entry: './src/main.ts',
      name: 'ehunter',
      formats: ['iife'],
      fileName: 'ehunter'
    }
  }
})
