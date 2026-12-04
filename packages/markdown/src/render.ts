import type { Element, Root, RootContent } from "hast";
import { toString as textOf } from "hast-util-to-string";
import rehypeAutolinkHeadings, { type Options as AutolinkOptions } from "rehype-autolink-headings";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeSlug from "rehype-slug";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { SKIP, visit } from "unist-util-visit";
import type { Highlighter } from "./highlight";
import { type OpeningHeading, repeatedTitleHeadings } from "./title";

export type MarkdownHeading = {
  id: string;
  /** As rendered, so a table of contents can indent on it directly. */
  depth: number;
  text: string;
  /** Where the heading starts in the source, so an editor can find it in what is being typed. */
  offset: number;
};

export type RenderedMarkdown = {
  html: string;
  headings: MarkdownHeading[];
  /** Every http address the document points at, once each, in reading order. */
  links: string[];
};

export type RenderOptions = {
  /**
   * The page title. Opening headings repeating it are dropped, since most
   * documents open on their own title and the page already shows it.
   */
  title?: string;
  /**
   * Levels added to every heading. Defaults to one when the document still
   * holds a level one heading of its own, so the page keeps a single `h1`,
   * and to zero once that heading has been dropped as a repeated title.
   */
  headingOffset?: number;
  /**
   * How to draw a `nostr:` reference, and where to point a link already written
   * as one. Left out, they stay the text they were: this package knows nothing
   * about keys, and the caller that does can turn one into a name.
   */
  mention?: MentionResolver;
  /**
   * Colours fenced code, with `highlighter` from this package. Left out by a diff,
   * which merges rendered fragments that coloured spans would split, and by
   * anything running in a browser, which would have to carry the grammars.
   */
  highlight?: Highlighter;
  /**
   * Where a `kind:1059` code span points, for a caller that knows which documents
   * cover which kinds. Left out, or answering null, the span stays plain code.
   */
  kindHref?: (kind: number) => string | null;
  /**
   * Where a link written as a relative path points, given the path and the
   * link's text. An event has no address of its own to resolve one against, so
   * a path the caller cannot place, or any path when this is left out, loses its
   * href the way a scripting link does, rather than leading to a page that does
   * not exist. The `<a>` stays, so a diff still reads it as the same link.
   */
  relativeHref?: (target: string, text: string) => string | null;
};

const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

const asOpeningHeading = (node: RootContent | undefined): OpeningHeading | undefined =>
  node?.type === "element" && HEADINGS.has(node.tagName)
    ? { depth: Number(node.tagName.slice(1)), text: textOf(node) }
    : undefined;

const dropRepeatedTitle = (tree: Root, title: string) => {
  // Blank text between blocks is the stringifier's line breaks, not content.
  const blocks = tree.children.filter(
    (node) =>
      node.type !== "comment" &&
      node.type !== "doctype" &&
      !(node.type === "text" && node.value.trim() === ""),
  );
  const count = repeatedTitleHeadings(
    title,
    asOpeningHeading(blocks[0]),
    asOpeningHeading(blocks[1]),
  );
  for (const node of blocks.slice(0, count)) tree.children.splice(tree.children.indexOf(node), 1);
};

const hasTopHeading = (tree: Root): boolean => {
  let found = false;
  visit(tree, "element", (node: Element) => {
    if (node.tagName === "h1") found = true;
  });
  return found;
};

const restructureHeadings = (options: RenderOptions) => (tree: Root) => {
  if (options.title) dropRepeatedTitle(tree, options.title);
  const shift = options.headingOffset ?? (hasTopHeading(tree) ? 1 : 0);
  if (shift === 0) return;
  visit(tree, "element", (node: Element) => {
    if (!HEADINGS.has(node.tagName)) return;
    node.tagName = `h${Math.min(6, Number(node.tagName.slice(1)) + shift)}`;
  });
};

/**
 * Untrusted authors, so outgoing links carry no endorsement and cannot reach
 * back through `window.opener`.
 */
const hardenLinks = () => (tree: Root) => {
  visit(tree, "element", (node: Element) => {
    if (node.tagName === "a" && /^[a-z][a-z0-9+.-]*:/i.test(String(node.properties.href ?? ""))) {
      node.properties.rel = ["nofollow", "noopener", "noreferrer"];
    }
    if (node.tagName === "img") {
      node.properties.loading = "lazy";
      node.properties.decoding = "async";
    }
  });
};

/**
 * Only the links a reader could follow: the same address written twice is one
 * citation, and an anchor into the document itself cites nothing.
 */
const collectLinks = (links: Set<string>) => (tree: Root) => {
  visit(tree, "element", (node: Element) => {
    if (node.tagName !== "a") return;
    const href = String(node.properties.href ?? "");
    if (/^https?:\/\//i.test(href)) links.add(href);
  });
};

/** Anything but a scheme, a host or an anchor into the document itself. */
const RELATIVE = /^(?![a-z][a-z0-9+.-]*:|\/\/|#)/i;

const placeRelativeLinks = (resolve: RenderOptions["relativeHref"]) => (tree: Root) => {
  visit(tree, "element", (node: Element) => {
    const href = node.properties.href;
    if (node.tagName !== "a" || typeof href !== "string" || !RELATIVE.test(href)) return;

    const placed = resolve?.(href, textOf(node)) ?? null;
    if (placed === null) delete node.properties.href;
    else node.properties.href = placed;
  });
};

/**
 * What a `nostr:` reference should be drawn as. Returning null leaves it as the
 * text it was, which is the honest outcome for a reference nothing can resolve.
 *
 * A `color` is what tells two people with the same name apart. It is a CSS
 * colour the caller derives from the key itself, never anything an author wrote.
 */
export type Mention = { label: string; href?: string; color?: string };

export type MentionResolver = (uri: string) => Mention | null;

/** NIP-21, and bech32's alphabet, which is the one without `1`, `b`, `i` and `o`. */
const NOSTR_URI =
  /nostr:((?:npub|nprofile|note|nevent|naddr)1[023456789acdefghjklmnpqrstuvwxyz]+)/gi;

/**
 * A bech32 identifier is sixty characters of noise to a reader, and a comment
 * opening on seven of them says nothing at all. This turns each one into
 * whatever the caller can make of it, usually a name and a link.
 *
 * Left alone inside a link, which already says where it goes, and inside code,
 * where an identifier is the subject rather than a reference.
 */
const drawMentions = (resolve: MentionResolver | undefined) => (tree: Root) => {
  if (resolve === undefined) return;

  visit(tree, "text", (node, index, parent) => {
    if (index === undefined || parent === null || parent === undefined) return;
    if (parent.type === "element" && ["a", "code", "pre"].includes(parent.tagName)) return SKIP;

    NOSTR_URI.lastIndex = 0;
    if (!NOSTR_URI.test(node.value)) return;
    NOSTR_URI.lastIndex = 0;

    const children: (Element | { type: "text"; value: string })[] = [];
    let taken = 0;
    for (const match of node.value.matchAll(NOSTR_URI)) {
      const uri = match[1];
      const mention = uri === undefined ? null : resolve(uri);
      if (mention === null) continue;

      if (match.index > taken) {
        children.push({ type: "text", value: node.value.slice(taken, match.index) });
      }
      // Inline rather than a class: this plugin runs after the sanitiser, on
      // markup it wrote itself, and the colour is one of a key's own.
      const tint = mention.color === undefined ? {} : { style: `color:${mention.color}` };
      children.push(
        mention.href === undefined
          ? {
              type: "element",
              tagName: "span",
              properties: { className: ["mention"], ...tint },
              children: [{ type: "text", value: mention.label }],
            }
          : {
              type: "element",
              tagName: "a",
              properties: { href: mention.href, className: ["mention"], ...tint },
              children: [{ type: "text", value: mention.label }],
            },
      );
      taken = match.index + match[0].length;
    }

    if (children.length === 0) return;
    if (taken < node.value.length) {
      children.push({ type: "text", value: node.value.slice(taken) });
    }
    parent.children.splice(index, 1, ...(children as Element[]));
    return index + children.length;
  });
};

/**
 * Where a `nostr:` link points. The text is the author's own, so only the
 * destination is resolved, and a reference nothing can resolve keeps the URI it
 * was: a reader whose browser handles the scheme still follows it.
 *
 * A fragment survives. NIP-21 defines none, but bech32's alphabet has no `#`,
 * so an identifier ends where a fragment starts, and a link into a section of
 * another document has no other way to be written.
 */
const pointLinks = (resolve: MentionResolver | undefined) => (tree: Root) => {
  if (resolve === undefined) return;

  visit(tree, "element", (node: Element) => {
    if (node.tagName !== "a") return;
    const href = String(node.properties.href ?? "");
    if (!/^nostr:/i.test(href)) return;

    const rest = href.slice("nostr:".length);
    const cut = rest.indexOf("#");
    const mention = resolve(cut === -1 ? rest : rest.slice(0, cut));
    if (mention?.href === undefined) return;

    node.properties.href = cut === -1 ? mention.href : mention.href + rest.slice(cut);
  });
};

const languageOf = (code: Element): string | null => {
  const classes = code.properties.className;
  if (!Array.isArray(classes)) return null;
  for (const name of classes) {
    if (typeof name === "string" && name.startsWith("language-")) {
      return name.slice("language-".length).toLowerCase();
    }
  }
  return null;
};

/**
 * After the sanitizer, so the spans it writes keep their class names. Takes an
 * object because unified reads a bare `true` as "on, without options".
 */
const highlightCode =
  ({ highlight }: { highlight: Highlighter | undefined }) =>
  (tree: Root) => {
    if (highlight === undefined) return;
    visit(tree, "element", (node: Element, _index, parent) => {
      if (node.tagName !== "code" || parent?.type !== "element" || parent.tagName !== "pre") return;
      const language = languageOf(node);
      const coloured = language === null ? null : highlight(language, textOf(node));
      if (coloured !== null) node.children = coloured;
    });
  };

/** `kind:1059`, `kind 1059` or `kind1059`, alone in its code span. */
const KIND_SPAN = /^kind[\s:]*(\d{1,5})$/i;

/**
 * Only inline code, which is how documents name a kind they lean on. A kind in
 * a fenced block is part of an example, and one in prose is often just a number.
 */
const linkKinds = (resolve: RenderOptions["kindHref"]) => (tree: Root) => {
  if (resolve === undefined) return;

  visit(tree, "element", (node: Element, index, parent) => {
    if (index === undefined || parent === undefined || parent === null) return;
    if (parent.type === "element" && ["a", "pre"].includes(parent.tagName)) return SKIP;
    if (node.tagName !== "code") return;

    const kind = KIND_SPAN.exec(textOf(node).trim())?.[1];
    const href = kind === undefined ? null : resolve(Number(kind));
    if (href === null || href === undefined) return SKIP;

    parent.children[index] = {
      type: "element",
      tagName: "a",
      properties: { href, className: ["kind"] },
      children: [node],
    };
    return SKIP;
  });
};

const collectHeadings = (headings: MarkdownHeading[]) => (tree: Root) => {
  visit(tree, "element", (node: Element) => {
    // The footnote label is generated, not written, and belongs to no section.
    if (node.properties.dataFootnotes !== undefined) return SKIP;
    if (!HEADINGS.has(node.tagName)) return;
    const id = String(node.properties.id ?? "");
    const offset = node.position?.start.offset;
    if (id !== "" && offset !== undefined) {
      headings.push({ id, depth: Number(node.tagName.slice(1)), text: textOf(node), offset });
    }
  });
};

/**
 * A permalink on every heading a reader can navigate to, so a section can be
 * cited without going through the table of contents. Linking exactly what was
 * collected keeps the two ways of reaching a section in step.
 */
const linkHeadings = (headings: MarkdownHeading[]): AutolinkOptions => ({
  behavior: "append",
  test: (heading) => headings.some(({ id }) => id === heading.properties.id),
  properties: (heading) => ({
    className: ["heading-anchor"],
    ariaLabel: `Link to ${textOf(heading)}`,
  }),
  content: {
    type: "element",
    tagName: "span",
    properties: { ariaHidden: "true" },
    children: [{ type: "text", value: "#" }],
  },
});

/**
 * GitHub's schema, minus the `user-content-` prefix it forces on identifiers.
 * Raw HTML never reaches the tree, so the only identifiers to guard against
 * clobbering are the ones this pipeline generates itself, and prefixing them
 * would only break the footnote links pointing at them.
 */
const schema = {
  ...defaultSchema,
  clobberPrefix: "",
  // NIP-21, added to a list of protocols a browser might act on. This one it
  // cannot: an unresolved `nostr:` link goes nowhere rather than somewhere.
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), "nostr"],
  },
};

/**
 * Sanitizing before slugs and link hardening rather than last: those plugins
 * emit trusted markup, and running them after keeps their attributes out of
 * the schema, which is the part that must stay strict.
 */
export const renderMarkdown = (content: string, options: RenderOptions = {}): RenderedMarkdown => {
  const headings: MarkdownHeading[] = [];
  const links = new Set<string>();
  const html = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkRehype, { clobberPrefix: "" })
    .use(rehypeSanitize, schema)
    .use(restructureHeadings, options)
    .use(rehypeSlug)
    .use(collectHeadings, headings)
    // After the collection, or the permalink sign would read as heading text.
    .use(rehypeAutolinkHeadings, linkHeadings(headings))
    .use(collectLinks, links)
    // Before the mentions and kinds, whose links are this site's own paths.
    .use(placeRelativeLinks, options.relativeHref)
    // After the collection: a mention is a reference to a key, not a cited link.
    .use(drawMentions, options.mention)
    // After the mentions: a reference already written as a link keeps its text.
    .use(pointLinks, options.mention)
    .use(linkKinds, options.kindHref)
    .use(highlightCode, { highlight: options.highlight })
    .use(hardenLinks)
    .use(rehypeStringify)
    .processSync(content)
    .toString();

  return { html, headings, links: [...links] };
};
