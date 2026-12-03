'use strict';
/**
 * Model-facing Android native tools over the app's loopback Bridge HTTP service.
 *
 * Every tool POSTs to `http://127.0.0.1:<bridgePort>/<endpoint>` with a JSON
 * body and expects `{ ok: true, ...payload }` or `{ ok: false, error, code }`.
 * The Bridge is a plain Kotlin HttpServer inside the APK shell (dev.dsh.spike);
 * when the deployment runs on a desktop (PC smoke, upstream dev), the Bridge is
 * absent — each execute() then fails with BRIDGE_UNREACHABLE, which the tool
 * surfaces as a clean structured error (never a crash).
 *
 * Timeout policy: cooperative per-call budget (default 30s; SAF picker 120s —
 * it blocks on user interaction). No retry logic: Bridge calls are local.
 *
 * @module @dsh-external/android-bridge-tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'android-bridge-tools'

export const inject = ['tools']

/** Loopback base URL of the app-side Bridge (DshService owns the port). */
const BRIDGE_PORT = process.env.DSH_ANDROID_BRIDGE_PORT ?? '3081'
const BRIDGE_BASE = `http://127.0.0.1:${BRIDGE_PORT}`
/** Per-process token the app shell hands out; the device-control endpoints reject calls without it. */
const BRIDGE_TOKEN = process.env.DSH_ANDROID_BRIDGE_TOKEN ?? ''

/** Default cooperative timeout for one Bridge call (ms). */
const DEFAULT_TIMEOUT_MS = 30_000
/** SAF interactions block on the user choosing in a system dialog. */
const PICKER_TIMEOUT_MS = 120_000
/** Device-control calls block on the user answering a confirmation notification (up to 60s). */
const GATED_TIMEOUT_MS = 90_000
/** Shell commands stack the same confirmation under their own command budget. */
const SHELL_TIMEOUT_MS = 200_000

/**
 * One Bridge round trip. Throws structured errors the model can read:
 * - BRIDGE_UNREACHABLE — not an Android deployment (or FGS dead);
 * - BRIDGE_TIMEOUT — call exceeded its budget;
 * - BRIDGE_ERROR:<code> — Bridge answered ok:false (denials surface this way).
 * @param {string} endpoint - path under the Bridge root (no leading slash needed).
 * @param {object} body - JSON request payload.
 * @param {number} timeoutMs - cooperative abort budget.
 * @returns {Promise<object>} the Bridge's ok:true payload.
 */
async function bridge(endpoint, body, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const signal = AbortSignal.timeout(timeoutMs)
  let res
  try {
    res = await fetch(`${BRIDGE_BASE}/${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(BRIDGE_TOKEN ? { 'x-dsh-bridge-token': BRIDGE_TOKEN } : {}),
      },
      body: JSON.stringify(body ?? {}),
      signal,
    })
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.code === 'UND_ERR_ABORTED') {
      throw new Error(`BRIDGE_TIMEOUT: android bridge did not answer ${endpoint} within ${timeoutMs}ms`)
    }
    throw new Error(`BRIDGE_UNREACHABLE: android bridge at ${BRIDGE_BASE} is not reachable (${error?.cause?.code ?? error?.message ?? 'unknown'}). On non-Android deployments these tools are unavailable.`)
  }
  let parsed = null
  try { parsed = JSON.parse(await res.text()) } catch { /* fall through */ }
  if (!res.ok || !parsed || parsed.ok !== true) {
    const code = parsed?.code ?? `HTTP_${res.status}`
    const detail = parsed?.error ?? res.statusText
    throw new Error(`BRIDGE_ERROR:${code}: ${detail}`)
  }
  return parsed
}

/** Compose one defineTool entry that routes execute() through the Bridge. */
function bridgeTool({ name: toolName, description, parameters, output, endpoint, timeoutMs, presentCall, presentResult }) {
  return defineTool({
    name: toolName,
    description,
    parameters,
    output,
    async execute(args) {
      // `ok` is transport framing from the Bridge envelope, not tool output:
      // strip it so additionalProperties:false schemas validate cleanly.
      const { ok, ...payload } = await bridge(endpoint, args, timeoutMs)
      return payload
    },
    presentCall,
    presentResult,
  })
}

/** `after` block every screen action returns: what is in front once the action settled. */
const AFTER = {
  type: 'object',
  additionalProperties: false,
  properties: {
    package: { type: 'string', required: true },
    screenChanged: { type: 'boolean', required: true },
  },
}

/** One compact line per element for android_ui_tree's render. */
function elementLine(e) {
  const flags = [
    e.click && 'click', e.long && 'long', e.edit && 'edit', e.scroll && 'scroll',
    e.check && 'checkable', e.checked && 'checked', e.focus && 'focused',
    !e.enabled && 'disabled', e.password && 'password',
  ].filter(Boolean).join(' ')
  const text = e.password ? '••••' : String(e.text ?? '').replace(/\s+/g, ' ').slice(0, 120)
  const desc = String(e.desc ?? '').replace(/\s+/g, ' ').slice(0, 120)
  const [l, t, r, b] = e.bounds
  return `[${e.index}] ${e.cls}${e.id ? ` #${e.id}` : ''}${text ? ` text="${text}"` : ''}${desc ? ` desc="${desc}"` : ''} (${l},${t}-${r},${b})${flags ? ` ${flags}` : ''}`
}

/** Renders the after-envelope the model should see after any screen action. */
function afterLine(after) {
  return `Now in front: ${after.package}${after.screenChanged ? ' (screen changed)' : ' (screen unchanged)'}. Re-read with android_ui_tree before the next index-based action.`
}

/** One captured output stream of android_shell. */
const STREAM = {
  type: 'object',
  additionalProperties: false,
  required: true,
  properties: {
    text: { type: 'string', required: true },
    truncated: { type: 'boolean', required: true },
    spillPath: { type: 'string' },
  },
}

/** Model-facing text of one shell stream: empty streams print nothing, stderr is labelled, long output is cut. */
function streamText(stream, name) {
  if (!stream?.text) return ''
  let body = stream.text
  let note = ''
  if (body.length > 30000) {
    body = `${body.slice(0, 30000)}\n… (${name} cut here)`
    note = stream.spillPath ? ` Full output: ${stream.spillPath}` : ''
  }
  return `${name === 'stderr' ? '[stderr]\n' : ''}${body}${note}\n`
}

/**
 * Register the model-facing tools on ctx.tools.
 * @param {Context} ctx - registrant context carrying the tool registry.
 */
export function apply(ctx) {
  ctx.tools.register(bridgeTool({
    name: 'android_notify',
    description:
      'Post a system notification on the Android device. Use when the user asks to be '
      + 'reminded/notified, or to surface a completion signal while they are away from the chat. '
      + 'The notification appears in the device shade; tapping it opens the app. '
      + 'Fails with NOTIFICATION_DENIED when the notification permission is not granted '
      + '(the user must allow notifications for the app), and BRIDGE_UNREACHABLE off-device.',
    parameters: {
      title: { type: 'string', required: true, description: 'Notification title (short).' },
      text: { type: 'string', required: true, description: 'Notification body text.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          posted: { type: 'boolean', required: true },
          notificationId: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Notification posted (id ${value.notificationId}).` }],
    },
    endpoint: 'notify',
    presentCall: args => ({ card: 'generic', title: `Notify: ${args.title}`, kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_clipboard_read',
    description:
      'Read the current Android clipboard text. Android 10+ allows clipboard reads only while '
      + 'the app is in the foreground; otherwise the call fails cleanly with CLIPBOARD_BLOCKED — '
      + 'tell the user to open the DSH app first, then retry.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Clipboard: ${value.text.slice(0, 200)}${value.text.length > 200 ? '…' : ''}` }],
    },
    endpoint: 'clipboard/read',
    presentCall: () => ({ card: 'generic', title: 'Read clipboard', kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_clipboard_write',
    description:
      'Write text to the Android clipboard. Use when the user asks to copy something to the '
      + 'clipboard (a link, a snippet, a generated key).',
    parameters: {
      text: { type: 'string', required: true, description: 'Text to place on the clipboard.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          copied: { type: 'boolean', required: true },
          length: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Copied ${value.length} characters to clipboard.` }],
    },
    endpoint: 'clipboard/write',
    presentCall: args => ({ card: 'generic', title: `Copy ${String(args.text ?? '').length} chars`, kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_share_text',
    description:
      'Share text to another Android app. Two modes: (a) omit packageName — opens the system '
      + 'share sheet so the user picks any target; (b) pass packageName from '
      + 'android_list_share_targets — launches that app\'s share/compose flow directly, '
      + 'skipping the sheet. The user still confirms sending inside the target app (public '
      + 'Android APIs cannot auto-pick a friend/chat inside WeChat/QQ).',
    parameters: {
      text: { type: 'string', required: true, description: 'Text to share.' },
      subject: { type: 'string', description: 'Optional subject line (email-style).' },
      packageName: {
        type: 'string',
        description: 'Target app package name (from android_list_share_targets), e.g. com.tencent.mm for WeChat. Omit to show the system share sheet.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          shared: { type: 'boolean', required: true },
          targeted: { type: 'boolean' },
          packageName: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.shared
          ? (value.targeted ? `Launched ${value.packageName} share flow with the text.` : 'System share sheet opened.')
          : 'Share did not launch.',
      }],
    },
    endpoint: 'share/text',
    timeoutMs: PICKER_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Share${args.packageName ? ` → ${args.packageName}` : ''}`, kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_list_share_targets',
    description:
      'List installed apps that accept shared text (ACTION_SEND text/plain handlers): package '
      + 'name plus display label. Call this BEFORE android_share_text when the user wants the '
      + 'share sent to a specific app, and pass the chosen packageName.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          apps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                packageName: { type: 'string', required: true },
                label: { type: 'string', required: true },
              },
            },
          },
          count: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `${value.count} share-capable apps available.` }],
    },
    endpoint: 'share/targets',
    presentCall: () => ({ card: 'generic', title: 'List share targets', kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_pick_file',
    description:
      'Ask the user to pick one file via the Android system document picker (SAF). The file is '
      + 'copied into the session workspace and its workspace-relative path is returned — follow '
      + 'up with read/grep tools on that path. Blocks until the user picks or cancels.',
    parameters: {
      mimeTypes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Acceptable MIME filters, e.g. ["image/*"] or ["text/plain","application/pdf"]. Empty = any.',
      },
      title: { type: 'string', description: 'Picker dialog title.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          picked: { type: 'boolean', required: true },
          path: { type: 'string', description: 'Workspace-relative copy path; absent when cancelled.' },
          displayName: { type: 'string' },
          sizeBytes: { type: 'integer' },
          mimeType: { type: 'string' },
          reason: { type: 'string', description: 'Why no file was picked, e.g. "cancelled"; absent on success.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.picked ? `Picked "${value.displayName}" (${value.sizeBytes ?? '?'} bytes) → workspace:${value.path}` : 'File picking cancelled by user.',
      }],
    },
    endpoint: 'pick/file',
    timeoutMs: PICKER_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: 'Pick a file', kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_device_info',
    description:
      'Read basic device facts: Android version, SDK level, model name, battery percentage and '
      + 'charging state, and whether the DSH foreground service is alive. Zero permissions '
      + 'required; always safe to call.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          manufacturer: { type: 'string', required: true },
          model: { type: 'string', required: true },
          androidVersion: { type: 'string', required: true },
          sdkInt: { type: 'integer', required: true },
          batteryPercent: { type: 'integer' },
          charging: { type: 'boolean', required: true },
          serviceAlive: { type: 'boolean', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `${v.manufacturer} ${v.model}, Android ${v.androidVersion} (SDK ${v.sdkInt}), battery ${v.batteryPercent ?? '?'}%${v.charging ? ' (charging)' : ''}.` }],
    },
    endpoint: 'device/info',
    presentCall: () => ({ card: 'generic', title: 'Device info', kind: 'read' }),
  }))

  // ── tier-1 tools: zero extra permissions ─────────────────────────────

  ctx.tools.register(bridgeTool({
    name: 'android_launch_app',
    description:
      'Launch an installed app by its package name. Use android_list_apps first when you only '
      + 'know the app by name. Fails cleanly with APP_NOT_FOUND for unknown packages.',
    parameters: {
      packageName: { type: 'string', required: true, description: 'Package name, e.g. com.tencent.mm (WeChat).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          launched: { type: 'boolean', required: true },
          packageName: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Launched ${value.packageName}.` }],
    },
    endpoint: 'app/launch',
    presentCall: args => ({ card: 'generic', title: `Launch ${args.packageName}`, kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_list_apps',
    description:
      'List launchable installed apps with their display labels and package names, sorted by '
      + 'label. Call this to resolve a user-named app ("微信") into a packageName before '
      + 'android_launch_app or android_share_text. If visibilityRestricted is true, tell the '
      + 'user to enable the DSH permission "获取应用列表" in system Settings → Apps → DSH → '
      + 'Permissions, then retry — do not treat the short list as complete.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          apps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                packageName: { type: 'string', required: true },
                label: { type: 'string', required: true },
              },
            },
          },
          count: { type: 'integer', required: true },
          visibilityRestricted: { type: 'boolean', description: 'True when OEM package-visibility gating truncates this list.' },
          restrictionHint: { type: 'string', description: 'User-facing recovery hint when visibilityRestricted is true.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.visibilityRestricted && value.restrictionHint
          ? `Only ${value.count} apps visible. ${value.restrictionHint}`
          : `${value.count} launchable apps installed.`,
      }],
    },
    endpoint: 'app/list',
    presentCall: () => ({ card: 'generic', title: 'List apps', kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_open_url',
    description:
      'Open a URL on the device (default browser or a matching app). The url must include a '
      + 'scheme; https:// for web pages, market:// or app deep links also work.',
    parameters: {
      url: { type: 'string', required: true, description: 'Full URL including scheme.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          opened: { type: 'boolean', required: true },
          url: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Opened ${value.url}.` }],
    },
    endpoint: 'url/open',
    presentCall: args => ({ card: 'generic', title: `Open ${String(args.url).slice(0, 40)}`, kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_volume_set',
    description:
      'Set the media (music) volume as a percentage of max. Use android_device_info or ask the '
      + 'user when unsure about the desired level.',
    parameters: {
      percent: { type: 'integer', required: true, description: '0 = mute, 100 = maximum.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          applied: { type: 'boolean', required: true },
          previousLevel: { type: 'integer', required: true },
          level: { type: 'integer', required: true },
          maxLevel: { type: 'integer', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Media volume ${Math.round(v.level * 100 / v.maxLevel)}% (${v.level}/${v.maxLevel}).` }],
    },
    endpoint: 'volume/set',
    presentCall: args => ({ card: 'generic', title: `Volume → ${args.percent}%`, kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_volume_get',
    description:
      'Read the current media volume level and ringer mode (normal/vibrate/silent).',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          level: { type: 'integer', required: true },
          maxLevel: { type: 'integer', required: true },
          ringerMode: { type: 'string', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Volume ${v.level}/${v.maxLevel}, ringer ${v.ringerMode}.` }],
    },
    endpoint: 'volume/get',
    presentCall: () => ({ card: 'generic', title: 'Read volume', kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_torch',
    description:
      'Toggle the camera flash torch (flashlight). Omit "on" to flip the current state. Fails '
      + 'with NO_TORCH on devices without a flash unit.',
    parameters: {
      on: { type: 'boolean', description: 'true = on, false = off; omit to toggle.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          torchOn: { type: 'boolean', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Torch ${v.torchOn ? 'ON' : 'OFF'}.` }],
    },
    endpoint: 'torch/set',
    presentCall: args => ({ card: 'generic', title: `Torch ${args.on === true ? 'on' : args.on === false ? 'off' : 'toggle'}`, kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_vibrate',
    description:
      'Make the device vibrate once. Use for haptic acknowledgement (e.g. task finished while '
      + 'the user is away). Duration is capped at 10 seconds.',
    parameters: {
      durationMs: { type: 'integer', description: 'Vibration length in ms (default 300).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          vibrated: { type: 'boolean', required: true },
          durationMs: { type: 'integer', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Vibrated for ${v.durationMs}ms.` }],
    },
    endpoint: 'vibrate',
    presentCall: args => ({ card: 'generic', title: 'Vibrate', kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_brightness_set',
    description:
      'Set screen brightness as a percentage (switches to manual mode), or pass auto:true to '
      + 'return to adaptive brightness.',
    parameters: {
      percent: { type: 'integer', description: '1-100 brightness; omit when auto:true.' },
      auto: { type: 'boolean', description: 'true restores adaptive brightness.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          applied: { type: 'boolean', required: true },
          percent: { type: 'integer' },
          auto: { type: 'boolean', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: v.auto ? 'Adaptive brightness restored.' : `Brightness set to ${v.percent}%.` }],
    },
    endpoint: 'brightness/set',
    presentCall: args => ({ card: 'generic', title: args.auto ? 'Auto brightness' : `Brightness → ${args.percent}%`, kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_dial',
    description:
      'Open the phone dialer pre-filled with a number — it NEVER dials automatically; the user '
      + 'presses call. Safe to use without any permission.',
    parameters: {
      number: { type: 'string', required: true, description: 'Phone number (digits, +, spaces).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dialerOpened: { type: 'boolean', required: true },
          number: { type: 'string', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Dialer opened with ${v.number} (user confirms the call).` }],
    },
    endpoint: 'dial',
    presentCall: args => ({ card: 'generic', title: `Dial ${args.number}`, kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_set_alarm',
    description:
      'Set an alarm clock entry (hour+minute, next occurrence) or a countdown timer (seconds) '
      + 'in the device clock app. Opens the clock app so the user sees what was scheduled.',
    parameters: {
      hour: { type: 'integer', description: 'Alarm hour 0-23 (alarm mode); omit for timer mode.' },
      minute: { type: 'integer', description: 'Alarm minute 0-59 (required in alarm mode).' },
      seconds: { type: 'integer', description: 'Countdown seconds (timer mode); overrides hour/minute.' },
      label: { type: 'string', description: 'Label shown with the alarm/timer (default DSH).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scheduled: { type: 'boolean', required: true },
          kind: { type: 'string', required: true },
          label: { type: 'string', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `${v.kind === 'timer' ? 'Timer' : 'Alarm'} "${v.label}" scheduled.` }],
    },
    endpoint: 'alarm/set',
    presentCall: args => ({ card: 'generic', title: `Set alarm/timer`, kind: 'other', rawInput: args }),
  }))

  // ── M5 device control: accessibility bridge + Shizuku shell ───────────
  // Every tool below is gated on the device: the user approves a notification
  // once to arm control for this app run, then per tool for screen mutations
  // and shell commands. Refusals come back as BRIDGE_ERROR:<code> with a hint;
  // android_ui_status is the always-allowed diagnostic.

  ctx.tools.register(bridgeTool({
    name: 'android_ui_status',
    description:
      'Check whether device control is ready: DSH accessibility service connected, screenshot '
      + 'support, write-settings grant, notification access, Shizuku installation AND last shell '
      + 'probe result, and whether control is armed for this app run. Always allowed. Shizuku '
      + 'states are layered: installed is known immediately, but "does it actually work" is '
      + 'shizukuProbe (never until a shell call or the sheet’s 测试 button has run; then ok or a '
      + 'SHIZUKU_*/RISH_* code). Call it whenever an android_ui_* or android_shell call fails; '
      + 'hints carries the exact steps to relay to the user.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          a11yEnabled: { type: 'boolean', required: true },
          canScreenshot: { type: 'boolean', required: true },
          canWriteSettings: { type: 'boolean', required: true },
          shizukuInstalled: { type: 'boolean', required: true },
          shizukuProbe: { type: 'string' },
          shizukuProbeDetail: { type: 'string' },
          shizukuProbeAt: { type: 'integer' },
          notificationListener: { type: 'boolean' },
          controlArmed: { type: 'boolean', required: true },
          hints: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, v) => [{
        type: 'text',
        text: `Accessibility ${v.a11yEnabled ? 'on' : 'OFF'}, screenshots ${v.canScreenshot ? 'ok' : 'unavailable'}, `
          + `write settings ${v.canWriteSettings ? 'ok' : 'not granted'}, notifications ${v.notificationListener ? 'on' : 'off'}, `
          + `Shizuku ${v.shizukuInstalled ? `installed (last probe: ${v.shizukuProbe ?? 'never'})` : 'not installed'}, `
          + `control ${v.controlArmed ? 'armed' : 'disarmed'} for this app run.`
          + (v.hints.length ? `\nNext steps:\n${v.hints.map(h => `- ${h}`).join('\n')}` : ''),
      }],
    },
    endpoint: 'a11y/status',
    presentCall: () => ({ card: 'generic', title: 'Device control status', kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_ui_tree',
    description:
      'Read the on-screen UI of the app currently in front (active window): every visible element '
      + 'with an index, text, content description, view id, class, pixel bounds and flags '
      + '(click/edit/scroll/...). Password fields are redacted. Indices refer to THIS snapshot '
      + 'only: after the screen changes, call android_ui_tree again before any index-based action '
      + '(a stale snapshot fails with A11Y_STALE_SNAPSHOT). Requires the user to approve device '
      + 'control once per app run (see android_ui_status).',
    parameters: {
      maxElements: { type: 'integer', description: 'Max elements to return (default 60, cap 300).' },
      maxDepth: { type: 'integer', description: 'Max tree depth to walk (default 15, cap 30).' },
      contains: { type: 'string', description: 'Keep only elements whose text/description/view id contains this string (case-insensitive). Prefer this over raising maxElements on long screens.' },
      package: { type: 'string', description: 'Keep only elements from this package (default: everything in the active window).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          snapshotId: { type: 'integer', required: true },
          foreground: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              package: { type: 'string', required: true },
              activity: { type: 'string', required: true },
            },
          },
          screen: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
            },
          },
          count: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          elements: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                index: { type: 'integer', required: true },
                text: { type: 'string', required: true },
                desc: { type: 'string', required: true },
                id: { type: 'string', required: true },
                cls: { type: 'string', required: true },
                bounds: { type: 'array', required: true, items: { type: 'integer' } },
                click: { type: 'boolean', required: true },
                long: { type: 'boolean', required: true },
                edit: { type: 'boolean', required: true },
                scroll: { type: 'boolean', required: true },
                check: { type: 'boolean', required: true },
                checked: { type: 'boolean', required: true },
                focus: { type: 'boolean', required: true },
                enabled: { type: 'boolean', required: true },
                password: { type: 'boolean', required: true },
                depth: { type: 'integer', required: true },
              },
            },
          },
        },
      },
      render: (_args, v) => {
        const head = `Snapshot #${v.snapshotId} · ${v.foreground.package} (${v.foreground.activity}) · `
          + `${v.screen.width}x${v.screen.height} · ${v.count} elements`
          + (v.truncated ? ' (truncated: narrow with contains or raise maxElements)' : '')
        const lines = []
        let size = head.length
        for (const e of v.elements) {
          const line = elementLine(e)
          if (size + line.length > 16000) { lines.push('… (render truncated: narrow with contains or lower maxElements)'); break }
          lines.push(line)
          size += line.length
        }
        return [{ type: 'text', text: [head, ...lines].join('\n') }]
      },
    },
    endpoint: 'a11y/tree',
    timeoutMs: GATED_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Read screen${args.contains ? ` · "${String(args.contains).slice(0, 40)}"` : ''}`, kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_ui_click',
    description:
      'Click an element in the app currently in front. Target it by index from the latest '
      + 'android_ui_tree (snapshotId required), or by exact text / view id when you have no snapshot. Falls back to the '
      + 'nearest clickable parent, then to a tap at the element center. long:true performs a long '
      + 'click. performed:false means nothing fired — do NOT treat the step as done; re-read with '
      + 'android_ui_tree and pick another route. The user approves this action class once per app run '
      + '(notification prompt); the target is re-checked after approval and refused when the screen moved '
      + '(A11Y_TARGET_MOVED) or the same element keeps failing (A11Y_LOOP_GUARD).',
    parameters: {
      index: { type: 'integer', description: 'Element index from the latest android_ui_tree.' },
      text: { type: 'string', description: 'Exact text or content description of the element (case-insensitive) when you have no snapshot.' },
      viewId: { type: 'string', description: 'View id of the element, e.g. android:id/button1.' },
      long: { type: 'boolean', description: 'true = long click (default false).' },
      snapshotId: { type: 'integer', required: true, description: 'Snapshot id the index came from (android_ui_tree); fails with A11Y_SNAPSHOT_REQUIRED when missing and A11Y_STALE_SNAPSHOT when stale.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          performed: { type: 'boolean', required: true },
          method: { type: 'string', required: true, enum: ['action', 'ancestor', 'gesture'] },
          target: { type: 'string', required: true },
          after: AFTER,
        },
      },
      render: (_args, v) => [{ type: 'text', text: `${v.performed ? 'Clicked' : 'CLICK NOT PERFORMED —'} ${v.target} (via ${v.method}). ${afterLine(v.after)}` }],
    },
    endpoint: 'a11y/click',
    timeoutMs: GATED_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `${args.long ? 'Long click' : 'Click'} ${args.index ?? args.text ?? args.viewId ?? ''}`.trim(), kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_ui_set_text',
    description:
      'Replace the text of an editable field in the app currently in front (index from the latest '
      + 'android_ui_tree with its snapshotId, or its view id). The field must be editable; focus it with '
      + 'android_ui_click first if the app clears input on focus. performed:false / A11Y_SET_TEXT_FAILED '
      + 'means the text was NOT written — do not treat the field as filled. The user approves this action '
      + 'class once per app run.',
    parameters: {
      index: { type: 'integer', description: 'Element index from the latest android_ui_tree.' },
      viewId: { type: 'string', description: 'View id of the editable element, e.g. com.example:id/search.' },
      text: { type: 'string', required: true, description: 'Full replacement text.' },
      snapshotId: { type: 'integer', description: 'Snapshot id the index came from (android_ui_tree); required for index targeting; fails with A11Y_STALE_SNAPSHOT when stale.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          performed: { type: 'boolean', required: true },
          target: { type: 'string', required: true },
          after: AFTER,
        },
      },
      render: (_args, v) => [{ type: 'text', text: `${v.performed ? 'Set text on' : 'SET TEXT NOT PERFORMED —'} ${v.target}. ${afterLine(v.after)}` }],
    },
    endpoint: 'a11y/set_text',
    timeoutMs: GATED_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Type into ${args.index ?? args.viewId ?? 'field'}`, kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_ui_scroll',
    description:
      'Scroll the list/container in front: up, down, left or right. Uses the scrollable element at '
      + 'index (from the latest android_ui_tree) or, when omitted, the largest scrollable container '
      + 'on screen; falls back to a swipe gesture. The user approves this action class once per '
      + 'app run.',
    parameters: {
      direction: { type: 'string', required: true, enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction.' },
      index: { type: 'integer', description: 'Scrollable element index from the latest android_ui_tree; omit for auto-detect.' },
      snapshotId: { type: 'integer', description: 'Snapshot the index came from; fails with A11Y_STALE_SNAPSHOT when stale.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          performed: { type: 'boolean', required: true },
          method: { type: 'string', required: true, enum: ['action', 'gesture'] },
          after: AFTER,
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Scrolled ${v.performed ? '' : '(failed) '}(via ${v.method}). ${afterLine(v.after)}` }],
    },
    endpoint: 'a11y/scroll',
    timeoutMs: GATED_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Scroll ${args.direction}`, kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_ui_gesture',
    description:
      'Perform a straight multi-point stroke on the screen (swipe, drag, fling) when no element '
      + 'accepts the action: a notification-shade pull, a carousel swipe, a slider drag. Points are '
      + 'screen pixels from android_ui_tree bounds; the stroke starts at points[0] and passes '
      + 'through the rest in order. Single stroke only. The user approves this action class once '
      + 'per app run.',
    parameters: {
      points: {
        type: 'array',
        required: true,
        description: '2-10 screen points in stroke order, e.g. a swipe up = [{x:630,y:2200},{x:630,y:900}].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            x: { type: 'number', required: true },
            y: { type: 'number', required: true },
          },
        },
      },
      durationMs: { type: 'integer', description: 'Total stroke duration in ms (default 300; 50-10000). Longer = slower, more like a drag.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          performed: { type: 'boolean', required: true },
          durationMs: { type: 'integer', required: true },
          after: AFTER,
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Gesture ${v.performed ? 'completed' : 'cancelled'} in ${v.durationMs}ms. ${afterLine(v.after)}` }],
    },
    endpoint: 'a11y/gesture',
    timeoutMs: GATED_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Gesture · ${Array.isArray(args.points) ? args.points.length : '?'} points`, kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_ui_key',
    description:
      'Press a system-wide key/action: back, home, recents (app switcher), notifications (open the '
      + 'shade), quick_settings, or lock_screen. Use back instead of hunting for an on-screen back '
      + 'button. Cannot unlock a locked device. The user approves this action class once per app run.',
    parameters: {
      action: { type: 'string', required: true, enum: ['back', 'home', 'recents', 'notifications', 'quick_settings', 'lock_screen'], description: 'Global action to perform.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          performed: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          after: AFTER,
        },
      },
      render: (_args, v) => [{ type: 'text', text: `${v.action}: ${v.performed ? 'done' : 'not performed'}. ${afterLine(v.after)}` }],
    },
    endpoint: 'a11y/key',
    timeoutMs: GATED_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Key · ${args.action}`, kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_ui_screenshot',
    description:
      'Capture the current screen to a PNG inside the workspace and return its absolute path; then '
      + 'look at it with read_image or analyze_image. Needs the user to approve device control for '
      + 'this app run. Secure windows (banking, video) come out black. Use scale below 1 on large '
      + 'screens to shrink the image.',
    parameters: {
      scale: { type: 'number', description: 'Downscale factor 0.1-1.0 (default 1.0), e.g. 0.5 halves width and height.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          relativePath: { type: 'string', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          bytes: { type: 'integer', required: true },
          foregroundPackage: { type: 'string', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Screenshot saved: ${v.path} (${v.width}x${v.height}, ${Math.round(v.bytes / 1024)} KB, ${v.foregroundPackage}). View it with read_image or analyze_image using this exact path.` }],
    },
    endpoint: 'a11y/screenshot',
    timeoutMs: GATED_TIMEOUT_MS,
    presentCall: () => ({ card: 'generic', title: 'Screenshot', kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_notification_wait',
    description:
      'Block until the chosen app posts a notification, then return it. Use this when an app '
      + 'signals completion by notification ("export finished", "backup done") — it is far more '
      + 'reliable than re-reading the screen. Only notifications posted AFTER the call started '
      + 'count; received:false means nothing arrived within the timeout (the task may still be '
      + 'running — do not report it as done). Requires the user to grant notification access '
      + '(系统设置 → 通知 → 通知使用权 → DSH 通知读取); DSH keeps recent notifications in memory '
      + 'only and never replies to them.',
    parameters: {
      package: { type: 'string', required: true, description: 'Only wait for notifications from this app, e.g. com.example.exporter.' },
      contains: { type: 'string', description: 'Only accept a notification whose title or body contains this text (case-insensitive).' },
      timeoutMs: { type: 'integer', description: 'How long to wait, ms (default 20000, max 120000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          received: { type: 'boolean', required: true },
          package: { type: 'string', required: true },
          title: { type: 'string' },
          text: { type: 'string' },
          postTime: { type: 'integer' },
          waitedMs: { type: 'integer', required: true },
        },
      },
      render: (_args, v) => [{
        type: 'text',
        text: v.received
          ? `Notification from ${v.package}: "${v.title}" — ${v.text} (arrived within ${v.waitedMs}ms).`
          : `No matching notification from ${v.package} within ${v.waitedMs}ms — do NOT assume the task finished; check the screen or wait again.`,
      }],
    },
    endpoint: 'notify/wait',
    timeoutMs: 150_000,
    presentCall: args => ({ card: 'generic', title: `Wait for notification from ${args.package ?? ''}`.trim(), kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_media_control',
    description:
      'Control the active media session: play, pause, toggle, stop, next or previous. Works on '
      + 'whatever player currently owns the session (Spotify, a video app, a podcast player); '
      + 'optionally target one app by package. Requires notification access (the same grant as '
      + 'android_notification_wait) and the user approves media control once per app run.',
    parameters: {
      action: { type: 'string', required: true, enum: ['play', 'pause', 'toggle', 'stop', 'next', 'previous'], description: 'Transport action.' },
      package: { type: 'string', description: 'Only control this app’s session (omit for the most recent active session).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          controlled: { type: 'boolean', required: true },
          package: { type: 'string', required: true },
          action: { type: 'string', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `${v.action} sent to ${v.package} (media session).` }],
    },
    endpoint: 'media/control',
    timeoutMs: GATED_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Media ${args.action}`, kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_calendar_insert',
    description:
      'Open the calendar’s event editor with the fields pre-filled (ACTION_INSERT). Nothing is '
      + 'saved: the user reviews and taps save in the calendar app — the only public API for '
      + 'this. Times are epoch milliseconds.',
    parameters: {
      title: { type: 'string', required: true, description: 'Event title.' },
      startMs: { type: 'integer', required: true, description: 'Start time, epoch milliseconds.' },
      endMs: { type: 'integer', description: 'End time, epoch milliseconds (default start + 1 hour).' },
      allDay: { type: 'boolean', description: 'All-day event (default false).' },
      description: { type: 'string', description: 'Event notes.' },
      location: { type: 'string', description: 'Event location.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          opened: { type: 'boolean', required: true },
          title: { type: 'string', required: true },
          startMs: { type: 'integer', required: true },
          endMs: { type: 'integer', required: true },
          allDay: { type: 'boolean', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Calendar editor opened: "${v.title}" (${new Date(v.startMs).toISOString()} → ${new Date(v.endMs).toISOString()}${v.allDay ? ', all day' : ''}). Not saved yet — the user confirms in the calendar app.` }],
    },
    endpoint: 'calendar/insert',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `New event: ${args.title ?? ''}`.trim(), kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_email_compose',
    description:
      'Open a mail compose draft pre-filled (ACTION_SENDTO + mailto:). Only mail apps handle it; '
      + 'the draft is never auto-sent. For attachments, pick the file first and use '
      + 'android_share_file with the mail app’s package instead.',
    parameters: {
      to: { type: 'array', description: 'To recipients.', items: { type: 'string' } },
      cc: { type: 'array', description: 'CC recipients.', items: { type: 'string' } },
      bcc: { type: 'array', description: 'BCC recipients.', items: { type: 'string' } },
      subject: { type: 'string', description: 'Subject line.' },
      body: { type: 'string', description: 'Draft body.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          opened: { type: 'boolean', required: true },
          recipients: { type: 'integer', required: true },
          subject: { type: 'string' },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Mail draft opened (${v.recipients} recipient${v.recipients === 1 ? '' : 's'}${v.subject ? `, subject "${v.subject}"` : ''}). Not sent — the user reviews in the mail app.` }],
    },
    endpoint: 'email/compose',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Mail draft${args.subject ? `: ${args.subject}` : ''}`.trim(), kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_share_file',
    description:
      'Hand a file the user already picked (android_pick_file, stored under picked/) to another '
      + 'app via ACTION_SEND. Without packageName the system share sheet opens; with it the send '
      + 'intent goes straight to that app. The receiving app gets a read-only grant for this one '
      + 'file and nothing else.',
    parameters: {
      path: { type: 'string', required: true, description: 'Picked file name or picked/<name>, e.g. picked/report.pdf.' },
      packageName: { type: 'string', description: 'Target app package; validate with android_list_share_targets first. Omit for the share sheet.' },
      mimeType: { type: 'string', description: 'Override the MIME type (default: guessed from the extension).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          shared: { type: 'boolean', required: true },
          file: { type: 'string', required: true },
          mimeType: { type: 'string', required: true },
          packageName: { type: 'string' },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Shared ${v.file} (${v.mimeType})${v.packageName ? ` to ${v.packageName}` : ' via the share sheet'}. The send is not automatic — the target app shows its own compose/preview UI.` }],
    },
    endpoint: 'share/file',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Share file ${args.path ?? ''}`.trim(), kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_ui_editor_action',
    description:
      'Commit text or trigger the focused field’s declared action (search/go/done/next/previous/'
      + 'send) through the accessibility editor channel (Android 13+). This reaches editors that '
      + 'refuse android_ui_set_text (some WebView inputs) because it uses the same channel as the '
      + 'soft keyboard. The field must already have focus; the user approves this action class once '
      + 'per app run.',
    parameters: {
      kind: { type: 'string', required: true, enum: ['text', 'action'], description: 'text = commit the given text; action = press the editor action.' },
      text: { type: 'string', description: 'Text to commit when kind=text.' },
      action: { type: 'string', enum: ['search', 'go', 'done', 'next', 'previous', 'send'], description: 'Editor action when kind=action.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          performed: { type: 'boolean', required: true },
          kind: { type: 'string', required: true },
          action: { type: 'string' },
          after: AFTER,
        },
      },
      render: (_args, v) => [{ type: 'text', text: `${v.kind === 'text' ? 'Committed text to' : `Pressed "${v.action}" on`} the focused field. ${afterLine(v.after)}` }],
    },
    endpoint: 'a11y/editor_action',
    timeoutMs: GATED_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: args.kind === 'text' ? 'Editor: commit text' : `Editor action: ${args.action ?? ''}`.trim(), kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_ui_wait',
    description:
      'Wait until the screen reaches a condition, then return. type=foreground: the named package '
      + 'comes to front. type=appear/disappear: an element matching contains or viewId appears or '
      + 'disappears. type=text_equals: an element’s text equals the expected value. The current '
      + 'state is checked first, then again on UI events with a bounded poll floor — use this '
      + 'instead of guessing a sleep after tapping search/save. met:false means the timeout '
      + 'expired: do NOT treat the condition as satisfied. A user stop-control cancels at once.',
    parameters: {
      type: { type: 'string', required: true, enum: ['foreground', 'appear', 'disappear', 'text_equals'], description: 'Condition kind.' },
      package: { type: 'string', description: 'Package for type=foreground, e.g. com.android.settings.' },
      contains: { type: 'string', description: 'Case-insensitive substring over text/description/view id (appear/disappear).' },
      viewId: { type: 'string', description: 'View id for appear/disappear (short form or package:id/name).' },
      textEquals: { type: 'string', description: 'Exact (case-insensitive) element text for text_equals.' },
      timeoutMs: { type: 'integer', description: 'Wait budget in ms (default 15000, max 60000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          met: { type: 'boolean', required: true },
          type: { type: 'string', required: true },
          waitedMs: { type: 'integer', required: true },
          polls: { type: 'integer', required: true },
          foregroundPackage: { type: 'string', required: true },
          element: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, v) => [{
        type: 'text',
        text: v.met
          ? `Condition "${v.type}" met after ${v.waitedMs}ms (${v.polls} checks)${v.element ? ` — ${v.element}` : ''}.`
          : `Condition "${v.type}" NOT met after ${v.waitedMs}ms${v.truncated ? ' (zoom-out tree truncated: absence may be unverifiable)' : ''} — do not assume it happened; re-read with android_ui_tree.`,
      }],
    },
    endpoint: 'a11y/wait',
    timeoutMs: 150_000,
    presentCall: args => ({ card: 'generic', title: `Wait · ${args.type ?? ''}${args.package ? ` ${args.package}` : ''}${args.contains ? ` "${args.contains}"` : ''}`.trim(), kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_workspace_pick',
    description:
      'Ask the user to pick a directory through the system picker (SAF), persisting read/write '
      + 'access to it for DSH. Returns an opaque handle the other workspace tools require. '
      + 'Picking again replaces the previous grant; cancelling leaves it unchanged. This uses the '
      + 'Storage Access Framework only — no all-files permission, nothing outside the chosen '
      + 'directory is reachable.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          picked: { type: 'boolean', required: true },
          handle: { type: 'string' },
          displayName: { type: 'string' },
          writable: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
      render: (_args, v) => [{
        type: 'text',
        text: v.picked
          ? `Directory granted: ${v.displayName} (${v.writable ? 'read/write' : 'read-only'}), handle ${v.handle}. Use this handle with android_workspace_list/read/write.`
          : 'No directory chosen — the previous grant (if any) is unchanged.',
      }],
    },
    endpoint: 'workspace/pick',
    timeoutMs: 130_000,
    presentCall: () => ({ card: 'generic', title: 'Pick workspace directory', kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_workspace_list',
    description:
      'List the entries at the root of the user-granted workspace directory. Requires a handle '
      + 'from android_workspace_pick; entries report name, MIME type, size and directory flag.',
    parameters: {
      handle: { type: 'string', description: 'Handle returned by android_workspace_pick (omit only when certain the grant is unchanged).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          handle: { type: 'string', required: true },
          displayName: { type: 'string', required: true },
          writable: { type: 'boolean', required: true },
          count: { type: 'integer', required: true },
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                mimeType: { type: 'string', required: true },
                sizeBytes: { type: 'integer', required: true },
                lastModified: { type: 'integer', required: true },
                directory: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, v) => {
        const lines = v.entries.slice(0, 100).map(e =>
          `${e.directory ? '[dir] ' : ''}${e.name}${e.directory ? '' : ` (${e.sizeBytes} B, ${e.mimeType})`}`)
        return [{ type: 'text', text: `Workspace ${v.displayName} (${v.writable ? 'read/write' : 'read-only'}), ${v.count} entries:\n${lines.join('\n')}` }]
      },
    },
    endpoint: 'workspace/list',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    presentCall: () => ({ card: 'generic', title: 'List workspace', kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_workspace_read',
    description:
      'Read a file at the root of the user-granted workspace directory as UTF-8 text. Files '
      + 'above maxBytes (default 512 KiB, hard cap 2 MiB) are refused rather than truncated.',
    parameters: {
      handle: { type: 'string', description: 'Handle from android_workspace_pick.' },
      name: { type: 'string', required: true, description: 'File name exactly as listed by android_workspace_list.' },
      maxBytes: { type: 'integer', description: 'Read cap in bytes (default 524288, max 2097152).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          mimeType: { type: 'string', required: true },
          sizeBytes: { type: 'integer', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Read ${v.name} (${v.sizeBytes} B, ${v.mimeType}):\n${v.text}` }],
    },
    endpoint: 'workspace/read',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Read workspace file ${args.name ?? ''}`.trim(), kind: 'read' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_workspace_write',
    description:
      'Create a text file (UTF-8) at the root of the user-granted workspace directory, or replace '
      + 'an existing one when overwrite:true is explicit — a same-name file is never silently '
      + 'clobbered. Fails cleanly on a read-only grant.',
    parameters: {
      handle: { type: 'string', description: 'Handle from android_workspace_pick.' },
      name: { type: 'string', required: true, description: 'File name (no path separators; root level only).' },
      text: { type: 'string', required: true, description: 'Full file content (UTF-8).' },
      overwrite: { type: 'boolean', description: 'Replace an existing same-name file (default false).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          written: { type: 'boolean', required: true },
          name: { type: 'string', required: true },
          sizeBytes: { type: 'integer', required: true },
          overwritten: { type: 'boolean', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: `Wrote ${v.name} (${v.sizeBytes} B)${v.overwritten ? ', replacing the previous file' : ''}.` }],
    },
    endpoint: 'workspace/write',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    presentCall: args => ({ card: 'generic', title: `Write workspace file ${args.name ?? ''}`.trim(), kind: 'other' }),
  }))

  ctx.tools.register(bridgeTool({
    name: 'android_shell',
    description:
      'Run ONE shell command line with adb-shell privileges (uid 2000) through Shizuku — pm grant, '
      + 'appops, settings, input, uiautomator dump, screencap, am, dumpsys, cmd. Not root: other '
      + 'apps\' private data and system partitions stay out of reach. Needs Shizuku installed, '
      + 'running and authorized for DSH (it stops on reboot; see android_ui_status), and the user '
      + 'approves commands on the device until they choose "always allow" for this app run. '
      + 'stdout/stderr are capped at 256 KB each; longer output is saved under workspace shell/.',
    parameters: {
      command: { type: 'string', required: true, description: 'One shell command line (pipes and && allowed), run from / as the shell user.' },
      timeoutMs: { type: 'integer', description: 'Command budget in ms (default 30000, max 120000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          stdout: STREAM,
          stderr: STREAM,
          exitCode: { type: 'integer', required: true },
          timedOut: { type: 'boolean', required: true },
          durationMs: { type: 'integer', required: true },
        },
      },
      presentationMeta: (_args, value) => ({ exitCode: value.exitCode, timedOut: value.timedOut }),
      render: (args, v) => [{
        type: 'text',
        text: `$ ${args.command}\n${streamText(v.stdout, 'stdout')}${streamText(v.stderr, 'stderr')}[exit ${v.exitCode}${v.timedOut ? ' · timed out' : ''} · ${v.durationMs}ms]`,
      }],
    },
    endpoint: 'shell/run',
    timeoutMs: SHELL_TIMEOUT_MS,
    presentCall: args => ({ card: 'terminal', title: String(args.command ?? '').replace(/\s+/g, ' ').slice(0, 200), description: 'adb shell via Shizuku (uid 2000)', cwd: '/' }),
    presentResult: (_args, result) => {
      const meta = result.meta
      const extra = meta && typeof meta === 'object' && !Array.isArray(meta)
        ? (meta.timedOut ? { signal: 'timeout' } : { exitCode: meta.exitCode })
        : {}
      return {
        card: 'terminal',
        output: result.content.filter(c => c.type === 'text').map(c => c.text).join('\n'),
        ...extra,
      }
    },
  }))
}
