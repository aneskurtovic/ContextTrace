/**
 * Markdown preview for instruction files.
 *
 * micromark with GitHub-flavoured extensions and raw HTML off: HTML in a file
 * is shown as text, never interpreted. Images are replaced by their alt text
 * and links lose their targets, so a preview can neither fetch anything nor
 * navigate the desktop window away from the app.
 */
import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";

/** Text without a leading YAML frontmatter block, which the panel shows instead. */
export function withoutFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

/** HTML comments outside code fences. Claude Code strips them before loading. */
export function withoutHtmlComments(text: string): string {
  // Fences are matched first and kept as they are, so a comment shown as an
  // example inside a code block survives.
  return text.replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~)|<!--[\s\S]*?-->/g, (match, fence: string | undefined) => fence ?? "");
}

export function renderMarkdown(text: string, options: { stripComments: boolean }): string {
  let body = withoutFrontmatter(text);
  if (options.stripComments) body = withoutHtmlComments(body);
  const html = micromark(body, {
    allowDangerousHtml: false,
    allowDangerousProtocol: false,
    extensions: [gfm()],
    htmlExtensions: [gfmHtml()],
  });
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html");
  doc.querySelectorAll("img").forEach((image) => {
    const stand = doc.createElement("span");
    stand.className = "md-image";
    stand.textContent = `[image: ${image.getAttribute("alt") || image.getAttribute("src") || "untitled"}]`;
    image.replaceWith(stand);
  });
  doc.querySelectorAll("a").forEach((link) => {
    const href = link.getAttribute("href");
    if (href) link.setAttribute("title", href);
    link.removeAttribute("href");
  });
  return doc.body.firstElementChild?.innerHTML ?? "";
}
