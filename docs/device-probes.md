# 设备探测记录：Shizuku shell 能力

本文件记录逐台设备验证「DSH 应用进程 → Shizuku → shell（uid=2000）」是否打通，以及该机型特有的过程性障碍。结论只对记录中的系统版本成立。

## 红米 23113RKC6C（HyperOS 3.0.308 / Android 16 / SDK 36）— 2026-11-30

**结论：可用。** DSH 以应用自身 UID 启动 `app_process` + Shizuku 的 rish loader，经 Shizuku 服务以 `uid=2000(shell)` 执行命令成功。

实测（DSH `dist/dsh-debug.apk` 562 MB 完整包，`adb forward tcp:18081 tcp:3081`）：

| 项目 | 结果 |
| --- | --- |
| `id` | `uid=2000(shell) gid=2000(shell) ... context=u:r:shell:s0`，exit 0 |
| `settings get secure enabled_accessibility_services` | 可读（shell 级特权确认） |
| `pm list packages \| wc -l` | 441 |
| 第二次调用（gate 选「本次都允许」后） | 304 ms，不再弹确认 |

Shizuku 13.6.0（app 内显示 13.5），服务以 `shizuku_server` 常驻 shell UID；DSH 此前从未授权，Shizuku 主页显示「已授权 1 个应用」（即本次授予）。

### 过程中发现的两个 HyperOS 3 特性

1. **通知动作按钮只在长按菜单里。** DSH gate 通知（`addAction` × 3）在通知栏展开态、横幅中都不渲染按钮，无障碍树里也没有 Button 节点；长按通知卡片才弹出「开启并允许 / 开启且本次都允许 / 拒绝」。`cmd statusbar expand-notifications` 在此机型无效，用 `input swipe` 从顶部下拉打开通知栏。横幅本身也没出现——与 DSH 面板「请打开悬浮通知」的提示一致。
2. **Greezer 冻结会拦掉 REQUEST_BINDER 广播。** 首次测试（Shizuku 应用在后台、cached 状态）日志出现
   `Greezer Denial: sending Intent { act=rikka.shizuku.intent.action.REQUEST_BINDER ... } from null (uid=10241)`，
   loader 等不到 binder，最终 `SHIZUKU_UNAUTHORIZED`。把 Shizuku 应用提到前台（`am start -n moe.shizuku.privileged.api/moe.shizuku.manager.MainActivity`）后同一请求成功。
   **用户侧含义：长时间闲置后，第一次 shell 调用可能需要先打开一次 Shizuku 应用**（或给 Shizuku 加省电白名单/自启动）。

### 与 ColorOS 记录的对比

realme RMX3888 / ColorOS 16 上记录的是 `pm grant` 抛 `SecurityException`、Shizuku 授权流程被 ROM 限制（`docs/m5-notes.md:100–121`）。本机型没有该问题；`run-as` 下直接跑 `com.android.commands.am.Am` 仍会 SIGABRT（exit 134），但 DSH 自身的 app_process 路径正常，不需要它。

### 复现方式

```bash
adb forward tcp:18081 tcp:3081
M5_SERIAL=1dab2cd1 node assembly/shizuku-shell-probe.mjs
# 可选：CMD="pm list packages | wc -l"
```

探针脚本已固化上述流程：先拉起 Shizuku 应用解除冻结；轮询界面，优先点屏幕上的授权弹窗，否则打开通知栏长按 gate 卡片选「本次都允许」。

## 红米 23113RKC6C — 第二批能力实测（2026-11-30）

桥版本 4（32 个插件工具）。启用通知使用权：
`adb shell cmd notification allow_listener dev.dsh.spike/dev.dsh.spike.DshNotificationListener`。
**重装 APK 后系统可能不再重绑监听器**，`dumpsys notification` 的 Live 列表里看不到 `DshNotificationListener` 时，先 `disallow_listener` 再 `allow_listener` 一次即可（无需重启）。

| 能力 | 实测 | 结果 |
| --- | --- | --- |
| `notify/wait` | 先发起等待（30s），2s 后 `/notify` 发通知 | `received:true`，`waitedMs≈2.2s`；ASCII 标题/正文完整 |
| `notify/wait` 超时 | 60s 内无新通知 | `received:false`（60s 返回，未误报成功） |
| `share/file` | 造 `picked/dsh-test.txt` 后调用 | `shared:true`，MIME 推断 `text/plain`，系统 `ChooserActivity` 打开 |
| `calendar/insert` | 标题+`startMs` | `opened:true`，`CustomEditEventActivity` 打开且字段正确 |
| `email/compose` | 收件人+主题+正文 | `opened:true`，邮件应用 compose 界面打开 |
| `media/control` | 无播放会话时 toggle | gate 放行后 `MEDIA_NO_SESSION`（会话枚举正常，未报 `MEDIA_NO_ACCESS`） |
| `a11y/editor_action` | 设置搜索框聚焦后提交 `dshtest` | `performed:true`，界面树读回 `dshtest` |

### 编辑器动作的关键坑：flag 必须在 XML 里

`AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR` **不能**在运行时通过 `setServiceInfo()` 动态加（服务标志的白名单不含它），也不会从任何公开 XML 属性得来。正确做法是写进无障碍配置的 `accessibilityFlags`：

```xml
android:accessibilityFlags="flagDefault|flagReportViewIds|flagRetrieveInteractiveWindows|flagInputMethodEditor"
```

改完必须让服务重新绑定（重启进程或重装 APK）。未生效时 `getCurrentInputConnection()` 恒为 null，端点返回 `A11Y_NO_EDITOR`，`dumpsys input_method` 里 `sessionRequestedForAccessibility=false`。

### 测试辅助

- [assembly/gate-answer.mjs](../assembly/gate-answer.mjs) — 打开通知栏、长按 gate 卡片并点「本次都允许/开启」；HyperOS 3 上动作按钮只在长按菜单里出现。
- Git Bash/curl 注入中文 JSON 会按本地代码页发送，出现乱码属测试端问题；验证产品路径用 ASCII 或从模型侧调用。

## 红米 23113RKC6C — 第一批补测：条件等待与 SAF 工作区（2026-11-30，桥 v5 / 37 工具）

### `a11y/wait`（`android_ui_wait`）

| 条件 | 场景 | 结果 |
| --- | --- | --- |
| foreground | 等待 com.android.settings，1.5s 后 `am start` 设置 | `met:true`，1767ms |
| appear | 设置页已有 “WLAN” | `met:true`，13ms（立即检查） |
| disappear | 在设置页等待 “WLAN”，然后回桌面 | `met:true`，1821ms |
| 永不满足 | 等一个不存在的串，2s 超时 | `met:false`，2005ms（未误报） |
| 急停 | 30s 等待中在设备面板点「停止操控」 | 立即 `GATE_DISARMED` |

修复的真实缺陷：`uiautomator dump` 会让系统瞬时解绑无障碍服务，等待循环原本立刻抛 `A11Y_SERVICE_OFF`；现在在截止前容忍解绑并继续。

### SAF 工作区（`android_workspace_*`）

| 操作 | 结果 |
| --- | --- |
| pick | 系统 `PickActivity` → 新建 `Download/dsh-workspace` → 「使用此文件夹」→「允许」→ `picked:true`，`handle=5f22cefee2bb`，`writable:true` |
| list | `count:0` |
| write `out.txt` | `written:true`，14 字节；`/sdcard/Download/dsh-workspace/out.txt` 落盘内容一致（media_rw） |
| 同名再写 | `WORKSPACE_FILE_EXISTS`；带 `overwrite:true` → `overwritten:true` |
| read | 回读内容一致 |
| 错误句柄 | `WORKSPACE_HANDLE_MISMATCH` |
| 进程重启（force-stop 后） | 仍可 list/read（授权持久化生效） |
| 面板「解除」 | 之后 list → `WORKSPACE_NONE` |

**机型限制（HyperOS 3）：**

1. **选择器不响应注入的 BACK**：`input keyevent BACK` 对其他应用有效，但 DocumentsUI 的 `PickActivity` 根目录下无反应，取消路径未能在本机触发（真机手指手势应可取消）。代码里 `RESULT_CANCELED → picked:false` 分支保留。
2. **应用需在前台**才能拉起 `ACTION_OPEN_DOCUMENT_TREE`（Android 后台启动限制）；工具调用应发生在用户正使用 DSH 时，否则选择器不会出现，最终 `WORKSPACE_PICK_TIMEOUT`。
3. Download 根目录不可选（Android 11+ 限制），需选其子目录——真实用户也会遇到，提示文案已包含 `WORKSPACE_NONE` 引导。

## 红米 23113RKC6C — 状态分层与媒体补测（2026-11-30，桥 v5 / 37 工具）

### Shizuku 分层状态

| 步骤 | 结果 |
| --- | --- |
| 初始 `/a11y/status` | `shizukuInstalled:true`，`shizukuProbe:"never"`（不再猜“可用”） |
| 面板 Shizuku 行点「测试」 | 行文案 “已安装，shell 尚未确认 —— 上次：未测试” → 变 “已安装，shell 可用 —— uid=2000(shell)…” |
| 探测后 status | `shizukuProbe:"ok"`，`shizukuProbeDetail:"uid=2000(shell) gid=2000(shell)…"` |

失败映射沿用既有错误码：`SHIZUKU_NOT_INSTALLED` / `SHIZUKU_UNAUTHORIZED` / `SHIZUKU_NOT_RUNNING` / `RISH_*`。面板「测试」是用户主动触发、命令固定的无副作用探测（不经过模型 gate）。

### 媒体控制 `controlled:true`

没有现成播放会话，用本地合成的 2 秒静音 WAV 建立：

1. `adb push dsh-tone.wav /sdcard/Download/`
2. `am start -a android.intent.action.VIEW -d file:///sdcard/Download/dsh-tone.wav -t audio/wav -p com.miui.player`
3. Mi Music 首次弹出“访问音乐和音频”权限 → 点「始终允许」
4. `dumpsys media_session` 出现 `package=com.miui.player`
5. `/media/control {"action":"pause"}` → `{"ok":true,"controlled":true,"package":"com.miui.player","action":"pause"}`

注意：`am start -p` 省略时会先到系统解析器（ResolverActivity），指定包可跳过。
