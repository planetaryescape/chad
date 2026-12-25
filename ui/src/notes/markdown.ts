import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"

type InlineNode =
  | { readonly _tag: "text"; readonly value: string }
  | { readonly _tag: "code"; readonly value: string }
  | { readonly _tag: "strong"; readonly value: string }
  | { readonly _tag: "em"; readonly value: string }
  | { readonly _tag: "del"; readonly value: string }
  | { readonly _tag: "link"; readonly label: string; readonly href: string }

const inlinePattern =
  /(`[^`\n]+`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*|(?<!\w)_([^_\n]+)_(?!\w)|(https?:\/\/[^\s<>()]+))/g

const parseInline = (text: string): ReadonlyArray<InlineNode> => {
  const nodes: Array<InlineNode> = []
  let last = 0
  inlinePattern.lastIndex = 0
  for (const match of text.matchAll(inlinePattern)) {
    const index = match.index ?? 0
    if (index > last) {
      nodes.push({ _tag: "text", value: text.slice(last, index) })
    }
    const token = match[0]
    if (token.startsWith("`")) {
      nodes.push({ _tag: "code", value: token.slice(1, -1) })
    } else if (match[2] !== undefined && match[3] !== undefined) {
      nodes.push({ _tag: "link", label: match[2], href: match[3] })
    } else if (match[4] !== undefined || match[5] !== undefined) {
      nodes.push({ _tag: "strong", value: match[4] ?? match[5] ?? "" })
    } else if (match[6] !== undefined) {
      nodes.push({ _tag: "del", value: match[6] })
    } else if (match[7] !== undefined || match[8] !== undefined) {
      nodes.push({ _tag: "em", value: match[7] ?? match[8] ?? "" })
    } else if (match[9] !== undefined) {
      const cleaned = match[9].replace(/[.,;:!?]+$/, "")
      const trailing = match[9].slice(cleaned.length)
      nodes.push({ _tag: "link", label: cleaned, href: cleaned })
      if (trailing !== "") nodes.push({ _tag: "text", value: trailing })
    }
    last = index + token.length
  }
  if (last < text.length) {
    nodes.push({ _tag: "text", value: text.slice(last) })
  }
  return nodes
}

const renderInline = <M>(h: Html.H<M>, text: string) =>
  parseInline(text).map((node, index) => {
    switch (node._tag) {
      case "text":
        return node.value
      case "code":
        return h.code.key(`c-${index}`).children(node.value)
      case "strong":
        return h.strong.key(`b-${index}`).children(node.value)
      case "em":
        return h.em.key(`i-${index}`).children(node.value)
      case "del":
        return h.s.key(`s-${index}`).children(node.value)
      case "link":
        return h.a
          .key(`a-${index}`)
          .attr("href", node.href)
          .attr("target", "_blank")
          .attr("rel", "noopener noreferrer")
          .children(node.label)
    }
  })

const splitTableRow = (line: string) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim())

const isTableSeparator = (line: string) =>
  /^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(line.trim())

const isBlockBoundary = (line: string) => {
  const trimmed = line.trim()
  return (
    trimmed === "" ||
    /^#{1,6}\s+/.test(trimmed) ||
    trimmed.startsWith("```") ||
    /^(?:---+|\*\*\*+|___+)$/.test(trimmed) ||
    /^>\s?/.test(trimmed) ||
    /^[-*+]\s+/.test(trimmed) ||
    /^\d+\.\s+/.test(trimmed)
  )
}

export const MarkdownBody = <M>(h: Html.H<M>, markdown: string) => {
  const normalized = markdown.replace(/\r\n/g, "\n").trim()
  if (normalized === "") {
    return h.p.class("empty").children("No content recorded.")
  }
  const lines = normalized.split("\n")
  const blocks: Array<View.Content<M, never>> = []
  let i = 0
  let blockIndex = 0

  while (i < lines.length) {
    const line = lines[i] ?? ""
    const trimmed = line.trim()
    if (trimmed === "") {
      i++
      continue
    }

    // Fenced code block
    const fence = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(trimmed)
    if (fence !== null) {
      const lang = fence[1] ?? ""
      const codeLines: Array<string> = []
      i++
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "")
        i++
      }
      if (i < lines.length) i++
      blocks.push(
        h.div
          .key(`code-${blockIndex++}`)
          .class("md-codeblock")
          .children(
            lang !== "" && h.span.class("md-code-lang").children(lang),
            h.pre.children(h.code.children(codeLines.join("\n"))),
          ),
      )
      continue
    }

    // Heading (# .. ######)
    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (heading !== null) {
      const level = heading[1]?.length ?? 1
      const content = renderInline(h, heading[2] ?? "")
      const key = `h-${blockIndex++}`
      if (level <= 1) {
        blocks.push(h.h3.key(key).class("md-h1").children(content))
      } else if (level === 2) {
        blocks.push(h.h3.key(key).class("md-h2").children(content))
      } else {
        blocks.push(h.h4.key(key).class("md-h3").children(content))
      }
      i++
      continue
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push(h.hr.key(`hr-${blockIndex++}`).class("md-hr"))
      i++
      continue
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: Array<string> = []
      while (i < lines.length && /^>\s?/.test((lines[i] ?? "").trim())) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""))
        i++
      }
      blocks.push(
        h.blockquote
          .key(`q-${blockIndex++}`)
          .class("md-quote")
          .children(
            quoteLines.map((entry, idx) =>
              h.p.key(`qp-${idx}`).children(renderInline(h, entry)),
            ),
          ),
      )
      continue
    }

    // Table
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1] ?? "")
    ) {
      const headers = splitTableRow(trimmed)
      i += 2
      const rows: Array<ReadonlyArray<string>> = []
      while (
        i < lines.length &&
        (lines[i] ?? "").trim() !== "" &&
        (lines[i] ?? "").includes("|")
      ) {
        rows.push(splitTableRow(lines[i] ?? ""))
        i++
      }
      blocks.push(
        h.div
          .key(`tbl-${blockIndex++}`)
          .class("md-table-wrap")
          .children(
            h.table
              .class("md-table")
              .children(
                h.thead.children(
                  h.tr.children(
                    headers.map((cell, idx) =>
                      h.th.key(`th-${idx}`).children(renderInline(h, cell)),
                    ),
                  ),
                ),
                h.tbody.children(
                  rows.map((row, rowIdx) =>
                    h.tr
                      .key(`tr-${rowIdx}`)
                      .children(
                        headers.map((_, colIdx) =>
                          h.td
                            .key(`td-${colIdx}`)
                            .children(renderInline(h, row[colIdx] ?? "")),
                        ),
                      ),
                  ),
                ),
              ),
          ),
      )
      continue
    }

    // Unordered list (including task list checkboxes)
    if (/^[-*+]\s+/.test(trimmed) || /^-(?=[A-Za-z0-9`*_[])/.test(trimmed)) {
      const items: Array<{
        readonly checked: boolean | null
        readonly text: string
      }> = []
      while (
        i < lines.length &&
        (/^[-*+]\s+/.test((lines[i] ?? "").trim()) ||
          /^-(?=[A-Za-z0-9`*_[])/.test((lines[i] ?? "").trim()))
      ) {
        const raw = (lines[i] ?? "").trim().replace(/^[-*+]\s*/, "")
        const task = /^\[([ xX])\]\s+(.+)$/.exec(raw)
        if (task !== null) {
          items.push({
            checked: task[1]?.toLowerCase() === "x",
            text: task[2] ?? "",
          })
        } else {
          items.push({ checked: null, text: raw })
        }
        i++
      }
      blocks.push(
        h.ul
          .key(`ul-${blockIndex++}`)
          .class("md-list")
          .children(
            items.map((item, idx) =>
              h.li
                .key(`li-${idx}`)
                .class(item.checked === null ? "" : "md-task-item")
                .children(
                  item.checked !== null &&
                    h.span
                      .class(item.checked ? "md-check is-done" : "md-check")
                      .attr("aria-hidden", "true")
                      .children(item.checked ? "✓" : ""),
                  renderInline(h, item.text),
                ),
            ),
          ),
      )
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: Array<string> = []
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""))
        i++
      }
      blocks.push(
        h.ol
          .key(`ol-${blockIndex++}`)
          .class("md-list")
          .children(
            items.map((item, idx) =>
              h.li.key(`oli-${idx}`).children(renderInline(h, item)),
            ),
          ),
      )
      continue
    }

    // Paragraph
    const paragraph: Array<string> = []
    while (i < lines.length && !isBlockBoundary(lines[i] ?? "")) {
      paragraph.push((lines[i] ?? "").trim())
      i++
    }
    blocks.push(
      h.p
        .key(`p-${blockIndex++}`)
        .class("md-paragraph")
        .children(renderInline(h, paragraph.join(" "))),
    )
  }

  return h.div
    .class("note-rendered")
    .attr("aria-label", "Rendered Markdown")
    .children(blocks)
}
