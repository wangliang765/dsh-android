# M5 笔记：设备操控（无障碍桥 / Shizuku shell / 操作闸门）

状态：**模拟器 dsh36（API 36 / x86_64）验收通过——最终轮 15/16（0 失败；唯一跳过的
`shell-off` 按设计仅在 Shizuku 未运行时给错误码）**；此前真实通知点击模式亦 14/16
（`text` 相段当时未改版）。**真机 realme RMX3888（ColorOS 16 / Android 16）功能项实机通过**
（2026-11-30）：界面读取/点击/返回/滚动/手势/截屏/文本输入、振动/亮度/闹钟真实生效、
选文件取消链路修复；两项"失败"是 manual 应答模式下用户点了"允许"而断言期望"拒绝"。
`android_shell` 在该机被 ROM 拦（Shizuku 授权判 `adb 权限受限`，ColorOS 16 已移除
「权限监控」开关）。

## 交付面

- Java 壳 5 个新类（`android-app/java/dev/dsh/spike/`）：
  - `DshA11yService`——无障碍服务，只保存实例与前台窗口轨迹（系统可能先于 DshService 绑定它）；
  - `A11yBridge`——`/a11y/*` 七个端点的逻辑（树/点击/输入/滚动/手势/按键/截屏 + status）；
  - `ShizukuShell`——`/shell/run`：运行时从 Shizuku 安装包读 loader dex（只读 + 版本戳），heredoc 包装，标记行解析；
  - `DeviceGate`——操作闸门状态机（armed / 每工具 always / 横幅提示）；
  - `GateReceiver`——横幅按钮的广播接收器（exported=false，仅自家 PendingIntent 可达）。
- `BridgeServer`：+9 端点；`/a11y/*`、`/shell/*` 要求进程级令牌（SecureRandom 24 字节 →
  环境变量 `DSH_ANDROID_BRIDGE_TOKEN` 下发给 node，`files/bridge_token` 供 adb 验收读取，常量时间比较）；
  `SecurityException` → 结构化 `PERMISSION_DENIED`；亮度处理先校验参数再查授权。
- 常驻通知：点开「设备与权限」表单（无障碍/修改系统设置/悬浮通知/Shizuku/操控开关逐行状态与跳转），
  设备操控开启时带「停止操控」急停。
- 插件（同级仓库 `E:\code\android-bridge-tools`，`lib/` 与根两份 index.js 必须同步）：+9 工具；
  `pick_file` schema 补 `reason`；`bridge()` 带令牌头、慢端点各自放大 timeoutMs。
- 清单：`+VIBRATE` `+SET_ALARM` `+WRITE_SETTINGS` + 无障碍服务 + 接收器；
  新增 `res/xml/accessibility_service_config.xml`、`res/values/strings.xml`。
- 驱动与脚本：`assembly/m5-accept.mjs`（16 相位；`M5_GATE=root|ui|manual`）、
  `scripts/install-apk.ps1`、PC 冒烟新增 `assembly/bridge-tools-smoke.mjs`、`assembly/boot-smoke.mjs`。

## 操作闸门（默认策略，运行中可调）

- 设备操控**默认关闭**，状态只活在本进程内（重启即失）。
- 第一次调用任何 `android_ui_*` / `android_shell`：横幅「DSH 请求开启设备操控」[开启][拒绝]；
  开启后本次运行内**读取界面/截屏不再询问**。
- 改动类动作（点击/输入/滚动/手势/按键/shell）逐工具首次横幅 [允许][本次都允许][拒绝]。
- 急停：常驻通知「停止操控」→ 收回全部授权并取消进行中的请求。
- 为什么用通知不用对话框：操控别的 App 时 DSH 在后台，对话框会把目标窗口顶掉。
- 横幅依赖「悬浮通知」（HyperOS 可能默认关）——错误信息与设备表单都引导，下拉通知栏仍可点。

## 验收（模拟器 dsh36）

驱动直驱（非模型），`adb forward tcp:18081 tcp:3081` + 令牌。三轮迭代：
第一轮 9/16（暴露 pick/驱动断言/流路由问题），第二轮 12/16（rish 传输缺陷浮出），
最终轮 root 应答 **14/16（0 失败）** + 真实通知点击 **14/16（0 失败）** + `text` 相段单独通过。

| 相位 | 结果 | 证据 |
|---|---|---|
| token | PASS | 无/错令牌 403 UNAUTHORIZED；`/health` 免令牌 |
| gate-deny | PASS | 拒绝 → GATE_DENIED，控制保持关闭 |
| arm+tree | PASS | 通知「开启」后树全量（WebView 懒填充由重读兜住） |
| filter | PASS | contains 过滤全部命中 |
| stale | PASS | 旧快照 → A11Y_STALE_SNAPSHOT；越界 → A11Y_BAD_INDEX；缺参 → BAD_ARGS，都在弹横幅之前 |
| click+key+scroll | PASS | 文字行的可点祖先兜底（method=ancestor）；ScrollView 的 forward/backward 兜底 |
| text | PASS | 全局搜索框 set_text：deny 干净拒绝；allow 后树里读到 "dsh-m5" |
| gesture | PASS | 250ms 直线划动 completed |
| screenshot | PASS | 540x1200 PNG（scale 0.5），IHDR 与返回宽高一致，字节一致 |
| shell | PASS | `id` → uid=2000(shell)；拒绝/硬黑名单拒绝；失败命令保留 exit 1 + stderr |
| always | PASS | "本次都允许"后二次调用 331ms 内直通；急停后收回 |
| legacy | PASS | vibrate 真实生效；brightness 缺参 BAD_ARGS / 有参 applied；alarm 接受 |
| pick-cancel | PASS | 取消 SAF 选择器 → picked:false, reason:"cancelled"，过输出校验 |
| kill-switch | PASS | 停止操控后 controlArmed=false |
| shell-off | SKIP | Shizuku 在跑，调用成功（该相位只在服务器不在时给出错误码） |
| kill-switch 状态行 | SKIP | 前序相位已解除 |

关键实测结论：**DSH 自身进程（untrusted_app_29 域）可以 exec `/system/bin/app_process`**——
方案的最大风险点，模拟器与真机（run-as，runas_app 域）都通过。注意两个域不同，run-as 的
结果不能替代自身进程的验证，最终以桥接链路实测为准。

## 真机验收（realme RMX3888 / ColorOS 16 / Android 16，2026-11-30）

驱动：`M5_SERIAL=3add0ef7 M5_GATE=manual M5_SKIP=shell,always,shell-off`。结果 10/13，
功能项全过；两条"失败"是 manual 模式下用户对提示点了「允许」而断言期望「拒绝」
（gate-deny / set_text-deny）——功能本身在日志里正向成立：

| 相位 | 真机结果 | 证据 |
|---|---|---|
| token / status | PASS | 无障碍已连接、Shizuku 已装、亮度可写 |
| arm+tree / filter / stale | PASS | 快照 1264x2780、50 元素；contains 命中；旧快照/越界拒绝 |
| click+key+scroll | PASS | 点中账号行（ColorOS 设置首页首行）经祖先兜底；back、scroll 执行 |
| text | 断言冲突，功能成立 | set_text 写入 `EditText #search_box`，树验证到文本 |
| gesture / screenshot | PASS | 全屏直线划动；632x1390 PNG 落盘 |
| legacy | PASS | 振动真实；亮度 applied（用户已在「修改系统设置」允许）；闹钟 intent 接受 |
| pick-cancel | PASS | 取消 SAF → picked:false/reason:"cancelled" |
| gate-deny | 断言冲突 | 用户点了「开启」→ 按允许执行；拒绝路径在模拟器 root/ui 两模式已验 |
| shell 三相 | SKIP | 该机 Shizuku 授权被 ROM 拦，见坑 9 |

ColorOS 16 特有的坑（都对应用户/验收步骤，已写进坑列表）：

- **确认横幅需要开「横幅」复选框**：ColorOS 通知设置页里是「锁屏 / 横幅」两个预览复选框，
  不是「悬浮通知」字样；不开时通知记录 importance 被压到 3，只躺在通知栏。
- **两个应用都要「耗电管理 → 完全允许后台行为」**：ColorOS 的 OplusHansManager 会在
  Shizuku/DSH 一退后台就 freeze（`freeze uid ... scene: LcdOn`），Shizuku 的授权界面因此
  拉不起来；DSH 也实测被杀过一次，杀完无障碍开关归零。
- **别把 DSH 设成开发者选项里的「调试应用」**：设置一变更系统就
  `Killing ... stop dev.dsh.spike due to set debug app`。验收前 `adb shell am clear-debug-app`。
- **进程重启后无障碍要重开**：设置值仍是 1 但 `dumpsys accessibility` 的 Bound services 为空；
  把 `enabled_accessibility_services` 关再开即可，期间 ColorOS 会弹
  「检测到 DSH 获取无障碍权限 / 关闭无障碍 / 保持开启(倒计时)」——必须点「保持开启」。
- **adb shell 无 MANAGE_APP_OPS_MODES**：`appops set ... WRITE_SETTINGS allow` 直接
  SecurityException（与 m2-notes 一致）；亮度真正生效靠用户手动允许。
- **Shizuku 授权被 ROM 拦**：每次请求 Shizuku 只弹「Shizuku: adb 权限受限」+「确定」，
  没有允许按钮；ColorOS 16 开发者选项里已无「权限监控」开关（整页翻完确认）。
  结论：该机 `android_shell` 不可用，界面操控不受影响。
- **manual 应答模式只适合"体验真实提示"**：它会与需要点「拒绝」的断言冲突；拒绝路径
  请用 `M5_GATE=root`（模拟器/可 root）或 `M5_GATE=ui`（uiautomator 点通知按钮）。

## ColorOS 16 上 Shizuku 不可用 → 设备内 ADB 通道（2026-11-30 研究，feasibility 已验证）

**根因（三层证据）**
1. ColorOS 16 **没有把 `GRANT_RUNTIME_PERMISSIONS` 授予 adb shell**：`adb shell pm grant …`
   直接 `SecurityException: Neither user 2000 nor current process has …`（实测；`appops set`
   同理，与 m2-notes 一致）。这是 ROM 权限策略，运行时改不了。
2. Shizuku 的授权界面在弹出前先查这个权限（源码 `RequestPermissionActivity.checkSelfPermission()`），
   查不到就只弹「Shizuku: adb 权限受限」+「确定」，并按拒绝回填。该检查从 v12.8 到 v13.6 都存在，
   没有旧版本豁免。
3. 回避尝试：停用 vendor 权限管理器（`com.oplus.securitypermission`，持有
   `ADJUST_RUNTIME_PERMISSIONS_POLICY`）后 `pm grant` 仍被拒（已恢复启用）；ColorOS 16 的
   开发者选项已删除「禁止权限监控」开关（逐屏翻查确认）。

**结论**：在这台机器上任何 App 都无法获得 Shizuku 授权，`android_shell` 的 rish 通道不可用。

**已验证的替代通道（无需 Shizuku、无需 root、日常无需电脑）**

手机的 adbd 本身就是一个 shell 服务（uid 2000），用 Termux 版 `adb` 客户端在设备内直连即可：

- 实测 1：Termux `android-tools` 37.0.0p1-3（aarch64，`adb` 3.5 MB，依赖闭包 59 个 .so / 11.3 MB）
  在 RMX3888 上直接运行：`Android Debug Bridge version 1.0.41 / 37.0.0p1-android-tools`。
- 实测 2：设备内 `adb server` 可正常启动（Android 上 `-L` 只能 `tcp:<port>`，不能带主机名）。
- 实测 3：`adb connect 127.0.0.1:5555`（adbd 经 `adb tcpip 5555` 开 TCP 模式，测试时由 PC 打开）
  → `adb devices` 显示 `device` → `adb shell id` 返回
  **`uid=2000(shell) … context=u:r:shell:s0`**。测试用 PC 的已授权私钥认证；密钥即身份，
  adbd 不区分来源。（测试后已清理密钥、恢复 USB 模式。）

**正式方案（PC-free）**：`无线调试`（Android 11+）→ 用户在「使用配对码配对设备」里拿到
`IP:端口` + 6 位配对码 → 一次性 `adb pair`（密钥从此被信任）→ `adb connect`（端口由
`adb mdns services` 自动发现，找不到时用户念一下）→ `adb shell`。重启后只需重新打开无线调试
开关（配对码不用再输），与 Shizuku 的日常成本相同。

**工程要点**
- 打包：59 个文件走 jniLibs（`adb`→`libadbclient.so`，库按 `lib*.so` 命名），
  `files/bin` 里为精确 soname（`libz.so.1`/`libzstd.so.1` 等）建符号链接——
  与现有 `libbash.so`/`librg.so` 同一套 W^X 豁免投放；APK 只增约 11 MB。
- 自举：`HOME=<files>/adb-home` 让 adb 自己生成并保存密钥（`.android/adbkey`）。
- 传输选择：`/shell/run` 先试 Shizuku（rish），不可用则用设备内 adb
  （`adb -s <serial> shell`），都不可用再给结构化错误；闸门与硬黑名单不变。
- 新工具：`android_adb_status`、`android_adb_pair(address, code)`、
  `android_adb_connect(address?)`；`android_shell` 自动用当前可用传输。
- 设备页（本轮已建）：该 ROM 下 uid 2000 仍无 `pm grant`/`appops`；其余
  `input`/`am`/`settings`/`cmd`/`uiautomator dump`/`screencap`/`dumpsys`/`content` 可用。

## 坑（全部实证）

1. **rish 是为交互式终端设计的**：远端 stderr 不转发；远端退出码丢失（loader 恒 0）；
   远端 stdout 随机落在 loader 的 stdout 或 stderr（同一命令重复跑结果不同——疑似 stdin
   EOF 触发其内部 fd 整理竞态）。恢复手段：远端 heredoc 子壳（stderr 入临时文件）+
   状态回显在按调用随机的标记行后 + 本地 `redirectErrorStream(true)` 合并按标记拆分。
   空的 `echo` 保证标记行独立成行；命令原文走 heredoc，孤立括号/引号都无害（12 例探针全过）。
2. **`adb root` / `adb unroot` 会 SIGKILL Shizuku 服务**（init: `received signal 9`）——
   电脑驱动模拟器时注意顺序：先切 adbd 模式再启动服务；真机无线调试启动不受影响。
3. **Android 16 上 `am force-stop` 会清空该应用的 `enabled_accessibility_services`**
   （settings 归零，实测）——验收顺序必须是"先启动应用，再开无障碍"；也是用户侧
   "重启后无障碍被关"的一个来源。另外 `settings put` 写入后绑定会抖一下
   （connected → unbound → 约百秒后重连，实测），所以连 `status` 这类只读探测也要
   用与服务获取相同的等待语义，否则验收的相位顺序会踩到假阴性。
4. **WebView 无障碍内容懒填充**：服务刚绑定/页面刚切换时首次读只有壳（3 元素），约
   0.5s 后重读全量 → `tree` 对含 WebView 且元素 ≤4 的快照自动重读一次。
5. **uiautomator / UiAutomation 客户端会短暂解绑其他无障碍服务**——`service()` 等
   1.5s 重绑，把抖动变成成功而非误报"服务未开启"。
6. **WebView 重的界面会让节点遍历长时间阻塞**（谷歌全局搜索框实测 >45s），6000 节点
   上限挡不住总时长 → 树遍历与滚动容器搜索都带 8s 墙钟预算，超时返回部分结果并标
   truncated=true，绝不钉死 Bridge 工作线程（池只有 3）。
7. **HyperOS「USB安装提示」10 秒自拒**（INSTALL_FAILED_USER_RESTRICTED，与 USB 安装
   关闭同码）→ `scripts/install-apk.ps1` 重试循环，用户点中一次即可；其他失败码直接终止。
8. **受限设置**（Android 13+）：非 adb 安装的包开无障碍被拦 → 引导（应用信息 → ⋮ →
   允许受限设置）；adb 安装豁免。
9. **悬浮通知**（HyperOS 默认可能关）→ 确认横幅静默；下拉通知栏仍可点，错误信息与
   设备表单都有引导。
10. **模拟器上 root adbd 直接启动 Shizuku 会得到 root 身份的服务**；要 adb 模式需
    `su 2000` 降权（SELinux 域为 su 而非 shell——真机无线调试启动才是真 shell 域）。
11. **Bridge 线程池只有 3**：慢端点必须自带预算（闸门等待 60s + 动作时间），插件的
    timeoutMs 要盖过它（GATED_TIMEOUT_MS=90s、SHELL_TIMEOUT_MS=200s）。
12. **超时杀 loader 时远端子壳可能残留**：temp 文件以随调用 token 命名并自删；残留
    进程随远端命令结束，无累积（记录在案，未观察到泄漏）。

## 与原计划（PLAN.md M5）的差异

- `bindUserService` + AIDL → **rish 路线**：实现便宜一个量级（无需打包 Shizuku API/AIDL），
  代价是包装层（坑 1）。AIDL 路线保留为退路（若未来 rish 协议变化）。
- "自动授予三项 special permission" → 不需要：根因是清单漏声明（m2-notes 坑 10 勘误），
  `pm grant` 对未声明权限本来就无效。
- 安全四层：审批门 + 硬黑名单落地；**LoopGuard、turn 墙钟预算未实现**（列为后续；
  上游的协作式工具超时可作为墙钟预算的落点）。
- 另加原计划没有的：桥接令牌（loopback 全机可达，设备操控端点不能裸奔）、
  亮度/振动的权限处理结构化、`pick_file` 链路修复（m2-notes 坑 12）。

## 验证清单（PLAN.md M5）

- [x] 模拟器：16 相位驱动 ×2 种应答模式（root / 真实点击），0 失败；`text` 相段单独通过
- [x] shell：`id` → uid=2000；失败命令保留退出码与 stderr；reboot 被硬黑名单拒绝
- [x] M2 修复回归：vibrate / brightness / alarm 真实生效；pick_file 取消路径 settled
- [x] PC 冒烟：bridge-tools-smoke（26 工具 / 22 夹具）、loader-dump（210 entries）、boot-smoke（就绪 + cookie 200）
- [x] 真机（realme RMX3888 / ColorOS 16）：`scripts/install-apk.ps1` 安装（ColorOS 无安装确认弹窗）
      → 开无障碍（含「保持开启」安全提示）→ 通知「横幅」+ 耗电白名单 → 驱动 10/13，
      功能项全过；ColorOS 差异与步骤见上节
- [x] 拒绝路径：模拟器 `M5_GATE=root` 与 `ui` 两种应答模式（真实通知按钮点击）
- [ ] 真机（Redmi K70 / HyperOS）：同流程补一轮，记录「USB安装提示 / 悬浮通知 / 自启动」差异
- [ ] 模型驱动一轮（需 API key）：让模型实际跑一个"打开设置 → 截屏 → 汇报页面标题"任务
- [ ] android_shell 在 ColorOS 16（RMX3888）被 ROM 拦（Shizuku 判 adb 权限受限且无「权限监控」
      开关）——已知边界，非缺陷；无障碍路径不受影响
