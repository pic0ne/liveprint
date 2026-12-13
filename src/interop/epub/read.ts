import { CHECK_LINK, EXTERNAL_IMAGE, MISSING_IMAGE } from '../convert';
import { decodeHtml, htmlTree, noteTarget, readHtmlTree } from '../html/read';
import { check, MAX_IMAGE, MiB } from '../limits';
import { content, type Element, element, first as descendant, MAX_HTML_NODES } from '../tree';
import type { Archive } from '../zip';
import { hasType, link, readPackage, type Resource, visit, XHTML } from './package';

export interface BookSummary {
  title: string;
  sections: string[];
  fixed: boolean;
}

const textPage = (res?: Resource) => res?.type === XHTML || res?.type === 'text/html';
const sectionName = (text: string) => text.replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim().slice(0, 100);

export async function bookSummary(zip: Archive): Promise<BookSummary> {
  const { spine, title, fixed, resources } = await readPackage(zip);
  const titles = new Map<string, string>();
  const nav = [...resources.values()].find((resource) => resource.navigation && textPage(resource));
  if (nav && zip.has(nav.path)) {
    try {
      const root = await htmlTree(decodeHtml(await zip.read(nav.path, 2 * MiB)), false);
      visit(root, (item) => {
        if (item.name !== 'a') return;
        const href = link(nav.path, item.attributes.href ?? '');
        if (!href || titles.has(href.target)) return;
        const label = sectionName(content(item));
        if (label) titles.set(href.target, label);
      });
    } catch { /* Missing navigation labels need not prevent access to the actual chapters. */ }
  }
  return {
    title, fixed,
    sections: spine.map(({ path, navigation }) => navigation ? 'Contents' : titles.get(path) || sectionName(path.split('/').at(-1)!)),
  };
}

const noteLink = (n: Element) => hasType(n, 'noteref') || n.attributes.role === 'doc-noteref' || !!noteTarget(n) ||
  !!n.attributes.class?.split(/\s+/).includes('footnote-ref');
const noteBody = (n: Element) => ['footnote', 'endnote', 'rearnote'].some((key) => hasType(n, key)) || n.attributes.role === 'doc-footnote';
const backLink = (n: Element) => hasType(n, 'backlink') || n.attributes.role === 'doc-backlink' ||
  !!n.attributes.class?.split(/\s+/).includes('footnote-back');

/** Merge inert XHTML trees in reading order, giving each chapter a private ID scope before resolving notes. */
export async function readEpub(zip: Archive, range?: { first: number; last: number }) {
  const book = await readPackage(zip);
  const { spine, resources } = book;
  const { first = 1, last = spine.length } = range ?? {};
  check(first >= 1 && first <= last && last <= spine.length, 'Choose a valid range of sections.');
  const warnings = new Set<string>();
  const chapters = new Map<string, Element>();
  const body: Element[] = [];
  const assets = new Map<string, string>();
  const media = new Map<string, string>();
  const refs = new Map<string, Set<string>>();
  const names = new Map<string, string>();
  const sheets = new Map<string, string>();
  let total = 0, nodes = 0, css = 0;
  const id = (path: string, value: string) => {
    const key = path + '#' + value;
    if (!names.has(key)) names.set(key, 'epub-' + (names.size + 1));
    return names.get(key)!;
  };
  const max = 'This book is too large to open at once. Choose fewer sections.';
  const note = (node: Element, path: string) => {
    const destination = link(path, node.attributes.href ?? '');
    if (destination?.id) {
      const ids = refs.get(destination.target) ?? new Set<string>();
      ids.add(destination.id);
      refs.set(destination.target, ids);
    }
    return destination;
  };
  async function chapter(path: string) {
    const existing = chapters.get(path);
    if (existing) return existing;
    const bytes = await zip.read(path, 12 * MiB);
    check((total += bytes.length) <= 24 * MiB, max);
    const root = await htmlTree(decodeHtml(bytes), false, async (href) => {
      const to = link(path, href);
      if (!to || resources.get(to.target)?.type !== 'text/css' || !zip.has(to.target)) return;
      if (!sheets.has(to.target)) sheets.set(to.target, decodeHtml(await zip.read(to.target, MiB)));
      const sheet = sheets.get(to.target)!;
      check((css += sheet.length) <= 32 * MiB, max);
      return sheet;
    });
    visit(root, (node) => {
      check(++nodes < MAX_HTML_NODES, max);
      if (node.name === 'a' && noteLink(node)) note(node, path);
    });
    chapters.set(path, root);
    return root;
  }
  for (const resource of spine.slice(first - 1, last)) {
    const { path, type } = resource;
    if (textPage(resource)) {
      const root = await chapter(path);
      // Older packages identify a dedicated TOC page via the guide. Newer books may place it
      // alongside regular content, so only replace the actual nav element in that case.
      if (resource.navigation && !descendant(root, 'nav')) body.push(element('nav', [], { role: 'doc-toc' }));
      else body.push(element('article', root.children, { id: id(path, '') }));
    } else if (type.startsWith('image/')) {
      const picture = element('img', [], { src: '#', alt: `Page ${first + body.length}` });
      chapters.set(path, picture);
      body.push(element('p', [picture]));
    } else warnings.add('Some sections use unsupported media. Check the original book.');
  }
  // An endnote collection can be non-linear, or outside the selected range. Take only the notes cited here.
  const cited = [...refs];
  for (const [path, ids] of cited) {
    if (chapters.has(path) || !textPage(resources.get(path)) || !zip.has(path)) continue;
    const root = await chapter(path);
    visit(root, (n) => {
      if (n.attributes.id && ids.has(n.attributes.id) && (noteBody(n) || n.name === 'li' || n.name === 'aside')) body.push(n);
    });
  }
  const image = (node: Element, path: string) => {
    const src = node.attributes.src ?? '';
    if (src.startsWith('data:image/')) return;
    const ref = link(path, src);
    const resource = ref && resources.get(ref.target);
    if (!resource?.type.startsWith('image/') || !zip.has(resource.path)) {
      warnings.add(/^(?:https?:)?\/\//i.test(src) ? EXTERNAL_IMAGE : MISSING_IMAGE);
      node.attributes = { ...node.attributes, src: '' };
      return;
    }
    let alias = media.get(resource.path);
    if (!alias) {
      alias = 'book-' + (media.size + 1) + '/' + resource.path.split('/').at(-1)!;
      assets.set(alias, resource.path);
      media.set(resource.path, alias);
    }
    node.attributes = { ...node.attributes, src: alias.split('/').map(encodeURIComponent).join('/') };
  };
  for (const [path, root] of chapters) {
    let caption = '';
    visit(root, (node) => {
      const attrs = node.attributes;
      if (hasType(node, 'pagebreak') || attrs.role === 'doc-pagebreak') {
        node.children = [];
        return;
      }
      if (node.name === 'img') {
        image(node, path);
        caption = attrs.alt?.trim() ?? '';
      } else if (node.name === 'div' && attrs.class === 'figcaption' && caption && content(node).trim() === caption) {
        node.children = [];
        caption = '';
      }
      if (attrs.id && refs.get(path)?.has(attrs.id)) {
        // EPUB 2 can prefix the note with a backlink and a literal full stop.
        const start = descendant(node, 'p')?.children[0];
        if (start?.name === '#text' && start.value) start.value = start.value.replace(/^\s*[.)]\s+/, '');
      }
      if (node.name === 'nav' && (hasType(node, 'toc') || attrs.role === 'doc-toc')) {
        node.attributes = { ...attrs, role: 'doc-toc' };
        node.children = [];
      }
      if (node.name === 'a' && attrs.href) {
        const to = link(path, attrs.href);
        if (backLink(node)) {
          node.children = [];
          node.attributes = {};
        } else if (to && chapters.has(to.target)) {
          const role = noteLink(node) && to.id ? 'doc-noteref' : attrs.role;
          node.attributes = { ...attrs, ...(role && { role }), href: '#' + id(to.target, to.id) };
        } else if (to) {
          // A relative URL would point at a non-existent file after the book was merged.
          node.attributes = { ...attrs, href: '' };
          if (node.children.length) warnings.add(CHECK_LINK);
        }
      }
      if (attrs.id) node.attributes = { ...node.attributes, id: id(path, attrs.id) };
    });
  }
  const language = first === 1 && last === spine.length ? book.language : undefined;
  const result = await readHtmlTree(element('body', body, language ? { lang: language } : {}), {}, (path) => {
    const target = assets.get(path);
    return target ? zip.read(target, MAX_IMAGE) : undefined;
  });
  if (first > 1 || last < spine.length) warnings.add(`Opened sections ${first}–${last} of ${spine.length}.`);
  if (book.fixed) warnings.add('This is a fixed-layout book. Check the reading order and picture placement.');
  result.notes = [...new Set([...warnings, ...result.notes])];
  return result;
}
