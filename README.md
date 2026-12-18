# Batch Heading Adjust (siyuan-batch-heading-adjust)

### 经常整理粘贴 AI 内容，标题层级乱成一团，一个个改标题太折磨人，一键批量统一调整整篇文档所有标题。

A SiYuan plugin that adjusts **all heading blocks of the currently active document** in one shot.

## Screenshots

**1. Panel (Mode 2: shift up/down)** — open it from the H↑↓ button in the top bar. The red, larger text at the top is the current document — make sure it is the one you meant.

![Panel](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/1%E6%A8%A1%E5%BC%8F%E4%BA%8C%E4%B8%BB%E7%AA%97%E5%8F%A3.png)

**2. Confirm dialog with preview statistics** — total headings / to change / untouched / clamped at H1-H6 before anything is written.

![Confirm dialog](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/2%E7%A1%AE%E8%AE%A4%E6%A1%86.png)

**3. One-click undo**

![Undo](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/3%E6%92%A4%E9%94%80.png)

**4. Mode 1 before / after** — mixed H1/H2/H3 flattened to a single level.

![Before](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/4%E6%A8%A1%E5%BC%8F%E4%B8%80%E4%BF%AE%E6%94%B9%E5%89%8D.png)

![After](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/5%E6%A8%A1%E5%BC%8F%E4%B8%80%E4%BF%AE%E6%94%B9%E5%90%8E.png)

## Features

- **Mode 1 — Unify:** set every heading block to one level (H1–H6).
- **Mode 2 — Offset:** shift every heading up/down by N steps (−5~+5), clamped to H1/H6.
- Rules: only heading blocks (`type='h'`); only each heading's own level is read — no parent/child tree alignment.
- Preview statistics before applying; all edits go into a single kernel transaction; the panel keeps an “Undo last adjust” button.
- Parameters are persisted; the panel stays open after a run.

## Local install

Copy the folder to `data/plugins/`, then enable it in **Settings → Marketplace → Downloaded → Plugins**. Reload the plugin after editing.

You can also enable it over the API:

```powershell
$h = @{ 'Authorization' = 'Token <your api token>' }
Invoke-RestMethod -Uri 'http://127.0.0.1:6806/api/petal/setPetalEnabled' -Method Post -Headers $h `
  -ContentType 'application/json' `
  -Body '{"packageName":"siyuan-batch-heading-adjust","enabled":true,"app":"desktop"}'
```

## Implementation notes

- In SQL, heading blocks are `type='h'` (not `heading`); the level lives in `subtype` (`h1`–`h6`).
- `/api/attr/setBlockAttrs` with `{level: n}` does **not** change the level (it only writes a useless IAL attribute).
- Correct path: `getBlockDOM` → rewrite `data-subtype` / `class` in the opening tag → `/api/transactions` with `action:"update"`.
- `reqId` is required in `/api/transactions` and must be a number.

## Package

```powershell
Compress-Archive -Path 'data\plugins\siyuan-batch-heading-adjust' -DestinationPath 'data\plugins\siyuan-batch-heading-adjust.zip' -Force
```

## License

MIT
