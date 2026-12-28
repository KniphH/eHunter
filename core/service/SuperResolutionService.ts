/**
 * 像素级超分（WebGL2 运行器）
 *
 * 把 Anime4K v4 的 `.glsl` hook 文件搬到 WebGL2 上跑。**插件不内嵌任何算法**：
 * 用户在设置里自己挑 shader 文件，文本存进油猴存储，可随时换。
 *
 * 支持的 shader 形态：`//!HOOK MAIN` + `//!COMPONENTS 4`
 *   Restore_CNN_* / Upscale_CNN_x2_* / Upscale_Denoise_CNN_x2_* / Restore_GAN_*
 * 不支持 `//!COMPONENTS 1/2/3` 的亮度分离类（Darken / Thin / Deblur / AIO），
 * 载入时直接报错，而不是给出一张错的图。
 *
 * 移植自 libplacebo 的 hook 语义，几个必须照做的细节：
 *  - 每个 bind 纹理要提供 NAME_tex / NAME_texOff / NAME_pos / NAME_size / NAME_pt，
 *    且必须是 `#define` 而非函数——GAN 里写 `HOOKED_texOff(0)`，把 int 传给 vec2
 *    形参或算 `int / vec2` 在 GLSL ES 3.00 都不合法。
 *  - `//!BIND HOOKED` 是"被 hook 那张图"的别名，等同 MAIN，不能当普通中间纹理加前缀。
 *  - 中间纹理重写标识符不能用 `\bNAME\b`：`_` 是正则 word 字符，
 *    `conv2d_tf\b` 匹配不到 `conv2d_tf_texOff`。
 *  - `UNPACK_FLIP_Y_WEBGL` 对 ImageBitmap 在 Chromium 上不生效，必须自己翻。
 */
import Logger from '../utils/logger'
import { reportRender } from './StatsService'
import { DEFAULT_RENDER_PRIORITY, takeNextJob, type RenderJob } from './renderQueue'
import { readScriptValue, writeScriptValue } from './scriptStorage'

export interface SuperResShaderFile {
    name: string
    text: string
    /**
     * 是否参与执行。缺省视为启用（兼容旧数据）。
     *
     * 用户需要按内容挑算法：高分辨率图只需要 Restore 锐化，
     * 一律跑 Upscale x2 反而会把画面拉糊。
     */
    enabled?: boolean
}

export interface SuperResResult {
    url: string
    width: number
    height: number
    sourceWidth: number
    sourceHeight: number
    params: number
    /**
     * 因输入像素过大降级跳过的 pass 数（放大 pass 及其依赖 pass）。
     * 正常渲染为 0。
     */
    skippedPasses: number
    costMs: number
    /** 输出图片的字节数（编码之后），状态浮层用它算体积变化 */
    bytes: number
    /**
     * 原图字节数。
     * 跨域图片走 `<img>` 时 Resource Timing 拿不到 size（没有 Timing-Allow-Origin），
     * 但这一份是**我们自己拉下来的 blob**，字节数是真的。
     */
    sourceBytes: number
}

interface ShaderPass {
    desc: string
    hook: string
    binds: string[]
    save: string
    width: string | null
    height: string | null
    components: number
    when: string | null
    body: string
}

interface CompiledProgram {
    program: WebGLProgram
    attribPosition: number
    uniforms: Map<string, WebGLUniformLocation | null>
}

interface TextureSlot {
    tex: WebGLTexture
    w: number
    h: number
    /** 这张纹理是管线中间产物（RGBA16F 空纹理），可以回收进池；源图纹理不行 */
    reusable: boolean
    /**
     * 是否为直接上传的原始源图（MAIN 入口）。
     * 只有它在采样时需要做 Y 翻转（上传时按“不翻转”处理）；
     * 后续 pass 存进 MAIN 的是 FBO 中间纹理，方向已是 GL 约定，不能再翻。
     */
    source: boolean
}

const STORAGE_KEY = 'ehunter_superres_shaders_v1'
/** 缓存多少页超分结果。书页模式翻几页就回退，8 页太小，翻回来全是重算 */
/** 缓存池默认大小；用户在设置里可以改 */
const DEFAULT_RESULT_CACHE_LIMIT = 24
let resultCacheLimit = DEFAULT_RESULT_CACHE_LIMIT

/**
 * 设置超分结果缓存池的大小。
 *
 * 之前写死 24：预加载可能只有 3 页，却压着 20 多页的超分结果，
 * 白占内存。现在由设置项 superResCacheLimit 控制。
 */
export function setSuperResCacheLimit(value: number): void {
    if (!Number.isFinite(value)) {
        return
    }
    resultCacheLimit = Math.max(1, Math.min(500, Math.floor(value)))
}

/** 失败后多久允许重试。网络抖动、临时超时不该让这一页永久失去超分 */
/**
 * 允许「完整链 + 放大 pass」自由执行的输入像素门槛。
 *
 * x2 之后纹理是 RGBA16F：每通道 16 bit，RGBA 共 64 bit = **每像素 8 字节**。
 *   1280×960  → x2 后 492 万像素 → 单片 39MB，3~4 片约 120~160MB（小图，实测流畅）
 *   1500×2200 → x2 后 1320 万像素 → 单片 106MB，3~4 片约 320~420MB（普通漫画页）
 *   2000×3000 → x2 后 2400 万像素 → 单片 192MB，3~4 片约 580~770MB（危险）
 *   4000×6000 → x2 后 9600 万像素 → 单片 768MB，3~4 片 2GB 以上（必然崩溃）
 *
 * 用户实测：分辨率一旦过高，不是「慢」，是整机卡死。
 * 因此输入超过这个门槛后不再跑放大 pass，但会降级执行 Restore/去噪/锐化等
 * 非放大 pass（输出尺寸不增加），而不是把整条链直接放弃。
 */
const MAX_SUPERRES_INPUT_PIXELS = 5_000_000

/**
 * 同尺寸降级处理的绝对安全上限（像素）。
 *
 * 降级后不再放大，但输入本身仍要上传 RGBA8 源纹理并做同尺寸 RGBA16F 渲染：
 * 每像素 8 字节，12,000,000 像素（如 3000×4000 的扫描页）单张 RGBA16F 约 96MB，
 * 源纹理 / 输出 canvas 各约 48MB；两个 worker 并发时峰值约 350~500MB，
 * 低于旧实现中 2000×3000 ×2（24MP，单片 192MB、3~4 片 580~770MB）
 * 已被实测判定为「危险」的水平。再往上（例如 16MP 对应单片 128MB）
 * 纹理池与编码临时缓冲会把风险推回旧阈值之上，因此把 12MP 作为硬上限：
 * 覆盖常见 3000×4000 扫描页，超过则仍按输入过大永久跳过。
 */
const MAX_SUPERRES_SAFE_INPUT_PIXELS = 12_000_000



/**
 * 失败后多久允许重试。
 *
 * 这个值同时用在两处：resolve 入口的冷却判断、scheduleRetry 的延时。
 * 必须两边一致，否则会出现「排了重试但入口一律挡回」或者
 * 「入口放行但没人排进来」两种哑火。
 *
 * **不能是 0。** 0 会让瞬时错误（编码失败、context lost）变成
 * 「失败 → 立刻重试 → 又失败」的不间断忙循环，把 CPU 烧满；
 * 250ms 的主观感受仍然是「立刻」，但给了驱动和解码器恢复的余地。
 */
const RETRY_DELAY_MS = 250

/**
 * 同时渲染几页。
 *
 * WebGL 计算本身是串行的，但「取图 → 解码 → GPU → 编码」这条链里取图/解码/编码
 * 都是异步的，两页并发能让它们互相填补空档，翻页时不用干等上一页算完。
 * 再往上加收益很小，显存和移动端 GPU 压力反而变大。
 */
const RENDER_CONCURRENCY = 2
/** 排队任务被窗口裁掉时的结束原因：不是失败，不能记进 failed */
const QUEUE_DROPPED = 'QUEUE_DROPPED'
const SHADER_SHARED_NAMES = new Set(['MAIN', 'HOOKED'])
/** 中间纹理池：单尺寸最多留 4 张、全局最多 8 张，防止换图时把显存攒住 */
const TEXTURE_POOL_PER_SIZE = 4
const TEXTURE_POOL_TOTAL = 8

// ---------------------------------------------------------------- shader 解析

function newPassBlock(): ShaderPass {
    return {
        desc: '',
        hook: '',
        binds: [],
        save: '',
        width: null,
        height: null,
        components: 4,
        when: null,
        body: '',
    }
}

/**
 * 把一个 v4 shader 文本切成若干 pass。
 *
 * 分块边界比看上去微妙：多数 pass 以 `//!DESC` 开头，但 Restore_GAN_UL_CC
 * 把 `//!HOOK / //!BIND / //!SAVE` 写在第一个 `//!DESC` **之前**，
 * 所以不能"见到 DESC 就新开一块"，要看当前块是否已经实际开始。
 */
export function splitShaderPasses(text: string): ShaderPass[] {
    const lines = text.split(/\r?\n/)
    const blocks: ShaderPass[] = []
    let cur: ShaderPass | null = null

    for (const line of lines) {
        const directive = line.match(/^\/\/!\s*(\w+)\s*([\s\S]*)$/)
        if (directive) {
            const key = directive[1].toUpperCase()
            const val = directive[2].trim()
            const startsNew =
                (key === 'DESC' && !!cur && (!!cur.desc || cur.body.trim().length > 0)) ||
                (key === 'HOOK' && !!cur && !!cur.hook)
            if (!cur || startsNew) {
                cur = newPassBlock()
                blocks.push(cur)
            }
            if (key === 'DESC') {
                cur.desc = val
            } else if (key === 'HOOK') {
                cur.hook = val
            } else if (key === 'BIND') {
                cur.binds.push(val)
            } else if (key === 'SAVE') {
                cur.save = val
            } else if (key === 'WIDTH') {
                cur.width = val
            } else if (key === 'HEIGHT') {
                cur.height = val
            } else if (key === 'COMPONENTS') {
                cur.components = parseInt(val, 10) || 4
            } else if (key === 'WHEN') {
                cur.when = val
            }
            continue
        }
        if (cur) {
            cur.body += line + '\n'
        }
    }

    return blocks.filter(block => block.body.trim().length > 0 && !!block.hook)
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 解析多个 shader 文件并按顺序串起来。
 *
 * 每个文件里的中间纹理加 `f0_` / `f1_` 前缀做命名空间，MAIN 共享，
 * 这样 Restore_CNN + Upscale_CNN_x2 这类叠加不会因为都用了 `conv2d_tf` 而打架。
 */
export function parseShaderFileTexts(fileTexts: string[]): ShaderPass[] {
    const passes: ShaderPass[] = []

    fileTexts.forEach((text, fileIndex) => {
        const blocks = splitShaderPasses(text)
        const names = new Set<string>()
        blocks.forEach((block) => {
            block.binds.forEach((name) => {
                if (name && !SHADER_SHARED_NAMES.has(name)) {
                    names.add(name)
                }
            })
            if (block.save && !SHADER_SHARED_NAMES.has(block.save)) {
                names.add(block.save)
            }
        })

        const prefix = `f${fileIndex}_`
        const mapName = (name: string) => (!name || SHADER_SHARED_NAMES.has(name)) ? name : prefix + name
        const sortedNames = Array.from(names).sort((a, b) => b.length - a.length)
        const namePattern = sortedNames.length
            ? new RegExp(`\\b(${sortedNames.map(escapeRegExp).join('|')})(?![A-Za-z0-9])`, 'g')
            : null
        const rewrite = (source: string | null) => {
            if (!source || !namePattern) {
                return source
            }
            return source.replace(namePattern, prefix + '$1')
        }
        const toTextureName = (name: string) => (name === 'HOOKED' ? 'MAIN' : name)

        blocks.forEach((block) => {
            passes.push({
                desc: block.desc,
                hook: block.hook,
                binds: block.binds.map(name => toTextureName(mapName(name))),
                save: toTextureName(mapName(block.save || 'MAIN')),
                width: rewrite(block.width),
                height: rewrite(block.height),
                components: block.components,
                when: block.when,
                body: rewrite(block.body) || '',
            })
        })
    })

    return passes
}

/** 尺寸指令是 RPN 后缀式：`conv2d_last_tf.w 2 *` */
type SizeExprToken =
    | { kind: 'number', value: number }
    | { kind: 'ref', name: string, axis: 'w' | 'h', text: string }
    | { kind: 'op', text: string }

interface CompiledSizeExpression {
    raw: string
    tokens: SizeExprToken[]
}

/**
 * 同一串尺寸表达式在每页每个 pass 都会求值一次，而 split + 逐 token 正则是纯静态开销。
 * 按表达式文本缓存编译结果，避免每页重复切词与正则匹配。
 * 表达式全部来自用户 shader 文件，数量有限，缓存不会无限增长。
 */
const sizeExpressionCache = new Map<string, CompiledSizeExpression>()

function compileSizeExpression(expression: string): CompiledSizeExpression {
    const cached = sizeExpressionCache.get(expression)
    if (cached) {
        return cached
    }
    const tokens: SizeExprToken[] = []
    for (const token of expression.trim().split(/\s+/)) {
        if (/^-?\d+(\.\d+)?$/.test(token)) {
            tokens.push({ kind: 'number', value: parseFloat(token) })
            continue
        }
        const sizeRef = token.match(/^([A-Za-z_]\w*)\.(w|h)$/)
        if (sizeRef) {
            tokens.push({ kind: 'ref', name: sizeRef[1], axis: sizeRef[2] as 'w' | 'h', text: token })
            continue
        }
        // 运算符延迟到求值期再校验，保持与旧实现相同的抛错时机与错误文案
        tokens.push({ kind: 'op', text: token })
    }
    const compiled: CompiledSizeExpression = { raw: expression, tokens }
    sizeExpressionCache.set(expression, compiled)
    return compiled
}

function evalCompiledSizeExpression(
    compiled: CompiledSizeExpression,
    sizes: Record<string, { w: number, h: number }>,
): number {
    const stack: number[] = []
    const binary = (fn: (a: number, b: number) => number) => {
        const b = stack.pop()
        const a = stack.pop()
        if (a === undefined || b === undefined) {
            throw new Error(`size expr operand underflow: ${compiled.raw}`)
        }
        stack.push(fn(a, b))
    }
    for (const token of compiled.tokens) {
        if (token.kind === 'number') {
            stack.push(token.value)
            continue
        }
        if (token.kind === 'ref') {
            const slot = sizes[token.name]
            if (!slot) {
                throw new Error(`size expr references unknown texture: ${token.text}`)
            }
            stack.push(token.axis === 'w' ? slot.w : slot.h)
            continue
        }
        switch (token.text) {
            case '*': binary((a, b) => a * b); break
            case '/': binary((a, b) => a / b); break
            case '+': binary((a, b) => a + b); break
            case '-': binary((a, b) => a - b); break
            case '>': binary((a, b) => a > b ? 1 : 0); break
            case '<': binary((a, b) => a < b ? 1 : 0); break
            case '>=': binary((a, b) => a >= b ? 1 : 0); break
            case '<=': binary((a, b) => a <= b ? 1 : 0); break
            case '==': binary((a, b) => a === b ? 1 : 0); break
            case '!=': binary((a, b) => a !== b ? 1 : 0); break
            default: throw new Error(`size expr unknown token: ${token.text}`)
        }
    }
    const value = stack.pop()
    if (value === undefined) {
        throw new Error(`size expr empty result: ${compiled.raw}`)
    }
    return Math.max(1, Math.round(value))
}

export function evalSizeExpression(
    expression: string | null,
    sizes: Record<string, { w: number, h: number }>,
    fallback: number,
): number {
    if (!expression) {
        return fallback
    }
    return evalCompiledSizeExpression(compileSizeExpression(expression), sizes)
}

function sizeExpressionRefs(expression: string | null): string[] {
    if (!expression) {
        return []
    }
    return compileSizeExpression(expression).tokens
        .filter((token): token is Extract<SizeExprToken, { kind: 'ref' }> => token.kind === 'ref')
        .map(token => token.name)
}

/** 按 pass 顺序模拟尺寸，返回完整链是否会超过单边 maxTextureSize */
function chainExceedsMaxTextureSize(
    passes: ShaderPass[],
    inputWidth: number,
    inputHeight: number,
    maxTextureSize: number,
): boolean {
    const sizes: Record<string, { w: number, h: number }> = {
        MAIN: { w: inputWidth, h: inputHeight },
    }
    let exceeds = false
    for (const pass of passes) {
        const outWidth = evalSizeExpression(pass.width, sizes, sizes.MAIN.w)
        const outHeight = evalSizeExpression(pass.height, sizes, sizes.MAIN.h)
        if (outWidth > maxTextureSize || outHeight > maxTextureSize) {
            exceeds = true
        }
        sizes[pass.save] = { w: outWidth, h: outHeight }
    }
    return exceeds
}

export interface SuperResPassPlan {
    /** 实际应执行的 pass 子序列（元素仍是原 pass 对象，program 缓存可继续命中） */
    passes: ShaderPass[]
    /** 是否触发了「输入过大」降级路径（输入像素超阈值，或实际 pass 输出超纹理上限） */
    degraded: boolean
    /** 跳过的 pass 总数（放大 pass + 因依赖缺失而跳过的 pass） */
    skipped: number
    skippedUpscale: number
    skippedDependent: number
}

/**
 * 根据输入尺寸规划 pass 链。
 *
 * 正常输入（≤5MP 且按实际表达式模拟不会超过 maxTextureSize）原样返回全部 pass。
 * 触发过大条件后，按顺序模拟尺寸：
 *  - 跳过输出宽/高或像素量大于当前输入（含放大倍率表达式）的 pass；
 *  - 后续 pass 若 bind 的纹理、或尺寸表达式引用的纹理只来自被跳过的 pass，也一并跳过；
 *  - 保留 Restore / 锐化 / 去噪 / 缩小等非放大 pass 继续执行。
 * 调用方若拿到空的 passes，则说明链里只剩放大 pass，按输入过大永久失败处理。
 */
export function planSuperResPasses(
    passes: ShaderPass[],
    inputWidth: number,
    inputHeight: number,
    maxTextureSize: number,
): SuperResPassPlan {
    const inputPixels = inputWidth * inputHeight
    let oversized = inputPixels > MAX_SUPERRES_INPUT_PIXELS
    if (!oversized) {
        oversized = chainExceedsMaxTextureSize(passes, inputWidth, inputHeight, maxTextureSize)
    }
    if (!oversized) {
        return {
            passes,
            degraded: false,
            skipped: 0,
            skippedUpscale: 0,
            skippedDependent: 0,
        }
    }

    const sizes: Record<string, { w: number, h: number }> = {
        MAIN: { w: inputWidth, h: inputHeight },
    }
    const available = new Set<string>(['MAIN'])
    const skippedSaves = new Set<string>()
    const kept: ShaderPass[] = []
    let skippedUpscale = 0
    let skippedDependent = 0

    const skipDependent = (pass: ShaderPass) => {
        skippedDependent++
        if (pass.save) {
            skippedSaves.add(pass.save)
        }
    }

    for (let i = 0; i < passes.length; i++) {
        const pass = passes[i]
        const missingBind = pass.binds.find(name => !available.has(name))
        if (missingBind) {
            if (skippedSaves.has(missingBind)) {
                skipDependent(pass)
                continue
            }
            // 不是被过滤掉的产物：保留原实现的报错语义
            throw new Error(`pass ${i + 1} binds unknown texture: ${missingBind}`)
        }
        const refs = [
            ...sizeExpressionRefs(pass.width),
            ...sizeExpressionRefs(pass.height),
        ]
        const missingRef = refs.find(name => !available.has(name))
        if (missingRef) {
            if (skippedSaves.has(missingRef)) {
                skipDependent(pass)
                continue
            }
            // 让 evalSizeExpression 抛出与 runPasses 一致的错误
            evalSizeExpression(pass.width, sizes, sizes.MAIN.w)
        }

        const outWidth = evalSizeExpression(pass.width, sizes, sizes.MAIN.w)
        const outHeight = evalSizeExpression(pass.height, sizes, sizes.MAIN.h)
        let boundWidth = inputWidth
        let boundHeight = inputHeight
        if (pass.binds.length > 0) {
            boundWidth = 0
            boundHeight = 0
            for (const name of pass.binds) {
                const slot = sizes[name]
                if (slot) {
                    boundWidth = Math.max(boundWidth, slot.w)
                    boundHeight = Math.max(boundHeight, slot.h)
                }
            }
        }
        const enlarging = outWidth > boundWidth || outHeight > boundHeight
            || outWidth * outHeight > boundWidth * boundHeight
            || outWidth > inputWidth || outHeight > inputHeight
            || outWidth * outHeight > inputPixels
        if (enlarging) {
            skippedUpscale++
            if (pass.save) {
                skippedSaves.add(pass.save)
            }
            continue
        }

        kept.push(pass)
        sizes[pass.save] = { w: outWidth, h: outHeight }
        available.add(pass.save)
        skippedSaves.delete(pass.save)
    }

    return {
        passes: kept,
        degraded: true,
        skipped: skippedUpscale + skippedDependent,
        skippedUpscale,
        skippedDependent,
    }
}

const VERTEX_SHADER_SOURCE = `#version 300 es
in vec2 a_pos;
void main(){ gl_Position = vec4(a_pos, 0.0, 1.0); }`

function buildBindHelpers(name: string): string {
    if (name !== 'MAIN') {
        return `
#define ${name}_tex(p) texture(u_${name}, p)
#define ${name}_texOff(off) texture(u_${name}, gl_FragCoord.xy / u_outSize + vec2(off) / u_${name}_size)
`
    }
    /*
     * MAIN 采样需要区分两种纹理：
     *  - 原始源图：上传时按“不翻转”处理（ImageBitmap 走 UNPACK_FLIP_Y 不可靠），
     *    由 u_MAIN_flip=1 在采样时把 v 坐标镜像，等价于旧实现里先画一张翻转 canvas 再上传；
     *  - FBO 中间纹理：方向已是 GL 约定，u_MAIN_flip=0，采样坐标保持原样。
     * 镜像必须同时覆盖 tex 的显式坐标与 texOff 的基坐标/偏移方向，卷积邻域才不会错位。
     */
    return `
#define ${name}_tex(p) texture(u_${name}, vec2((p).x, mix((p).y, 1.0 - (p).y, u_${name}_flip)))
#define ${name}_texOff(off) texture(u_${name}, vec2(gl_FragCoord.x / u_outSize.x + (vec2(off) / u_${name}_size).x, mix(gl_FragCoord.y / u_outSize.y + (vec2(off) / u_${name}_size).y, 1.0 - (gl_FragCoord.y / u_outSize.y + (vec2(off) / u_${name}_size).y), u_${name}_flip)))
`
}

function buildPassFragmentShader(pass: ShaderPass): string {
    const bindDeclarations = pass.binds
        .map(name => `uniform sampler2D u_${name};\nuniform vec2 u_${name}_size;`)
        .join('\n')
    const bindHelpers = pass.binds.map(buildBindHelpers).join('\n')
    const bindMacros = pass.binds.map(name => `#define ${name}_pos (gl_FragCoord.xy / u_outSize)
#define ${name}_size u_${name}_size
#define ${name}_pt (1.0 / u_${name}_size)`).join('\n')
    const hookedAliases = pass.binds.includes('MAIN') ? `
#define HOOKED_pos MAIN_pos
#define HOOKED_size MAIN_size
#define HOOKED_pt MAIN_pt
#define HOOKED_tex(p) MAIN_tex(p)
#define HOOKED_texOff(off) MAIN_texOff(off)
` : ''
    const mainFlipUniform = pass.binds.includes('MAIN') ? 'uniform float u_MAIN_flip;\n' : ''

    return `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform vec2 u_outSize;
${mainFlipUniform}
${bindDeclarations}
out vec4 fragColor;
${bindHelpers}
${bindMacros}
${hookedAliases}
${pass.body}
void main(){ fragColor = hook(); }`
}

function buildPresentFragmentShader(): string {
    return `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_tex;
uniform vec2 u_size;
out vec4 fragColor;
void main(){
  fragColor = texture(u_tex, gl_FragCoord.xy / u_size);
}`
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
    const shader = gl.createShader(type)
    if (!shader) {
        throw new Error('createShader failed')
    }
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const info = gl.getShaderInfoLog(shader) || ''
        gl.deleteShader(shader)
        throw new Error(`shader compile failed: ${info.split('\n').slice(0, 4).join(' | ')}`)
    }
    return shader
}

function linkProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram {
    const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertexSource)
    const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
    const program = gl.createProgram()
    if (!program) {
        throw new Error('createProgram failed')
    }
    gl.attachShader(program, vertexShader)
    gl.attachShader(program, fragmentShader)
    gl.linkProgram(program)
    gl.deleteShader(vertexShader)
    gl.deleteShader(fragmentShader)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const info = gl.getProgramInfoLog(program) || ''
        gl.deleteProgram(program)
        throw new Error(`program link failed: ${info}`)
    }
    return program
}

/**
 * 每个 pass 的 program 查找键只取决于 binds 与 body（见 buildPassFragmentShader）。
 * 原来每页每个 pass 都用 `binds.join(',') + body` 现拼一次大字符串（body 可达几十 KB），
 * 再拿它查 Map；pass 对象在整个 slot 生命周期内不变，键只拼一次并缓存在对象上。
 * 键的字符串内容与旧实现逐字一致，programCache 的命中/失效语义不变。
 */
const passProgramKeyCache = new WeakMap<ShaderPass, string>()
function getPassProgramKey(pass: ShaderPass): string {
    let key = passProgramKeyCache.get(pass)
    if (key === undefined) {
        key = `${pass.binds.join(',')}|${pass.body}`
        passProgramKeyCache.set(pass, key)
    }
    return key
}

/**
 * 一次渲染会话：一个 GL context + 一组 FBO。
 * 所有 pass 都是全屏三角形，中间纹理统一 RGBA16F（需要 EXT_color_buffer_float），
 * 每个 pass 写进新的 FBO，绝不读写同一张纹理。
 */
class SuperResRenderer {
    private gl: WebGL2RenderingContext
    private maxTextureSize: number
    private textureCache = new Map<string, TextureSlot>()
    private framebufferCache = new Map<WebGLTexture, WebGLFramebuffer>()
    private programCache = new Map<string, CompiledProgram>()
    private presentProgram: CompiledProgram | null = null
    private quadBuffer: WebGLBuffer
    /**
     * 是否需要做一次输出探测（readPixels）。
     * 只在 renderer 首帧做：那是唯一能确认「这条管线真的画得出东西」的时机。
     * 后续翻页跳过——那个回读是同步屏障，实测单次 200ms 级。
     */
    private needsOutputProbe = true
    private sizes: Record<string, { w: number, h: number }> = {}
    /** 按 `宽x高` 分桶的空纹理，跨页复用；空纹理重新分配是本页最没意义的一笔开销 */
    private texturePool = new Map<string, WebGLTexture[]>()
    private poolCount = 0

    constructor(gl: WebGL2RenderingContext) {
        this.gl = gl
        this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
        const quad = gl.createBuffer()
        if (!quad) {
            throw new Error('createBuffer failed')
        }
        this.quadBuffer = quad
        gl.bindBuffer(gl.ARRAY_BUFFER, quad)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    }

    get maxSize(): number {
        return this.maxTextureSize
    }

    private createTexture(width: number, height: number, bitmap: TexImageSource | null): WebGLTexture {
        const gl = this.gl
        const texture = gl.createTexture()
        if (!texture) {
            throw new Error('createTexture failed')
        }
        gl.bindTexture(gl.TEXTURE_2D, texture)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        if (bitmap) {
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            try {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap)
            } catch (error) {
                /*
                 * createImageBitmap(跨域 <img>) 不抛错，而是返回一个「被污染的位图」，
                 * 直到上传纹理这一刻才炸出来。这说明本地副本没换上，重试无意义。
                 */
                throw new Error(`superres_tainted: ${(error as Error)?.message || error}`)
            }
        } else {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null)
        }
        /*
         * 显存不足或尺寸超限时 texImage2D 不会抛异常，只把错误码塞进 GL 状态。
         * 不查就继续跑，后面所有 pass 都在一张不完整的纹理上算，
         * 结果依然是「只画出一部分」，而且耗时极长。
         */
        const glError = gl.getError()
        if (glError !== gl.NO_ERROR) {
            throw new Error(`texture_alloc_failed_${width}x${height}_code_${glError}`)
        }
        return texture
    }

    /**
     * 取一张 w×h 的 RGBA16F 渲染目标。
     *
     * 尺寸相同就直接复用上一页留下的那张：`createTexture + texImage2D(RGBA16F)` 每次都要
     * 让驱动新分配一块显存，一条 16 pass 的链一页就是 16 次分配 + 16 次释放，
     * 而每个 pass 都是全屏覆盖写，旧内容本来就没用。
     */
    private acquireRenderTexture(width: number, height: number): WebGLTexture {
        const key = `${width}x${height}`
        const bucket = this.texturePool.get(key)
        if (bucket && bucket.length > 0) {
            this.poolCount--
            const reused = bucket.pop() as WebGLTexture
            if (bucket.length === 0) {
                this.texturePool.delete(key)
            }
            return reused
        }
        return this.createTexture(width, height, null)
    }

    /** 把不再被任何名字引用的中间纹理放回池；池满就直接删掉 */
    private recycleTexture(slot: TextureSlot): void {
        const bucket = this.texturePool.get(`${slot.w}x${slot.h}`)
        const full = this.poolCount >= TEXTURE_POOL_TOTAL
            || (bucket !== undefined && bucket.length >= TEXTURE_POOL_PER_SIZE)
        if (full) {
            this.deleteTexture(slot.tex)
            return
        }
        if (bucket) {
            bucket.push(slot.tex)
        } else {
            this.texturePool.set(`${slot.w}x${slot.h}`, [slot.tex])
        }
        this.poolCount++
    }

    private deleteTexture(texture: WebGLTexture): void {
        this.gl.deleteTexture(texture)
        const framebuffer = this.framebufferCache.get(texture)
        if (framebuffer) {
            this.gl.deleteFramebuffer(framebuffer)
            this.framebufferCache.delete(texture)
        }
    }

    /** 丢掉一个名字指向的纹理：可回收的放回池，源图直接删 */
    private releaseSlot(slot: TextureSlot): void {
        if (slot.reusable) {
            this.recycleTexture(slot)
        } else {
            this.deleteTexture(slot.tex)
        }
    }

    private getFramebuffer(texture: WebGLTexture): WebGLFramebuffer {
        const gl = this.gl
        const cached = this.framebufferCache.get(texture)
        if (cached) {
            return cached
        }
        const framebuffer = gl.createFramebuffer()
        if (!framebuffer) {
            throw new Error('createFramebuffer failed')
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            throw new Error(`framebuffer incomplete: 0x${status.toString(16)}`)
        }
        this.framebufferCache.set(texture, framebuffer)
        return framebuffer
    }

    /**
     * location 在 program link 之后就固定了，跟 program 一起缓存。
     * 原来每页每个 pass 都重查一次 a_pos / u_outSize / u_NAME / u_NAME_size，
     * 一条 16 pass 的链每页要查几十次——全是同步的 GL 调用。
     */
    private compileProgram(pass: ShaderPass): CompiledProgram {
        const program = linkProgram(this.gl, VERTEX_SHADER_SOURCE, buildPassFragmentShader(pass))
        return {
            program,
            attribPosition: this.gl.getAttribLocation(program, 'a_pos'),
            uniforms: new Map([['u_outSize', this.gl.getUniformLocation(program, 'u_outSize')]]),
        }
    }

    private getProgram(pass: ShaderPass): CompiledProgram {
        const key = getPassProgramKey(pass)
        const cached = this.programCache.get(key)
        if (cached) {
            return cached
        }
        const compiled = this.compileProgram(pass)
        this.programCache.set(key, compiled)
        return compiled
    }

    private getUniform(compiled: CompiledProgram, name: string): WebGLUniformLocation | null {
        let loc = compiled.uniforms.get(name)
        if (loc === undefined) {
            loc = this.gl.getUniformLocation(compiled.program, name)
            compiled.uniforms.set(name, loc)
        }
        return loc
    }

    /**
     * 上传源图。
     * 直接按“不翻转”上传 ImageBitmap：实测 Chromium 对 ImageBitmap 会忽略
     * UNPACK_FLIP_Y_WEBGL，旧实现于是先在 2D canvas 里上下翻一次再上传，每页都要
     * 多做一次全尺寸 drawImage 拷贝并额外占用一块全尺寸 canvas 内存。
     * 翻转改到 shader 采样时按 u_MAIN_flip 完成（见 buildBindHelpers），
     * 上传的纹理内容与旧实现的翻转 canvas 等价，输出方向保持一致。
     */
    setSource(bitmap: ImageBitmap): void {
        const width = bitmap.width
        const height = bitmap.height
        if (width > this.maxTextureSize || height > this.maxTextureSize) {
            throw new Error(`image ${width}x${height} exceeds max texture size ${this.maxTextureSize}`)
        }
        const texture = this.createTexture(width, height, bitmap)
        this.textureCache.set('MAIN', { tex: texture, w: width, h: height, reusable: false, source: true })
        this.sizes = { MAIN: { w: width, h: height } }
    }

    runPasses(passes: ShaderPass[]): void {
        const gl = this.gl
        for (let i = 0; i < passes.length; i++) {
            const pass = passes[i]
            const outWidth = evalSizeExpression(pass.width, this.sizes, this.sizes.MAIN.w)
            const outHeight = evalSizeExpression(pass.height, this.sizes, this.sizes.MAIN.h)
            if (outWidth > this.maxTextureSize || outHeight > this.maxTextureSize) {
                throw new Error(`pass ${i + 1} output ${outWidth}x${outHeight} exceeds max texture size`)
            }
            for (const name of pass.binds) {
                if (!this.textureCache.get(name)) {
                    throw new Error(`pass ${i + 1} binds unknown texture: ${name}`)
                }
            }

            const outTexture = this.acquireRenderTexture(outWidth, outHeight)
            /*
             * 从这里往后只要抛错，这张纹理就既不在 textureCache、也不在池里，
             * resetTextures 扫不到它 —— 每失败一次漏一张 RGBA16F（大图单片上百 MB）。
             * 用户放入一个编译不过的 .glsl 时就是每页漏一张。
             */
            let framebuffer: WebGLFramebuffer
            let compiled: CompiledProgram
            try {
                framebuffer = this.getFramebuffer(outTexture)
                compiled = this.getProgram(pass)
            } catch (error) {
                this.recycleTexture({ tex: outTexture, w: outWidth, h: outHeight, reusable: true, source: false })
                throw error
            }
            const program = compiled.program

            gl.useProgram(program)
            gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
            gl.viewport(0, 0, outWidth, outHeight)

            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer)
            gl.enableVertexAttribArray(compiled.attribPosition)
            gl.vertexAttribPointer(compiled.attribPosition, 2, gl.FLOAT, false, 0, 0)

            gl.uniform2f(this.getUniform(compiled, 'u_outSize'), outWidth, outHeight)
            pass.binds.forEach((name, unit) => {
                const slot = this.textureCache.get(name) as TextureSlot
                gl.activeTexture(gl.TEXTURE0 + unit)
                gl.bindTexture(gl.TEXTURE_2D, slot.tex)
                gl.uniform1i(this.getUniform(compiled, `u_${name}`), unit)
                gl.uniform2f(this.getUniform(compiled, `u_${name}_size`), slot.w, slot.h)
                if (name === 'MAIN') {
                    // 只有原始源图需要在采样时翻转；FBO 中间纹理保持 GL 约定方向
                    gl.uniform1f(this.getUniform(compiled, 'u_MAIN_flip'), slot.source ? 1 : 0)
                }
            })

            gl.drawArrays(gl.TRIANGLES, 0, 3)

            // 同名纹理被覆盖后旧的那张没有任何名字再指向它，立刻放回池：
            // 一条链实际同时占用的纹理数从「pass 数」降到 2~3 张，显存也一起省了。
            // 回收只发生在这一趟绘制之后，驱动按命令流顺序保证前一趟的读取已经排完。
            const previous = this.textureCache.get(pass.save)
            this.textureCache.set(pass.save, {
                tex: outTexture,
                w: outWidth,
                h: outHeight,
                reusable: true,
                source: false,
            })
            this.sizes[pass.save] = { w: outWidth, h: outHeight }
            if (previous) {
                this.releaseSlot(previous)
            }
        }
    }

    presentTo(target: HTMLCanvasElement): { width: number, height: number } {
        const gl = this.gl
        const final = this.textureCache.get('MAIN')
        if (!final) {
            throw new Error('no MAIN output')
        }
        // 尺寸没变就别赋值：给 width/height 赋同样的值也会重置整个绘图缓冲
        if (target.width !== final.w || target.height !== final.h) {
            target.width = final.w
            target.height = final.h
            /*
             * 赋值后必须核对。
             * 画布超出浏览器上限（单边或总面积）时，width/height 会被**静默夹小**，
             * 后续 drawArrays 只填一部分——用户看到的就是「超分图被裁掉一块」，
             * 而且没有任何报错，只有一张残缺的图被当成功结果缓存下来。
             */
            if (target.width !== final.w || target.height !== final.h) {
                throw new Error(`canvas_too_small_${final.w}x${final.h}_got_${target.width}x${target.height}`)
            }
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, final.w, final.h)
        if (!this.presentProgram) {
            const program = linkProgram(gl, VERTEX_SHADER_SOURCE, buildPresentFragmentShader())
            this.presentProgram = {
                program,
                attribPosition: gl.getAttribLocation(program, 'a_pos'),
                uniforms: new Map([
                    ['u_tex', gl.getUniformLocation(program, 'u_tex')],
                    ['u_size', gl.getUniformLocation(program, 'u_size')],
                ]),
            }
        }
        const compiled = this.presentProgram
        gl.useProgram(compiled.program)
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer)
        gl.enableVertexAttribArray(compiled.attribPosition)
        gl.vertexAttribPointer(compiled.attribPosition, 2, gl.FLOAT, false, 0, 0)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, final.tex)
        gl.uniform1i(this.getUniform(compiled, 'u_tex'), 0)
        gl.uniform2f(this.getUniform(compiled, 'u_size'), final.w, final.h)
        gl.drawArrays(gl.TRIANGLES, 0, 3)

        // 中心取 2×2 回读一次：GPU 上下文丢失 / 绘制被丢弃时 readPixels 全是 0，
        // 这时 toBlob 会产出一张全透明 PNG，挂到 <img> 上就是"空白/花图"。
        // 只要有一个字节非 0 就说明画上了（判据放宽到「全 0 才算没画」，避免误杀纯黑页）。
        //
        // 但这个回读是**同步屏障**：实测 2560×3440 图上单次 200ms 以上，占整页耗时一半，
        // 期间主线程完全卡住。它只是用来验证「这条 GL 管线画得出东西」，没必要每页都验。
        // 改成每个 renderer 实例只在首帧验一次；上下文丢失后会新建 renderer，自然重验。
        if (this.needsOutputProbe) {
            const probe = new Uint8Array(16)
            const probeX = Math.max(0, (final.w >> 1) - 1)
            const probeY = Math.max(0, (final.h >> 1) - 1)
            gl.readPixels(probeX, probeY, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, probe)
            if (!probe.some(value => value !== 0)) {
                throw new Error('empty_output')
            }
            this.needsOutputProbe = false
        }
        return { width: final.w, height: final.h }
    }

    /** 换页时解绑并清掉上一页的纹理名字，但保留已编译的 pass 程序（编译才是大头）与纹理池 */
    resetTextures(): void {
        for (const slot of this.textureCache.values()) {
            this.releaseSlot(slot)
        }
        this.textureCache.clear()
        this.sizes = {}
    }

    dispose(): void {
        const gl = this.gl
        for (const slot of this.textureCache.values()) {
            this.deleteTexture(slot.tex)
        }
        for (const texture of this.texturePool.values()) {
            for (const tex of texture) {
                this.deleteTexture(tex)
            }
        }
        for (const framebuffer of this.framebufferCache.values()) {
            gl.deleteFramebuffer(framebuffer)
        }
        for (const compiled of this.programCache.values()) {
            gl.deleteProgram(compiled.program)
        }
        if (this.presentProgram) {
            gl.deleteProgram(this.presentProgram.program)
        }
        gl.deleteBuffer(this.quadBuffer)
        this.textureCache.clear()
        this.texturePool.clear()
        this.poolCount = 0
        this.framebufferCache.clear()
        this.programCache.clear()
    }
}

// ---------------------------------------------------------------- 算法文件存储

interface StoredShaderConfig {
    version: number
    files: SuperResShaderFile[]
    updatedAt: string
}

function normalizeShaderFiles(raw: any): SuperResShaderFile[] {
    if (!raw || !Array.isArray(raw.files)) {
        return []
    }
    const files: SuperResShaderFile[] = []
    for (const item of raw.files) {
        if (!item || typeof item.text !== 'string' || !item.text.trim()) {
            continue
        }
        files.push({
            name: typeof item.name === 'string' && item.name ? item.name : `shader-${files.length + 1}.glsl`,
            text: item.text,
            /*
             * 必须带上 enabled。
             * 之前这里只拷 name 和 text，写入时存了 enabled、读回来却被丢掉，
             * 于是「取消勾选」永远变回「全部启用」——
             * 摘要不变、signature 不变、画面照旧放大，全都是这一个原因。
             */
            ...(item.enabled === false ? { enabled: false } : {}),
        })
    }
    return files
}

/**
 * 判断一条超分失败是否属于「重试也没用」的永久性错误。
 *
 * 着色器编译/链接失败是算法文件本身的问题，环境不支持是硬件问题——
 * 这两类立刻无限重试只会把 CPU 打满，画面不会变好。
 */
function isPermanentRenderError(message: string): boolean {
    /*
     * 名单必须覆盖「不重试一万次也还是同样结果」的全部情形。
     *
     * 漏掉的后果不是"多试几次"：scheduleRetry 不设次数上限、固定 250ms，
     * 一个每次必错的错误会变成每 250ms 跑一次
     * （readActiveShaderFiles + 整段 shader 正则解析 + 一次完整渲染），永不自停，
     * 只有 clearCache 能停。所以 unsupported_components / no_pass_parsed /
     * framebuffer / 纹理分配失败 这些确定性的错误也必须在这里。
     */
    return /shader compile failed|createShader failed|createProgram failed|program link failed|no_webgl2|no_color_buffer_float|no_shader_selected|no_pass_parsed|unsupported_components|image_too_large|exceeds max texture size|superres_input_too_large|canvas_too_small|texture_alloc_failed|texture_incomplete|framebuffer|empty_output|superres_fetch_timeout/i.test(message)
}

/** 只取启用的文件（执行链用） */
function readActiveShaderFiles(): SuperResShaderFile[] {
    return readShaderFiles().filter(file => file.enabled !== false)
}

function readShaderFiles(): SuperResShaderFile[] {
    return normalizeShaderFiles(readScriptValue(STORAGE_KEY))
}

function writeShaderFiles(files: SuperResShaderFile[]): void {
    const payload: StoredShaderConfig = {
        version: 1,
        files,
        updatedAt: new Date().toISOString(),
    }
    writeScriptValue(STORAGE_KEY, payload)
}

export type SuperResEncode = 'png' | 'webp' | 'jpeg'

/**
 * 着色器输出的编码。
 *
 * 本机实测（NVIDIA RTX 3050 Laptop / ANGLE D3D11，2560×3440 的真实彩图输出）：
 *   png          11.27MB  编码 355ms  解码 114ms
 *   webp@0.90     0.55MB  编码 677ms  解码  70ms
 *   jpeg@0.90     0.93MB  编码  75ms  解码  32ms
 *
 * 三条曲线对应三种诉求，没有一项是全面更优的：
 *  - png 出图最快、无损，但体积最大（8 页缓存就是 90MB 级别）；
 *  - webp 体积只有 png 的 1/20，解码反而更快，代价是每页多花约 0.3s 编码；
 *  - jpeg 编码最快、体积居中，但**有损**，细线和小字会有压缩痕迹。
 *
 * 不单独暴露质量滑杆：多一个旋钮就多一种"看着能调、其实调不出差别"的困扰，
 * 每档固定一个实测过的质量值更省事。
 */
const ENCODE_OPTIONS: Record<SuperResEncode, { type: string, quality?: number }> = {
    png: { type: 'image/png' },
    webp: { type: 'image/webp', quality: 0.9 },
    jpeg: { type: 'image/jpeg', quality: 0.9 },
}

let outputEncode: SuperResEncode = 'png'

export function getOutputEncode(): SuperResEncode {
    return outputEncode
}

/**
 * 换编码。已缓存的结果是旧格式的 blob，必须清掉——
 * 不清的话同 URL 的页会一直拿到旧格式，"超分体积"那行看着像没生效。
 *
 * 注意调用顺序：先把 `<img>` 上的 displaySrc 摘掉再调这里，
 * 内部会 revokeObjectURL，图片还指着那个地址的话会直接裂掉。
 */
export function setOutputEncode(value: string): void {
    const next: SuperResEncode = value === 'webp' || value === 'jpeg' ? value : 'png'
    if (next === outputEncode) {
        return
    }
    outputEncode = next
    // 编码只影响 canvas.toBlob 的参数，保留已编译的 shader program 与纹理池
    superResolutionService.clearCache(true)
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
    const option = ENCODE_OPTIONS[outputEncode]
    return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
            (blob) => {
                if (blob) {
                    resolve(blob)
                } else {
                    reject(new Error('toBlob_failed'))
                }
            },
            option.type,
            option.quality
        )
    })
}

// ---------------------------------------------------------------- 服务

interface CacheEntry {
    result: SuperResResult
}

interface RenderSlot {
    canvas: HTMLCanvasElement
    renderer: SuperResRenderer
    passes: ShaderPass[]
    signature: string
}

class SuperResolutionService {
    private resultCache = new Map<string, CacheEntry>()
    /**
     * 每个缓存项入队时的优先级（越小越靠近当前页）。
     * 淘汰时用它挑「离当前页最远」的，而不是 LRU。
     */
    private cachePriority = new Map<string, number>()
    private pending = new Map<string, Promise<string>>()
    /**
     * 失败页 + 失败时间。
     *
     * 原来是永久黑名单：网络抖一下失败一次，这页就再也不会超分了。
     * 实测里网络差的站点大量页就是这样被跳过的（66 页只有 21 页成功）。
     * 现在只在一段时间内跳过，过后允许重试。
     */
    private failed = new Map<string, number>()
    /**
     * 永久失败：重试一万次也是同样结果的页（输入过大、着色器编译失败等）。
     *
     * 和 failed 分开是必要的：failed 配合 RETRY_DELAY_MS 做「冷却后重试」，
     * 冷却窗口只有 250ms，本来就拦不住任何持续性错误，所以只靠 failed 的话
     * 每次 resolve 都会重新跑一遍——`superres_input_too_large_0x0` 这种
     * 已经确定超不了的页会被反复重试，白烧 CPU，日志和统计里也一直刷失败。
     */
    private permanentFailures = new Set<string>()
    /** 最近一次超分失败的可读原因，状态浮层直接显示，省得用户去翻控制台 */
    lastFailure = ''
    /** 待渲染任务，按 priority 出队（见 renderQueue.takeNextJob） */
    private queue: RenderJob[] = []
    /** url → 队列项，用于给已排队的页就地提权，避免重复入队 */
    private queuedByUrl = new Map<string, RenderJob>()
    private jobSeq = 0
    /**
     * 正在运行的 worker id 集合（id 即 slots 下标，取值 0..RENDER_CONCURRENCY-1）。
     *
     * 旧实现用单个 `draining` 布尔 + drain() 启动瞬间按当时 queue.length 定 worker 数：
     * 首个任务入队时队列长度恒为 1，于是只起 1 个 worker；后续增量入队时 draining 已为
     * true 直接 return，RENDER_CONCURRENCY=2 在常见的「当前页先入队、相邻页稍后入队」路径
     * 下永远不生效。改为动态监管：worker 退出时释放 id，队列非空且活跃 worker 不足时补员。
     */
    private activeWorkerIds = new Set<number>()
    /**
     * 每个渲染 worker 独占一个 WebGL slot。
     *
     * 之前是单例串行：当前页优先级再高，也得等前面那页算完才能开始，
     * 表现就是「翻到某页后干等很久」。拆成两个 worker 后，一页在编码时
     * 另一个已经在跑 GPU，翻页时的等待明显缩短。
     */
    private slots: Array<RenderSlot | null> = []
    private unsupportedLogged = false
    /** 缓存命中/未命中计数，只给状态浮层看 */
    private hitCount = 0
    private missCount = 0

    /** 本服务产出的 blob 地址，用来避免对超分结果二次超分 */
    private ownUrls = new Set<string>()
    /** 缓存淘汰/清空时通知 UI，让正显示着那张超分图的页先退回原图 */
    private evictListener: ((url: string) => void) | null = null
    /** 自动重试成功后通知 UI 把那页换成超分图 */
    private resultListener: ((sourceUrl: string, url: string) => void) | null = null
    /** 待重试的定时器：sourceUrl -> timer */
    private retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
    /** 每个地址连续失败了几次，用于退避与上限 */
    private retryAttempts = new Map<string, number>()
    /**
     * 每个地址最近一次拿到的本地副本地址，专门喂给重试与预取。
     *
     * render() 已经不联网了：没有 `<img>` 元素、也没有 localBlobSrc 时只会
     * 抛 `superres_local_only`。而重试和预取都发生在「原调用栈之外」，
     * 拿不到当初那两个参数——不记住的话它们 100% 打空，整条重试链路是死的。
     *
     * 只存字符串（blob: 地址），不存 `<img>` 元素：元素会被 Vue 卸载，
     * 长期持有引用等于把整棵 DOM 钉在内存里。
     */
    private localBlobByUrl = new Map<string, string>()
    /**
     * 配置代次。换算法 / 换编码 / 清缓存时 +1。
     *
     * 用于丢弃「旧配置下仍在飞」的渲染结果：clearCache 之后如果不管，
     * 旧 shader 算出来的图会被当成新结果 store 进新缓存，
     * 表现就是「换了算法，画面还是老样子」。
     */
    private generation = 0
    /**
     * 当前启用 shader 配置的进程内缓存（读取/规范化/签名/解析结果）。
     *
     * 原来每个渲染页的每个 worker 都要 readScriptValue（GM 存储同步读取）+
     * normalizeShaderFiles + getSignature，slot 重建时还要再 parse 一遍全部 shader。
     * 同页写入只走 setShaderFiles，那里会把本缓存置空；clearCache 不改变 shader，
     * 缓存继续有效。签名串仍由同一个 getSignature 生成，槽位缓存语义不变。
     */
    private shaderConfigCache: {
        signature: string
        files: SuperResShaderFile[]
        passes: ShaderPass[]
    } | null = null

    getShaderFiles(): SuperResShaderFile[] {
        return readShaderFiles()
    }

    setShaderFiles(files: SuperResShaderFile[]): void {
        writeShaderFiles(files)
        this.shaderConfigCache = null
        this.invalidateEverything()
    }

    /**
     * 取当前启用的 shader 配置（带缓存）。
     * 空配置也缓存：无 shader 时每个新 URL 都会进一次 ensureSlot，缓存可避免反复读存储；
     * 用户在设置里启用/更换算法必然经过 setShaderFiles，缓存会被清掉。
     */
    private readShaderConfig(): { signature: string, files: SuperResShaderFile[], passes: ShaderPass[] } {
        const cached = this.shaderConfigCache
        if (cached) {
            return cached
        }
        const files = readActiveShaderFiles()
        const signature = this.getSignature(files)
        const passes = files.length > 0 ? parseShaderFileTexts(files.map(file => file.text)) : []
        const config = { signature, files, passes }
        this.shaderConfigCache = config
        return config
    }

    hasShaders(): boolean {
        return readActiveShaderFiles().length > 0
    }

    /**
     * 算法文件指纹，用于让缓存随 shader 变更失效。
     *
     * 接受调用方已经读到的 files：ensureSlot 本来就要读一次 files 判断空，
     * 如果这里再读一次，等于每个渲染页都同步读两遍几十 KB 的 shader 配置。
     */
    getSignature(files?: SuperResShaderFile[]): string {
        const list = (files || readShaderFiles()).filter(file => file.enabled !== false)
        return list.map(file => `${file.name}:${file.text.length}:${file.enabled === false ? 0 : 1}`).join('|')
    }

    isSupported(): boolean {
        if (this.unsupportedLogged) {
            return false
        }
        return true
    }

    /**
     * 把一页原图升级成超分版本。
     * 成功返回可直接塞进 `<img src>` 的 blob URL，失败返回原始地址（调用方据此跳过替换）。
     *
     * `priority` 决定排队顺序，越小越先（见 renderQueue）。调用方用「离当前页的距离」传值：
     * 当前页 0、相邻页 10、再远 20…… 不传就排到队尾。
     */
    async resolve(
        sourceUrl: string,
        priority: number = DEFAULT_RENDER_PRIORITY,
        imageElement?: HTMLImageElement | null,
        localBlobUrl?: string | null,
    ): Promise<string> {
        if (!sourceUrl) {
            return sourceUrl
        }
        // 记住这一页的本地副本：重试 / 预取都在原调用栈之外，靠它才能重新读到像素
        if (localBlobUrl) {
            // 简单封顶：整本漫画也就几百页，超过就丢最早的，避免长会话无限长
            if (this.localBlobByUrl.size > 400 && !this.localBlobByUrl.has(sourceUrl)) {
                const oldest = this.localBlobByUrl.keys().next()
                if (!oldest.done) {
                    this.localBlobByUrl.delete(oldest.value)
                }
            }
            this.localBlobByUrl.set(sourceUrl, localBlobUrl)
        }
        /*
         * 环境不支持（没有 WebGL2 / 没有浮点色彩缓冲）时直接返回原图。
         * 这个判断之前只写在 isSupported() 里而没有任何调用点，
         * 配上「失败后 1 秒无限重试」就会变成每秒新建一个 canvas，非常危险。
         */
        if (!this.isSupported()) {
            return sourceUrl
        }
        // 只挡「自己产出的结果」，不能按 blob: 前缀一刀切——
        // 否则任何 blob 图片都会被当成"已经超分过"直接跳过。
        if (this.ownUrls.has(sourceUrl)) {
            return sourceUrl
        }
        const cached = this.resultCache.get(sourceUrl)
        if (cached) {
            // 命中就挪到队尾，配合容量上限做 LRU
            this.resultCache.delete(sourceUrl)
            this.resultCache.set(sourceUrl, cached)
            this.hitCount++
            return cached.result.url
        }
        // 永久失败的页直接返回原图，不再尝试
        if (this.permanentFailures.has(sourceUrl)) {
            return sourceUrl
        }
        const failedAt = this.failed.get(sourceUrl)
        if (failedAt !== undefined && Date.now() - failedAt < RETRY_DELAY_MS) {
            return sourceUrl
        }
        const inflight = this.pending.get(sourceUrl)
        if (inflight) {
            return inflight
        }
        // 只在**真的要开算**时记一次未命中。放在前面会把「同一个失败地址被反复调用」
        // 也算进去，命中率被拉成 0%，看着像缓存没用上
        this.missCount++
        const generationAtStart = this.generation
        const task = this.enqueue(sourceUrl, priority, (workerId) => this.render(sourceUrl, workerId, imageElement, localBlobUrl))
            .then((result) => {
                // 期间换过算法 / 换过编码 / 清过缓存：这张图是旧配置的产物，丢掉
                if (this.generation !== generationAtStart) {
                    if (result) {
                        URL.revokeObjectURL(result.url)
                    }
                    return sourceUrl
                }
                if (!result) {
                    this.failed.set(sourceUrl, Date.now())
                    this.lastFailure = 'render returned null'
                    this.scheduleRetry(sourceUrl, priority)
                    return sourceUrl
                }
                this.store(sourceUrl, result, priority)
                // 成功一次就把历史失败清掉，避免浮层一直挂着一个早已解决的错误
                this.lastFailure = ''
                this.retryAttempts.delete(sourceUrl)
                this.failed.delete(sourceUrl)
                this.clearRetry(sourceUrl)
                this.permanentFailures.delete(sourceUrl)
                Logger.logText('SUPERRES', `ok ${result.sourceWidth}x${result.sourceHeight} -> ${result.width}x${result.height}, ${Math.round(result.costMs)}ms, ${result.params} passes`
                    + (result.skippedPasses > 0 ? ` (skipped ${result.skippedPasses} oversized pass(es))` : ''))
                return result.url
            })
            .catch((error) => {
                if (error instanceof Error && error.message === QUEUE_DROPPED) {
                    // 被排队窗口裁掉：不是失败，翻回附近时会重新入队
                    return sourceUrl
                }
                if (error instanceof Error && error.message === 'superres_local_only') {
                    // 本地还没有可读的位图：不记失败、不重试，等这页真正加载完再说
                    return sourceUrl
                }
                // 旧配置下的失败不能记账：换算法后那条错误大概率已经不成立，
                // 记进永久名单会让新配置也永远跳过这页
                if (this.generation !== generationAtStart) {
                    return sourceUrl
                }
                const reason = String(error && (error as Error).message || error)
                this.lastFailure = reason
                Logger.logText('SUPERRES', `failed: ${sourceUrl} ${reason}`)
                /*
                 * 「本地副本还没就绪」单独处理：既不重试、也不记永久、**也不记 failed**。
                 *
                 * 首屏那几页的 ensureLocalBlobSrc 是异步的，loaded 触发超分时
                 * blob 往往还没到位，读到的是跨域 <img>，必然 local_unreadable。
                 * 如果按永久失败记账，等 1~3 秒后 blob 到了、<img> 重建、
                 * loaded 再次触发时会被永久名单挡回去——本场会话内这几页
                 * 永远不超分。正确做法是静默放过，等下一次 loaded 自然重来。
                 *
                 * 连 failed 也不能记：这条分支不排重试，写进去就没有代码会清它，
                 * 而 prefetch 用的是 failed.has（不看冷却时间），
                 * 于是这页整场会话都不会再被预取。
                 */
                if (/superres_local_unreadable|superres_tainted/i.test(reason)) {
                    return sourceUrl
                }
                this.failed.set(sourceUrl, Date.now())
                /*
                 * 着色器编译/链接失败、环境不支持这类问题是**配置或硬件**层面的，
                 * 立刻重试一亿次也还是同样的错。这类不排重试（用户换文件后会 clearCache 重新开始）。
                 * 其余失败（编码失败、context lost）都是瞬时的，隔 RETRY_DELAY_MS 重试。
                 */
                if (isPermanentRenderError(reason)) {
                    // 其余永久失败：记账，之后 resolve 直接跳过
                    this.permanentFailures.add(sourceUrl)
                } else {
                    this.scheduleRetry(sourceUrl, priority)
                }
                return sourceUrl
            })
            .finally(() => {
                this.pending.delete(sourceUrl)
            })
        this.pending.set(sourceUrl, task)
        return task
    }

    /**
     * 预取：结果只进缓存，不关心返回值。priority 同 resolve。
     *
     * `localBlobUrl` 必须由调用方给：render 不联网，没有本地位图就只会
     * 抛 `superres_local_only`。之前这里只传 URL，预取 100% 空转
     * （状态浮层上那个「未命中 118 (0%)」就是它）。
     */
    prefetch(sourceUrl: string, priority: number = DEFAULT_RENDER_PRIORITY, localBlobUrl?: string | null): void {
        if (!sourceUrl || this.resultCache.has(sourceUrl) || this.failed.has(sourceUrl)
            || this.permanentFailures.has(sourceUrl)) {
            return
        }
        void this.resolve(sourceUrl, priority, null, localBlobUrl ?? this.localBlobByUrl.get(sourceUrl) ?? null)
    }

    /**
     * 调整已排队任务的优先级（数值越小越先），用于焦点页变化后就地提权。
     * 只影响还没开始跑的任务。
     *
     * 正在渲染的那一页无法中断——WebGL 调用与编码是成段的，硬打断只会得到半张图，
     * 所以焦点切换后最坏情况是当前页多等一页；这仍然远好过排在十几个预取页后面。
     */
    prioritize(sourceUrl: string, priority: number): void {
        const job = sourceUrl ? this.queuedByUrl.get(sourceUrl) : undefined
        if (job) {
            job.priority = priority
        }
    }

    /**
     * 只保留满足条件的排队任务，其余直接出队。
     *
     * 用于「翻页后裁掉阅读方向之外的页」：那些页已经翻过去了，留在队里只会占位置。
     * 正在渲染的那一页不在队列里，裁不到它。
     */
    retainQueued(keep: (url: string) => boolean): void {
        let dropped = 0
        const kept: RenderJob[] = []
        for (const job of this.queue) {
            if (keep(job.url)) {
                kept.push(job)
                continue
            }
            this.queuedByUrl.delete(job.url)
            job.cancel()
            dropped++
        }
        if (dropped > 0) {
            this.queue = kept
            Logger.logText('SUPERRES', `dropped ${dropped} queued page(s) outside window`)
        }
    }

    isCached(sourceUrl: string): boolean {
        return this.resultCache.has(sourceUrl)
    }

    /**
     * @param keepSlot 只清结果缓存、保留已编译的 GL slot。
     *   换输出编码（png/webp/jpeg）只需要改 canvas.toBlob 的参数，
     *   跟 shader program / 纹理完全无关，没必要把整个渲染器拆了重建。
     */
    clearCache(keepSlot = false): void {
        // 先把代次推上去：此刻仍在飞的渲染回来时会被 .then/.catch 判定为过期而丢弃
        this.generation++
        const urls = [...this.resultCache.values()].map((entry) => entry.result.url)
        this.resultCache.clear()
        this.cachePriority.clear()
        this.ownUrls.clear()
        this.failed.clear()
        // 换算法文件 / 改编码参数后，之前判定的「永久失败」可能已经不成立，一并清掉
        this.permanentFailures.clear()
        for (const timer of this.retryTimers.values()) {
            clearTimeout(timer)
        }
        this.retryTimers.clear()
        this.retryAttempts.clear()
        for (const url of urls) {
            this.evictListener?.(url)
            URL.revokeObjectURL(url)
        }
        if (!keepSlot) {
            this.invalidateSlot()
        }
    }

    getCacheSize(): number {
        return this.resultCache.size
    }

    /** 这条地址是不是我们自己产出的超分图（用来区分「超分结果」和「兜底 blob」） */
    isOwnUrl(url: string): boolean {
        return this.ownUrls.has(url)
    }

    /**
     * 注册「某张超分结果被回收」的回调。
     *
     * 服务不知道 UI 里哪一页正显示着这张图；如果 revoke 之后才让 UI 自己发现，
     * `<img>` 会先撞一次已失效的 blob，表现为翻回远页时多出一轮加载失败与重试。
     * 调用方收到回调后应把对应页的 `displaySrc` 摘掉，立刻退回原图。
     */
    setEvictListener(listener: ((url: string) => void) | null): void {
        this.evictListener = listener
    }

    /**
     * 注册「自动重试成功」的回调。
     *
     * 超分失败后会在后台退避重试，这时页面早就显示着原图了。
     * 没有这个回调，即便重试成功也没人把结果换上去，用户看到的就是「跳过不重试」。
     */
    setResultListener(listener: ((sourceUrl: string, url: string) => void) | null): void {
        this.resultListener = listener
    }

    /**
     * 翻页后重算缓存项的优先级。
     *
     * 淘汰是按 priority 挑「最远」的，而 priority 是入队时算的——
     * 翻到第 8 页之后，旧的 priority 仍认为第 8 页最远，会把正在看的那页淘汰掉。
     * 所以每次页码变化都要重新推一遍。
     */
    updateCachePriorities(entries: Array<{ src: string, priority: number }>): void {
        for (const entry of entries) {
            if (!entry.src) {
                continue
            }
            if (this.resultCache.has(entry.src)) {
                this.cachePriority.set(entry.src, entry.priority)
            }
        }
    }

    /** 取消某个地址的待重试任务 */
    private clearRetry(sourceUrl: string): void {
        const timer = this.retryTimers.get(sourceUrl)
        if (timer !== undefined) {
            clearTimeout(timer)
            this.retryTimers.delete(sourceUrl)
        }
    }

    /**
     * 安排一次重试。
     *
     * 之前失败只是往 failed 里记个时间戳就结束了——而 resolve 只在图片加载完成时被调用一次，
     * 那页之后永远没人再来问，于是永远停在原图，看起来就是「失败后直接跳过」。
     *
     * 现在：失败就重试，不设次数上限、不刻意退避（只隔 RETRY_DELAY_MS 让出线程）。
     * 一页漫画在屏幕上只停留几秒，长延时都等于放弃。
     * 真要停下，由用户翻走 / 换作品（clearCache）来结束。
     *
     * 重试必须带上记住的 localBlobSrc：render 不联网，空手重试只会拿到
     * `superres_local_only` 然后被静默吞掉，整条重试链路等于没接上。
     */
    private scheduleRetry(sourceUrl: string, priority: number): void {
        // 环境不支持属于永久性失败，重试多少次都不会好，只会白建 canvas
        if (!this.isSupported()) {
            return
        }
        const attempt = (this.retryAttempts.get(sourceUrl) || 0) + 1
        this.retryAttempts.set(sourceUrl, attempt)
        this.clearRetry(sourceUrl)
        const timer = setTimeout(() => {
            this.retryTimers.delete(sourceUrl)
            // 清掉失败记录，否则 resolve 会在开头就被挡回来
            this.failed.delete(sourceUrl)
            void this.resolve(sourceUrl, priority, null, this.localBlobByUrl.get(sourceUrl) ?? null)
                .then((url) => {
                    if (url && url !== sourceUrl) {
                        this.retryAttempts.delete(sourceUrl)
                        this.resultListener?.(sourceUrl, url)
                    }
                })
        }, RETRY_DELAY_MS)
        this.retryTimers.set(sourceUrl, timer)
        Logger.logText('SUPERRES', `retry #${attempt}: ${sourceUrl}`)
    }

    /** 取某张原图的超分结果描述。缓存里没有就返回 null */
    describe(sourceUrl: string): SuperResResult | null {
        const cached = this.resultCache.get(sourceUrl)
        return cached ? cached.result : null
    }

    /** 状态浮层用的汇总。别在渲染热路径里调用 */
    /**
     * 当前实时的超分分布：哪些页已经算好在缓存里、哪些正在算。
     *
     * `pending` 里既有「排队中」也有「正在渲染」，排队的不该算"正在超"，
     * 所以用 queuedByUrl 把还没开工的减掉。给统计浮层画页序号图用。
     */
    getLiveState(): { cached: string[], rendering: string[] } {
        const queued = new Set(this.queuedByUrl.keys())
        const rendering: string[] = []
        for (const url of this.pending.keys()) {
            if (!queued.has(url)) {
                rendering.push(url)
            }
        }
        return {
            cached: Array.from(this.resultCache.keys()),
            rendering,
        }
    }

    getStats(): { cacheSize: number, hits: number, misses: number, queued: number } {
        return {
            cacheSize: this.resultCache.size,
            hits: this.hitCount,
            misses: this.missCount,
            queued: this.queue.length,
        }
    }

    /** 当前配置的 shader 链，按执行顺序。pass 数解析失败记 0 */
    describeShaders(): { files: Array<{ name: string, passes: number, enabled: boolean }>, total: number } {
        const files = readShaderFiles().map((file) => {
            let passes = 0
            try {
                passes = parseShaderFileTexts([file.text]).length
            } catch (e) {
                passes = 0
            }
            return { name: file.name, passes, enabled: file.enabled !== false }
        })
        return { files, total: files.reduce((sum, item) => sum + item.passes, 0) }
    }

    private invalidateEverything(): void {
        /*
         * 必须连 WebGL 槽位一起释放。
         * 之前只清 resultCache，已编译好的 shader program 还留在 slots 里，
         * 换算法后 ensureSlot 拿到的还是旧程序——表现就是「取消勾选 x2 后画面照样放大」。
         */
        this.clearCache()
        // 释放全部 WebGL 槽位（-1 = 全部）
        this.releaseSlotAt(-1)
    }

    private invalidateSlot(): void {
        this.releaseSlotAt(-1)
    }

    private store(sourceUrl: string, result: SuperResResult, priority: number): void {
        this.resultCache.set(sourceUrl, { result })
        this.cachePriority.set(sourceUrl, priority)
        this.ownUrls.add(result.url)
        /*
         * 淘汰「离当前页最远」的一项，而不是最早写入的（LRU）。
         *
         * 阅读是来回翻的，LRU 会优先踢掉刚看过的那几页——而那恰恰是最可能要回看的。
         * 更糟的是踢掉一页之后，它旁边的页在补算时又会触发下一轮淘汰，
         * 出现「为算第 9 页踢掉第 3 页，再为第 3 页踢掉第 2 页」这种左右互搏。
         * priority 里已经编码了「距当前页多远」，直接按它挑最远的即可。
         */
        while (this.resultCache.size > resultCacheLimit) {
            let worstKey: string | undefined
            let worstPriority = -Infinity
            for (const key of this.resultCache.keys()) {
                /*
                 * 绝不淘汰刚写进来这一项。
                 * 它同样参与「priority 最大」的比较，当缓存上限被设成 1~3 时，
                 * 算一页比缓存里任何一页都远的图，它会立刻把自己淘汰掉并 revoke，
                 * 而 resolve 仍把那个已经失效的 blob 地址返回给调用方——图片直接裂开。
                 */
                if (key === sourceUrl) {
                    continue
                }
                const value = this.cachePriority.get(key) ?? 0
                if (value > worstPriority) {
                    worstPriority = value
                    worstKey = key
                }
            }
            if (worstKey === undefined) {
                break
            }
            const evicted = this.resultCache.get(worstKey)
            this.resultCache.delete(worstKey)
            this.cachePriority.delete(worstKey)
            if (evicted) {
                this.evictListener?.(evicted.result.url)
                this.ownUrls.delete(evicted.result.url)
                URL.revokeObjectURL(evicted.result.url)
            }
        }
    }

    private enqueue<T>(url: string, priority: number, job: (workerId: number) => Promise<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const entry: RenderJob = {
                url,
                priority,
                seq: this.jobSeq++,
                run: async (workerId: number) => {
                    try {
                        resolve(await job(workerId))
                    } catch (error) {
                        reject(error)
                    }
                },
                cancel: () => reject(new Error(QUEUE_DROPPED)),
            }
            this.queue.push(entry)
            this.queuedByUrl.set(url, entry)
            this.drain()
        })
    }

    /**
     * 动态补员：只要队列非空且活跃 worker 数少于 RENDER_CONCURRENCY，就分配一个最小空闲
     * id 启动新的 worker。worker 退出时在 finally 中释放 id 并在队列仍非空时再次补员，
     * 因此增量入队（当前页先入队、相邻页稍后入队）也能真正跑满并发。
     *
     * 每个 worker 独立取「当前优先级最高的」任务，所以并发不会打乱优先级：
     * 远处的页永远排在当前页后面，只是不再需要等当前页算完才轮到下一个。
     */
    private drain(): void {
        while (this.queue.length > 0 && this.activeWorkerIds.size < RENDER_CONCURRENCY) {
            let workerId = 0
            while (this.activeWorkerIds.has(workerId)) {
                workerId++
            }
            this.activeWorkerIds.add(workerId)
            void this.workerLoop(workerId).finally(() => {
                this.activeWorkerIds.delete(workerId)
                // worker 退出后可能又有新任务进来（比如正好在退出瞬间入队），补员继续消费
                if (this.queue.length > 0) {
                    this.drain()
                }
            })
        }
    }

    private async workerLoop(workerId: number): Promise<void> {
        for (;;) {
            const job = takeNextJob(this.queue)
            if (!job) {
                return
            }
            this.queuedByUrl.delete(job.url)
            await job.run(workerId)
        }
    }

    private ensureSlot(workerId = 0): RenderSlot {
        const config = this.readShaderConfig()
        if (config.files.length === 0) {
            throw new Error('no_shader_selected')
        }
        const signature = config.signature
        const existing = this.slots[workerId]
        if (existing && existing.signature === signature) {
            return existing
        }
        this.releaseSlotAt(workerId)

        const passes = config.passes
        if (passes.length === 0) {
            throw new Error('no_pass_parsed')
        }
        const unsupportedComponents = passes.filter(pass => pass.components !== 4)
        if (unsupportedComponents.length > 0) {
            const comps = Array.from(new Set(unsupportedComponents.map(pass => pass.components))).join('/')
            throw new Error(`unsupported_components_${comps}`)
        }

        const canvas = document.createElement('canvas')
        const gl = canvas.getContext('webgl2', {
            preserveDrawingBuffer: true,
            antialias: false,
        }) as WebGL2RenderingContext | null
        if (!gl) {
            this.unsupportedLogged = true
            throw new Error('no_webgl2')
        }
        const floatExt = gl.getExtension('EXT_color_buffer_float')
            || gl.getExtension('EXT_color_buffer_half_float')
        if (!floatExt) {
            this.unsupportedLogged = true
            throw new Error('no_color_buffer_float')
        }

        // GPU 上下文丢了以后所有绘制都变成空操作，继续用这个 slot 只会产出空图
        canvas.addEventListener('webglcontextlost', (event) => {
            event.preventDefault()
            const lost = this.slots[workerId]
            Logger.logText('SUPERRES', `webgl context lost (worker ${workerId}), slot dropped, will rebuild on next render`)
            /*
             * 必须真正 dispose，不能只把引用置 null：
             * renderer 手里的纹理、FBO、program 以及 GL 上下文都还活着，
             * 而 releaseSlotAt 只会遍历 slots，已经置 null 的那个再也扫不到，
             * 等于每丢一次上下文就永久泄漏一整套 GL 资源。
             *
             * 还要比对 canvas 身份：这个监听绑定在本次创建的 canvas 上，
             * 新 slot 建好之后旧监听仍可能迟到触发，
             * 那时无条件 `slots[workerId] = null` 会把**新的** slot 摘掉，
             * 新 renderer 从此无人引用、永不释放。
             */
            if (lost && lost.canvas === canvas) {
                lost.renderer.dispose()
                this.slots[workerId] = null
            }
        })

        const renderer = new SuperResRenderer(gl)
        const slot: RenderSlot = { canvas, renderer, passes, signature }
        this.slots[workerId] = slot
        return slot
    }

    /** 释放指定 worker 的 slot；传 -1 表示全部 */
    private releaseSlotAt(workerId: number): void {
        const targets = workerId < 0
            ? this.slots.map((_, index) => index)
            : [workerId]
        for (const index of targets) {
            const slot = this.slots[index]
            if (slot) {
                slot.renderer.dispose()
                this.slots[index] = null
            }
        }
        if (workerId < 0) {
            this.slots = []
        }
    }

    private async render(
        sourceUrl: string,
        workerId = 0,
        imageElement?: HTMLImageElement | null,
        localBlobUrl?: string | null,
    ): Promise<SuperResResult | null> {
        const slot = this.ensureSlot(workerId)
        const startedAt = performance.now()
        /*
         * 优先复用页面上那张已经加载好的 <img>。
         *
         * 超分原来一律走 GM_xmlhttpRequest 重新拉一次原图——那是不吃浏览器缓存的，
         * 于是同一张图「显示下载一次、超分再下载一次」，大图上光这一项就是两三秒。
         * 页面上的 <img> 此刻已经解码在内存里，createImageBitmap 可以直接拿它的位图。
         *
         * 限制：跨域且没给 CORS 头的图会污染 canvas，这时 createImageBitmap 会 reject。
         * 那就直接跳过这页（不联网），见下面的 superres_local_only。
         */
        let bitmap: ImageBitmap | null = null
        let blob: Blob | null = null
        /*
         * 取图与解码分开计时。
         *
         * 原来只在解码【之后】打了一个点，`afterFetch` 和 `afterDecode` 是相邻两行，
         * decodeMs 恒等于 0；而状态浮层的「合计」= decodeMs + gpuMs + encodeMs，
         * 于是解码那段被整体算进 gpuMs，看起来像「解码 0ms、GPU 特别慢」。
         * 两条取位图的路径（本地 blob / 页面 <img>）各自的耗时都记在这里，
         * 四段时间才能真的相加等于 totalMs。
         */
        let fetchMs = 0
        let decodeMs = 0
        /*
         * 最可靠的一条路：直接读本地 blob 副本。
         *
         * 页面上的 <img> 可能因为各种时序原因还挂着跨域原地址（实测
         * 「本地副本 9/31 有值、但图片域仍是 i.xxx.net」），
         * 从它取位图会得到被污染的 bitmap。
         * blob: URL 是同源的，fetch 它不产生网络请求，也不会有污染问题。
         */
        if (!bitmap && localBlobUrl) {
            try {
                const readStartedAt = performance.now()
                const localBlob = await (await fetch(localBlobUrl)).blob()
                fetchMs += performance.now() - readStartedAt
                const decodeStartedAt = performance.now()
                bitmap = await createImageBitmap(localBlob)
                decodeMs += performance.now() - decodeStartedAt
                blob = localBlob
            } catch (error) {
                Logger.logText('SUPERRES', `read local blob failed: ${(error as Error)?.message || error}`)
            }
        }
        /*
         * 解码前只用 <img> 自带的尺寸把「绝对上限」挡掉。
         * 超过 5MP 但仍在硬上限内的图不再直接放弃——后面会读出位图，
         * 按实际 pass 尺寸跳过放大 pass、保留非放大 pass 降级执行。
         * 超过硬上限（同尺寸 RGBA16F 也会把显存/内存顶爆）才提前拒绝解码。
         */
        if (imageElement && imageElement.complete && imageElement.naturalWidth > 0) {
            const natural = imageElement.naturalWidth * imageElement.naturalHeight
            if (natural > MAX_SUPERRES_SAFE_INPUT_PIXELS) {
                throw new Error(`superres_input_too_large_${imageElement.naturalWidth}x${imageElement.naturalHeight}`)
            }
        }
        /*
         * 只有「还没有位图」时才去读 <img>。
         *
         * 上面那段注释已经把道理写清楚了：<img> 可能还挂着跨域原地址，
         * 读它会得到被污染的位图、甚至直接 reject。所以本地 blob 优先，
         * 而且**一旦拿到了就不能再被覆盖**——原来这里少了 !bitmap，
         * 每次都会把已经解码好的 blob 位图丢掉（且不 close，finally 只关最后一个），
         * 一页泄漏一张整图，同时把「最可靠的一条路」彻底废掉。
         */
        if (!bitmap && imageElement && imageElement.complete && imageElement.naturalWidth > 0) {
            try {
                const decodeStartedAt = performance.now()
                bitmap = await createImageBitmap(imageElement)
                decodeMs += performance.now() - decodeStartedAt
            } catch (error) {
                /*
                 * 读不出像素 = 这张 <img> 还在跨域状态（本地副本没换上）。
                 * 立刻重试一百次也是同样的结果，会堆成重试风暴
                 * （统计里「未命中 118 (0%)」就是它），所以归为永久失败。
                 */
                throw new Error(`superres_local_unreadable: ${(error as Error)?.message || error}`)
            }
        }
        if (!bitmap) {
            /*
             * 不联网。
             *
             * 超分是纯本地运算，图既然已经显示在页面上，就没有理由再下载一遍。
             * 拿不到本地位图只有两种情形：
             *   1. 这页还没加载完 —— 等它 loaded() 时会再触发一次超分，天然重试；
             *   2. 跨域图片读不出像素 —— 那是网站没给 CORS 头，下载一遍也解决不了本质问题
             *      （同一张图会同时存在「显示用的」和「超分用的」两份流量）。
             * 两种情况都直接跳过，保持原图。
             */
            /*
             * 把原因打出来，否则「不超分」是个黑盒：
             * 到底是没传元素、图没加载完，还是读不出像素，完全看不出来。
             */
            Logger.logText(
                'SUPERRES',
                `skip local_only: ${sourceUrl}`
                + ` img=${imageElement ? 'yes' : 'no'}`
                + ` complete=${imageElement ? imageElement.complete : '-'}`
                + ` natural=${imageElement ? `${imageElement.naturalWidth}x${imageElement.naturalHeight}` : '-'}`
                + ` src=${imageElement ? (imageElement.currentSrc || '').slice(0, 40) : '-'}`,
            )
            throw new Error('superres_local_only')
        }
        /*
         * 解码到此结束，后面全是 GPU 与编码。
         * `gpuMs` 从这一刻起算（中间只有几微秒的尺寸检查，可忽略）。
         */
        const afterDecode = performance.now()

        /*
         * 超大输入不再让整条链直接失败：
         *  - 输入像素 > 5MP，或按实际 pass 尺寸模拟后任一 pass 输出超过 maxTextureSize，
         *    进入降级模式，只跳过会放大的 pass（及依赖它们的 pass），继续跑 Restore 等非放大 pass；
         *  - 链里只剩放大 pass（可执行列表为空）时，仍按输入过大永久失败；
         *  - 输入本身超过同尺寸处理的绝对安全上限时，同样直接永久失败（不尝试上传/渲染）。
         * 旧实现用 `bitmap.width * 2 > maxSize` 预判，会误伤本来就没有放大 pass 的链，
         * 现在改为基于实际 pass 尺寸模拟判断。
         */
        try {
            const inputWidth = bitmap.width
            const inputHeight = bitmap.height
            const inputPixels = inputWidth * inputHeight
            if (inputPixels > MAX_SUPERRES_SAFE_INPUT_PIXELS) {
                throw new Error(`superres_input_too_large_${inputWidth}x${inputHeight}`)
            }
            if (inputWidth > slot.renderer.maxSize || inputHeight > slot.renderer.maxSize) {
                throw new Error(`image_too_large_${inputWidth}x${inputHeight}`)
            }
            const passPlan = planSuperResPasses(
                slot.passes,
                inputWidth,
                inputHeight,
                slot.renderer.maxSize,
            )
            if (passPlan.degraded) {
                if (passPlan.passes.length === 0) {
                    // 只有放大 pass 可跑：没有可保留的非放大 pass，按原来的过大跳过处理
                    throw new Error(`superres_input_too_large_${inputWidth}x${inputHeight}`)
                }
                Logger.logText(
                    'SUPERRES',
                    `过大(oversized) ${inputWidth}x${inputHeight} (${inputPixels}px): `
                    + `跳过 ${passPlan.skippedUpscale} 个放大 pass、${passPlan.skippedDependent} 个依赖 pass，`
                    + `执行 ${passPlan.passes.length} 个 pass`
                    + ` (total skipped ${passPlan.skipped}, total passes ${slot.passes.length})`,
                )
            }
            const passes = passPlan.passes
            // 上一页的 finally 已经 resetTextures()，这里不必再清一次
            slot.renderer.setSource(bitmap)
            slot.renderer.runPasses(passes)
            const size = slot.renderer.presentTo(slot.canvas)
            // 首帧会做一次 readPixels 探测，那时 GPU 确实已同步跑完；
            // 之后各页不再回读，GPU 可能还在画，所以 encodeMs 里会混进一部分 GPU 时间。
            // 统计上 gpuMs 偏小、encodeMs 偏大，但 totalMs 是准的，浮层看总耗时即可。
            const afterGpu = performance.now()
            const outBlob = await canvasToBlob(slot.canvas)
            const finishedAt = performance.now()
            const skippedPasses = passPlan.skipped
            reportRender({
                url: sourceUrl,
                sourceWidth: inputWidth,
                sourceHeight: inputHeight,
                width: size.width,
                height: size.height,
                passes: passes.length,
                skippedPasses,
                fetchMs,
                decodeMs,
                gpuMs: afterGpu - afterDecode,
                encodeMs: finishedAt - afterGpu,
                totalMs: finishedAt - startedAt,
                bytes: outBlob.size,
                sourceBytes: blob ? blob.size : 0,
            })
            return {
                url: URL.createObjectURL(outBlob),
                width: size.width,
                height: size.height,
                sourceWidth: inputWidth,
                sourceHeight: inputHeight,
                params: passes.length,
                skippedPasses,
                costMs: finishedAt - startedAt,
                bytes: outBlob.size,
                sourceBytes: blob ? blob.size : 0,
            }
        } finally {
            bitmap.close()
            slot.renderer.resetTextures()
        }
    }
}

export const superResolutionService = new SuperResolutionService()

