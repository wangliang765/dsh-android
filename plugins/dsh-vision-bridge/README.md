# dsh-vision-bridge

English | [中文](README.zh.md)

DeepSeek Harness tool plugin: gives a **text-only model eyes**. Registers `analyze_image(file_path, prompt?)` — hands an image file to the configured vision route for one-shot analysis and **writes only the textual conclusion back into context**.

The text model's workflow becomes: notice it needs to see → call `analyze_image` with a specific question → keep reasoning over the returned description. No image blocks ever enter the session log, so text-only routes stay risk-free.

## Versus native vision

- Native (ticking vision in the catalog / selecting an official vision model): the model looks at images directly — right when a session is multimodal throughout.
- This plugin: the main brain stays a text model and delegates one image at a time — right when screenshots or charts show up only occasionally.

## Backend configuration

Defaults to the official vision route (`deepseek-official` / `deepseek-v4-flash-vision-exp`) and works **zero-config** — provided that model declares image input (the shipped default catalog does; hand-added rows tick vision on the Models page).

Any registered route can be hot-switched through the `dsh-vision-bridge` settings section (the Plugins page's Vision bridge card edits exactly these fields):

```yaml
backendProvider: deepseek-official
backendModel: deepseek-v4-flash-vision-exp
prompt: 请描述这张图片的关键内容。
```

## Known boundaries

- Accepts disk paths only (PNG/JPEG/WebP/GIF); images pasted into the composer travel the attachment channel and are outside this tool's parameters for now.
- Analysis quality is whatever the chosen backend delivers; a backend without declared image input makes the tool refuse with `UNSUPPORTED_CONTENT`, pointing at the Models page.
