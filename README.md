# Batch Heading Adjust

> Paste a long article in from an AI and the heading levels come out scrambled — H3 inside H1, then back to H2?
> This plugin sets **every heading in the document (or just the blocks you selected) to one level, or shifts them all up/down by N steps** in a single click.

![Panel](https://raw.githubusercontent.com/JQKuser/siyuan-batch-heading-adjust/main/preview.png)

## What it does

- **Flatten the whole document** — mixed H1/H2/H3 in one click, so the outline finally looks clean.
- **Only the blocks you selected** — when most of the document is fine and only a section needs fixing.
- **Shift levels up or down** — promote or demote a range by N steps instead of making everything the same level.
- **Undo if you don't like it** — you get preview statistics first, and a one-click undo afterwards.

## How to use

1. Open the document you want to adjust and make sure it is the one currently being edited.
2. Click the H↑↓ button in the top bar to open the panel.
   You can also bind a shortcut to “Batch Heading Adjust: Open panel” in Settings → Keymap.
3. Choose the scope (whole document / selection only), choose a mode, set the value, then click **Run**.
4. Check the statistics in the confirm dialog and click **Confirm**.

Scope, mode, level and step are remembered, so the panel reopens with your last settings.

## Two modes

| Mode | Effect | Value |
| --- | --- | --- |
| Unify level | Every in-scope heading becomes the same level | Target H1 – H6 |
| Shift by steps | Each heading moves up/down by N levels, stopping at H1/H6 | −5 ~ +5 (positive demotes, negative promotes) |

For example, with +2: H1 → H3, H2 → H4, and H6 stays H6.

## Adjust only what you selected

Select something in the editor first, then open the panel:

- Multi-select blocks (drag the block handle, Shift-click, Ctrl+A);
- Or simply drag across text — spanning several blocks is fine;
- Or just put the caret inside one heading to handle that single block.

When the panel opens, the captured headings are listed as a **grey, read-only list** under “Scope” (e.g. `H3 Parsing`), so you can see exactly what will be touched. Paragraphs and lists caught in the selection are ignored.

A few notes:

- Capture happens **at the moment the panel opens**. If you change the selection while the panel is open, click **Recapture** next to the scope options to refresh the list.
- If nothing was selected, the panel says so, and “Selection only” will not modify anything.
- The captured selection belongs to one document; opening the panel in another document starts fresh.

## You see the numbers before anything changes

Clicking **Run** shows a confirm dialog first: scope, how many headings the document has, how many will change, how many are already fine, and how many are clamped at H1/H6. Nothing is written until you confirm.

Changed your mind? **Undo last adjust** puts the previous state back (last run only, kept in memory until SiYuan restarts).

## Known limitations

- Works on the **currently edited document** only — not across several documents at once.
- Heading blocks only: a `#` typed inside a paragraph is not treated as a heading, and selected non-heading blocks are only listed.
- Only each heading's own level changes; **the plugin does not re-nest blocks by parent/child relations**. An H3 directly under an H1 is possible after adjusting — that is by design.
- Inline formatting inside headings (bold, code, links) is preserved.
- Very large documents (hundreds of headings) take a little longer, since blocks are processed one by one.

## Install

SiYuan → Settings → Marketplace → Plugins → search “Batch Heading Adjust” → install and enable.

## Feedback

Bugs and ideas are welcome in [GitHub Issues](https://github.com/JQKuser/siyuan-batch-heading-adjust/issues).

## License

MIT
