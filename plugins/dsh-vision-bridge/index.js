/**
 * dsh-vision-bridge — give text-only models eyes.
 *
 * Registers one tool, `analyze_image(file_path, prompt?)`. Execution reads the
 * image through the fs service, commits the bytes as a durable attachment,
 * sends it to a configured vision-capable route as a one-shot request, and
 * returns that route's TEXT answer. No image block ever enters the calling
 * session: the routed model keeps its text-only declaration while still
 * reasoning over what the picture contained.
 *
 * The backend route defaults to the native DeepSeek vision model and can be
 * repointed at any registered route (the standalone gateway included) through
 * the `dsh-vision-bridge` settings section without a restart.
 *
 * @module dsh-vision-bridge
 */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { analyzeImage } from './analyze.js'

export { analyzeImage, DEFAULT_PROMPT, imageMediaTypeForPath } from './analyze.js'

export const name = 'dsh-vision-bridge'
export const inject = ['llm', 'tools']

const NS = 'dsh-vision-bridge'

/** The plugin's Config doubles as its settings-section shape. */
export const Config = z.object({
  /** Registered provider route of the vision backend. */
  backendProvider: z.string().default('deepseek-official'),
  /** Vision-capable model id on that route. */
  backendModel: z.string().default('deepseek-v4-flash-vision-exp'),
  /** Baseline question used when a call does not ask anything more specific. */
  prompt: z.string().default('请描述这张图片的关键内容：画面主体、可见文字、以及与当前任务相关的任何信息。'),
})

/**
 * Bind the plugin's config to the settings service.
 *
 * UPSTREAM API MOVED (rc.2): `@deepseek-ai/dsh-settings` no longer exports
 * `installSettingsSection`/`settingsNamespace` — in rc.2 the package exposes
 * only `SettingsProvider`, `SettingsConflictError`, `redactSecrets` and a
 * default. A plugin that still imports the old helpers now fails at ESM
 * instantiation ("does not provide an export named 'installSettingsSection'"),
 * which kills the whole boot. The supported host-side idiom is
 * `ctx.settings.register(ns, schema, { base })`, returning a scope with
 * `get()`/`watch()`.
 *
 * The registration is an effect on the plugin fiber, so it is removed
 * automatically on dispose.
 *
 * @param ctx - plugin context (must have `settings` injected).
 * @param config - the row's static config, used as the composition base.
 * @param use - receives `() => value` reading the live resolved settings.
 */
function bindSettings(ctx, config, use) {
  ctx.inject(['settings'], (settingsCtx) => {
    const scope = settingsCtx.settings.register(NS, Config, { base: config })
    use(() => scope.get())
    // `get()` re-reads the resolved value on every call, so nothing derived is
    // captured here and no change hook is needed (same reasoning upstream's
    // agent-presets documents for skipping installSection).
    settingsCtx.effect(() => () => use(() => config), `visionBridge.settings(${NS})`)
  })
}

/**
 * The tool's parameter spec: one entry per argument in the repository's flat
 * field form, which defineTool compiles into wire JSON Schema.
 * @returns {Record<string, unknown>}
 */
function parameters() {
  return {
    file_path: {
      type: 'string',
      required: true,
      description: 'Path to the image file (PNG/JPEG/WebP/GIF), resolved by the filesystem backend.',
    },
    prompt: {
      type: 'string',
      description: 'What to look for. Omit for a general description.',
    },
  }
}

export function apply(ctx, config) {
  let current = () => config

  const services = () => ({
    fs: ctx.get('fs'),
    attachments: ctx.get('attachments'),
    llm: ctx.get('llm'),
  })

  ctx.tools.register(defineTool({
    name: 'analyze_image',
    description:
      'Analyze one image file with a vision model and return a text conclusion. '
      + 'Use this when the task involves a picture — screenshots, diagrams, photos, charts — '
      + 'and ask a specific question for focused answers.',
    parameters: parameters(),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file_path: { type: 'string', required: true },
          backend: { type: 'string', required: true },
          analysis: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: `<analysis source="${value.file_path}" backend="${value.backend}">\n${value.analysis}\n</analysis>` },
      ],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const raw = current()
      const resolved = {
        provider: raw.backendProvider,
        model: raw.backendModel,
        prompt: raw.prompt,
      }
      return analyzeImage(services(), resolved, args ?? {}, exec)
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `Analyze image ${args.file_path}`,
        kind: 'read',
        locations: [{ path: args.file_path }],
      }
    },
  }))

  bindSettings(ctx, config, (read) => { current = read })
}
