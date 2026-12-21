# Design

World: **Engraved Note**. The private dashboard is an intaglio note issued to its one owner: security paper, one ink, serials on every record, and a single ornament, the guilloche rosette, drawn live from host data. Mode: Operate. Standard web controls throughout; the world supplies only type, palette, density and the rosette.

## Tokens

Defined in `ui/src/styles/shell.css` on `:root`. Older token names (`--canvas`, `--raised`, `--attention`) alias the new ones so other panels inherit the world.

| Token       | Value     | Job                                                                       |
| ----------- | --------- | ------------------------------------------------------------------------- |
| `--paper`   | `#e3e8e0` | page ground (cool green-grey security paper, faint 4px line texture)      |
| `--slip`    | `#f2f5ef` | cards, sheets, inputs                                                     |
| `--ink`     | `#15201b` | text, primary buttons, pressed toggles                                    |
| `--rail`    | `#16221d` | navigation rail (inverted plate)                                          |
| `--line`    | `#a9b5ad` | hairlines between records                                                 |
| `--rule`    | `#2c3b34` | 3px double rules under headers                                            |
| `--muted`   | `#4a5952` | secondary text (6:1 on paper)                                             |
| `--accent`  | `#1b5560` | plate teal: links, project names, selection, focus                        |
| `--seal`    | `#a3311a` | vermilion: only what needs the owner (waiting, failures, pressure, stale) |
| `--settled` | `#2c6342` | done, answered, success notices                                           |

## Type

- Display: Bodoni Moda (self-hosted variable woff2, `ui/src/fonts`). Uppercase tracked page titles, column counts, serials, metric values.
- Body: Public Sans. 14px base, tabular numerals everywhere.
- Small labels: 11 to 11.5px, 0.08 to 0.14em tracking, uppercase.

## Components

- Page actions: search, New, Refresh and layout stay visible in each panel's toolbar, top right; the command bar mirrors them rather than replacing them.
- Buttons: 2px radius, 1px ink border, transparent fill; primary and pressed are solid ink. Disabled is dotted. Card actions are borderless until hover.
- Records are separated by hairlines and double rules, never shadows; task slips carry the only shadow (offset, soft).
- State is line form as well as hue: in progress gets an ink border, waiting a dashed vermilion border, done a green title, cancelled a struck title and no excerpt.
- Sheets (note reader, editors, host certificate) use a rule border plus an inset hairline outline, like a printed frame.
- Notes open as a sticky right-hand sheet at 1280px and above.
- Host rosette (`ui/src/host/rosette.ts`): one guilloche ring per dimension, inner to outer memory, CPU, swap, I/O, data volume. Amplitude follows the reading, colour follows the server phase (teal/ink clear, vermilion pressure, grey unknown), unavailable is a dashed flat circle. Rendered as an SVG data URI because the typed `h` builder has no SVG tags; drawn in once with a stroke animation that respects reduced motion.

- Pull requests: repository-labelled rows, pressed scope filters, title/repository search and explicit pagination. Unknown reviews and checks remain unknown, never green success. PR details use a Pierre file tree beside a split/unified diff, stacked below 760px. Both panels inherit the existing paper, ink, rules and focus treatment. Viewer code loads only when a PR opens.
## Constraints

- The dashboard CSP allows `font-src 'self'` and `img-src 'self' data:`; the server serves `/assets/*.{js,css,woff2}` only.
- Accessible names and tested copy are part of the contract; restyle around them.
