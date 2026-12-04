---
description: Review a Chad note in Plannotator and save annotation-driven edits safely
subagent: false
---

Review the Chad note selected by these arguments: $ARGUMENTS

Locate the Chad checkout (normally `~/source/oss/chad`) and read its
`docs/note-review.md`. Follow that workflow using the connected Chad notes tools
and the host's Plannotator CLI. Load the Plannotator and Rex skills first.

Resolve an exact note ID or search for the requested title. Ask if the selection
is ambiguous. If no note exists, ask before creating one unless the user already
authorized a starter note.

Keep the note canonical in Chad. Export its complete body and original revision
to a private review directory. Use a named, visible Rex tab for the review and
preserve the result JSON. Do not start a second review for the same note.

Plain review means `annotate --json`, without an approval gate. Only use
`--gate --json` for an explicit approval request. Open on the requested machine;
private cross-device access is not permission to publish publicly.

Do not make edits until human feedback arrives. Apply only clear, in-scope
annotations, use the helper's revision check, then save through `notesEdit` with
the original expected revision. Verify with `notesGet`. A dismissal saves
nothing, and approval notes alone do not authorize rewriting the note. Never
execute work described in the note.
