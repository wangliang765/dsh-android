/**
 * dsh-plugin-toggle — hot enable/disable of DeepSeek Harness loader entries
 * from the browser, persisted across restarts.
 *
 * Mechanism:
 * - The Cordis Loader's `Entry.update()` is the first-class hot-reload
 *   primitive: `{ disabled: true }` disposes the entry's fiber, `{ disabled:
 *   null }` re-imports and starts it. This plugin exposes that primitive over
 *   two webServer routes (`/dsh-plugin-toggle/list`, `/dsh-plugin-toggle/set`)
 *   because external plugins cannot join the compiled typert remote registry.
 * - Disabled ids persist to `plugin-toggles.json` in the profile directory
 *   (the Loader's `ctx.baseUrl`). On boot the plugin re-applies them. The
 *   shipped patch row injects `loader` with `await: true` so apply is deferred
 *   past the first loader idle window, but composition still proceeds in waves
 *   and can re-apply rows after apply runs, so a settle loop re-disables each
 *   persisted id until it stays disabled (see the restore block in apply).
 * - A `protected` list refuses rows whose disable would brick the Web surface
 *   (recovery would need a file edit). The list is deployment config.
 * - When `config.control` is on, a client script is injected into every index
 *   response. It grafts a switch onto each plugin-list card (stable
 *   `data-plugin-entry` attribute) and adds a floating panel for the same
 *   state on any page.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

export const name = 'dsh-plugin-toggle'

export const inject = ['loader', 'webServer']

const ROUTE_PREFIX = '/dsh-plugin-toggle'
const TOGGLES_FILENAME = 'plugin-toggles.json'
const BODY_LIMIT = 8192

/**
 * Rows whose disable breaks the Web surface beyond in-page recovery: the HTTP
 * carrier, the startup-flags provider it injects, the dist fallback owner, the
 * API dispatch face, the browser transport / module table / remote assembly,
 * and the two cordis runners. Refused by default; `config.protected` is the
 * deployment-tunable guard. Entries list bare row ids: a profile tree composes
 * under an include carrier, so full entry ids grow a tree prefix (such as
 * `include:webserver`), and matching accepts either form.
 */
const DEFAULT_PROTECTED = [
  'webserver',
  'web-startup',
  'web-runtime',
  'api-gateway',
  'connection',
  'api-remotes',
  'modules',
  'client-runtime',
  'cordis-host-runner',
  'cordis-client-runner',
]

/** Runtime mirror of Cordis's FiberState const enum (0..5, DISPOSED → null). */
const FIBER_PHASE = { 0: 'pending', 1: 'loading', 2: 'active', 3: 'failed', 4: null, 5: 'unloading' }

export const Config = z.object({
  /** Row ids (or full entry ids) the set route refuses to toggle. */
  protected: z.array(z.string()).default(DEFAULT_PROTECTED),
  /** Inject the browser control script into index responses. */
  control: z.boolean().default(true),
})

const CLIENT_SOURCE = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        reject(new Error('payload too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export async function apply(ctx, config) {
  const profileDir = fileURLToPath(ctx.baseUrl)
  const togglesPath = join(profileDir, TOGGLES_FILENAME)
  const selfEntryId = ctx.loader.locate() ?? null
  const protectedSet = new Set(config.protected)
  const isProtected = (entry) => protectedSet.has(entry.id) || protectedSet.has(entry.options.id)
  const log = ctx.logger ? ctx.logger('plugin-toggle') : console

  const readToggles = () => {
    try {
      const parsed = JSON.parse(readFileSync(togglesPath, 'utf8'))
      const disabled = Array.isArray(parsed.disabled) ? parsed.disabled : []
      return new Set(disabled.filter((id) => typeof id === 'string'))
    } catch (error) {
      if (error.code !== 'ENOENT') {
        log.warn(`ignoring unreadable ${TOGGLES_FILENAME}: ${error.message}`)
      }
      return new Set()
    }
  }

  const writeToggles = (toggles) => {
    writeFileSync(togglesPath, JSON.stringify({ disabled: [...toggles].sort() }, null, 2) + '\n')
  }

  // Boot: re-apply persisted disables.
  //
  // Two hazards make a one-shot pass insufficient. First, the `loader:
  // { await: true }` intercept releases apply at the first idle window, but
  // composition proceeds in waves (includes resolve asynchronously, presets
  // mount per-session), so some persisted entries may not exist yet. Second,
  // while composition is still running, the include carrier re-applies its row
  // list and replaces each row's whole options object, wiping a runtime
  // disable already applied. The restore therefore enforces every persisted id
  // on an interval until each one has been observed disabled for several
  // consecutive passes (composition settled), re-disabling whenever a wave
  // re-enables it. The /set route edits the toggles file live, so each pass
  // re-reads the file and stops enforcing ids the user re-enabled meanwhile.
  const persisted = readToggles()
  const RESTORE_INTERVAL_MS = 500
  const RESTORE_STABLE_PASSES = 6
  // Keep re-disabling for at least this long after apply before trusting a
  // stable observation, so a late composition wave or config reload cannot
  // re-enable an entry right after we declared it restored.
  const RESTORE_MIN_VIGIL_MS = 15000
  const RESTORE_MAX_MS = 300000
  const pending = new Set(persisted)
  const stablePasses = new Map()
  const startedAt = Date.now()
  let warned = false

  const restorePass = async () => {
    const wanted = readToggles()
    for (const id of [...pending]) {
      if (!wanted.has(id)) pending.delete(id)
    }
    if (!pending.size) return
    for (const entry of ctx.loader.entries()) {
      if (!pending.has(entry.id)) continue
      if (entry.options.group) {
        pending.delete(entry.id)
        continue
      }
      if (entry.disabled) {
        const stable = (stablePasses.get(entry.id) ?? 0) + 1
        stablePasses.set(entry.id, stable)
        if (stable >= RESTORE_STABLE_PASSES && Date.now() - startedAt > RESTORE_MIN_VIGIL_MS) {
          pending.delete(entry.id)
          stablePasses.delete(entry.id)
        }
        continue
      }
      try {
        await entry.update({ disabled: true })
        stablePasses.set(entry.id, 0)
        log.info(`restored persisted disable: ${entry.id}`)
      } catch {
        // The entry may still be loading; the next pass retries.
        stablePasses.set(entry.id, 0)
      }
    }
  }

  if (pending.size) {
    await restorePass()
    if (pending.size) {
      const timer = setInterval(() => {
        restorePass().catch(() => {})
        if (!pending.size || Date.now() - startedAt > RESTORE_MAX_MS) {
          clearInterval(timer)
          if (pending.size) {
            log.warn(`gave up restoring after ${RESTORE_MAX_MS / 1000}s; never appeared: ${[...pending].join(', ')}`)
          }
          return
        }
        if (!warned && Date.now() - startedAt > 30000) {
          warned = true
          log.warn(`still waiting to restore: ${[...pending].join(', ')} (entry not present yet)`)
        }
      }, RESTORE_INTERVAL_MS)
      timer.unref?.()
      ctx.effect(() => () => clearInterval(timer))
    }
  }

  const snapshot = () => {
    const entries = []
    for (const entry of ctx.loader.entries()) {
      if (entry.options.group) continue
      entries.push({
        entryId: entry.id,
        moduleName: entry.options.name,
        enabled: !entry.disabled,
        fiberPhase: entry.fiber === undefined ? null : FIBER_PHASE[entry.fiber.state] ?? null,
        protected: isProtected(entry),
      })
    }
    return entries
  }

  const listRoute = ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/list`,
    handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'method not allowed' })
      }
      sendJson(res, 200, { entries: snapshot(), self: selfEntryId })
    },
  })

  const setRoute = ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/set`,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'method not allowed' })
      }
      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        return sendJson(res, 400, { error: 'expected a JSON body' })
      }
      const entryId = typeof body.entryId === 'string' ? body.entryId : ''
      const enabled = body.enabled
      if (typeof enabled !== 'boolean') {
        return sendJson(res, 400, { error: 'enabled must be a boolean' })
      }
      const entry = [...ctx.loader.entries()].find((candidate) => candidate.id === entryId)
      if (!entry || entry.options.group) {
        return sendJson(res, 404, { error: `unknown plugin entry "${entryId}"` })
      }
      if (isProtected(entry)) {
        return sendJson(res, 403, { error: `"${entryId}" is protected: disabling it would break the Web surface; edit config.protected to allow it` })
      }
      if (!entry.disabled === enabled) {
        return sendJson(res, 200, { entryId, enabled })
      }
      try {
        await entry.update({ disabled: enabled ? null : true })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return sendJson(res, 500, { error: `failed to ${enabled ? 'enable' : 'disable'} "${entryId}": ${detail}` })
      }
      // Persist after the runtime commit; the runtime state is the truth.
      const toggles = readToggles()
      if (enabled) toggles.delete(entryId)
      else toggles.add(entryId)
      try {
        writeToggles(toggles)
      } catch (error) {
        log.warn(`state committed but persistence failed for "${entryId}": ${error.message}`)
      }
      sendJson(res, 200, { entryId, enabled })
    },
  })

  const clientRoute = ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/client.js`,
    handler(_req, res) {
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(CLIENT_SOURCE)
    },
  })

  ctx.effect(() => {
    return () => {
      listRoute()
      setRoute()
      clientRoute()
    }
  })

  if (config.control !== false) {
    ctx.effect(() => ctx.webServer.tapIndex((html) => {
      const tag = `<script src="${ROUTE_PREFIX}/client.js" defer></script>`
      return html.includes('</body>') ? html.replace('</body>', `${tag}\n</body>`) : html
    }))
  }

  log.info(`ready: ${ROUTE_PREFIX}/list, ${ROUTE_PREFIX}/set, toggles file ${togglesPath}`)
}
