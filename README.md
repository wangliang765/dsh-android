# dsh-android — DeepSeek Harness 安卓移植

把 [DeepSeek Harness](https://github.com/deepseek-ai)（`@deepseek-ai/dsh`，Node 24 + TypeScript 的 AI agent 运行时）移植为**独立安卓 APK**：Node 运行时、agent 循环、Web GUI 全部在手机本地运行，工具调用（bash / 文件读写 / 网络检索 / 图像理解）在本机真实执行，并通过 loopback Bridge 把系统能力（通知、剪贴板、分享、SAF、设备操控）以 DSH 工具面暴露给模型。

- **上游零分叉**：`deepseek-harness` 源码一行不改，所有适配都是构建期文本补丁（锚点 fail-loud）或运行期自举。
- **真机验收**：realme RMX3888（Android 16 / SDK 36），2026-08-26 通过 M1 端到端与 M2 工具面两轮验收；小米 14（HyperOS），2026-11-29 通过 0.2.2-rc.5 升级验收（启动、插件挂载、overlay、路由）。
- **上游基线**：`@deepseek-ai/dsh-root` **0.2.2-rc.5**（跟 rc/稳定 tag，跳过 alpha）；Node 24.18.0（termux 产物，sha256 + ELF 审计，16KB 页对齐 17/17）。

> **版本升级策略**：上游发版极快（27 天 15 个 tag，约 1.8 天一发），其中 alpha 之间
> 多为纯内部重构。本项目**只跟 rc/稳定 tag**，且**不攒版本**（升级成本对跨度超线性）。
> 升级前先跑 `python assembly\preflight_upstream.py --ref <tag>` 拿漂移报告，
> 用 `scripts\prep-upstream-worktree.ps1` 建**隔离构建源**（不碰正在使用的 checkout）。

## 仓库结构

```
PLAN.md              目标 / 架构 / 7 条 ADR / 里程碑与验收标准（先读这个）
docs/
  m0-report.md       M0 尖兵验证：node ELF 上真机、sqlite 可用、ELF 审计
  m0-elf-report.md   16KB 页对齐与 ELF 审计明细
  m1-notes.md        M1 装配与真机验收全程（最厚的排障笔记）
  m2-notes.md        M2 Bridge 工具面全程（含厂商 ROM 差异）
  m5-notes.md        M5 设备操控全程（无障碍桥 / Shizuku shell / 操作闸门）
  patches.md         ⭐ 补丁兼容性总账：改了什么 / 为什么 / 上游升级怎么重推导
patches/
  android.patch.yml  装配层覆盖：bash-sandbox→bash-local 完整换栈等
plugins/             ⭐ 端口自有插件（@dsh-external/* 作用域）——上游升级不会孤立它们
  dsh-vision-bridge/   analyze_image 工具（文本模型"长眼睛"）
  android-bridge-tools/ 37 个 Android 工具（M2 桥接 17 + M5 设备操控 9 + M6 11：
                     通知等待/媒体/日历/邮件/分享文件/编辑器/条件等待/SAF 工作区）
                     ★ 仓库内副本即构建源；`E:\code\android-bridge-tools` 仅为
                     可选开发工作副本，构建时同名外部包会被跳过
  （dsh-plugin-toggle 已退役：0.2.x 上游第一方 plugin-manager + 插件管理页覆盖其职能）
android-app/         Java 壳 8 个文件：FGS/WebView/BridgeServer + M5 的
                     DshA11yService/A11yBridge/ShizukuShell/DeviceGate/GateReceiver
assembly/            装配链核心：androidize_payload.py、sharp-shim、验收驱动脚本
  preflight_upstream.py  ⭐ 升级漂移预检（秒级，构建前跑）
runtime/             Node/bash/rg 闭包解析与 jniLibs 投放（termux 配方裁剪）
scripts/             rebuild-payload.ps1 全链重建、prep-upstream-worktree.ps1 隔离构建源、
                     build-apk.ps1 打包、install-apk.ps1（HyperOS USB 安装提示重试）
```

## 架构

```
┌─ APK ────────────────────────────────────────────────────┐
│  Java 壳：FGS 保活 + 常驻通知（点开「设备与权限」表单，     │
│           设备操控开启时带「停止操控」急停）                │
│  ├─ BridgeServer：手写 HTTP/1.1 loopback JSON 服务 :3081   │
│  │    （通知/剪贴板/分享/SAF/设备信息 + M5 设备操控          │
│  │     /a11y/* 界面读写与截屏、/shell/run adb 级命令；       │
│  │     设备操控端点要求进程级令牌，动作过 DeviceGate 闸门）   │
│  ├─ DshA11yService：无障碍服务（树/动作/手势/截屏）          │
│  ├─ WebView → http://127.0.0.1:<dshPort>（dsh web GUI）    │
│  └─ ProcessBuilder → node ELF（jniLibs 投放，              │
│       从 nativeLibraryDir 执行）→ dsh web                   │
│  数据：App 私有目录；密钥→环境注入（M3 迁 Keystore）        │
└───────────────────────────────────────────────────────────┘
```

启动链：`libnode_dsh.so --expose-internals bin.js web --host 127.0.0.1 --port <N>`，就绪标志 `dsh web: http://127.0.0.1:<port>`；patch 经 `.dsh/profiles/web/cordis.patch.yml` 生效（`web` 子命令禁 `--patch`）。

## 六条硬约束实证

| # | 约束 | 后果 | 对策 |
|---|---|---|---|
| 1 | 安卓无内核沙盒 runner：bwrap 需 user namespace（SELinux 拒绝 App 域），Landlock syscall 对 untrusted app 拦截 | 每个 shell 调用 fail-closed 抛 `SANDBOX_UNAVAILABLE` | `android.patch.yml` 完整换栈 bash-sandbox→bash-local（照 Windows 全权配方，两行都动） |
| 2 | `process.platform === 'android'`，上游 `PLATFORM_CHAINS` 只认 linux/darwin/win32 | 平台链查空 | patch 层门控 + 构建期裁剪 terminal 行 |
| 3 | npm 按 `os` 字段选包，landlock 平台包 `os:['linux']` | android 上装不上 | 装配期丢弃 optionalDeps，走上游认可的 no-platform-package fail-closed 配置 |
| 4 | targetSdk ≥ 29 禁止从 App 可写存储 exec 二进制 | 自带 bash/rg 无法从 files/ 执行 | jniLibs 投放 + `extractNativeLibs=true`，从 `nativeLibraryDir` exec；`files/bin/bash -> libbash.so` 符号链接前插 PATH |
| 5 | 加固 OEM ROM（realme/MIUI）SELinux 拒绝 App 私有目录内 `hardlink(2)` | `write` 成功 `edit` 失败的反直觉分裂 | `link→rename` 回退补丁 ×3（session/fs/attachment），保留 EEXIST 摘要校验 |
| 6 | bionic ≠ glibc/musl：sharp(libvips)/node-pty/koffi 预编译绑定不可加载 | read_image / 终端 / FFI 全挂在模块加载期 | sharp→纯 JS 像素管线垫片（jpeg-js/pngjs/omggif）；node-pty/koffi→惰性抛错 stub;koffi 构造器返回哑 token（上游模块作用域急切调用 `koffi.pointer`）|

每条的详细排障叙事在 [docs/patches.md](docs/patches.md) 与 [docs/m1-notes.md](docs/m1-notes.md)。

## 真机验收证据（RMX3888，2026-08-26）

**M1 端到端**（`assembly/m1-{accept,multiturn,image}.mjs` 经 loopback RPC 直驱）：

| 项 | 证据 |
|---|---|
| 真实模型对话 | reasoning + `OK`，turn/end completed（2558 in / 35 out tokens） |
| bash 工具 | `pwd && uname -m` → `/data/data/dev.dsh.spike/files/workspace`、`aarch64` |
| fs write | 落盘文件与 bash 输出逐字节一致 |
| web_search | 返回带真实引用的检索结果 |
| read_image | 测试图像素级描述全对（sharp v2 垫片真机通过） |

**M2 工具面**（17 工具注册；`m2-accept.mjs` + `tier1-accept.mjs` 驱动）：

- 基础批 5/5：device_info / notify（真实通知 60504）/ clipboard 写读逐字节一致 / share_text 拉起系统面板；锁屏态 `CLIPBOARD_BLOCKED` 干净拒绝，模型正确引导。
- 第一档 10 项全部产出正确结构化结果：list_apps 枚举、launch_app 拉起 Settings、volume 真实变更、torch 真实亮灭、open_url、dial、以及 vibrate/brightness/set_alarm——**后三项在 ColorOS 被 appops 拒绝，按"拒绝路径干净"计 PASS**（`BRIDGE_ERROR:<code>` 结构化转述，模型如实告知用户）。自动化门槛设 ≥7，容忍厂商 ROM 差异。

## 验证体系（全部可重跑）

- **sharp-shim 19 例**（`assembly/sharp-shim/test/`）：`gen-fixtures.js` 确定性生成 10 张 fixture（渐变照片/截图/全不透明 RGBA 陷阱/透明 UI/动画 GIF/EXIF6…），`run-test.mjs` 直接 import **部署包**的 `dsh-attachment-local/lib/index.js`（含全部补丁）走生产全链路。**19/19 通过于 0.2.2-rc.5**。
- **插件工具冒烟**：`node assembly/bridge-tools-smoke.mjs`——桩注册表跑 `apply()`，用部署树的真实 `defineTool` 编译全部工具 schema（镜像 `ToolsService.register` 的检查），22 个夹具（含反例）按输出 schema 逐个校验并试跑 render/卡片——Java 该回什么形状在这里先定死。
- **PC 启动冒烟**：`node assembly/loader-dump.mjs`（驱真实 CLI `--dump-config`，断言
  overlay 组合、端口插件挂载、bundle 零跳过），`node assembly/boot-smoke.mjs`（真实 `web`
  启动到就绪 + 带 cookie 探首页），以及直接跑部署包的
  `bin.js web --host 127.0.0.1 --port <N>`。设备无法常连，PC 上跑**同一棵组合树**是发现
  "patch 行被静默跳过""ESM 导入不存在""模块级 ABI 断言"这三类问题的唯一手段。
  实测：组合 210 entries；就绪 + `/`（303）与插件路由（200），无 token 401，零 pending。
- **升级漂移预检**：`python assembly\preflight_upstream.py --ref <tag>`（结构层：路径/行 id/包名/目录深度/engines/会话格式）+ `--payload <dir>`（一次性列出**全部**漂移锚点 + 挂载行可解析性）。退出码 0 无漂移 / 1 有漂移 / 2 致命。
- **ELF 审计**：`runtime/tools/elfcheck.py` 静态审计全部投放二进制的 PT_LOAD 对齐（16KB 页要求）。
- **真机冒烟**：`assembly/m1-accept.mjs`、`m2-accept.mjs`、`tier1-accept.mjs`（经 loopback RPC 直驱）；
  `assembly/m5-accept.mjs`（设备操控直驱：令牌/闸门拒绝路径/树/点击/滚动/手势/截屏/shell/急停/旧三项修复/选文件取消，`M5_GATE=root|ui|manual` 三种确认应答方式）。
- **构建期 fail-loud 契约**：文本锚点漂移、preset 布局变化、插件源缺失、挂载行不可解析、
  插件具名导入不存在——任一发生即**构建失败**，绝不静默产出半适配 payload。

## 构建

```powershell
# 前提：pnpm、python(+pyyaml)、Android SDK(build-tools 35/platforms 36)

# 1) 准备隔离的上游构建源（不碰正在使用的 checkout）
pwsh -File scripts\prep-upstream-worktree.ps1 -Ref dsh-v0.2.2-rc.5
#    → E:\code\dsh-upstream-rc（pnpm install + build:lib:host/client + build:web）

# 2) 构建前预检（秒级）
python assembly\preflight_upstream.py --ref dsh-v0.2.2-rc.5

# 3) 全链重建 payload + runtime.zip
pwsh -File scripts\rebuild-payload.ps1 -Upstream E:\code\dsh-upstream-rc

# 4) 回归门
node assembly\sharp-shim\test\gen-fixtures.js
node assembly\sharp-shim\test\run-test.mjs          # 19/19

# 5) 出包
pwsh -File scripts\build-apk.ps1                     # → dist\dsh-debug.apk
```

`androidize_payload.py` 是补丁总入口（main() 按序执行全部补丁，幂等可重跑）；debug keystore 缺失时 `build-apk.ps1` 自动 `keytool` 生成（不入库）。

## 已知边界（诚实清单）

- 无内核级沙盒：工具在手机全权执行（ADR D5 与用户知情同意；M5 的设备操控另有 App 层
  操作闸门——默认关闭、横幅逐条确认、可急停，但它是 App 内软约束而非系统级沙盒）。
- 密钥暂存 SharedPreferences/凭据文件，Keystore 迁移列 M3。
- WebP 像素解码/编码不可用（头解析可用）；透明+高色数图编码受限于 IMAGE_TOO_LARGE 收缩终止。
- 厂商省电策略杀后台（HyperOS 冻结连 FGS 一起冻），白名单引导列 M3。
- 设备操控（M5）已在模拟器与 realme RMX3888（ColorOS 16）实机验收；ColorOS 的确认横幅
  要在通知设置里勾「横幅」复选框（不是「悬浮通知」字样），且 Shizuku 与 DSH 都要设
  「耗电管理 → 完全允许后台行为」（ColorOS 会把退到后台的它们冻结/杀掉）。
- Android 16 上 `am force-stop` 会清掉应用的无障碍开启状态（实测）；应用进程重启后
  ColorOS 还会弹一次「检测到 DSH 获取无障碍权限」，需点「保持开启」。重启手机后 Shizuku
  服务也会停止，需在 Shizuku 里重新点启动——两者都在「设备与权限」表单里有引导。
- `android_shell`（Shizuku）在部分 ROM 不可用：ColorOS 16 判定「adb 权限受限」且开发者
  选项已无「权限监控」开关，授权流程直接拒绝。界面操控（无障碍桥）不受影响；换 Shizuku
  可用的机型/系统版本即可恢复。
- API key 走用户自带 provider（模型与中转均可配置）。

## 许可证

本项目为其上游项目的安卓移植层；各第三方组件遵循其原许可证（sharp-shim 内 vendored 的 jpeg-js/pngjs/omggif 均带 MIT/BSD 许可证头）。上游 `deepseek-harness` 的许可证条款同样适用于其产物在本仓库装配形态下的使用。
