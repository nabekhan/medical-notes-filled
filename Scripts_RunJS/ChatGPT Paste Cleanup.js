/**
 * @RunJS ChatGPT Paste Cleanup
 */
const runJS = this;
const { MarkdownView, Notice, htmlToMarkdown } = await runJS["import"]("obsidian");
const { workspace, vault, fileManager } = runJS.app;
const key = Symbol.for("chatgpt-paste-cleanup");
const faviconLink = /^\s*!?\[image\]\(<?([^()\s>]+)>?\)\s*$/i;
const link = /(?<!\\)(!?)\[((?:\\.|[^\]\\\n])*)\]\((<?https?:\/\/[^()\s>]+>?)([ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)/gi;
const marker = /\uE000chatgpt-svg-(\d+)\uE001/g;
const supported = /s2\/favicons|images\.openai\.com|utm_source=chatgpt|<svg\b/i;

function urlOf(raw) {
  try {
    const url = new URL(raw.replace(/^<|>$/g, "").replace(/\\&|&amp;/gi, "&"));
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function publisherHome(raw) {
  const url = urlOf(raw);
  if (!url || !["www.google.com", "google.com"].includes(url.hostname) || url.pathname !== "/s2/favicons") return null;
  const domain = url.searchParams.get("domain") || url.searchParams.get("domain_url");
  const publisher = domain && urlOf(/^https?:\/\//i.test(domain) ? domain : "https://" + domain);
  return publisher && publisher.origin + "/";
}

function withoutTracking(raw) {
  return raw.replace(/(\?|\\?&)utm_source=chatgpt(?:\.com)?(?=\\?&|#|$)(\\?&)?/gi,
    (_, separator, next) => next ? separator : "");
}

function sourceLabel(text) {
  text = text.trim();
  if (!text || text.length > 240 || /^(?:[#>*\x60~|]|[-+]\s|\d+[.)]\s)/.test(text)) return null;
  const group = text.match(/^(.*\S)\s*\+\s*(\d{1,3})$/);
  const label = group ? group[1] : text;
  const linked = label.match(/^\[((?:\\.|[^\]\\])+)\]\((<?https?:\/\/[^()\s>]+>?)\)$/i);
  const href = linked ? urlOf(withoutTracking(linked[2]))?.href : null;
  if (!href && /[[\]<>]/.test(label)) return null;
  return { title: linked ? linked[1].replace(/\\([\\[\]])/g, "$1") : label, href, more: Number(group?.[2] || 0) };
}

function labelText(text) {
  return text.replace(/([\\[\]])/g, "\\$1");
}

function isInlineImage(url) {
  return url?.protocol === "https:" && url.hostname === "images.openai.com"
    && url.searchParams.get("purpose") === "inline";
}

function imageTitle(title) {
  return title.replace(/[ \t]*\|[ \t]*\d+(?:x\d+)?[ \t]*$/i, "").trim() + " | 300";
}

function cleanDestination(destination) {
  return destination.startsWith("<") && destination.endsWith(">")
    ? "<" + withoutTracking(destination.slice(1, -1)) + ">"
    : withoutTracking(destination);
}

function readImageLine(line) {
  const images = [];
  let end = 0;
  for (const match of line.matchAll(link)) {
    if (line.slice(end, match.index).trim() || !isInlineImage(urlOf(match[3]))) return [];
    images.push(match);
    end = match.index + match[0].length;
  }
  return line.slice(end).trim() ? [] : images;
}

function readCaption(line, indent) {
  if (!line || line.match(/^[ \t]*/)[0] !== indent) return "";
  const title = line.trim().replace(/^(\*\*|__|\*|_)(.+)\1$/, "$2");
  if (!/^[\p{L}\p{N}]/u.test(title) || /[[\]<>|\x60]|[.!?;:]$|^(?:source|image credit):/i.test(title)
    || title.length > 100 || title.split(/\s+/).length > 12) return "";
  return title;
}

function readImageRow(lines, start, images) {
  const indent = lines[start].match(/^[ \t]*/)[0];
  const embeds = [];
  let end = start;
  const nextPart = (index) => lines[index + 1]?.trim() === "" ? index + 2 : index + 1;

  while (images.length) {
    const captionIndex = nextPart(end);
    const caption = images.length === 1 ? readCaption(lines[captionIndex], indent) : "";
    for (const [, , originalTitle, destination, suffix = ""] of images) {
      const title = imageTitle(caption ? labelText(caption) : originalTitle);
      embeds.push("![" + title + "](" + cleanDestination(destination) + suffix + ")");
    }
    if (caption) end = captionIndex;
    const next = nextPart(end);
    if (lines[next]?.match(/^[ \t]*/)[0] !== indent) break;
    images = readImageLine(lines[next]);
    if (images.length) end = next;
  }
  return { end, text: indent + embeds.join("    ") };
}

function cleanLine(line, stats) {
  const output = [];
  let cursor = 0;
  for (const code of line.matchAll(/(?<!\x60)(\x60+)(?!\x60)(.*?)\1(?!\x60)/g)) {
    output.push(clean(line.slice(cursor, code.index), false), code[0]);
    cursor = code.index + code[0].length;
  }
  return output.join("") + clean(line.slice(cursor), true);

  function clean(text, endOfLine) {
    return text.replace(link, (original, embed, title, destination, suffix = "") => {
      const cleaned = cleanDestination(destination);
      const url = urlOf(cleaned);
      if (!url) return original;
      const image = isInlineImage(url);
      const formattedTitle = image ? imageTitle(title) : title;
      const imageChanged = image && (!embed || formattedTitle !== title);
      if (imageChanged) stats.images++;
      if (destination !== cleaned) stats.tracking++;
      if (!imageChanged && destination === cleaned) return original;
      return (embed || image ? "!" : "") + "[" + formattedTitle + "]("
        + cleaned + suffix + ")";
    }).replace(/&(?:amp;)?#(?:x0*20|0*32);/gi, (match, offset, whole) =>
      endOfLine && /^[ \t]*$/.test(whole.slice(offset + match.length)) ? "" : " ");
  }
}

function unsafeSvgCss(value) {
  return /\\|@import\b|@font-face\b|\/\*/i.test(value)
    || [...value.matchAll(/url\s*\(\s*(['"]?)(.*?)\1\s*\)/gi)].some((match) => !/^#[\w:.-]+$/.test(match[2]));
}

function keepSvg(source, assets) {
  if (source.length > 2_000_000 || /<!DOCTYPE|<!ENTITY/i.test(source)) return null;
  const namespace = "http://www.w3.org/2000/svg";
  const markup = source.replace(/^<\?xml\b[^?]*\?>\s*/i, "").replace(/^<svg\b[^>]*>/i,
    (tag) => /\bxmlns\s*=/.test(tag) ? tag : tag.replace(/^<svg\b/i, '<svg xmlns="' + namespace + '"'));
  const root = new DOMParser().parseFromString(markup, "image/svg+xml").documentElement;
  if (root.localName !== "svg" || root.namespaceURI !== namespace || root.querySelector("parsererror")) return null;
  const disallowed = /^(?:script|foreignobject|iframe|object|embed|audio|video|link|animate(?:motion|transform|color)?|set|discard|mpath)$/i;
  for (const node of [root, ...root.querySelectorAll("*")]) {
    if (node.namespaceURI !== namespace || disallowed.test(node.localName)
      || (node.localName === "style" && unsafeSvgCss(node.textContent))) {
      node.remove();
      continue;
    }
    for (const attribute of [...node.attributes]) {
      const name = attribute.localName.toLowerCase();
      const value = attribute.value.trim();
      const localHref = /^#[\w:.-]+$/.test(value) || (node.localName === "image"
        && /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(value));
      if (name.startsWith("on") || name === "base" || name === "src" || (name === "href" && !localHref)
        || ((name === "style" || /url\s*\(|\\/i.test(value)) && unsafeSvgCss(value))) node.removeAttributeNode(attribute);
    }
  }
  const label = (root.getAttribute("aria-label") || root.querySelector("title")?.textContent || "SVG diagram")
    .replace(/[\r\n\[\]|]/g, " ").trim().slice(0, 120) || "SVG diagram";
  const index = assets.push({ label, markup: new XMLSerializer().serializeToString(root) }) - 1;
  return "\uE000chatgpt-svg-" + index + "\uE001";
}

function richMarkdown(html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const citations = [];
  const assets = [];
  for (const anchor of template.content.querySelectorAll("a[href]")) {
    const icon = [...anchor.querySelectorAll("img[src]")].find((image) => publisherHome(image.getAttribute("src")));
    const href = urlOf(withoutTracking(anchor.getAttribute("href")));
    const label = sourceLabel(anchor.textContent);
    if (!icon || !href || !label || publisherHome(href.href)) continue;
    const group = label.more ? "+" + label.more : "";
    const text = "\n\n[image](<" + urlOf(icon.getAttribute("src")).href + ">)\n\n["
      + labelText(label.title) + "](<" + href.href + ">)" + group + "\n\n";
    const index = citations.push(text) - 1;
    anchor.replaceWith(document.createTextNode("\uE002chatgpt-cite-" + index + "\uE003"));
  }
  for (const svg of template.content.querySelectorAll("svg")) {
    if (svg.closest("button, a, [aria-hidden='true']")) continue;
    const viewBox = (svg.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
    const width = viewBox[2] || parseFloat(svg.getAttribute("width"));
    const height = viewBox[3] || parseFloat(svg.getAttribute("height"));
    if (!svg.querySelector("title") && svg.getAttribute("role") !== "img" && !(width >= 64 && height >= 64)) continue;
    const token = keepSvg(svg.outerHTML, assets);
    if (token) svg.replaceWith(document.createTextNode(token));
  }
  const text = htmlToMarkdown(template.content).replace(/\uE002chatgpt-cite-(\d+)\uE003/g,
    (match, index) => citations[Number(index)] ?? match);
  return { text, assets };
}

function cleanMarkdown(markdown, existing = "", assets = []) {
  const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const output = [];
  const definitions = [];
  const used = new Set([...((existing + "\n" + markdown).matchAll(/\[\^([^\]\s]+)\]/g))]
    .map((match) => match[1].toLowerCase()));
  const stats = { footnotes: 0, direct: 0, images: 0, tracking: 0 };
  const fence = /^([ \t]*(?:>[ \t]*)*)(\x60{3,}|~{3,})[ \t]*([^ \t]*).*$/;
  const svgStart = /^([ \t]*)(?:<\?xml\b[^?]*\?>[ \t]*(?:<svg\b|$)|<svg\b)/i;
  const svgEnd = /<\/svg\s*>[ \t]*$/i;
  const frontmatterEnd = lines[0] === "---"
    ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line)) : -1;
  let nextId = 1;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (index <= frontmatterEnd) {
      output.push(line);
      continue;
    }
    const opener = line.match(fence);
    if (opener) {
      let end = index + 1;
      for (; end < lines.length; end++) {
        const closer = lines[end].match(fence);
        if (closer && !closer[3] && closer[2].startsWith(opener[2])) break;
      }
      const body = lines.slice(index + 1, end).join(newline).trim();
      const token = end < lines.length && /^(?:svg|xml|html)?$/i.test(opener[3])
        && svgStart.test(body) && svgEnd.test(body) && keepSvg(body, assets);
      output.push(...(token ? [opener[1] + token] : lines.slice(index, end + 1)));
      index = end;
      continue;
    }
    const svg = line.match(svgStart);
    if (svg) {
      const end = lines.findIndex((candidate, position) => position >= index && svgEnd.test(candidate));
      const token = end >= 0 && keepSvg(lines.slice(index, end + 1).join(newline).trim(), assets);
      if (token) {
        output.push(svg[1] + token);
        index = end;
        continue;
      }
    }
    const images = readImageLine(line);
    if (images.length) {
      const row = readImageRow(lines, index, images);
      if (row.end !== index || row.text !== line) stats.images++;
      output.push(row.text);
      index = row.end;
      continue;
    }
    const icon = line.match(faviconLink);
    const home = icon && publisherHome(icon[1]);
    if (home) {
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      const label = next < lines.length && sourceLabel(lines[next]);
      const indent = line.match(/^[ \t]*/)[0];
      if (label && lines[next].match(/^[ \t]*/)[0] === indent) {
        let id;
        do {
          id = "chatgpt-source-" + nextId++;
        } while (used.has(id));
        used.add(id);
        const reference = "[^" + id + "]";
        let definition = reference + ": [" + labelText(label.title) + "](<" + (label.href || home) + ">)";
        if (!label.href) definition += " Publisher homepage. Article URL unavailable in the paste.";
        if (label.more) definition += " " + label.more + (label.more === 1 ? " additional source was" : " additional sources were")
          + " listed without URLs.";
        definitions.push(definition);
        let previous = output.length - 1;
        while (previous >= 0 && !output[previous].trim()) previous--;
        if (previous >= 0 && !/^\s*(?:#{1,6}\s|[|>]|[-*+]\s*$|(?:-{3,}|\*{3,}|_{3,})\s*$|\x60{3,}|~{3,})/.test(output[previous])
          && !/\|\s*$/.test(output[previous])) {
          output[previous] = output[previous].replace(/([ \t]*)$/, reference + "$1");
          output.length = previous + 1;
        } else {
          output.push(indent + reference);
        }
        stats.footnotes++;
        if (label.href) stats.direct++;
        index = next;
        continue;
      }
    }
    output.push(cleanLine(line, stats));
  }
  const changed = Boolean(stats.footnotes || stats.images || stats.tracking || assets.length);
  return { body: changed ? output.join(newline) : markdown, definitions, assets, stats, changed };
}

function withFootnotes(body, definitions) {
  if (!definitions.length) return body;
  const newline = body.includes("\r\n") ? "\r\n" : "\n";
  const gap = !body || /\r?\n\r?\n$/.test(body) ? "" : /\r?\n$/.test(body) ? newline : newline + newline;
  return body + gap + definitions.join(newline) + newline;
}

const writes = new Map();
async function withAttachments(cleaned, notePath) {
  const embeds = [];
  for (const asset of cleaned.assets) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(asset.markup));
    const hash = Array.from(new Uint8Array(digest).slice(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const filename = "chatgpt-svg-" + hash + ".svg";
    let pending = writes.get(filename);
    if (!pending) {
      pending = (async () => {
        for (const file of vault.getFiles()) {
          if (file.name === filename && await vault.read(file) === asset.markup) return file;
        }
        return vault.create(await fileManager.getAvailablePathForAttachment(filename, notePath), asset.markup);
      })();
      writes.set(filename, pending);
    }
    try {
      const file = await pending;
      embeds.push("!" + fileManager.generateMarkdownLink(file, notePath, undefined, asset.label));
    } finally {
      if (writes.get(filename) === pending) writes.delete(filename);
    }
  }
  return cleaned.body.replace(marker, (match, index) => embeds[Number(index)] ?? match);
}

async function paste(editor, path, original, cleaned) {
  const from = editor.getCursor("from");
  const to = editor.getCursor("to");
  const start = editor.posToOffset(from);
  const finish = editor.posToOffset(to);
  const sameSelection = () => editor.getValue() === original
    && editor.posToOffset(editor.getCursor("from")) === start && editor.posToOffset(editor.getCursor("to")) === finish;
  let body;
  try {
    body = cleaned.assets.length ? await withAttachments(cleaned, path) : cleaned.body;
  } catch (error) {
    console.error("ChatGPT Paste Cleanup could not save an SVG", error);
    new Notice("Could not save an SVG attachment. Its markup was kept.");
    body = cleaned.body.replace(marker, (match, index) => cleaned.assets[Number(index)]?.markup ?? match);
  }
  if (!sameSelection()) {
    new Notice("The note or cursor changed during cleanup. Paste again.");
    return;
  }
  const changes = [{ from, to, text: body }];
  if (cleaned.definitions.length) {
    if (finish === original.length) {
      changes[0].text = withFootnotes(original.slice(0, start) + body, cleaned.definitions).slice(start);
    } else {
      changes.push({ from: editor.offsetToPos(original.length),
        text: withFootnotes(original, cleaned.definitions).slice(original.length) });
    }
  }
  const lines = body.split(/\r?\n/);
  editor.transaction({ changes, selection: { from: {
    line: from.line + lines.length - 1, ch: (lines.length === 1 ? from.ch : 0) + lines.at(-1).length
  } } });
}

function onPaste(event, editor, info) {
  const clipboard = event.clipboardData;
  if (event.defaultPrevented || !clipboard || clipboard.files.length || editor.listSelections().length !== 1) return;
  const raw = clipboard.getData("text/markdown") || clipboard.getData("text/plain");
  const html = clipboard.getData("text/html");
  const svg = clipboard.getData("image/svg+xml");
  if (!supported.test(raw) && !supported.test(html) && !svg) return;
  try {
    const original = editor.getValue();
    const input = svg && !/<svg\b/i.test(raw) ? [raw, svg].filter(Boolean).join("\n\n") : raw;
    let result = cleanMarkdown(input, original);
    if (html && supported.test(html)) {
      const rich = richMarkdown(html);
      const alternative = cleanMarkdown(rich.text, original, rich.assets);
      if (alternative.changed && (!result.changed || alternative.stats.direct > result.stats.direct
        || alternative.assets.length > result.assets.length)) result = alternative;
    }
    if (!result.changed) return;
    event.preventDefault();
    void paste(editor, info.file?.path || "", original, result).catch((error) => {
      console.error("ChatGPT Paste Cleanup could not apply the paste", error);
      new Notice("Could not apply ChatGPT paste cleanup. Paste again.");
    });
  } catch (error) {
    console.error("ChatGPT Paste Cleanup could not read the paste", error);
  }
}

async function cleanCurrentNote(editor, info) {
  try {
    const original = editor.getValue();
    const result = cleanMarkdown(original);
    if (!result.changed) {
      new Notice("No ChatGPT paste artifacts found.");
      return;
    }
    const body = result.assets.length ? await withAttachments(result, info.file?.path || "") : result.body;
    if (editor.getValue() !== original) {
      new Notice("The note changed during cleanup. Run the command again.");
      return;
    }
    editor.transaction({ changes: [{ from: { line: 0, ch: 0 }, to: editor.offsetToPos(original.length),
      text: withFootnotes(body, result.definitions) }] });
    new Notice("ChatGPT formatting cleaned.");
  } catch (error) {
    console.error("ChatGPT Paste Cleanup could not clean the note", error);
    new Notice("Could not clean ChatGPT formatting in this note.");
  }
}

if (runJS[key]) workspace.offref(runJS[key].listener);
else {
  runJS.addCommand({
    id: "chatgpt-paste-cleanup-current-note",
    name: "Clean ChatGPT formatting in current note",
    editorCallback: (editor, info) => runJS[key].cleanCurrentNote(editor, info)
  });
  runJS.register(() => {
    if (runJS[key]) workspace.offref(runJS[key].listener);
    delete runJS[key];
  });
}
runJS[key] = { listener: workspace.on("editor-paste", onPaste), cleanCurrentNote };

// In command-only mode, the configured RunJS command cleans the note directly.
// An Auto Start run only sets up the paste listener and the editor command.
const startsAutomatically = runJS.settings?.autostarts?.some(([name, enabled]) =>
  name === "ChatGPT Paste Cleanup" && enabled);
if (!startsAutomatically) {
  const view = workspace.getActiveViewOfType(MarkdownView);
  if (view?.getMode() === "source") {
    await cleanCurrentNote(view.editor, view);
  } else {
    new Notice("Paste cleanup is active. Open a note in Editing View to clean it.");
  }
}
