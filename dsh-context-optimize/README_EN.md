# dsh-context-optimize — Context Optimize mode

Adds a new **agent mode** (preset) to DSH: `上下文优化` / Context Optimize. It inherits
every plugin of the shipped `ptc` (PTC / agent mode) preset and replaces only the **compaction
backend**: instead of an eight-section prose summary, an earlier span of history is
folded into a **single card** that the model can ask about, expand, and actually read back.
The main agent calls `tools.fold_context` / `tools.ask_folded` / `tools.expand_folded`
inside `run_code` programs and prints their results with `inspect(...)`.

> Status: **v0.7.0**. 0.7.0 follows DSH `0.4.1-alpha.1`: the default session mode is
> now `ptc` (agent mode, programmatic tool calls via `run_code`), and the standard
> mode was renamed to legacy and is no longer the default. This mode now inherits
> the shipped `ptc.patch.yml` directly (not `standard`): it gains `tool-registry-ptc`
> and `tool-cua` (`exposedTool: cua`), calls the fold tools as `tools.*` inside
> `run_code` and prints results with `inspect(...)`, and its compaction gate also
> counts the PTC nested call event `tool/ptc-dispatch-start`.
>
> 0.6.4 follows the pressure-formula change in DSH
> `0.4.0-alpha.2`: the official engine now uses
> `threshold = floor(min(W × thresholdRatio, W − headroomTokens))` (**no longer
> deducting the request output cap**), defaults to `0.9 / 32768`, and adds a check
> that, without a configured `summarizationProvider`, the room above the trigger
> leaves at least `minSummaryTokens` for the summary. This package explicitly
> passes `0.25 / 65536`, so its threshold stays `min(W×25%, W−64K)`
> (1,048,576 window → 262,144 tokens); the real official engine was probed at
> 1M/256K, 1M/384K, 128K/64K and 80K/16K with both threshold and summary-room rules
> passing. The `check:compaction` sentinel now covers both rules.
>
> 0.6.3 fixed compaction-backend compatibility with DSH `0.4.0-alpha.1`: the official
> engine rejects `compactionRetries` (an unknown key fails construction) and adds
> `retainTail` (default `false` makes `retainRatio` inert). This package stops
> sending the old key and always passes `retainTail: true` to keep the raw-tail
> semantics.
>
> 0.6.2 lowered the automatic fold threshold from the official default of that time
> (80%) to **25%**, keeping about 16% of recent history verbatim; for a 1M window
> (with a 256K–384K output reservation) it folds around 262K tokens. The sidebar
> "Context outline" shows the auto-fold threshold, trigger, and tool-step gate.
>
> The theme of 0.6.0 was "retrieval must be real": model-visible
> output, session ownership, cross-restart archives and superseded constraints were all
> fixed; the card gained "Conclusions" and verbatim "Evidence"; and `/fold-tree` folds
> once and hands the whole fold tree to a fresh agent for audit.
> See [the 0.6.0 write-up](../Docs/context-optimize/实现-v0.6-取回与诊断.md) (Chinese).

## Compatibility (read this first after a DSH upgrade)

This plugin declares an **agent preset** that lists the shipped `ptc` (agent mode) preset's
plugins row by row. When DSH renames or removes one of those packages, the row becomes
a dead reference — and it fails **silently**:

- the "Context Optimize" mode disappears from the mode selector entirely;
- the Host plugin list still reports `context-optimize-host` and
  `preset-context-optimize` as `active`;
- `dsh --dump-config` still prints the stale package name verbatim.

**That is exactly what 0.6.0 and earlier did**: DSH `0.2.3-alpha.2` renamed
`@deepseek-ai/dsh-tool-office` to `@deepseek-ai/dsh-tool-document`, the preset kept
the old name, and the whole mode vanished.

What `0.6.1` changes (checked against DSH `0.3.0-rc.1`'s `standard.patch.yml`):

| Row | Change |
|---|---|
| `tool-document` | `tool-office` / `@deepseek-ai/dsh-tool-office` becomes `@deepseek-ai/dsh-tool-document` (the `office_*` tools become `document_*`) |
| `tool-cordis` | **added**: the shipped standard preset includes `cordis_inspect` (runtime inspection of services, events and slot contracts) and this mode was missing it |
| `tool-fs` | **drops** `applyPatch: false`: since DSH `0.2.3-alpha.2` `applyPatch` defaults to `edit`, so pinning it to `false` cost this mode the `apply_patch` tool |

**0.7.0 aligns with DSH `0.4.1-alpha.1`'s `ptc.patch.yml`**:

| Item | Change |
|---|---|
| Base | `standard` → `ptc` (agent mode): `tool-registry-ptc` is added and the only direct tool left for the model is `run_code`; no native tool root is mounted |
| `tool-cua` | Added with `config.exposedTool: cua` (it is `tools.cua` in PTC programs; `cua_run_code` was the direct tool of the legacy mode) |
| Fold tools | `fold_context` / `ask_folded` / `expand_folded` are PTC program bindings called as `await tools.<name>({...})` and printed with `inspect(...)`; `output.render` content is what `inspect` shows |
| Gate | `minToolStepsBetweenFolds` counts both `tool/call` (including outer `run_code`) and `tool/ptc-dispatch-start` (nested `tools.*` calls) |
| `tool-plugin-manager` / `tool-plugin-market` | Shipped `ptc` enables them conditionally on `profileContext`; the static preset pins `disabled: false` (Web/Desktop always have `profileContext`) |

After a DSH upgrade, run the sentinel (it relaunches itself under Electron, because only
Electron's `fs` can read `app.asar`):

```powershell
cd dsh-context-optimize
npm run check:preset     # resolves every preset package name and diffs row ids / tool-cua config against the shipped ptc.patch.yml
npm run check:compaction # instantiates the real official BasicCompactionEngine and checks keys, retainTail, pressure threshold and summary-room rules
```

Since DSH `0.4.0-alpha.2` the official pressure formula is
`floor(min(W × thresholdRatio, W − headroomTokens))` (the output cap `O` is no longer
deducted), defaulting to `thresholdRatio 0.9` / `headroomTokens 32768`; without a
`summarizationProvider`, the room above the trigger must leave at least
`minSummaryTokens` for the summary. This package explicitly passes `0.25 / 65536`,
so the official engine resolves `maxTokens = 65536` and `minSummaryTokens = 16384`,
which passes on typical windows.

> Known gap: this preset's `skill-filesystem` row does **not** set `customSkillDirs`, so
> the DSH-bundled skills (`dsh-doc`, `dsh-upgrade-plugin`, …) are not offered in this
> mode. The shipped row computes that path with `!!js` + `baseUrl`, which fails to
> evaluate across bundles and would take the mode down with it; losing the bundled
> skills is the cheaper trade. Change `cordis.patch.yml` and verify composition if you
> want them back.

## Why

The official backend (`@deepseek-ai/dsh-compaction-basic`) replaces the oldest
balanced span with a model-written eight-section summary. It is solid, but:

1. the summary is prose — the model can read it, not navigate it;
2. the trigger is water-level only, so work is folded either too early or too late.

This mode instead:

- **renders a card** with a fixed skeleton (what happened / conclusions / original request /
  evidence / files / commands / errors / still open / dead ends / retrieve), so the model
  can skim it;
- **archives the original span** (memory + `~/.dsh/storages/context-optimize/spans/<session>/`)
  so the agent can ask about it or read it back — including after a restart;
- **asks a low-effort "cruise" call** for the one-line claim, the conclusions and the
  open items, while files, commands, errors, evidence lines and dead ends are
  **extracted deterministically by code**;
- **gates folding**: the first fold always passes, later folds require another N tool
  steps (default 3), while the pressure threshold itself defaults to 25% of the window.

## `/fold-tree`: fold now, then audit the whole tree

```
/fold-tree
/fold-tree any repeated folding?
```

Fixed order: **fold once, lay out the tree, then start a fresh agent to audit it**.

- **Fold**: drives the official `compactNow` (safe range + full transaction). It folds even
  below the water mark; when no safe range exists you get an honest message and the audit
  still runs.
- **Lay out**: every folded span (`sp_` id, seq range, shadowed tokens, archive path, card
  body) plus the current context size and the constraint ledger. Beyond 60K characters it
  truncates newest-first and says how many spans were omitted.
- **Audit**: starts a **new agent** (spawn provider, result delivered back to this session).
  It sees only the cards — exactly what a future model would see. It checks whether each
  card's conclusions match its evidence, which facts live only in the archive, whether dead
  ends are mislabelled, whether later cards repeat earlier ones, and whether constraints
  conflict. **Diagnosis only**: no code changes, no folding, no file writes.

A new command rather than changing `/compact`: `/compact` has official semantics (fold once,
report counts) and should not grow a sub-agent side effect.

## Constraint ledger (v0.5, fixed in v0.6)

Sentences where the user says "must / never / only" are recorded **verbatim** and attached to
the **system prompt** — surface node 0, which compaction can never shadow, so the ledger is
structurally immune to folding.

- Deterministic extraction: trigger regexes + sentence splitting; injected blocks
  (`<system-reminder>`, `<referenced-sessions>`, `<compacted-summary>`) are **not** user speech.
- **Nothing is ever auto-invalidated.** Repeating a sentence refreshes its turn/timestamp, so
  "must use pwsh → must use bash → must use pwsh" ends up with pwsh in force. Entries with
  similar subjects are annotated with "if they conflict, the newer one wins"; the model
  decides, the code does not arbitrate (similar ≠ contradictory).
- Rendering is **newest first**; over budget, older entries are omitted (at least 4 kept) and
  the omission is reported with the turns involved.
- Persisted per session at `~/.dsh/storages/context-optimize/ledger/<session>.json`.

Background: [Lost in Context Compaction](https://arxiv.org/abs/2608.11242) (user constraints are
the first thing compaction loses) and
[U-Fold](https://aclanthology.org/2026.findings-acl.897/) (folding loses fine-grained
constraints, so the user's own words must survive verbatim).

## Mode prompt (edit this Markdown file)

What the mode tells the model lives in [`prompts/fold-mode.md`](prompts/fold-mode.md), not in code:

- the plugin reads that file at startup and registers it as **one system-prompt section**
  (order right after persona, name `context-optimize:fold-mode`);
- edit the Markdown to change wording, add rules, or translate it; reload/reinstall afterwards;
- an empty file registers nothing (this mode's fold prompt is omitted and only the PTC default prompt remains);
- registration is visible on the sidebar endpoint as
  `prompt: {"loaded":true,"order":…,"chars":…}`.

## The three fold tools (called inside `run_code` under PTC)

Under PTC the model can call only `run_code` directly. These three tools are program
bindings called as `await tools.<name>({...})`; print their results with `inspect(...)`
so the model sees them (pass `{}` when there are no arguments):

```ts
const r = await tools.ask_folded({ spanId: 'sp_xxxxxxxx', question: 'What failed back then?' }); inspect(r)
const p = await tools.expand_folded({ spanId: 'sp_xxxxxxxx', offset: 0, limit: 6000 }); inspect(p)
inspect(await tools.fold_context({}))
```

| Tool | What it does | When |
|---|---|---|
| `tools.fold_context` | Queue a fold of the oldest span (applies **next step**) | after many consecutive tool calls, when context has grown |
| `tools.ask_folded` | Ask a folded span a question → answer / confidence / what it still needs | **first choice**: cheap, keeps the raw text out of the context |
| `tools.expand_folded` | Read back the archived text (`offset`/`limit` paging) | fallback when asking fails |

Three hard rules in this release:

1. **The text must actually reach the model.** The host contract for `output.render()` says it
   is the *"pure projection … to Native/model content"*; under PTC `inspect(...)` shows that
   render content, and the binding also returns structured fields (`text` / `answer` / `message`).
   v0.5.0 returned only "archived text (0–24 / 24 chars)", which made retrieval a no-op.
2. **Session ownership comes from `exec.agent` only.** Without it the call fails loudly instead
   of falling back to the most recently active session (which read the wrong archive).
3. **Cross-restart retrieval.** Archive = memory + `index.json` / `<spanId>.txt` under
   `~/.dsh/storages/context-optimize/spans/<session>/` (400K chars per span). A memory miss
   falls back to disk; only when both miss does the tool say "no such span".

Also: `ask_folded` feeds only the card plus keyword-picked excerpts to one low-effort call; when
none of the question's keywords occur it says so instead of pretending the head of the archive is
relevant; an empty answer is reported as `ok=false` + `confidence: low`. `expand_folded` returns
the text **into the tool result** — in-place restore needs a verified Session append/replace path
and is scheduled for a later release. `fold_context` only queues, and the next `agent/pre-step`
redeems it through the official `context-overflow` branch (i.e. `selectCompactableRange(…, 0)` +
`compactRegion`), so it **really folds below the water mark**; a second call within 30 s is
refused (debounce).

## Install

**Desktop client** (the app manages its own profile; the CLI refuses `--dump-config` there):
open the Plugins page and install through the plugin manager, using either the absolute path of
this directory (local development) or the GitHub subdirectory spec:

```
github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-context-optimize
```

**dsh web** (`--profile web` applies to the web profile only):

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-context-optimize"
```

Restart DSH; the mode picker then offers **上下文优化**.
(Row-only changes in `cordis.patch.yml` hot-apply; **JS changes need a restart** — the ESM
module cache is process-wide.)

## Usage

1. Start a session and switch to the **上下文优化** mode.
2. Work as usual. Under token pressure, older task spans are folded into a card.
3. `/compact` still works — it drives the same backend.
4. `/fold-tree [focus]` folds once and starts an audit agent for the whole fold tree.

## UI: sidebar "Context outline" page

The plugin adds **a page of its own to the sidebar** (registered through
`dsh-better-sidebar`'s `ctx.betterSidebar.registerTab`, the same API its built-in pages use):

- a summary line: `N spans folded · X tok · Y nodes`, followed by the auto-fold
  threshold (default 25%) and verbatim retention (about 16%);
- a vertical axis, one node per fold: `48.2K tok · 546 nodes · 20:31`, tagged with the trigger
  (pressure / overflow recovery);
- a gate countdown: `N more tool steps before the next fold`, or `foldable now (N tool steps)`.

Data comes from this plugin's host half: `GET /context-optimize/outline?session=<id>` — the fold
history the backend itself recorded (`CompactionResult.shadowedTokenCount` / `shadowedSeqs`), not a
client-side guess. Unknown values render as `—`.

- The page **checks the session's mode first**: only the Context Optimize mode shows an outline; other
  modes show a single `Mode: <id>` line plus one sentence (the host reads `agentPreset` from the
  session header and treats a missing value as non-optimize).
- Without `dsh-better-sidebar` the page is not mounted at all (the composer-dock fallback is gone).
- the client half does not hot-reload unless `pnpm run dev:web` is running — **refresh the page**.

## How it works

```
agent/pre-step ──> pressure check (this package defaults to W×0.25, keeping 16% verbatim)  or  a queued fold_context
                     │
                     ├─ admission gate: ≥3 tool steps since the last fold? (first fold / explicit request always)
                     ├─ range selection (official: oldest balanced span; node 0 is never shadowed)
                     ├─ drop the system prompt the host prepends; archive only the real conversation
                     ├─ cruise call (low effort) → claim + conclusions + open items
                     ├─ deterministic extraction (files / commands / errors / verbatim evidence / dead ends) → card
                     ├─ write the archive to disk before rendering the "Retrieve" section
                     └─ compaction/summary → replacing user/message → compaction/end
                              ↑ only an error-free `end` promotes the span and arms the debounce
```

- **Inherit, do not rewrite**: transactions, `compaction/start|summary|end` locking,
  tool-pair balancing and the checkpoint source all come from the official
  `BasicCompactionEngine`; only `compactIfNeeded` (admission + explicit folds) and
  `summarize` (card) are overridden.
- **Two-phase registration**: `summarize()` only stages the span; it is promoted when the
  host's `compaction/end` carries no error. A rejected fold (range changed, card not smaller,
  commit failure) leaves neither the ledger nor the disk claiming "folded".
- **Hard card budget**: above 400 estimated tokens the card drops detail in a fixed order
  (files → commands → claim truncated → evidence halved) and keeps the addresses in "Retrieve";
  the header token counts are real estimates (CJK at 1.5 chars/token), no hard-coded `~0.4K`.
- **Same event vocabulary**: it still writes `compaction/*`, so `/compact`, the context
  panel and `toolResultPruner` keep working.
- **Fail soft**: if the cruise call fails, aborts or truncates, the card falls back to
  the deterministic body without a claim — a card always renders.

## Configuration

On the `context-optimize-compaction` row in `cordis.patch.yml`:

| Field | Default | Meaning |
|---|---|---|
| `thresholdRatio` | `0.25` | Auto-fold pressure fraction of the context window; official default in `0.4.0-alpha.2` is `0.9`, this package uses 25% |
| `retainRatio` | `0.16` | Recent verbatim tail fraction (of `W - output reservation`); official default. Since 0.4 the official `retainTail` defaults to `false`, which makes this inert; this package always passes `retainTail: true` to keep the raw-tail semantics |
| `headroomTokens` | `65536` | Pressure headroom (tokens kept free at the top of the window); official `0.4.0-alpha.2` default is `32768`, this package keeps the old `65536` (it also decides the official summary `maxTokens`; rerun `check:compaction` after changing it) |
| `minToolStepsBetweenFolds` | `3` | Tool steps required between folds; `0` disables the gate |
| `cruiseProvider` / `cruiseModel` | `''` | Route used to write the card; empty follows the routed request |
| `maxTokens` | `2000` | Card output cap (a card is far smaller) |
| `cardBudgetTokens` | `400` | Card render budget; detail is dropped in a fixed order above it |
| `locale` | `zh` | Card language: `zh` / `en` |
| `retrievalTools` | `true` | Render the "Retrieve" section (needs `tools.ask_folded` / `tools.expand_folded`) |
| `persist` | `true` | Write the disk archive; `false` keeps memory only (tests) |
| `spansRoot` | `''` | Archive root; empty derives it from `DSH_HOME` |

Automatic folds use the official `BasicCompactionEngine` pressure path; this
package forwards `thresholdRatio` / `retainRatio` / `headroomTokens` plus
`retainTail: true` to it. Since DSH `0.4.0-alpha.1` the pressure formula is
`floor(min(W × thresholdRatio, W − headroomTokens))` — the request output cap is
**no longer deducted**. This package explicitly passes `0.25 / 65536`, so a
1,048,576 window (whether the output reservation is 256K or 384K) triggers at
262,144 tokens and a 131,072 window at 32,768; smaller windows (W < 87,381) are
governed by `W − 65536`.

Since DSH `0.4.0-alpha.1` the official engine rejects `compactionRetries`
(an unknown key fails compaction-backend construction) and adds `retainTail`
(when it is `false`, the default, `retainRatio` is inert and recent dialogue is
quoted as text instead). This package no longer exposes `compactionRetries`
and always passes `retainTail: true`.

DSH `0.4.0-alpha.2` adds a summary-output-room check to the official engine: without
a configured `summarizationProvider`, the room above the trigger must leave at least
`minSummaryTokens` for the summary. The official `maxTokens` follows this package's
`headroomTokens` (65536) and `minSummaryTokens` defaults to `min(16384, maxTokens)`
= 16384, so the default config passes on typical windows (the sentinel probes
1M/256K, 1M/384K, 128K/64K and 80K/16K). If you lower `headroomTokens`, the check gets
harder; if you lower it a lot, lower `thresholdRatio` too or explicitly pass `maxTokens`
/ `minSummaryTokens` (official rule: when a headroom below about 21846 decides the
trigger, `maxTokens` or `minSummaryTokens` must not exceed three quarters of it).
After an upgrade run `npm run check:compaction`: it instantiates the real official
`BasicCompactionEngine` and probes the pressure threshold and summary-room rules.

## Known limits

- `expand_folded` returns the text into the tool result, not an in-place restore of history.
- Range selection is still the official "oldest balanced span", not episode boundaries.
- The archive is written **at fold time**, while the official `tool-result-pruner` has
  already trimmed long outputs to 4K head + 1K tail. Making "hide old outputs but keep the
  originals retrievable" real requires capturing at tool-result time — that is the
  precondition for the next release (L1 observation hiding).
- Memory keeps the newest 32 spans (the disk index and bodies are not capped); losing an
  archive never affects the session itself.

## Roadmap

- **v0.7 (P2)**: L1 observation hiding (capture at tool-result time, then hide old/long/used-up
  outputs) plus phase cards and a pre-fold handoff check (full-context plan vs card-only plan).
- **Evaluation**: three-arm pairing — A official compaction / B + reversible old-output hiding /
  C + phase cards and the handoff check; same model, repo snapshot and session prefix, judged per
  task rather than on averages.

## Design notes

- [实现-v0.6-取回与诊断.md](../Docs/context-optimize/实现-v0.6-取回与诊断.md) (Chinese)
- [实现-v0.6.2-高频自动折叠.md](../Docs/context-optimize/实现-v0.6.2-高频自动折叠.md) (Chinese)
- [审核-v0.5.0-折叠架构与更新建议.md](../Docs/context-optimize/审核-v0.5.0-折叠架构与更新建议.md) (Chinese)
- [设计-v0.5-四层与交接检查.md](../Docs/context-optimize/设计-v0.5-四层与交接检查.md) (Chinese)
- [设计-分层折叠与巡航.md](../Docs/context-optimize/设计-分层折叠与巡航.md) (Chinese)

## License

[MITNC-1.0](../LICENSE)
