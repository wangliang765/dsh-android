# 补丁兼容性清单（Patch Compatibility Manifest）

本文件是 dsh-android 全部"安卓适配修改"的**唯一总账**。m1-notes.md 记录各轮
排查叙事；androidize_payload.py / android.patch.yml / DshService.java 是实现本体；
这里回答三个问题：**改了什么、为什么必须改、上游升级后怎么发现并重推导**。

上游源码零分叉——所有适配都是构建期后处理或运行期自举。升级流程见文末。

## 一、构建期补丁（assembly/androidize_payload.py，main() 按序执行）

| # | 函数 | 目标 | 类型 | 幂等标记 | 锚点漂移时的行为 |
|---|------|------|------|----------|------------------|
| 1 | `disable_terminal_rows` | **preset 根（按形状探测，见下）** | 装配行禁用 | 计数式（可重复跑） | **无 preset 文件 / 仍有启用行 → SystemExit** |
| 2 | `install_node_pty_stub` | node-pty | 全代理抛错 stub | 整目录重写 | 无（确定性覆写） |
| 3 | `install_native_stub` → `_install_sharp_js_shim` | sharp | **整目录替换**为 assembly/sharp-shim/ v2 | 整目录 rmtree 重写 | sharp-shim 源目录缺失 → RuntimeError |
| 4 | `install_koffi_stub` | koffi | 哑 token stub（load/open 抛错） | 整目录重写 | 无 |
| 5 | `patch_session_link_fallback` | @deepseek-ai/dsh-session-persistence-jsonl/lib/index.js | link→rename 行为补丁 | `"ANDROID LINK FALLBACK"` | publish block 不匹配 → SystemExit（**import 行改为容错注入**）|
| 6 | `patch_fs_local_write_link_fallback` | @deepseek-ai/dsh-fs-local/lib/index.js（.pnpm 内定位） | link→rename 行为补丁 | 同上标记 | writeFileAtomic block 不匹配 → SystemExit |
| 7 | `patch_attachment_webp_fallback` | @deepseek-ai/dsh-attachment-local/lib/index.js | encode() 异常转超限候选（**双形状**）| `"SHIM_NO_WEBP"` 出现即跳过 | 两种形状都不匹配 → RuntimeError |
| 8 | `patch_attachment_android_io` | 同上 | 三子补丁：祖先 fsync 容错 / link→rename / 清理 unlink ENOENT（**各双形状**）| 三锚点各自独立判定 | **三关切未全命中 → RuntimeError** |
| 9 | `install_ripgrep` | @vscode/ripgrep/lib/index.js（walk 全部副本）| 平台解析重写为绝对 rgPath + 下载 musl rg 二进制 | 确定性覆写 | 无锚点断言（walk 到即覆写）|
| 10 | `install_user_plugins` | **`<repo>/plugins/*`（本项目仓库）+ `E:\code` 树外 `@dsh-external/*`** | 拷贝 + 清单注册（解析腿）+ 生成挂载行（挂载腿） | 存在即 rmtree 重拷 | **源目录缺失/包名不合规/挂载行不可解析 → SystemExit** |

> 设计约定：**文本锚点补丁一律 fail-loud**（RuntimeError/SystemExit 带函数名与
> "drifted; update …"），宁可构建失败也绝不静默产出半适配 payload。
>
> ⚠️ **调用方也必须检查退出码**：`rebuild-payload.ps1` 原先不检查 python/pnpm 的
> `$LASTEXITCODE`（PowerShell 不把原生命令非零退出当终止错误），导致 androidize 的
> fail-loud 断言触发后脚本**照样打印 `PAYLOAD REBUILD DONE` 并退出 0**，产出一份半适配
> payload。现已统一经 `Invoke-Native` 包装器，非零退出即 `throw`。


> **插件真源已迁出上游（2026-09-18 加固）**：原先从 `<upstream>/packages/plugin/` 取插件，
> 而那两个插件是 fork 工作树里 **git-excluded 的未跟踪目录**——上游删掉 `packages/plugin/`
> 后，构建既不报错也不拷贝，`android.patch.yml` 里手写的裸名行（`dsh-plugin-toggle` /
> `dsh-vision-bridge`）在设备启动时才炸。现在：
>
> 1. 两个插件已 vendor 进本项目 `plugins/`，包名改为 `@dsh-external/*`（永不会与上游包名撞车）；
> 2. 上游从"所有权链"里彻底移除；
> 3. 挂载行改为**每个插件自己声明**（内联其 `cordis.patch.yml`），Python 不再重复写死契约；
> 4. 端口拥有的部署关键配置（如 prompt-loader 的 `stateFile` pin）走 `PORT_ROW_OVERRIDES`
>    合并并**断言落地**，防止内联时被静默覆盖；
> 5. `assert_mount_rows_resolvable()` 校验每个 `@dsh-external/*` 挂载行在 payload 中可解析；
> 6. `assert_plugin_imports_resolvable()` 校验插件对 payload 内包的**具名导入**确实存在
>    （见 §0 的 rc.2 settings API 变更——这类错误在 ESM 实例化期抛出，会拖垮整棵树）。


> 设计约定：**文本锚点补丁一律 fail-loud**（RuntimeError/SystemExit 带 "drifted; update …"
> 字样与函数名），宁可构建失败也绝不静默产出半适配 payload。

### 各补丁的 Android 根因（一句话版）
- **#2/#4**：node-pty/koffi 预编译绑定是 glibc/musl 的，bionic 无法加载；
  koffi 特殊在 rc.2 于模块作用域急切执行 `koffi.pointer("void")`，惰性抛错版仍会炸启动，
  故类型描述符构造器返回哑 token、仅 load()/open() 抛错。
- **#3 sharp v2**：libvips 预编译只有 glibc/musl/win32/darwin。v2 用 jpeg-js/pngjs/omggif
  实现解码、盒式面积平均缩放（kernel:nearest 时最近邻）、EXIF 2..8 旋转、JPEG/PNG 编码。
  `metadata()` 返回**原始未转置尺寸**+orientation（对齐真实 sharp，调用方负责转置——
  v1 预转置导致双重转置）。PNG/GIF hasAlpha 按**真实透明像素**扫描（全不透明的 RGBA
  必须报 false，否则调用方误入 webp-only 分支）。WeakMap 按 Buffer 缓存解码。
- **#5/#6**：加固型 OEM ROM（realme/MIUI SELinux）拒绝应用私有目录内的 hardlink(2)。
  write 新文件走 link(2) 必 EACCES 而 edit（rename）正常——这就是"edit 成功 write 失败"
  的原因。EACCES/EPERM 时回退 rename(2)，其余错误照原 guard 抛出。
- **#7**：垫片不能编码 WebP，但 attachment-local 的候选链混有 webp 尝试；单个候选抛错
  会中止整条 encodeFirstWithinLimit 回退。捕获 SHIM_NO_WEBP* 转为
  byteLength=MAX_SAFE_INTEGER 的"永不入选"候选，收缩循环语义保持不变。
- **#8a**：ensureDurableDirectory 从存储目录向上 fsync 祖先直到文件系统根 `/`；
  Android 打开 /data/data（realpath /data/user/0）必 EACCES → 祖先同步 best-effort
  （忽略 EACCES/EPERM，其余照抛）。
- **#8b**：同 #5/#6 根因，作用于附件对象发布路径，保留 EEXIST 摘要校验语义。
- **#8c**：rename 回退会消耗 staging 文件，成功路径末尾无条件 unlink(temporary) 会
  ENOENT 把已成功的发布误报为 ATTACHMENT_WRITE_FAILED → 该 unlink 容忍 ENOENT。
- **#9**：`process.platform === 'android'` 使 @vscode/ripgrep 找不到平台子包；
  直接把 lib/index.js 重写为指向 `/data/data/dev.dsh.spike/files/bin/rg` 的单行 stub。

### 0.2.2-rc.5 升级实测（2026-11-29）：哪些漂移了、为什么

从 0.1.5-rc.2 跳到 0.2.2-rc.5（跨度 0.1→0.2，约 14 个 rc/alpha），**预检报告 5 处漂移**，全部已重推导。
本轮最大的教训：**PC 启动冒烟抓到一个预检和 androidize 都探不到的启动期死锁**（见结构性变化 1），
"compose 全绿 ≠ boot 能活"——真实 `bin.js web` 冒烟不可跳过。

| 补丁 | 漂移形态 | 处理方式 |
|---|---|---|
| `disable_terminal_rows` | preset 组合从 `*.cordis.yml`（agent-presets 包）搬进 **web-app bundle 的 `presets/*.patch.yml`**；terminal 行带 `disabled: !!js process.platform === 'win32'` 平台门控（安卓上求值为**启用**） | `preset_roots()` 加 web-app presets 根；sweep 接受 `.patch.yml`；对 terminal 家族行（含 `tool-bash-persistent`/`tool-pwsh-persistent`——两者都走 `ctx.terminals.spawn`→node-pty）**无条件钉 `disabled: true`**（替换原门控行，严禁留下重复键——见下）；`_count_enabled_terminal_rows` 把"非 plain true 的 disabled 行"计为启用 |
| `patch_fs_local_write_link_fallback` | `createIfAbsent !== void 0` → `options.createIfAbsent`（守卫参数改用外层 `displayPath` 局部） | **双形状探测**（legacy / options），preflight 锚点表同步加第二形状并标 shape-tolerant |
| `patch_attachment_android_io` | 形状未漂移（ancestor walk / staged.path link / bare unlink 全部原样），**新增第 4 个关切**：0.2.x 的 `publishImmutableAlias(root, source, target, sha256)` 用 `link(source, target)` 发布内容寻址对象的别名——安卓上 link(2) EPERM → `ATTACHMENT_WRITE_FAILED`。该站点 rc.2 就已存在但当时补丁没覆盖（历史漏洞面） | 新增 **alias-copy 回退**：`copyFile(source, target)` + 摘要校验。**必须 COPY 不能 rename**——rename 会把 canonical 对象从摘要路径搬走，后续别名请求全部落空。`expected` 断言从 3 关切改为 3+alias（alias 探针存在时必命中） |
| `install_user_plugins`（结构性） | 0.2.x 运行时解析的安装域闭包 **BFS 根改为 launcher 清单**（`lib/bin.js` → `../package.json`），不再读 `node_modules/@deepseek-ai/dsh/package.json` | 插件注册**改写 launcher 清单**；`rebuild-payload.ps1` 不再用裸 stub 覆盖 `payload/dsh/package.json`（stub 会把闭包掏空 → 所有 `@dsh-external/*` 行 `ERR_MODULE_NOT_FOUND`）；androidize 新增 `mark_payload_private()`（只标 private，**fail-loud 校验 dependencies 非空**） |
| `pnpm pack`（结构性） | `apps/cli` 新增 `prepack`（stage-dsh-docs.ts，需要工作区 node_modules），staged worktree 故意不装依赖 → pack 必败 | `stage_worktree.py` 剥掉 staged 清单的 `prepack`/`postpack`（tarball 只是闭包门/烟测形状；真实 payload 来自 `pnpm deploy`，deploy 不跑 pack 生命周期） |

**结构性变化（非锚点类）**：

1. **⭐ launcher manifest 是解析闭包的根**（见上表第 4 行）。这是本轮唯一的**设备级致命**漂移：
   compose（`--dump-config`）在 stub 清单下照样全绿——BFS 根的 deps 为空只是"解析表少了条目"，
   要到**真实 boot** 挂载 `@dsh-external/*` 行时才炸。冒烟从"dump app-boot.boot"改为**驱真实 CLI**：
   `loader-dump.mjs` 现在写 overlay 到临时 profile 的用户层后跑 `bin.js --profile web --dump-config`
   断言（端口插件行 / bash-local / bundle 零跳过 / pty 行零启用），另跑一次 `bin.js web` 到就绪。
2. **上游会静默跳过解析失败的 bundle**（`skipping profile bundle "..."` 打到 stderr 后继续）——
   preset yml 一旦重复键（本轮 sweep 首版真实产生过：插入 `disabled: true` 未吞掉原门控行），
   **整个 web-app bundle 被跳过、设备没有 Web GUI 而 launcher 照样 exit 0**。loader-dump 现把
   "skipping profile bundle" 计为 FAIL。sweep 修复为"替换并吞行 + 塌缩连续 disabled 行"（幂等可重跑）。
3. **preset 挂载机制**：shipped preset 从包内 yml 变为 web-app bundle 的 `dsh.bundle.patch` 列表
   （standard/ptc/minimal/cordis 四个 `*.patch.yml`）；`dsh-agent-preset`/`-registry` 变纯代码包。
   `minimal.patch.yml` 的 persistent-shell 组带平台门控（pwsh 行在安卓上本来就禁；bash/persistent 行
   在安卓上启用 → 由 sweep 钉死）。
4. **sharp 改懒加载**：`createLazyRequire('sharp', import.meta.url)` = 普通 caller-relative CJS require，
   shim 包照常拦截解析，**无需改 shim**。真正漂移的是**请求图 API**：`readRequestImageFile` 第三参从
   `{maxPixels, maxBytes}` policy 变为**结构化 route target `{width, height, maxBytes}`**（正整数校验），
   且上游改为**只缩长边、短边由编码器按纵横比推导** → sharp-shim 的 resize 补上
   **单维 resize 均匀缩放语义**（缺轴 = `Math.round(源轴 × scale)`，与上游 `Math.round` 预测一致，
   否则 `verifyRequestImage` 摘要校验必炸）。T18 测试改为经 peer 的 `requestImageDimensions` 构造 target。
5. **profile 初始化**：`initProfile` 现写 `pnpm-workspace.yaml`（`nodeLinker: hoisted`）与 profile 级
   `package.json`；out-of-tree 插件解析 = `collectInstallationScopePackages` BFS（installation 域）+
   profile 域 + linkedRoots。`healProfilesModuleFallback` 移除（0.1.5 的 symlink 投影机制退役，
   `removeLinkProjections` 会清掉旧投影）。本移植不受影响：无设备端 pnpm，端口插件全部走 installation 域。
6. **`@vscode/ripgrep` ^1.18.0**：`install_ripgrep` 的 rgPath 重写逻辑不变（两份拷贝照常覆盖），
   静态 musl rg 15.2.0 继续可用。
7. **新增须禁行**：`ptc-runtime`（`@deepseek-ai/dsh-ptc-runtime-node`）只在 sandbox 服务存在时激活，
   其消费方（workflow-ptc / tool-executor-ptc）在 web bundle 中上游已禁 → `android.patch.yml` 追加
   `- id: ptc-runtime / disabled: true`，否则启动永久挂一条 `waiting for service: sandbox` pending。
8. **会话格式已演进到 v4**（迁移链 v0→v1→v2→v3→v4）：旧移植版会话落 v0，升级即触发整链迁移；
   真机验收仍需"打开升级前创建的会话"。
9. **`complete_peers.py`**：vendored 包会携带**示例工程**的 package.json
   （`@earendil-works/pi-coding-agent/examples/extensions/*` 声明了没装的 `@anthropic-ai/sandbox-runtime`
   等）→ 新增 examples/example/samples/templates/fixtures 目录跳过。

**真机三轮迭代（2026-11-29，小米 14 / HyperOS）——PC 全绿之后设备上连环爆出的四个问题**：

1. **⭐ pnpm 11 deploy 是 isolated 布局（junction + `node_modules/.pnpm` 虚拟店），zip 不能展平。**
   曾尝试两条路都失败：(a) realpath 去重把同一物理文件只发一个挂载路径 → 顶层 `@deepseek-ai/cosmokit`
   从 zip 里消失，设备 boot 死于 `does not provide an export named 'updateVolatile'`（旧残留 shadow）；(b)
   把 junction 物化成真实文件 → 破坏 .pnpm 的"兄弟依赖"语义（`hosted-git-info@9` 与它的 `lru-cache@11`
   是**同层兄弟**而非子目录），顶层平铺出一个任意旧版本 → `LRUCache is not a constructor`。
   **定案**：`make_runtime_zip.py` 重写为 link-aware——真实文件按实路径入包（不穿过链接），全部链接记录进
   `links.txt` 清单，`DshService.createRuntimeLinks()` 解包后重建 POSIX symlink（app 目录允许，files/bin/rg
   有先例）。设备端解析语义与 PC 完全一致，多版本冲突从构造上不可能。pnpm `overrides: link:vendor/*`
   指向 payload **外**的目标按真实文件物化进链接路径（跳过其内嵌链接——那会拖进整个工作区店）。
2. **launcher manifest / 启动 bin 双锚点不一致**。0.2.x 解析闭包根 = `bin.js → ../package.json`：PC 冒烟跑
   `payload/dsh/lib/bin.js`（锚点=launcher 清单，已注册插件 ✓），设备却跑
   `node_modules/@deepseek-ai/dsh/lib/bin.js`（锚点=内层清单，永远遍历不到 `@dsh-external/*`）→
   全部端口插件行 ERR_MODULE_NOT_FOUND。→ DshService 改为启动 `runtime/lib/bin.js`，与 PC 冒烟同一入口。
3. **/data/user/0 vs /data/data 路径形态分裂**。getFilesDir() 给 `/data/user/0/...`，Node realpath 解析出
   `/data/data/...`（解析条目形态）；app-boot 的 interception router 用**字符串前缀**匹配 profile 目录 →
   两种形态永不命中 → 全部导入裸落 Node 解析。→ DshService 把喂给 node 的路径统一 `getCanonicalFile()`。
4. **解包期熄屏节流**：98,765 文件 + 2,700 建链在 HyperOS 熄屏后完全停摆（进程 FGS 未冻但 IO 停）。
   唤醒屏幕/保活后秒级完成。device-accept 的 400s 窗口对此不够——验收前先 `svc power stayon true`。

设备验收证据（21:52 boot）：READY + 211 entries，6 个端口插件全部 `active`，`plugin-manager`（lru-cache
修复的直接受益者）active，bash-local/directory-picker-browse active，sandbox/permission/ptc-runtime 全部
按 overlay 禁用，0 pending。旧会话（2026-08-26，`session.jsonl.zstd` 首记录 `"version":0`）静待 GUI 打开
触发 v0→…→v4 迁移。两个诊断探针入库：`assembly/device-resolution-probe.mjs`（打印解析表）、
`assembly/device-session-probe.mjs`（读旧会话格式版本）。

**后续清理：`dsh-plugin-toggle` 退役**。它是上游尚无插件管理器时代的端口自有热启停 UI；0.2.x 第一方
`plugin-manager` + 插件管理页（`ui-plugin-manager` 行）完全覆盖其职能，preflight A11 亦早已提示。
`plugins/dsh-plugin-toggle/` 移除，`install_user_plugins` 的清单注册与挂载行随之自动消失
（来源即 plugins/ 目录，无手工行可遗留）；设备 profile 里遗留的 `plugin-toggles.json` 为惰性旧状态。
端口插件剩 5 个（vision-bridge + DSH_ANDROID_PLUGIN_ROOTS 的 4 个）。

**GUI/会话轮（真机 CDP 实证修复，2026-11-30）**：

1. **设置只见"通用设置"**：0.1.5 时代的 app 侧窄屏覆盖层（res/raw/mobile_overrides.css）的
   `nav > div:first-child { display:none }` 在 0.2.x 新设置弹窗里命中的是分区列表本身 → 七个分区
   全部隐藏。覆盖层整体退役（上游已自带 767px 以下横滑 Tab 布局）；顺带修掉连带删掉
   `setWebViewClient` 的白屏回归（0.2.x 对 token URL 回 303+cookie，无显式 client 不在视图内跟随）。
2. **会话写入报 `flock is not supported on android-arm64`**：`node-addon-system/flock` 在
   platform=android 直接抛错，session-persistence-jsonl 的写租约依赖它。安卓单 node 进程，
   跨进程互斥无意义——照上游浏览器 worker 的同款先例桩化为立即成功（`patch_node_addon_system_flock`）。
3. **flock 修完暴露 link 二层**：租约拿到后 v4 代发布 `link(tmp → session.v4.jsonl.zstd)` 仍 EACCES。
   rc.2 的 rename 回退带 `&& !existsSync(finalPath)` 守卫——本 ROM **无条件拒 link(2)**（与目标存在
   与否无关），同会话第二次物化（重试）时目标已在，守卫把裸 EACCES 重抛。改为 EACCES/EPERM 无条件
   rename（rename 替换已有目标；单进程租户下即发布最新代）。
4. **⭐ 多真实拷贝教训**：pnpm 11 deploy 把直接依赖物化为顶层真实目录、传递依赖留 .pnpm 库真实文件——
   同一包可能存在**两份独立真实拷贝**（本例 session-persistence-jsonl 与 node-addon-system 各两份），
   loader 可能经任一路径命中。"只补先命中的一份"会留下未补丁拷贝在设备上随机命中。`patch_session_link_fallback`
   与 `patch_node_addon_system_flock` 均改为 walk 全部真实拷贝（realpath 去重、fail-loud on 零命中）。
5. **设置"权限"行 404**：presets 客户端半边（`ui-permission`）独立于宿主行挂载，宿主被禁后其
   catalog RPC 404、设置页渲染裸网关错误 → overlay 追加禁用（安卓只有固定 danger-full-access）。

诊断资产：`scripts/device-gui-smoke.mjs`（驱手机 WebView 走 侧边栏→更多→设置，断言分区几何/告警）、
`scripts/cdp-device.mjs`/`cdp-eval.mjs`（CDP 单发求值）、`scripts/inspect-payload-dep.js`（载荷内
依赖解析审计）。MainActivity debug 构建开启 WebView 内容调试。真机终验：四预设 session/create 全 OK；
GUI 发消息 → 新会话物化 `session.v4.jsonl.zstd` 落盘、零 flock/link 错，回合以预期的 AUTH 401 收尾
（探针 key）。设置七分区几何全在、无告警。

### 0.1.5-rc.2 升级实测（2026-09-18）：哪些漂移了、为什么

从 0.1.1-rc.2（fork 基线）跳到 0.1.5-rc.2，**预检报告 5 处漂移**，全部已重推导：

| 补丁 | 漂移形态 | 处理方式 |
|---|---|---|
| `patch_session_link_fallback` | import 行新增 `lstat`（名单变了）| **改为容错注入** `_ensure_named_imports()`：解析现有具名 import 后合并所需名，不再匹配固定串。这类"上游多导入一个符号"的漂移从此永久免疫 |
| `patch_attachment_webp_fallback` | `encode()` 从两处内联**合并为一个 helper**，且条件从 `image/png` 改为 `image/webp` | 改为**双形状探测**：先试 rc.2 单 helper 形状，再回退旧双形状；都不匹配才 fail-loud |
| `patch_attachment_android_io` × 3 | ①祖先 fsync 由 `while(+parent)` 变为 `for(+level)`；②发布改用 `staged.path`/`staged.sha256`；③清理改为裸 `unlink(staged.path)` | 每个关切**双形状**支持，并新增"三关切必须全命中"断言（原先部分命中会静默通过）|

**未漂移（0 成本）**：`patch_fs_local_write_link_fallback` 锚点原样、`disable_terminal_rows`
（但路径变了，见下）、stub 类、ripgrep、`permission`/`sandbox`/`bash-sandbox`/`directory-picker`
行 id、`@deepseek-ai/dsh-bash-local` 包名。

**结构性变化（非锚点类，靠预检/断言发现）**：

1. **preset 布局搬家**：`payload/config/agent-presets/`（旧，构建期挂载）→
   `node_modules/@deepseek-ai/dsh-agent-presets/presets/`（新，随包发布；`apps/cli` 用
   `dsh.configTrees.mount: config/agent-presets` 声明，`pnpm deploy --prod` 不带 config 树）。
   → `preset_roots()` 改为**多根探测**。这个变化**原本会让 sweep 静默禁用 0 行**
   （node-pty 行留在启用态 → 启动崩），正是新加的 fail-loud 断言把它拦下的第一个真实案例。
2. **native 包路径**：`native/landlock-run/packages/*` → `native/system/packages/*`。
   → `stage_worktree.py` / `complete_peers.py` / `rebuild-payload.ps1` 全部改为**多布局探测**。
3. **`NormalizationPolicy` 新增必填 `maxPixels`**（旧版只有 `maxDimension`/`maxBytes`）。
   测试脚本硬编码 policy 形状 → 19 例中 10 例以 NaN 尺寸报错。→ 测试改为**从部署包导出常量派生**。
4. **上游移除 shrink-to-fit 与 normalization 层 `IMAGE_TOO_LARGE`**：rc.2 的
   `normalizeImage()` 取 ladder 中**最小**输出并放行，字节上限移交传输路由（`store.ts` 的准入检查仍在）。
   → 3 条测试的期望改为与新契约一致。
5. **`requestImageDimensions` 不再从 attachment-local 再导出**（现由 `@deepseek-ai/dsh-attachment` 提供）。
6. **`optional: true` 的 peer 必须视为"允许缺失"**：`complete_peers.py` 原先把
   `@vitest/*`、`sass`、`canvas`、`terser` 等 optional peer 也算失败 → 退出 1。
   调用方原先忽略退出码所以"一直没事"；修好退出码检查后立刻暴露。现已按
   `peerDependenciesMeta` 过滤，且**每轮重算**（fixpoint 拷贝会引入新的声明者）。
7. **会话格式已演进到 v3**（`session-format-v0-to-v1`/`v1-to-v2`/`v2-to-v3`）：
   跨版本升级会触发设备上历史会话的格式迁移，验收需新增"打开升级前创建的会话"一项。

#### 第二轮（PC 启动冒烟暴露的 3 个问题——预检与锚点断言都拦不住）

这三个都是**只有真正 boot 一次**才会暴露的：预检看的是源码结构与锚点字符串，
而它们要么在 `dsh --dump-config` 的 stderr 里，要么在 ESM 实例化期才抛。

8. **`directory-picker` 行被静默跳过**（见 §二 表格下方的警示）。rc.2 新增行名校验，
   原地改 `name` 不再生效 → 静默退回 `-auto` → 可达 native 变体（koffi）。
   预检看不出来（行还在、包也在），**只有 `--dump-config` 会把 skip 原因打到 stderr**。
9. **koffi 垫片不够用：rc.2 新增模块级 ABI 断言**。`dsh-win32-process` 在模块作用域构建
   `STARTUPINFOW`/`PROCESS_INFORMATION` 描述符并断言 `.size === 104 / 24`，而
   `dsh-subprocess-local` **静态且无条件** import 它 → 旧的"返回哑 token"垫片算出
   `undefined` → 抛错 → **任何非 Windows 宿主（含 Android）启动即挂**。
   → 垫片升级为**按 Win64 ABI 计算 size 的描述符**（指针 8、long 4、自然对齐 + 尾部填充），
   两个断言均通过，同时 `load()/open()` 仍 fail-loud。
10. **`@deepseek-ai/dsh-settings` 被瘦身**：rc.2 只导出
    `SettingsProvider` / `SettingsConflictError` / `redactSecrets` / default；
    我们插件的 `installSettingsSection` + `settingsNamespace` **已被上游删除** →
    ESM 实例化期抛 "does not provide an export named ..." → **整棵树挂掉**。
    → vision-bridge 迁移到 rc.2 支持的宿主侧写法
    `ctx.settings.register(ns, schema, { base })`（返回 `get()`/`watch()` 的作用域，
    注册是 fiber effect，dispose 自动摘除）。同时新增 `assert_plugin_imports_resolvable()`
    把这类不匹配从"设备启动崩"变成"构建期报错"。

> **PC 启动冒烟（新增回归门）**：`node assembly/loader-dump.mjs` 与
> 直接跑 `bin.js --profile web --dump-config`。设备无法常连，PC 上跑同一棵组合树是
> 唯一能提前发现上面三类问题的手段。注意 PC 上需临时禁掉 win32 专属的 `pwsh-sandbox` 行
> （设备上不存在该行）。

#### 会话格式兼容性（静态结论：可迁移）

上游 rc.2 的 `session-format-catalog/generated.ts` 声明
`currentVersion: 3`，并注册了完整迁移链
`migrations: [sessionFormatV0ToV1, sessionFormatV1ToV2, sessionFormatV2ToV3]`。

旧移植版（基线 097b87f）**没有** `session-format*` 包（无格式版本概念），但它写出的会话
头部本身就含 `version` / `id` / `createdAt`（见 `core/session` 的 `SessionHeader`），
而 rc.2 的 v0 codec 要求 `PHYSICAL_HEADER_REQUIRED = ['type','version','id','createdAt',
'delegationDepth']`。**旧会话因此落在 v0 且能被识别**，可沿 v0→v1→v2→v3 迁移。

结论：会话兼容在结构上成立；真机验收仍需实测一次（迁移是运行期行为，
且以设备的真实历史会话为准）。

> **版本策略结论**：本次实测印证了"跟 rc 不跟 master"的价值——预检在
> `dsh-v0.1.5-rc.2` 上报告**结构层 0 drift**，而 0.1.6-alpha 才引入的两处最贵的架构改动
> （sharp 惰性加载 `createLazyRequire`、profile 解析改为声明式 fallback 表）在 rc.2 上
> **都还不存在**。跟 rc 等于自动避开 alpha 期的重构阵痛。


## 二、装配层补丁（patches/android.patch.yml → 设备 .dsh/profiles/web/cordis.patch.yml）

| 行 | 处置 | 根因 |
|---|------|------|
| bash-sandbox | disabled | 无内核 runner：bwrap 需 userns（SELinux 拒），Landlock syscall 对应用域被拦；fail-closed 会饿死依赖方 |
| sandbox | disabled | OS-runner 导入 koffi（Win32 ACL 后端），bionic 无绑定；bash-local 接管执行器后闲置 |
| permission | disabled | presets 强制受限执行器（"does not confine" fail-loud）；danger-full-access 下无意义，DSH_PERMISSION_MODE 切 never |
| directory-picker | **disabled + 另插 browse 行** | ⚠️ 见下（rc.2 起原地改 name 会被静默跳过） |
| bash-local | insert | 本地子进程执行器（timeoutMs 60000）；两执行器族注册同名 bash 服务，配方必须完整 |
| dsh-plugin-toggle / dsh-vision-bridge | **不再在此文件** | 已迁到 `plugins/`，挂载行由各插件自己的 `cordis.patch.yml` 生成 |

> ⚠️ **directory-picker 曾静默失效（rc.2 起）**：rc.2 给 patch 加了行名校验，
> 原地改 `name` 会被判为 mismatch 并**静默跳过**：
> `patch: name mismatch for "directory-picker" (expected "...-picker-auto", got "...-picker-browse"), skipping`。
> 于是该行退回 `-auto`，其解析器可达 native 变体（Win32 对话框 worker 拉 koffi）。
> 正确做法（web-app bundle 注释本身就这么说）：`disabled` 掉 auto 行 + `insert` browse 行。
> **这类"patch 被静默跳过"只有 `dsh --profile web --dump-config` 才能看出**——
> 它会把跳过原因打在 stderr，而启动本身照常成功。


注意演进：早期版本曾禁用 attachment-local（sharp 无法加载时代）；自 sharp v2 起改为
**保持挂载**（host-apiproxy 依赖 attachments 服务，禁用会饿死依赖树）。

### 用户插件生效的两条腿（缺一不可）

fe403fc 只把插件拷进 payload node_modules——文件在场 ≠ 被装配：

1. **解析腿**：boot 时 `healProfilesModuleFallback`（dsh-app-boot）按
   @deepseek-ai/dsh 清单的**依赖闭包** BFS，把每个可达包 symlink 进
   `$DSH_HOME/profiles/node_modules` 平铺回退目录；loader 从 profile 目录解析
   条目名时靠父目录行走命中它。闭包外的包永远没有链接。
   → `install_user_plugins()` 把插件名追加进 `node_modules/@deepseek-ai/dsh/
   package.json` 的 dependencies（部署后清单编辑），BFS 自动建链。
2. **挂载腿**：android.patch.yml 的 `- insert:` 行。无行 = 包在 node_modules 里
   惰性存在，loader 树中根本没有条目。

PC 冒烟注意：Windows 宿主上 android.patch.yml 会让 pwsh-sandbox（win32 门控行）
等待被禁用的 sandbox 服务而启动失败——设备上该行不存在，无此冲突。本地冒烟用
`assembly/smoke-probe2.mjs`（SMOKE_EXTRA 环境变量传额外覆盖层禁掉 pwsh-sandbox），
通过 `/dsh-plugin-toggle/list` 自检挂载结果。

## 三、App 层运行时自举（DshService.java）

| 自举 | 内容 | 根因 |
|---|------|------|
| ensureBashOnPath | `files/bin/bash -> nativeLibraryDir/libbash.so` 符号链接 + PATH 前插（canonical path 变化时自动重链）| targetSdk≥29 仅 nativeLibraryDir 可执行；原厂无 /system/bin/bash |
| librg 同款链接 | `files/bin/rg -> librg.so` | 同上 |
| bridgePhoneStorage | `files/storage -> /storage/emulated/0` | browse 选择器以 homedir() 为起点，手机存储不可达 |
| fixExecPermissions | 解压后 chmod +x rg | zip 提取不保留执行位 |
| env 契约 | DSH_HOME/HOME/TMPDIR/SSL_CERT_FILE/LD_LIBRARY_PATH 等 | Node 与 DSH 的启动契约 |
| cert 注入 | ca-cert.pem → etc/tls/cert.pem | 安卓 CA 策略下 TLS 直连 LLM API |

## 四、配置层修复（用户设备 settings.yaml，不入构建链）

- 自定义中转 + reasoning 模型 400 "developer role"：模型条目加
  `compat: { supportsDeveloperRole: false }`（pi-ai 对未知 baseUrl 乐观默认 true）。

## 五、上游升级标准操作流程

### 5.0 先跑预检（NEW — 不要跳过）

```powershell
# 结构层（秒级，不需要构建）：目标 ref 的路径 / 行 id / 包名 / 目录深度 / engines / 会话格式
python assembly\preflight_upstream.py --ref <目标 tag>

# 锚点层（秒级，需已 deploy 的 payload）：一次性列出**全部**漂移锚点
python assembly\preflight_upstream.py --payload assembly\payload\dsh
```

预检的价值：`androidize_payload.py` 是 fail-loud 的，但它**在第一个漂移锚点就停**，
一轮构建只能暴露一个漂移。`preflight_upstream.py` 一次报全，且把"构建 30–60 分钟后
才发现要改代码"变成"30 秒读报告"。退出码：0 无漂移 / 1 有漂移 / 2 致命。

它也校验**挂载行可解析性**（见 §二 的孤儿行事故），并把
`--selfcheck` 默认打开：核对预检脚本内的锚点表与 `androidize_payload.py` 是否一致，
防止两者各自漂移。

### 5.1 隔离构建源（NEW）

**不要把 `$Upstream` 指向你正在用的 fork checkout**——那会切 HEAD、动工作树，
可能打断正在运行的 DSH 实例。用独立 worktree：

```powershell
pwsh -File scripts\prep-upstream-worktree.ps1 -Ref dsh-v0.1.5-rc.2
# → E:\code\dsh-upstream-rc（pnpm install + build:lib:host/client + build:web）
```

然后让 `rebuild-payload.ps1` 指向它（`$Upstream` 变量或 `DSH_UPSTREAM` 环境变量）。

### 5.2 全链重建与锚点修复

1. `scripts\rebuild-payload.ps1`（全链重建，禁止新旧混装）。
2. 构建中途 fail-loud = 某个文本锚点漂移。报错信息含**函数名与 "drifted; update …"**：
   - 打开报错函数对应包的新版 `lib/index.js`；
   - 定位等价代码块（本文件的"根因"栏说明要保住什么行为）；
   - 更新该函数的 old/new 字符串，重跑直到全绿。
   - 无锚点断言的补丁（stub 类/ripgrep）不会 drift，无需关注。

### 5.3 回归门（顺序执行）

- 本地：`node assembly/sharp-shim/test/gen-fixtures.js && node assembly/sharp-shim/test/run-test.mjs`
  （19 例，直接 import **部署包**的 attachment-local，含全部补丁）；
- 设备热部署：`assembly/sharp-shim/deploy-v2.tgz`（python tarfile 生成：sharp 目录 +
  att-index.js 两项）→ `run-as` 解到 files/runtime/node_modules → force-stop 重启；
- 真机 read_image 冒烟（JPEG+PNG 各一）→ 通过后 `build-apk.ps1` 出正式包；
- **会话兼容（NEW）**：打开一个**升级前**创建的设备会话，确认仍可正常读取。
  上游已引入会话格式 v0→v1→v2→v3 迁移链（rc.2 的 `currentVersion: 3`），
  旧移植版会话落在 v0 且可被识别（见 §0 末的静态结论），跨版本升级会触发迁移。
  **注意：模拟器/仿真环境无法替代这一步**——它需要真实的升级前历史会话。
- 幂等保证：所有补丁重复执行安全（整目录重写类天然幂等；文本类有标记/锚点判定）。

### 5.4 版本节奏建议

- **跟 rc/稳定 tag，跳过 alpha。** 实测上游 27 天发 15 个 tag（约 1.8 天一个），
  其中 alpha 之间常是纯内部重构；rc 大约每周一个。
- **不要攒。** 升级成本对跨度是**超线性**的：攒 14 个 tag = 把所有重构叠在一起 debug。
  每 1–2 个 tag 跟一次，常规成本 ≈ 1 小时（大部分是机器构建时间）。

### 5.5 fail-loud 契约（本次加固）

两个原本"静默失败"的补丁已改为构建期报错——这是设备上才炸 vs 构建时就炸的区别：

| 补丁 | 原行为 | 现行为 |
|---|---|---|
| `disable_terminal_rows` | 打印 `disabled 0 rows` 后继续（presets 路径变了也静默通过） | 找不到任何 preset 文件、或仍存在启用的 `dsh-terminal` 行 → SystemExit |
| `install_user_plugins` | 源目录缺失仅 `WARN`，孤儿行留给设备启动时炸 | 源目录缺失、包名不在 `@dsh-external/` 作用域、或任一挂载行在 payload 中不可解析 → SystemExit |


## 六、已知能力边界（fail-loud，不崩溃）

| 能力 | 状态 | 表现 |
|---|---|---|
| WebP 像素解码/编码 | 不可用 | 头解析可用；像素访问抛 SHIM_NO_WEBP_DECODE/ENCODE |
| 透明+高色数图 | 无法编码 | webp-only 分支全部落空 → 收缩终止 IMAGE_TOO_LARGE |
| palette PNG 输出 | 用 truecolor RGB 替代 | pngjs 无调色板编码器；体积更大功能等价 |
| pty 终端 | 不可用 | node-pty stub 抛错（presets 已禁终端行） |
| koffi FFI 面 | 仅类型构造可用 | load()/open() 抛错；现有 Android 路径均不触达 |
