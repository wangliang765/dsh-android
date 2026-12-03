# DSH 安卓版：免 root 的设备操作能力实施清单

**状态：待实施。** 首批验收设备为 realme RMX3888 / ColorOS 16，保持无 root、DSH 未获 Shizuku 授权。第一批只交付三件事：让动作结果可信、让 agent 能等到目标界面、让它能在用户选定的目录内完成文件任务。

## 现状与选择原则

| 已有能力 | 实施时不要误判 |
| --- | --- |
| 17 个不依赖无障碍和 Shizuku 的原生工具，包括启动应用、分享文本、打开 URI、选文件、调音量和亮度 | 优先复用。`android_share_text` 拉起分享界面不等于已发送；`android_pick_file` 复制一份文件到工作区，不等于可写回原文件。 |
| 无障碍节点动作、手势、系统动作和截图 | 打开通知栏可直接用 `notifications`。语义点击可能回退到坐标手势；`performed:true` 也只表示动作已执行，不证明任务完成。 |
| Shizuku 命令层 | 状态页目前只查是否安装。模拟器曾验证 `uid=2000(shell)`，该真机验收跳过了 shell。不要把模拟器结果当成真机验证，也不要因 shell 不可用而禁用普通 Android API。 |

**路由顺序：** 公开 Android 接口 → 无障碍节点或系统动作 → 截图与手势。Shell 是独立可选后端。授权被拒、数据受保护、目标不明确或用户已急停时，返回原因，不切换通道继续执行。

## 第一批：无需 Shizuku 的最小闭环

### 1. P0：先修动作反馈、目标校验和急停

**代码已落地（2026-11-30），真机验收待做。** 涉及 [A11yBridge.java](../android-app/java/dev/dsh/spike/A11yBridge.java)、[插件 lib/index.js](E:/code/android-bridge-tools/lib/index.js)（三份副本：插件仓库根/lib、payload/node_modules 均已同步）。

- [x] **如实返回结果。** `click` 的 `performed` 保持真实布尔；插件渲染改为 `performed:false` 时输出 `CLICK NOT PERFORMED —` / `SET TEXT NOT PERFORMED —`，并把该语义写进两个工具的 description。未验证”目标达成”，`after.screenChanged` 语义未变。
- [x] **批准后再验目标。** index 操作必须携带 `snapshotId`（缺失报 `A11Y_SNAPSHOT_REQUIRED`）；确认通过后、执行前 `recheckAfterApproval` 复查：急停（`GATE_DISARMED`）、前台包名变化、快照过期、目标失去可见区域（`A11Y_TARGET_MOVED`）任一命中即拒绝。text/viewId 目标只查包名与可见性。
- [x] **划清急停范围。** 急停复查嵌入 recheck；点击/输入/滚动/手势/按键执行后按结果记录，等待确认期间 disarm 由既有 REVOKED 路径唤醒。
- [x] **限制重复动作。** LoopGuard：同一逻辑目标（类名+viewId+文本+desc+左上角坐标+动作类型）10 秒内连续失败 3 次报 `A11Y_LOOP_GUARD`；成功不计数，翻长列表不受限。

**验收：** 以下用例已进 [m5-accept.mjs](../assembly/m5-accept.mjs)（stale phase 覆盖 `A11Y_STALE_SNAPSHOT`/`A11Y_BAD_INDEX`/`A11Y_SNAPSHOT_REQUIRED`）；其余（注入 performed:false、确认期间换行、急停中断、无令牌访问）需真机跑。javac + 打包 + 插件 smoke（26 工具/25 fixtures）已通过。

### 2. P0：实现按条件等待的 `android_ui_wait`

**代码已落地（2026-11-30），四类条件 + 急停均在红米真机验证。**

- [x] 四类条件：`foreground`（包进入前台）、`appear`/`disappear`（`contains`/`viewId` 匹配元素出现/消失）、`text_equals`（精确文本）。超时 0.5–60s；结果含 `met`/`waitedMs`/`polls`/`foregroundPackage`/`element`/`truncated`。急停返回 `GATE_DISARMED`，服务持续断开才报 `A11Y_SERVICE_OFF`。
- [x] 立即检查当前状态再进入循环；按窗口/内容事件唤醒重查（`DshA11yService` 新增 `lastContentEvent`），无事件时最多每 500ms 走一次树。`disappear` 只有完整遍历（未截断）才认“消失”。等待**不发布快照**，不会让模型的 `snapshotId` 失效。
- [x] 停止操控期间 120ms 内取消等待；uiautomator dump 引起的瞬时解绑会被容忍而不是让整个等待失败。

**验收（红米 23113RKC6C）：** foreground 1.77s 命中；appear 立即满足 13ms；disappear 1.82s；永不满足 2s 返回 `met:false`；等待中点「停止操控」立即 `GATE_DISARMED`。

### 3. P1：把单文件导入扩成 SAF 授权目录

**代码已落地（2026-11-30），红米真机验证（含重启持久化与解除）。**

- [x] 保留 `android_pick_file` 复制语义；新增 `android_workspace_pick`（`ACTION_OPEN_DOCUMENT_TREE`），只持久化系统实际授予的读/写 flags，返回不透明句柄（SHA-256 前 12 位）；重新选择会替换授权，取消不改动旧授权。
- [x] 首版 `android_workspace_list/read/write`：全部走 `DocumentsContract` 文档 URI，不推测磁盘路径；扁平根层命名空间，非 UTF-8 上限 2MB 拒绝；同名文件必须显式 `overwrite:true`；只读授权报 `WORKSPACE_READ_ONLY`。
- [x] 设备面板新增「工作区目录」行（已授权显示名称/可读写，可「解除」；未授权可「选择」）。错误码区分 `WORKSPACE_NONE`/`HANDLE_MISMATCH`/`REVOKED`/`PROVIDER_GONE`/`FILE_EXISTS`/`TOO_LARGE`。

**验收（红米）：** 选 `Download/dsh-workspace` → list 空 → write `out.txt` → 系统文件管理器可见 14 字节 → read 回读一致 → 不带 overwrite 再写报 `WORKSPACE_FILE_EXISTS` → 带 overwrite 覆盖成功 → force-stop 重启后仍可 list/read → 面板「解除」后 `WORKSPACE_NONE`。**机型限制：** HyperOS 3 的 DocumentsUI 对注入的 BACK 不响应（真机手指手势可按），取消路径代码存在但未在本机触发；另需应用在前台才能拉起选择器（Android 后台启动限制）。

## 第二批：按具体任务扩展

**代码已落地（2026-11-30），红米真机主链路已验证。** Java 新增 [DshNotificationListener.java](../android-app/java/dev/dsh/spike/DshNotificationListener.java)、[NotifyBridge.java](../android-app/java/dev/dsh/spike/NotifyBridge.java)、[PickedFileProvider.java](../android-app/java/dev/dsh/spike/PickedFileProvider.java)；叠加第一批的 `a11y/wait` 与 `WorkspaceStore` 后桥版本为 5、插件 37 个工具（三份副本已同步）。真机结果见 [device-probes.md](device-probes.md)。

| 顺序 | 状态与实施内容 | 验收结果 |
| --- | --- | --- |
| 4 · P1 通知等待 | [x] `DshNotificationListener`（内存环形缓冲 100 条，不落盘）+ `/notify/wait` + `android_notification_wait`。按包名、**调用开始时间之后**、可选标题/正文子串、超时（默认 20s，上限 120s）筛选；`received:false` 明确不代表任务完成。需要 `requireArmed` + 令牌；状态页与设备面板新增「通知使用权」入口。 | [x] 真机：先发起等待、2s 后发通知 → `received:true`（2.2s 命中，ASCII 文本干净）；超时返回 `received:false`；未授权返回 `NOTIF_LISTENER_OFF`；旧通知不命中。中文乱码仅出现在 Git Bash/curl 测试注入端，非产品路径。 |
| 5 · P1 类型化 Intent | [x] `/calendar/insert`（ACTION_INSERT 草稿，标题+起止+allDay+描述/地点）、`/email/compose`（ACTION_SENDTO+mailto，收件人/主题/正文）、`/share/file`（`PickedFileProvider` 只读扁平命名空间 + 单文件读授权，可指定包或走分享面板）。均有 `resolveActivity` 预检和结构化错误。 | [x] 真机：日历打开 `CustomEditEventActivity` 且字段正确；邮件打开 pre-filled 草稿；分享已选文件拉起系统 `ChooserActivity`，返回 `shared:true` + 推断 MIME。无处理应用时分别返回 `NO_CALENDAR_APP` / `NO_MAIL_APP` / `SHARE_TARGET_UNAVAILABLE`。 |
| 6 · P2 编辑器与媒体 | [x] `/a11y/editor_action`：`kind=text` 经 `AccessibilityInputConnection.commitText` 提交，`kind=action` 触发 search/go/done/next/previous/send；无障碍配置加 `flagInputMethodEditor`（**必须写在 XML 的 accessibilityFlags 里**，运行时 `setServiceInfo` 不会动态生效）。[x] `/media/control`：play/pause/toggle/stop/next/previous，通过通知使用权枚举会话，仅对存在的会话与支持的动作生效。 | [x] 编辑器：在设置搜索框聚焦后提交 `dshtest`，返回 `performed:true` 且界面树读回文本。无输入连接 → `A11Y_NO_EDITOR`；API<33 → `A11Y_NO_EDITOR_API`。[x] 媒体：先用 Mi Music 打开本地 WAV 建立真实会话，`/media/control pause` 返回 `controlled:true, package=com.miui.player`；无会话与会话枚举分支也分别验证。 |

**Shizuku 诊断（已落地 2026-11-30）。** 状态分层：`shizukuInstalled` 即时可知；`shizukuProbe` 记录**最近一次真实尝试**的结果（`never` → `ok` 或 `SHIZUKU_*`/`RISH_*` 错误码，附 `shizukuProbeDetail/At`），未验证时明确显示“未测试”。设备面板的 Shizuku 行提供「测试」按钮：用户主动触发一次固定命令 `id` 的无副作用探测（不经过模型 gate，命令固定不可换）。`android_ui_status` 的 hints 按 probe 状态给出不同引导。真机验证：初始 `never` → 点「测试」→ `ok`（`uid=2000(shell)`），面板行同步显示可用。失败分支（未授权/未运行）由既有错误码映射覆盖。

**2026-11-30 设备探测：红米 23113RKC6C（HyperOS 3 / Android 16）shell 路径可用**——`uid=2000(shell)` 实测通过。两个机型特性：gate 通知的动作按钮只在长按菜单里出现；Shizuku 应用被 HyperOS Greezer 冻结时 `REQUEST_BINDER` 广播被拦，表现为 `SHIZUKU_UNAUTHORIZED`，先把 Shizuku 提到前台即可。详见 [device-probes.md](device-probes.md)，复现脚本 `assembly/shizuku-shell-probe.mjs`。

## 验收与交付

**2026-11-30 状态：** 1 已完成（APK 构建/安装 + 插件 smoke 37 工具/49 fixtures + 真机桥面调用）；2 部分完成（等待、目录读写的端到端流程已在红米用 bridge 调用验证，**尚未经真实模型任务跑通**，P50/P95 未采集）；3 部分完成（急停、`A11Y_TARGET_MOVED`、无令牌访问已验证；`performed:false` 注入与确认期间换行的自动化用例已写入 m5-accept 的 `target-moved` 阶段，尚待在模拟器运行）。

1. **在 APK 层与插件层各测一次。** Java 桥返回正确不代表模型看到的文案正确；同时断言结构化结果和工具最终呈现。先复用 [M5 验收驱动](../assembly/m5-accept.mjs) 与 [插件冒烟测试](../assembly/bridge-tools-smoke.mjs)，再跑真实模型任务。m5-accept 新增 `wait`（立即/延迟/超时/急停）与 `target-moved`（批准期间换屏必须拒绝）两个阶段。
2. **第一批用两个端到端任务放行。** A：在测试应用搜索并等到指定结果；B：读取选定目录的输入并把新文件写回同一目录。记录系统版本、授权状态、运行次数、任务成功率、误报成功数及端到端 P50/P95；把人工审批耗时单列。小样本同时保留各次耗时，不用单条 Binder 或 shell 耗时代替。
3. **安全用例不能跳过。** 错误目标被执行、撤销后仍能写、或失败被呈现为成功，任一出现即不放行。模拟器结果与真机结果分列，跳过项记为 `SKIP`，不记为通过。上架 Google Play 前另行核对无障碍自动化及敏感权限政策；侧载验收通过不代表符合商店要求。

## 改动入口与依据

| 范围 | 从这里开始 |
| --- | --- |
| 动作、快照、事件 | [A11yBridge.java](../android-app/java/dev/dsh/spike/A11yBridge.java)、[DshA11yService.java](../android-app/java/dev/dsh/spike/DshA11yService.java) |
| 桥接、确认、急停 | [BridgeServer.java](../android-app/java/dev/dsh/spike/BridgeServer.java)、[DeviceGate.java](../android-app/java/dev/dsh/spike/DeviceGate.java)、[DshService.java](../android-app/java/dev/dsh/spike/DshService.java) |
| 文件选择与权限入口 | [MainActivity.java](../android-app/java/dev/dsh/spike/MainActivity.java)、[AndroidManifest.xml](../android-app/AndroidManifest.xml) |
| 插件与历史验收 | [插件装配入口](../assembly/androidize_payload.py)、[M5 真机与模拟器记录](m5-notes.md)。修改工具时先确认插件源与装配流程，不只修改生成的 payload。 |

官方参考：[AccessibilityService](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService) · [SAF 文件与目录授权](https://developer.android.com/training/data-storage/shared/documents-files) · [通知监听](https://developer.android.com/reference/android/service/notification/NotificationListenerService) · [Android 15 敏感通知限制](https://developer.android.com/about/versions/15/behavior-changes-all) · [常见 Intent](https://developer.android.com/guide/components/intents-common) · [Google Play 无障碍 API 政策](https://support.google.com/googleplay/android-developer/answer/10964491)。
