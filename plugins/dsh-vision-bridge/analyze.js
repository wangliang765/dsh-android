/**
 * One delegation: read one image file, hand it to a vision-capable route as a
 * one-shot request, and return the route's text answer. The calling model
 * never receives an image block — only this text — so a text-only session
 * gains eyes without anything the serializer must reject entering its durable
 * history.
 *
 * @module dsh-vision-bridge/analyze
 */

import { LlmError } from '@deepseek-ai/dsh-llm'

/** Extensions accepted for `file_path`; the attachment store re-validates magic bytes. */
const IMAGE_EXTENSIONS = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** Baseline instruction used when the caller does not ask a specific question. */
export const DEFAULT_PROMPT = '请描述这张图片的关键内容：画面主体、可见文字、以及与当前任务相关的任何信息。'

/**
 * The extension-declared media type for one path.
 * @param {string} filePath - raw model-supplied path.
 * @returns {string | undefined} the declared media type, or undefined when the path does not claim an image.
 */
export function imageMediaTypeForPath(filePath) {
  const dot = filePath.lastIndexOf('.')
  if (dot < 0) return undefined
  return IMAGE_EXTENSIONS[filePath.slice(dot).toLowerCase()]
}

/**
 * Services one analysis needs. Resolved fresh per call by the registering
 * plugin, so configuration changes reach the next invocation.
 * @typedef {{
 *   fs: { resolve(path: string, opts?: { signal?: AbortSignal }): Promise<object>, stat(target: object, signal?: AbortSignal): Promise<object | undefined>, readBytes(target: object, signal?: AbortSignal, maxBytes: number): Promise<Uint8Array> },
 *   attachments: { saveImage(input: { data: Uint8Array, mediaType: string, name?: string }): Promise<{ attachmentId: unknown, mediaType: string }>, imageLimits: { maxImageBytes: number, maxMessageImageBytes: number, mediaTypes: readonly string[] } },
 *   llm: { resolveModelInfo(provider: string, model: string): Promise<{ inputModalities?: readonly string[] }>, stream(options: Record<string, unknown>): AsyncIterable<Record<string, unknown>> }
 * }} VisionServices
 */

/**
 * Run one image analysis end to end.
 * @param {VisionServices} services - the fs, attachment, and llm faces.
 * @param {{ provider: string, model: string, prompt: string }} config - resolved backend route and baseline question.
 * @param {{ file_path: string, prompt?: string }} args - tool arguments.
 * @param {{ signal?: AbortSignal }} [exec] - cancellation surface of the calling tool execution.
 * @returns {Promise<{ file_path: string, backend: string, analysis: string }>} the text conclusion plus provenance for the result envelope.
 */
export async function analyzeImage(services, config, args, exec) {
  const filePath = String(args?.file_path ?? '').trim()
  if (filePath.length === 0) throw new Error('file_path must be a non-empty string')
  const mediaType = imageMediaTypeForPath(filePath)
  if (mediaType === undefined) {
    throw new Error(`cannot analyze "${args.file_path}": only PNG/JPEG/WebP/GIF paths are supported`)
  }
  const prompt = typeof args?.prompt === 'string' && args.prompt.trim().length > 0
    ? args.prompt.trim()
    : config.prompt
  const signal = exec?.signal

  const { fs, attachments, llm } = services
  if (fs === undefined || attachments === undefined || llm === undefined) {
    throw new LlmError('vision bridge requires the fs, attachments, and llm services', 'UNAVAILABLE')
  }

  // Gate before I/O: an undeclared backend would accept bytes it can never send.
  const info = await llm.resolveModelInfo(config.provider, config.model)
  if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
    throw new LlmError(
      `backend "${config.provider}/${config.model}" does not declare image input; tick the vision box `
      + `for it on the Models page or pick another backend`,
      'UNSUPPORTED_CONTENT',
    )
  }

  const target = await fs.resolve(filePath, signal === undefined ? undefined : { signal })
  const stat = await fs.stat(target, signal)
  if (stat === undefined) {
    throw new Error(`cannot read "${filePath}": not found`)
  }
  const byteCap = Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)
  const data = await fs.readBytes(target, signal, byteCap)

  const attachmentRef = await attachments.saveImage({ data, mediaType, name: filePath })

  const options = {
    provider: config.provider,
    model: config.model,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image', attachment: attachmentRef },
      ],
    }],
    ...(signal === undefined ? {} : { signal }),
  }

  let analysis = ''
  for await (const chunk of llm.stream(options)) {
    if (chunk.type === 'block-end' && chunk.block !== undefined && chunk.block.type === 'text') {
      analysis += chunk.block.text ?? ''
    }
    if (chunk.type === 'finish' && chunk.reason !== undefined && chunk.reason.kind === 'error') {
      const failure = chunk.reason.failure ?? {}
      throw new LlmError(failure.message ?? 'vision backend failed', failure.code ?? 'BACKEND_FAILED')
    }
  }

  const displayPath = typeof target.displayPath === 'string' ? target.displayPath : filePath
  return {
    file_path: displayPath,
    backend: `${config.provider}/${config.model}`,
    analysis,
  }
}
