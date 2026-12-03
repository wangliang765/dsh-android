/**
 * dsh-android 推广视频渲染管线。
 *
 * 三段式：HTML 卡片/注解板 → Chrome 无头截图 PNG → ffmpeg 合成（手机录屏叠加 + ASS 字幕 + BGM）。
 * 素材缺失时自动生成占位片段，管线可先行跑通预览。
 *
 * 用法：
 *   node build.mjs              # 渲染完整成片
 *   node build.mjs --preview    # 只渲染前 4 段，快速看效果
 *   node build.mjs --cards-only # 只出卡片 PNG
 *
 * @module video/build
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const FFMPEG = 'E:\\code\\ffmpeg_bin\\ffmpeg.exe'
const FFPROBE = 'E:\\code\\ffmpeg_bin\\ffprobe.exe'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

const BUILD = join(HERE, '.build')
const FRAMES = join(BUILD, 'frames')
const SEGS = join(BUILD, 'segs')
const OUT = join(HERE, 'out')

const argv = process.argv.slice(2)
const PREVIEW = argv.includes('--preview')
const CARDS_ONLY = argv.includes('--cards-only')

const spec = JSON.parse(readFileSync(join(HERE, 'script.json'), 'utf8'))
const { width: W, height: H, fps: FPS, crf: CRF, preset: PRESET, layout } = spec
const XFADE = 0.4

/** 跑外部命令；stdio 用 inherit/ignore（沙箱下 piped stdio 会 EPERM）。 */
function run(bin, args, label) {
  try {
    execFileSync(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' })
  } catch (error) {
    const stderr = typeof error.stderr === 'string' ? error.stderr.trim().split('\n').slice(-12).join('\n') : ''
    throw new Error(`${label} 失败：${error.message}${stderr ? `\n${stderr}` : ''}`)
  }
}

/** 用无头 Chrome 把 HTML 渲染成 1920×1080 PNG。 */
function shoot(htmlPath, pngPath) {
  mkdirSync(dirname(pngPath), { recursive: true })
  run(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-sandbox',
    '--force-device-scale-factor=1',
    `--window-size=${W},${H}`,
    `--screenshot=${pngPath}`,
    pathToFileURL(htmlPath).href,
  ], `Chrome 截图 ${pngPath}`)
}

/** ffprobe 读时长（秒）；读不到返回 undefined。 */
function probeDuration(file) {
  try {
    const out = execFileSync(FFPROBE, [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', file,
    ], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
    const value = Number.parseFloat(out.trim())
    return Number.isFinite(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/** HTML 转义。 */
function esc(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// ── 注解板（shot 段：左侧文字 + 右侧手机边框，中间留空给录屏叠加）────────────

const PHONE = layout.phone
const FRAME = layout.phoneFrame

function panelHtml(segment) {
  const p = segment.panel ?? {}
  const bullets = (p.bullets ?? []).map(b => `<li>${esc(b)}</li>`).join('\n      ')
  const code = p.code?.length
    ? `<div class="code">${p.code.map(l => `<div>${esc(l)}</div>`).join('')}</div>`
    : ''
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<link rel="stylesheet" href="${pathToFileURL(join(HERE, 'cards', '_style.css')).href}">
<style>
  .stage { position: relative; width: ${W}px; height: ${H}px; background:
      radial-gradient(1100px 620px at 8% -8%, rgba(77,107,254,0.20), transparent 62%),
      radial-gradient(900px 520px at 104% 108%, rgba(34,211,166,0.12), transparent 60%),
      var(--bg); }
  .stage::after { content: ""; position: absolute; inset: 0; pointer-events: none;
      background-image: linear-gradient(rgba(255,255,255,0.028) 1px, transparent 1px),
                        linear-gradient(90deg, rgba(255,255,255,0.028) 1px, transparent 1px);
      background-size: 64px 64px; }
  .panel { position: absolute; left: ${layout.panelX}px; top: 104px; width: ${layout.panelW}px;
      display: flex; flex-direction: column; gap: 30px; }
  .panel .kicker { font-size: 27px; }
  .panel h1 { font-size: 76px; line-height: 1.16; }
  .panel li { font-size: 30px; }
  .panel li::before { top: 12px; width: 14px; height: 14px; }
  .phone-frame { position: absolute; left: ${FRAME.x}px; top: ${FRAME.y}px;
      width: ${FRAME.w}px; height: ${FRAME.h}px; border-radius: ${FRAME.radius}px;
      border: 2px solid rgba(77,107,254,0.55);
      box-shadow: 0 0 0 10px rgba(9,13,20,0.9), 0 34px 90px rgba(0,0,0,0.6),
                  0 0 90px rgba(77,107,254,0.16);
      background: #05070b; }
  .phone-label { position: absolute; left: ${FRAME.x}px; top: ${FRAME.y - 46}px;
      font-size: 22px; color: var(--dim); letter-spacing: 2px; }
  .code { margin-top: 6px; padding: 22px 26px; border: 1px solid var(--line);
      border-radius: 14px; background: rgba(255,255,255,0.035);
      font-family: var(--mono); font-size: 27px; color: var(--ok); line-height: 1.75;
      white-space: pre-wrap; }
  .subband { position: absolute; left: 0; bottom: 0; width: ${W}px; height: ${layout.subBandH}px;
      background: linear-gradient(180deg, rgba(5,7,11,0), rgba(5,7,11,0.92) 42%); }
</style></head>
<body><div class="stage">
  <div class="panel">
    <div class="kicker">${esc(p.kicker ?? '')}</div>
    <h1>${esc(p.title ?? '')}</h1>
    <ul>
      ${bullets}
    </ul>
    ${code}
  </div>
  <div class="phone-label">${esc(segment.phoneLabel ?? '真机录屏')}</div>
  <div class="phone-frame"></div>
  <div class="subband"></div>
</div></body></html>`
}

/** 占位板：素材未就绪时替代真实录屏，保证管线可跑。 */
function placeholderHtml(segment) {
  const need = segment.placeholderHint ?? `raw/${segment.clip?.split('/').pop() ?? segment.id}`
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<style>
  html,body{margin:0;width:${PHONE.w}px;height:${PHONE.h}px;background:#0d1420;
    font-family:"Microsoft YaHei",sans-serif;color:#5b6b85;overflow:hidden}
  .in{width:100%;height:100%;display:flex;flex-direction:column;align-items:center;
    justify-content:center;gap:22px;text-align:center;padding:40px;box-sizing:border-box}
  .id{font-family:Consolas,monospace;font-size:40px;color:#4d6bfe;font-weight:700}
  .t{font-size:30px;color:#8b9bb4;line-height:1.5}
  .r{font-family:Consolas,monospace;font-size:20px;color:#3c4859;word-break:break-all}
  .d{width:120px;height:4px;background:#1e2a3a;border-radius:2px}
</style></head>
<body><div class="in">
  <div class="id">${esc(segment.id)}</div>
  <div class="d"></div>
  <div class="t">待录制素材</div>
  <div class="r">${esc(need)}</div>
</div></body></html>`
}

// ── 片段渲染 ────────────────────────────────────────────────────────────────

/** 把手机录屏叠到注解板上，输出 1920×1080 片段。 */
function buildShotSegment(segment, bgPng, outPath) {
  const clip = resolve(HERE, segment.clip)
  const hasClip = existsSync(clip)
  const dur = segment.duration

  if (!hasClip) {
    // 占位视频：静态占位板 + 极缓放大，避免看起来像坏帧
    const phHtml = join(BUILD, `${segment.id}-ph.html`)
    const phPng = join(BUILD, `${segment.id}-ph.png`)
    writeFileSync(phHtml, placeholderHtml(segment), 'utf8')
    shoot(phHtml, phPng)
    run(FFMPEG, [
      '-y', '-loop', '1', '-i', bgPng, '-loop', '1', '-i', phPng,
      '-filter_complex',
      `[1:v]scale=${PHONE.w * 2}:${PHONE.h * 2},zoompan=z='min(zoom+0.0004,1.10)':d=${dur * FPS}:s=${PHONE.w}x${PHONE.h}:fps=${FPS}[ph];` +
      `[0:v][ph]overlay=${PHONE.x}:${PHONE.y}:shortest=0,format=yuv420p[v]`,
      '-map', '[v]', '-t', String(dur), '-r', String(FPS),
      '-c:v', 'libx264', '-crf', String(CRF), '-preset', PRESET,
      '-pix_fmt', 'yuv420p', outPath,
    ], `占位片段 ${segment.id}`)
    return { ...segment, realFootage: false, probeDuration: dur }
  }

  const realDur = probeDuration(clip)
  // 素材短于目标时长 → 冻结末帧补足；长于目标 → 截断（保持分镜节奏）
  const pad = realDur !== undefined && realDur < dur
  const chain = `[1:v]scale=${PHONE.w}:${PHONE.h}:force_original_aspect_ratio=increase,` +
    `crop=${PHONE.w}:${PHONE.h},fps=${FPS}${pad ? ',tpad=stop_mode=clone:stop_duration=6' : ''}[ph];` +
    `[0:v][ph]overlay=${PHONE.x}:${PHONE.y}:shortest=0,format=yuv420p[v]`
  run(FFMPEG, [
    '-y', '-loop', '1', '-i', bgPng, '-i', clip,
    '-filter_complex', chain,
    '-map', '[v]', '-t', String(dur), '-r', String(FPS),
    '-c:v', 'libx264', '-crf', String(CRF), '-preset', PRESET,
    '-pix_fmt', 'yuv420p', outPath,
  ], `片段 ${segment.id}`)
  return { ...segment, realFootage: true, probeDuration: realDur ?? dur }
}

/** 卡片段：整帧就是卡片 PNG。 */
function buildCardSegment(segment, bgPng, outPath) {
  run(FFMPEG, [
    '-y', '-loop', '1', '-i', bgPng,
    '-vf', `scale=${W}:${H},format=yuv420p`,
    '-t', String(segment.duration), '-r', String(FPS),
    '-c:v', 'libx264', '-crf', String(CRF), '-preset', PRESET,
    '-pix_fmt', 'yuv420p', outPath,
  ], `卡片片段 ${segment.id}`)
  return { ...segment, realFootage: true, probeDuration: segment.duration }
}

// ── 字幕 ────────────────────────────────────────────────────────────────────

/** 生成整片 ASS 字幕；时间轴按 xfade 造成的累计收缩对齐。 */
function writeAss(timings, assPath) {
  const head = `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Sub,Microsoft YaHei,52,&H00FFFFFF,&H000000FF,&H00101820,&H80000000,0,0,0,0,100,100,0,0,1,4,2,2,120,120,74,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
  const stamp = (sec) => {
    const t = Math.max(0, sec)
    const h = Math.floor(t / 3600)
    const m = Math.floor((t % 3600) / 60)
    const s = Math.floor(t % 60)
    const cs = Math.round((t - Math.floor(t)) * 100)
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
  }
  const lines = []
  for (const item of timings) {
    for (const sub of item.subs) {
      const start = item.start + sub.t
      lines.push(`Dialogue: 0,${stamp(start)},${stamp(start + sub.d)},Sub,,0,0,0,,${sub.text}`)
    }
  }
  writeFileSync(assPath, head + lines.join('\n') + '\n', 'utf8')
  return lines.length
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

function ensureDirs() {
  for (const d of [BUILD, FRAMES, SEGS, OUT]) mkdirSync(d, { recursive: true })
}

function main() {
  ensureDirs()
  let segments = spec.segments.filter(s => s.kind === 'card' || s.clip)
  if (PREVIEW) segments = segments.slice(0, 4)

  console.log(`\n=== dsh-android 推广视频渲染 ===`)
  console.log(`规格 ${W}×${H} @${FPS}fps · ${segments.length} 段${PREVIEW ? '（预览模式）' : ''}\n`)

  // 1) 背景/卡片 PNG
  const bgs = new Map()
  for (const seg of segments) {
    const png = join(FRAMES, `${seg.id}.png`)
    if (seg.kind === 'card') {
      const html = join(HERE, 'cards', `${seg.card}.html`)
      if (!existsSync(html)) throw new Error(`卡片不存在：${html}`)
      shoot(html, png)
    } else {
      const html = join(BUILD, `${seg.id}-panel.html`)
      writeFileSync(html, panelHtml(seg), 'utf8')
      shoot(html, png)
    }
    bgs.set(seg.id, png)
  }
  console.log(`[1/4] 图形素材 ${bgs.size} 张 ✓`)

  if (CARDS_ONLY) {
    console.log(`\n卡片已输出到 ${FRAMES}\n`)
    return
  }

  // 2) 片段
  const built = []
  for (const seg of segments) {
    const out = join(SEGS, `${seg.id}.mp4`)
    const info = seg.kind === 'card'
      ? buildCardSegment(seg, bgs.get(seg.id), out)
      : buildShotSegment(seg, bgs.get(seg.id), out)
    built.push({ ...info, file: out })
    const tag = seg.kind === 'card' ? '卡片' : (info.realFootage ? '真机' : '占位')
    console.log(`      ${seg.id}  ${String(seg.duration).padStart(3)}s  [${tag}]`)
  }
  console.log(`[2/4] 片段渲染 ${built.length} 段 ✓`)

  // 3) 时间轴（xfade 每处收缩 XFADE 秒）
  const timings = []
  let cursor = 0
  for (const seg of built) {
    timings.push({ ...seg, start: cursor })
    cursor += seg.duration - XFADE
  }
  const total = cursor + XFADE

  // 4) 合成：xfade 串联 → ASS 字幕 → BGM
  const inputs = built.flatMap(s => ['-i', s.file])
  const filters = []
  let prev = '[0:v]'
  for (let i = 1; i < built.length; i += 1) {
    const offset = built.slice(0, i).reduce((acc, s) => acc + s.duration, 0) - XFADE * i
    const label = i === built.length - 1 ? '[vout]' : `[v${i}]`
    filters.push(`${prev}[${i}:v]xfade=transition=fade:duration=${XFADE}:offset=${offset.toFixed(3)}${label}`)
    prev = label
  }
  if (built.length === 1) filters.push('[0:v]copy[vout]')

  const assPath = join(BUILD, 'subs.ass')
  const assEscaped = assPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
  filters.push(`[vout]ass='${assEscaped}'[vsub]`)

  const bgmPath = resolve(HERE, spec.bgm)
  const hasBgm = existsSync(bgmPath)
  const outPath = join(OUT, PREVIEW ? 'preview.mp4' : 'dsh-android-promo.mp4')

  const subCount = writeAss(timings, assPath)
  const graph = filters.join(';')
  const withBgm = hasBgm
    ? `${graph};[${built.length}:a]volume=${spec.bgmVolume},afade=t=in:st=0:d=2,`
      + `afade=t=out:st=${Math.max(0, total - 3).toFixed(2)}:d=3[aout]`
    : graph

  const args = ['-y', ...inputs]
  if (hasBgm) args.push('-stream_loop', '-1', '-i', bgmPath)
  args.push('-filter_complex', withBgm, '-map', '[vsub]')
  if (hasBgm) args.push('-map', '[aout]', '-shortest')
  args.push('-t', String(total), '-r', String(FPS),
    '-c:v', 'libx264', '-crf', String(CRF), '-preset', PRESET,
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart')
  if (hasBgm) args.push('-c:a', 'aac', '-b:a', '192k')
  args.push(outPath)

  run(FFMPEG, args, '最终合成')

  const realCount = built.filter(s => s.kind === 'shot' && s.realFootage).length
  const shotCount = built.filter(s => s.kind === 'shot').length
  console.log(`[3/4] 字幕 ${subCount} 条 ✓（总计 ${total.toFixed(1)}s）`)
  console.log(`[4/4] 合成完成 ✓`)
  console.log(`\n成片：${outPath}`)
  console.log(`真机素材 ${realCount}/${shotCount} 段${hasBgm ? '' : ' · 未找到 BGM（' + spec.bgm + '），输出为静音'}`)
  console.log(`BGM：${hasBgm ? bgmPath : '缺失'}${realCount < shotCount ? '\n提示：缺失素材的段落已用占位板渲染，录完素材重跑即可。' : ''}\n`)
}

main()
