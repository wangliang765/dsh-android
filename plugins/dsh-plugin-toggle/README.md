# dsh-plugin-toggle

English | [中文](README.zh.md)

A DeepSeek Harness Web UI plugin: **hot-enable/disable plugins from the browser** — no restart, no hand-editing config files — with state that persists across restarts.

## Features

- **Switches on the plugin list page**: every card under Settings → Plugins → Plugin list gains a switch on its right edge, grafted onto the card's `data-plugin-entry` anchor.
- **Floating panel**: a 🔌 button in the bottom-right corner of any page lists all plugins with filtering and refresh, and polls while open.
- **Hot effect**: calls Cordis Loader's `Entry.update()` primitive — disabling unmounts the plugin's fiber immediately, enabling reloads it immediately, without restarting the process.
- **Persistence**: disabled entry ids are written to `plugin-toggles.json` under the profile directory and re-applied on the next start.
- **Protected list**: entries whose removal cripples the Web UI itself (`webserver`, `connection`, `modules`, …) refuse toggling by default, so you cannot lock yourself out.

## How it works

External plugins cannot join the compile-time typert remote registry, so this plugin builds two JSON routes of its own through `webServer.register()`:

| Route | Method | Purpose |
|---|---|---|
| `/dsh-plugin-toggle/list` | GET | Returns `{ entryId, moduleName, enabled, fiberPhase, protected }` for every non-group entry |
| `/dsh-plugin-toggle/set` | POST | Body `{ entryId, enabled }`; validates existence and the protected list, then calls `entry.update({ disabled: true / null })` and writes the persistence file on success |

The browser script is injected into every index response via `tapIndex` (`config.control: false` turns this off).

## Install

The same three paths as dsh-background (pick one):

**1. The dsh plugin command (recommended; registers the bundle layer automatically)**

```sh
dsh plugin --profile web add E:/code/deepseek-harness/dsh-plugin-toggle
```

**2. Hand-written patch layer**: append the insert row from this plugin's own `cordis.patch.yml` to `$DSH_HOME/profiles/web/cordis.patch.yml` (or the global `$DSH_HOME/cordis.patch.yml`); for a directory that is not installed locally, change `name` to a file URL:

```yaml
- insert:
    - id: plugin-toggle
      name: 'file:///E:/code/deepseek-harness/dsh-plugin-toggle/index.js'
      inject:
        loader:
          await: true
        webServer: true
      config:
        control: true
```

> Windows note: the URL must start with `file:///`; a bare `E:/...` is parsed as the ESM protocol `e:` and fails.

**3. Startup overlay**: `dsh web --patch ./toggle-overlay.yml` (file contents as above).

This directory must resolve `@deepseek-ai/schemastery`; for local development a junction points into the repository's vendor tree:
`dsh-plugin-toggle/node_modules/@deepseek-ai/schemastery` → `vendor/schemastery` (already created, gitignored).

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `protected` | the ten web-critical ids below | Entry ids that refuse toggling; adjust per deployment |
| `control` | `true` | Whether the browser control script is injected |

Default protected list: `webserver`, `web-startup`, `web-runtime`, `api-gateway`, `connection`, `api-remotes`, `modules`, `client-runtime`, `cordis-host-runner`, `cordis-client-runner`. Disabling any of these breaks the page or its transport in ways only a file edit can undo, so the UI refuses by default.

## Recovery

- **Re-enabling after a disable**: enabling is an ordinary switch; if the plugin itself (`plugin-toggle`) got disabled, delete its id from the `disabled` array in `plugin-toggles.json` (or delete the file) and restart.
- **Persistence file location**: `$DSH_HOME/profiles/<profile>/plugin-toggles.json`, shaped `{ "disabled": ["entry-id", ...] }`; hand-editable.

## Known limitations

- Startup recovery only sees entries composed at that moment; rows mounted mid-session through agent-presets are outside its reach.
- The UI graft depends on the plugin list cards' `data-plugin-entry` attribute; if an upstream redesign removes it, the card switches die while the floating panel keeps working.
- Disabling a plugin unmounts its fiber: client slots/services it registered disappear and the affected UI areas go empty — expected behavior.
- The routes carry no auth, matching the Web UI itself (bound to 127.0.0.1 by default); evaluate carefully before pointing the host at 0.0.0.0.
