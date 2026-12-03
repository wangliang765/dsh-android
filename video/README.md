# dsh-android 推广视频

一键渲染的项目介绍视频，用于视频网站发布（B 站 / YouTube / 知乎），目标是吸引 GitHub star。

## 现状

| 部分 | 状态 |
|---|---|
| 分镜脚本 | ✅ `storyboard.md`（叙事设计、发布文案、封面与标题） |
| 录制清单 | ✅ `recording-checklist.md`（12 条镜头，含拍摄规范与隐私红线） |
| 时间轴 | ✅ `script.json`（镜头顺序、素材映射、逐句字幕） |
| 图文卡片 | ✅ `cards/`（标题 / 六条硬约束 / CTA / 诚实边界） |
| 渲染管线 | ✅ `build.mjs`（HTML → Chrome 截图 → ffmpeg 合成 + ASS 字幕 + BGM） |
| 真机素材 | ⏳ 待录制，放进 `raw/` |
| BGM | ⏳ 待放入 `assets/bgm.mp3` |

## 使用

```powershell
cd E:\code\dsh-android\video

node build.mjs --cards-only   # 只出卡片 PNG（.build/frames）
node build.mjs --preview      # 只渲前 4 段，快速看效果
node build.mjs                # 渲染完整成片 → out/dsh-android-promo.mp4
```

素材缺失的段落会自动渲染成「待录制素材」占位板，**管线任何时候都能跑通**——录一条就能看到一条的效果，不必等素材齐。

## 素材要求

1. 把录制好的文件放进 `raw/`，命名严格照抄 `recording-checklist.md`（`shot01-hook.mp4` … `shot12-repo.mp4`）
2. BGM 放 `assets/bgm.mp3`（无版权音乐即可；缺失时输出静音）
3. 素材时长与分镜不符时：**短了自动冻结末帧补足，长了自动截断**——不会因为差几秒就报错

## 目录

```
storyboard.md            分镜与发布文案（含标题/封面/简介模板）
recording-checklist.md   录制执行清单
script.json              时间轴数据：段落、时长、字幕、素材映射
build.mjs                渲染管线
cards/                   卡片 HTML/CSS（可直接改文字，重跑即生效）
raw/                     真机录屏素材（待放入）
assets/bgm.mp3           BGM（待放入）
.build/                  中间产物（帧图、片段、字幕 ASS）
out/                     成片输出
```

## 调整方式

- **改字幕/时长/顺序**：编辑 `script.json` 的 `segments`，重跑 `node build.mjs`
- **改卡片文字**：编辑 `cards/*.html`，重跑
- **改配色/字体**：编辑 `cards/_style.css`（`--accent` 主色、`--ok` 成功色）
- **改构图**：编辑 `script.json` 的 `layout`（手机框位置、字幕带高度、注解板宽度）
