export const plainExcerpt = (markdown: string) =>
  markdown
    .replace(/(^|\s)(#{1,6}|>)\s+/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
