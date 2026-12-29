# dsh-ime-compat

Chinese IME compatibility for DSH: keep your input method in Chinese mode and type **`、`** instead of switching to English just to open the native `/` command menu (commands and skills both appear). The trigger positions are **exactly the native `/` positions**. Typing `、` does **not** rewrite the draft; only when you actually pick a command does the native flow replace `、` with `/`; if you pick nothing, it stays `、`.

## Install

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ime-compat"
```

Restart DSH Web after installing. On the desktop app use its bundled CLI with `--profile desktop`; for local development see [Docs/Install.md](../Docs/Install.md) (`link:`). Uninstall:

```powershell
dsh plugin --profile web remove dsh-ime-compat
```

## Usage

Enabled on install — no toggle, no settings page. Use `、` wherever native `/` would trigger:

| Position | Result after typing `、` |
|---|---|
| Start of the draft, or after whitespace (including newlines) | Native command menu opens (same as `/`) |
| After Chinese / ASCII punctuation such as `，、`, `。、` | Same as above |
| After word characters — CJK letters, ASCII letters, digits, `_` (`你好、`, `abc、`) | **No trigger**; a plain `、` (native `/` does not trigger there either) |
| URL carve-outs such as `:/` and `//` | No trigger (same as native `/`) |

**What picking a command does (all native):**

- Commands that keep taking input (e.g. `/goal`): `、goal` becomes a `/goal ` command chip.
- Skills: `、skill-name` becomes `/skill-name ` (native skill reference styling).
- Execute / action / picker commands (e.g. `/compact`, `/model`): identical to native `/` — picking consumes the command token, executing the command or opening its secondary picker (the picker consumes it only after confirmation; cancelling keeps `、model`).
- **Nothing picked**: press Esc or click outside to close, keep typing ordinary text after `、`, etc. — the draft keeps `、` untouched and never silently turns into `/`. Sending the message sends the literal `、` text.

Native `/` behavior is unchanged; `@` references and IME composition are never touched.

## How it works

Pure client plugin. It only wraps `track()` on the `inputTriggers` per-session trigger controller:

1. After every composer edit, native `track(detectText, caret, guard, draftRev)` runs `detectTrigger()` to decide whether the command / skill menu opens.
2. Before handing the draft to `track()`, this plugin builds a **same-length shadow draft**: scanning backwards under the native `/` boundary rules, if it finds a `、` that is in a legal `/` trigger position, it temporarily substitutes only that trigger character with `/`. The real draft, caret, DOM and `draftRev` are untouched. A real `/`, an active `@` reference, `claimed` / `frozen` phases, or no legal trigger all pass through unchanged.
3. Native `detectTrigger()` therefore sees a `/` trigger at the same offset and `draftRev`; the native `command` and `skill` sources open their menu, filter, and handle arrows / Tab / Enter / mouse as usual.
4. On a real pick, the native command code uses its `span`: input commands / skills dispatch `slash/input-begin-command` / `slash/input-insert-text` to replace the real text with `/…`; execute / action / picker commands use `slash/input-consume-token`, exactly like native `/`. The shadow draft is the same length as the real one, so those spans remain exact for the real draft.
5. Esc / outside click / typing on: nothing was rewritten, so the draft still holds `、`.

No host files are modified, no runtime npm packages are needed, and no model calls are made. Unloading or disabling the plugin restores the `sessionOf` / `track` prototypes (only this plugin's wrapper layer if another plugin wrapped on top).

### Relation to similar plugins

- Do **not** enable together with `dsh-zh-slash`: it rewrites the draft from `、` to `/` immediately on input and always converts a leading `、`, which conflicts with this plugin's “keep `、` until picked” contract. Pick one.
- `dsh-inline-trigger` relaxes `/` / `@` trigger positions after CJK letters; it does not handle `、`. When both are installed, this plugin only treats `、` as `/` inside the native boundary; any relaxed boundary behavior comes from that plugin.

### Known limits

- **Compatibility scope**: written against **DSH 0.4.0-rc.1** client source (the `inputTriggers` service, `InputTriggerController.track(draft, caret, guard, draftRev)`, the `detectTrigger` boundary and `@`-first rules, the three `CommandUiRuntime` dispatch kinds, and `ui-skill`'s `onPick`); earlier DSH versions are not verified. If a future DSH changes this seam, the plugin stops taking effect and needs an adapter (console errors are prefixed `[ime-compat]`, or it falls back to not rewriting the draft).
- **IME behavior**: composition stays native to the editor; the plugin only acts after `、` is committed into the draft and the composer publishes an update. Sogou, Microsoft Pinyin, and other full-string commits go through the same path. The repository has no automated real-IME end-to-end check; real use is the final reference.
- A leading `、` is treated as a command entry because it equals a native leading `/`; there is no escape for a literal leading `、`. Type `、` after a word character when you want it literal.

## Tests

```powershell
cd dsh-ime-compat
npm test
```

`test/ime-slash.test.mjs` covers trigger / non-trigger positions, `@` and URL protection, guards, prototype wrapping and restoration, and the `apply` injection seam.

## License

[MITNC-1.0](../LICENSE) (MIT + NO CLAUDE License, source-available) © 殷泽凌 (yzlin499)
