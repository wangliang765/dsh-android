/* dsh-plugin-toggle browser control: grafts a hot enable/disable switch onto
 * every plugin-list card (`[data-plugin-entry]`) and offers the same state in
 * a floating panel on any page. Talks to the owning plugin's own HTTP routes;
 * external plugins cannot join the compiled typert remote registry. */
(() => {
  'use strict'

  const API = '/dsh-plugin-toggle'
  const CARD_SELECTOR = '[data-plugin-entry]'
  const PANEL_POLL_MS = 8000

  let entries = []
  let selfId = null
  let panelOpen = false
  let panelTimer = null

  /* ── api ─────────────────────────────────────────────────────────────── */

  async function fetchList() {
    const res = await fetch(API + '/list', { headers: { accept: 'application/json' } })
    if (!res.ok) throw new Error('list request failed: HTTP ' + res.status)
    const data = await res.json()
    entries = Array.isArray(data.entries) ? data.entries : []
    selfId = typeof data.self === 'string' ? data.self : null
  }

  async function postSet(entryId, enabled) {
    const res = await fetch(API + '/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entryId: entryId, enabled: enabled }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || ('set request failed: HTTP ' + res.status))
    return data
  }

  /* ── toast ───────────────────────────────────────────────────────────── */

  function toast(message, isError) {
    const el = document.createElement('div')
    el.className = 'pt-toast' + (isError ? ' pt-toast-error' : '')
    el.textContent = message
    document.body.appendChild(el)
    setTimeout(() => el.remove(), 4500)
  }

  /* ── switch ──────────────────────────────────────────────────────────── */

  function shortName(moduleName) {
    const parts = String(moduleName || '').split('/')
    return parts[parts.length - 1] || moduleName
  }

  function syncSwitch(sw) {
    const entry = entries.find((candidate) => candidate.entryId === sw.dataset.entry)
    if (!entry) {
      sw.disabled = true
      sw.setAttribute('aria-checked', 'false')
      sw.title = 'unknown entry'
      return
    }
    sw.disabled = entry.protected
    sw.setAttribute('aria-checked', entry.enabled ? 'true' : 'false')
    sw.title = entry.protected
      ? entry.entryId + ' — protected, cannot be toggled here'
      : entry.entryId + ' — ' + (entry.enabled ? 'enabled' : 'disabled')
  }

  function makeSwitch(entryId) {
    const sw = document.createElement('button')
    sw.type = 'button'
    sw.className = 'pt-switch'
    sw.setAttribute('role', 'switch')
    sw.dataset.entry = entryId
    sw.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      toggle(entryId)
    })
    syncSwitch(sw)
    return sw
  }

  function renderAllSwitches() {
    document.querySelectorAll('.pt-switch').forEach(syncSwitch)
  }

  /* ── graft onto plugin-list cards ────────────────────────────────────── */

  function graftCards() {
    document.querySelectorAll(CARD_SELECTOR).forEach((card) => {
      if (card.hasAttribute('data-pt-bound')) return
      const entryId = card.getAttribute('data-plugin-entry')
      if (!entryId) return
      card.setAttribute('data-pt-bound', 'true')
      card.appendChild(makeSwitch(entryId))
    })
    renderAllSwitches()
  }

  /* ── toggle action ───────────────────────────────────────────────────── */

  async function toggle(entryId) {
    const entry = entries.find((candidate) => candidate.entryId === entryId)
    if (!entry || entry.protected) return
    const enabling = !entry.enabled
    if (!enabling) {
      const isSelf = entryId === selfId
      const warning = isSelf
        ? 'Disable the hot-toggle plugin itself? After it stops, re-enabling requires editing plugin-toggles.json (or reinstalling the patch row).'
        : 'Disable plugin "' + shortName(entry.moduleName) + '" (' + entryId + ')? Active sessions depending on it may be affected.'
      if (!window.confirm(warning)) return
    }
    const switches = [...document.querySelectorAll('.pt-switch[data-entry="' + entryId + '"]')]
    switches.forEach((sw) => { sw.dataset.pending = 'true' })
    try {
      await postSet(entryId, enabling)
      if (!enabling && entryId === selfId) {
        toast('Hot-toggle plugin disabled. Recover by removing "' + entryId + '" from plugin-toggles.json.', false)
        entries = entries.filter((candidate) => candidate.entryId !== entryId)
        renderAllSwitches()
        renderPanel()
        return
      }
      await fetchList()
      graftCards()
      renderAllSwitches()
      renderPanel()
      toast(entryId + (enabling ? ' enabled' : ' disabled'), false)
    } catch (error) {
      toast(error.message, true)
      fetchList().then(() => { renderAllSwitches(); renderPanel() }).catch(() => {})
    } finally {
      switches.forEach((sw) => { delete sw.dataset.pending })
    }
  }

  /* ── floating panel ──────────────────────────────────────────────────── */

  let panel = null
  let panelList = null
  let panelFilter = null

  function buildFab() {
    const fab = document.createElement('button')
    fab.type = 'button'
    fab.className = 'pt-fab'
    fab.title = 'Plugin hot toggle'
    fab.textContent = '\uD83D\uDD0C'
    fab.addEventListener('click', () => {
      if (panelOpen) closePanel()
      else openPanel()
    })
    document.body.appendChild(fab)

    panel = document.createElement('div')
    panel.className = 'pt-panel'
    panel.hidden = true

    const header = document.createElement('div')
    header.className = 'pt-panel-header'
    const title = document.createElement('strong')
    title.textContent = 'Plugin hot toggle'
    const actions = document.createElement('span')
    const refresh = document.createElement('button')
    refresh.type = 'button'
    refresh.className = 'pt-mini-btn'
    refresh.title = 'Refresh'
    refresh.textContent = '\u21BB'
    refresh.addEventListener('click', () => refreshPanel(true))
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'pt-mini-btn'
    close.title = 'Close'
    close.textContent = '\u2715'
    close.addEventListener('click', closePanel)
    actions.appendChild(refresh)
    actions.appendChild(close)
    header.appendChild(title)
    header.appendChild(actions)

    panelFilter = document.createElement('input')
    panelFilter.type = 'search'
    panelFilter.className = 'pt-panel-filter'
    panelFilter.placeholder = 'Filter by id or module…'
    panelFilter.addEventListener('input', renderPanel)

    panelList = document.createElement('div')
    panelList.className = 'pt-panel-list'

    panel.appendChild(header)
    panel.appendChild(panelFilter)
    panel.appendChild(panelList)
    document.body.appendChild(panel)
  }

  function renderPanel() {
    if (!panelList) return
    const query = (panelFilter.value || '').trim().toLowerCase()
    panelList.textContent = ''
    const rows = entries.filter((entry) => !query
      || entry.entryId.toLowerCase().includes(query)
      || String(entry.moduleName).toLowerCase().includes(query))
    if (!rows.length) {
      const empty = document.createElement('div')
      empty.className = 'pt-panel-empty'
      empty.textContent = entries.length ? 'No match.' : 'No entries loaded.'
      panelList.appendChild(empty)
      return
    }
    for (const entry of rows) {
      const row = document.createElement('div')
      row.className = 'pt-row'
      const label = document.createElement('div')
      label.className = 'pt-row-label'
      const name = document.createElement('span')
      name.className = 'pt-row-name'
      name.textContent = shortName(entry.moduleName)
      name.title = String(entry.moduleName)
      const id = document.createElement('code')
      id.className = 'pt-row-id'
      id.textContent = entry.entryId
      label.appendChild(name)
      label.appendChild(id)
      row.appendChild(label)
      row.appendChild(makeSwitch(entry.entryId))
      panelList.appendChild(row)
    }
  }

  async function refreshPanel(notifyFailure) {
    try {
      await fetchList()
      graftCards()
      renderAllSwitches()
      renderPanel()
    } catch (error) {
      if (notifyFailure) toast(error.message, true)
    }
  }

  function openPanel() {
    panelOpen = true
    panel.hidden = false
    refreshPanel(true)
    panelTimer = setInterval(() => refreshPanel(false), PANEL_POLL_MS)
  }

  function closePanel() {
    panelOpen = false
    panel.hidden = true
    if (panelTimer !== null) {
      clearInterval(panelTimer)
      panelTimer = null
    }
  }

  /* ── styles ──────────────────────────────────────────────────────────── */

  function injectStyle() {
    const style = document.createElement('style')
    style.textContent = [
      '.pt-switch { position: relative; width: 34px; height: 20px; padding: 0; border-radius: 999px;',
      '  border: 1px solid rgba(128,128,128,.45); background: rgba(128,128,128,.28);',
      '  cursor: pointer; transition: background .15s ease; flex: none; }',
      '.pt-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px;',
      '  border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.35);',
      '  transition: transform .15s ease; }',
      '.pt-switch[aria-checked="true"] { background: #3b82f6; border-color: #3b82f6; }',
      '.pt-switch[aria-checked="true"]::after { transform: translateX(14px); }',
      '.pt-switch:disabled { opacity: .4; cursor: not-allowed; }',
      '.pt-switch[data-pending] { opacity: .55; pointer-events: none; }',
      'li[data-plugin-entry][data-pt-bound] { position: relative; padding-right: 60px !important; }',
      'li[data-plugin-entry][data-pt-bound] > .pt-switch { position: absolute; right: 14px; top: 13px; z-index: 1; }',
      '.pt-fab { position: fixed; right: 18px; bottom: 18px; z-index: 9998; width: 42px; height: 42px;',
      '  border-radius: 50%; border: 1px solid rgba(128,128,128,.35); background: rgba(255,255,255,.92);',
      '  color: #111; font-size: 18px; cursor: pointer; box-shadow: 0 2px 10px rgba(0,0,0,.25); }',
      '.pt-panel { position: fixed; right: 18px; bottom: 70px; z-index: 9998; width: 360px; max-width: calc(100vw - 36px);',
      '  max-height: min(520px, 70vh); display: flex; flex-direction: column;',
      '  background: #ffffff; color: #16181d; border: 1px solid rgba(128,128,128,.35);',
      '  border-radius: 10px; box-shadow: 0 6px 28px rgba(0,0,0,.3); font-size: 13px; }',
      '/* The explicit display above beats the UA [hidden] rule, so hidden must win explicitly. */',
      '.pt-panel[hidden] { display: none !important; }',
      '.pt-panel-header { display: flex; align-items: center; justify-content: space-between;',
      '  padding: 10px 12px; border-bottom: 1px solid rgba(128,128,128,.25); }',
      '.pt-mini-btn { border: 1px solid rgba(128,128,128,.35); background: transparent; color: inherit;',
      '  border-radius: 6px; width: 26px; height: 26px; margin-left: 6px; cursor: pointer; font-size: 13px; }',
      '.pt-panel-filter { margin: 8px 12px 4px; padding: 5px 8px; border-radius: 6px;',
      '  border: 1px solid rgba(128,128,128,.35); background: transparent; color: inherit; }',
      '.pt-panel-list { overflow-y: auto; padding: 4px 12px 10px; }',
      '.pt-panel-empty { padding: 12px 0; opacity: .7; }',
      '.pt-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 0;',
      '  border-bottom: 1px solid rgba(128,128,128,.15); }',
      '.pt-row:last-child { border-bottom: none; }',
      '.pt-row-label { min-width: 0; display: flex; flex-direction: column; gap: 2px; }',
      '.pt-row-name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.pt-row-id { font-size: 11px; opacity: .65; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.pt-toast { position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%); z-index: 9999;',
      '  max-width: 80vw; padding: 9px 14px; border-radius: 8px; font-size: 13px;',
      '  background: rgba(23,25,31,.92); color: #fff; box-shadow: 0 4px 16px rgba(0,0,0,.3);',
      '  animation: pt-toast-in .18s ease; }',
      '.pt-toast-error { background: rgba(153,27,27,.94); }',
      '@keyframes pt-toast-in { from { opacity: 0; transform: translate(-50%, 8px); } to { opacity: 1; transform: translate(-50%, 0); } }',
      'body[data-ds-dark-theme] .pt-fab { background: rgba(31,35,44,.92); color: #e6e8ee; }',
      'body[data-ds-dark-theme] .pt-panel { background: #1f232c; color: #e6e8ee; }',
      'body[data-ds-dark-theme] .pt-switch::after { background: #d7dae2; }',
    ].join('\n')
    document.head.appendChild(style)
  }

  /* ── init ────────────────────────────────────────────────────────────── */

  function init() {
    injectStyle()
    graftCards()
    buildFab()
    refreshPanel(false)

    let scheduled = false
    const observer = new MutationObserver(() => {
      if (scheduled) return
      scheduled = true
      requestAnimationFrame(() => {
        scheduled = false
        graftCards()
      })
    })
    observer.observe(document.documentElement, { childList: true, subtree: true })
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
})()
