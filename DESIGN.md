# Design

The private dashboard is a calm, high-clarity personal workspace for chad's solo owner: warm neutral surfaces, clean white cards, crisp sans-serif typography, semantic status pills, and compact responsive ergonomics on both desktop and mobile.

## Tokens

Defined in `ui/src/styles/shell.css` on `:root`.

| Token              | Value     | Job                                                              |
| ------------------ | --------- | ---------------------------------------------------------------- |
| `--paper`          | `#f7f7f5` | warm alabaster page ground                                       |
| `--slip`           | `#ffffff` | elevated cards, sheets, inputs, active navigation pills          |
| `--surface-subtle` | `#f1f1ee` | sidebar rail, column tracks, segmented control wells, code panes |
| `--ink`            | `#18181b` | primary text and primary actions                                 |
| `--muted`          | `#6b6b73` | secondary text and metadata                                      |
| `--line`           | `#e4e4e7` | 1px hairlines and card borders                                   |
| `--rule`           | `#d4d4d8` | stronger control borders                                         |
| `--accent`         | `#2563eb` | links, project chips, active selections, focus rings             |
| `--amber`          | `#b45309` | waiting tasks, pending alerts, medium priority                   |
| `--seal`           | `#dc2626` | failures, changes requested, high priority, stale/pressure       |
| `--settled`        | `#15803d` | done, approved, checks passing, success notices                  |

## Type

- UI & prose: Public Sans (self-hosted variable woff2, `ui/src/fonts`), 13.5px base (`14px` in rendered Notes prose), tabular numerals everywhere.
- Identifiers & code: system monospace (`12px`–`12.5px`).
- Headings use tight sentence case (`-0.02em` tracking), never oversized all-caps display serif.

## Components

- Navigation: compact light-stone left rail on desktop; sticky compact top header with horizontal pill navigation on `<= 860px`.
- Controls: `6px` radius, `32px` desktop height (`42px`–`44px` on coarse pointers), `16px` input font-size on mobile/touch to prevent iOS zoom-on-focus.
- Tasks: rounded column wells on desktop, single-column stacked sections with scrollable column-toggle pills on mobile. Active cards use uniform 1px borders (`--accent-border` for in progress, `--amber-border` + soft tint for waiting — never asymmetric single-side accent borders); done/cancelled omit edit actions.
- Notes: split list + rendered Markdown sheet on wide screens with safe typed VDOM rendering (no HTML interpretation), `Preview | Source` toggle, copy action, and close button.
- Pull requests: grouped white repository cards with compact rounded status pills; unknown reviews/checks stay neutral, never green.
- Host rosette (`ui/src/host/rosette.ts`): five concentric rings (memory, CPU, swap, I/O, data volume) colored by server phase (`--accent`/`--ink` clear, `--seal` pressure, `--muted` unknown/unavailable), respecting reduced motion.

## Constraints

- The dashboard CSP allows `font-src 'self'` and `img-src 'self' data:`; the server serves `/assets/*.{js,css,woff2}` only.
- Accessible names and tested copy remain stable contracts.

## Native iOS

`mobile/ios/` uses SwiftUI, not the dashboard's CSS tokens. Preserve system text,
SF Symbols, semantic surfaces, blue reminder controls and yellow note controls.

Voice capture is a direct hold gesture beside the existing capture actions.
Hold to record; release to transcribe and create in the current screen's context.
Do not put transcript review, destination selection or Save in the normal path.
Model download, microphone permission and notices belong on Voice Settings,
separate from capture.

Sliding up from an active hold locks recording for handsfree dictation. Keep a
single explicit Stop action visible across tabs and distinguish microphone startup
from actual recording. Notes also offers tap-start voice memos without requiring
transcription. Archived originals remain available for playback and accuracy
checks, independently of transcript save or recovery.

Cloud backup is opt-in, private and recording-scoped. Local-only, waiting,
rejected and verified-backed-up states must remain distinct. Never imply that
text sync or an audio upload completed merely because a connection exists.

Keep pending saves, verified saves and conflicts distinct. Use a recovery sheet
only for retained input that needs attention. A conflict keeps the transcript
selectable; discarding a draft requires confirmation. Use system
scrolling and Dynamic Type rather than shrinking text to fit.
