# dsh-plugin-toggle

[English](README.md) | 中文

DeepSeek Harness Web UI 插件:在浏览器里**热启用/停用插件**,无需重启、无需手改配置文件,状态跨重启持久化。

## 功能

- **插件列表页直接开关**:设置 → 插件 → 插件列表的每个插件卡片右侧会出现一个开关(嫁接到卡片的 `data-plugin-entry` 锚点上)。
- **浮动面板**:页面右下角 🔌 按钮,任意页面都可查看全部插件并开关,支持过滤、刷新,打开时自动轮询。
- **热生效**:调用 Cordis Loader 的 `Entry.update()` 原语——停用立即卸载该插件的 fiber,启用立即重新加载,进程不重启。
- **持久化**:被停用的条目 id 写入 profile 目录下的 `plugin-toggles.json`,下次启动自动恢复停用状态。
- **保护清单**:停掉就会让 Web 界面瘫痪的条目(`webserver`、`connection`、`modules` 等)默认拒绝开关,避免把自己锁在门外。

## 工作原理

外部插件无法加入编译期的 typert remote 注册表,因此本插件通过 `webServer.register()` 自建两个 JSON 路由:

| 路由 | 方法 | 作用 |
|---|---|---|
| `/dsh-plugin-toggle/list` | GET | 返回全部非 group 条目的 `{ entryId, moduleName, enabled, fiberPhase, protected }` |
| `/dsh-plugin-toggle/set` | POST | body `{ entryId, enabled }`;校验存在性与保护清单后调用 `entry.update({ disabled: true / null })`,成功后写持久化文件 |

浏览器端脚本通过 `tapIndex` 注入每个 index 响应(`config.control: false` 可关闭)。

## 安装

与 dsh-background 相同的三条路径(任选其一):

**1. dsh plugin 命令(推荐,自动登记 bundle 层)**

```sh
dsh plugin --profile web add E:/code/deepseek-harness/dsh-plugin-toggle
```

**2. 手写 patch 层**:在 `$DSH_HOME/profiles/web/cordis.patch.yml`(或全局 `$DSH_HOME/cordis.patch.yml`)追加本插件 `cordis.patch.yml` 里的 insert 行;本地未安装的目录需把 `name` 改成 file URL:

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

> Windows 注意:必须是 `file:///` 开头的 URL,直接写 `E:/...` 会被当成 ESM 协议 `e:` 而报错。

**3. 启动时 overlay**:`dsh web --patch ./toggle-overlay.yml`(文件内容同上)。

本目录需要能解析 `@deepseek-ai/schemastery`——本地开发可用 junction 指向仓库内 vendor:
`dsh-plugin-toggle/node_modules/@deepseek-ai/schemastery` → `vendor/schemastery`(已建好,gitignore 之内)。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `protected` | web 关键十条(见下) | 拒绝开关的条目 id 列表;按部署可增删 |
| `control` | `true` | 是否注入浏览器控制脚本 |

默认保护清单:`webserver`、`web-startup`、`web-runtime`、`api-gateway`、`connection`、`api-remotes`、`modules`、`client-runtime`、`cordis-host-runner`、`cordis-client-runner`。这些一旦停用,页面或传输即瘫痪,只能改文件恢复,所以默认禁止从 UI 停。

## 恢复与自救

- **停用后想重新启用**:启用操作就是普通开关;若插件本体(`plugin-toggle`)被停用,从 `plugin-toggles.json` 的 `disabled` 数组里删掉它的 id(或删除该文件)再重启。
- **持久化文件位置**:`$DSH_HOME/profiles/<profile>/plugin-toggles.json`,格式 `{ "disabled": ["entry-id", ...] }`,可手编。

## 已知限制

- 启动时只处理当时已组合出的条目;会话中由 agent-presets 动态挂载的行不在启动恢复范围内。
- UI 嫁接依赖插件列表卡片的 `data-plugin-entry` 属性;该属性若在上游改版中消失,卡片开关失效,浮动面板仍可用。
- 停用某插件是卸载其 fiber:该插件注册的客户端 slot/服务随之消失,界面相应区域会变空,这是预期行为。
- 路由无鉴权,与 Web UI 本体一致(默认只绑定 127.0.0.1);若把 host 改为 0.0.0.0 请自行评估。
