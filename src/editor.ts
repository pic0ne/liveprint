import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory } from '@codemirror/commands';
import { commonmarkLanguage, markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { type ChangeSet, EditorState, StateEffect, StateField, Transaction } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, highlightActiveLine, keymap, placeholder, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { rightToLeft } from './markdown/direction';
import { markdownExtensions } from './markdown/parser';
import { exactSelection, originalPositions, reviewPositions } from './reviewPositions';

const highlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '650' },
  { tag: tags.heading1, fontSize: '1.15em' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strong, fontWeight: '650' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: 'var(--link)' },
  { tag: tags.monospace, color: 'var(--code)' },
  { tag: [tags.processingInstruction, tags.contentSeparator, tags.quote, tags.labelName, tags.propertyName], color: 'var(--muted)' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--editor)', color: 'var(--ink)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: '"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace, var(--editor-fonts, monospace)', fontSize: '14px', lineHeight: '1.65' },
  '.cm-content': { padding: '28px 32px 40vh', maxWidth: '72ch', caretColor: 'var(--ink)' },
  '.cm-cursor': { borderLeftColor: 'var(--ink)', borderLeftWidth: '2px' },
  '.cm-placeholder': { color: 'var(--muted)' },
  // Marked by a rule in the gutter instead, from the stylesheet.
  '.cm-activeLine': { backgroundColor: 'transparent' },
  // The browser's own selection, since the editor does not draw one: in the scheme's tint, not the system blue.
  '.cm-content ::selection, .cm-content::selection': { backgroundColor: 'var(--selection)' },
});

const rtlLine = Decoration.line({ attributes: { dir: 'rtl' } });
function directions(view: EditorView): DecorationSet {
  const marks = [];
  const { doc } = view.state;
  for (const { from, to } of view.visibleRanges) {
    for (let at = from; at <= to;) {
      const line = doc.lineAt(at);
      if (rightToLeft(line.text)) marks.push(rtlLine.range(line.from));
      at = line.to + 1;
    }
  }
  return Decoration.set(marks);
}
const bidi = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = directions(view); }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged) this.decorations = directions(update.view);
  }
}, { decorations: (plugin) => plugin.decorations });

/** The line a preview click landed on, marked for a moment. Alternating classes restart the fade on a repeat click. */
const markJump = StateEffect.define<{ pos: number; mark: Decoration } | null>();
const JUMP_MARKS = [Decoration.line({ class: 'lp-jumped-a' }), Decoration.line({ class: 'lp-jumped-b' })];
let jumps = 0;
let unmark = 0;

const jumpedLine = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    marks = marks.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(markJump)) marks = effect.value ? Decoration.set(effect.value.mark.range(tr.state.doc.lineAt(effect.value.pos).from)) : Decoration.none;
    }
    return marks;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** Puts the cursor at `offset`, scrolls only if its line is out of sight, focuses the editor and marks the line. */
export function jumpTo(view: EditorView, offset: number, phrase?: string): void {
  const pos = Math.min(Math.max(offset, 0), view.state.doc.length);
  let anchor = pos, head = pos;
  if (phrase) {
    const line = view.state.doc.lineAt(pos);
    const found = exactSelection(line.text, pos - line.from, phrase);
    if (found !== undefined) {
      anchor = line.from + found;
      head = anchor + phrase.length;
    }
  }
  const at = view.coordsAtPos(pos);
  const box = view.scrollDOM.getBoundingClientRect();
  const hidden = !at || at.top < box.top || at.bottom > box.bottom;
  const mark = markJump.of({ pos, mark: JUMP_MARKS[jumps++ % 2]! });
  view.dispatch({ selection: { anchor, head }, effects: hidden ? [mark, EditorView.scrollIntoView(pos, { y: 'center' })] : [mark] });
  view.focus();
  clearTimeout(unmark);
  unmark = window.setTimeout(() => view.dispatch({ effects: markJump.of(null) }), 600);
}

/**
 * Makes the document `text` with one change that spans only what differs, so the cursor and the scroll stay where
 * they were outside it, and one undo brings the old text back, never joined with typing just before.
 */
export function replaceText(view: EditorView, text: string): void {
  const old = view.state.doc.toString();
  let from = 0;
  while (from < old.length && from < text.length && old[from] === text[from]) from++;
  let end = 0;
  while (end < old.length - from && end < text.length - from && old[old.length - 1 - end] === text[text.length - 1 - end]) end++;
  if (from === old.length && from === text.length) return;
  view.dispatch({ changes: { from, to: old.length - end, insert: text.slice(from, text.length - end) }, annotations: isolateHistory.of('full') });
}

/**
 * `onCursor` runs on every change of the cursor or the text, since either can move where the cursor renders.
 * Offer formatted clipboard content to the document reader outside of literal code and math.
 * `load` replaces the whole document, with a new undo history. It runs neither callback, so the caller passes the
 * new text on itself.
 */
export function createEditor(
  parent: HTMLElement,
  doc: string,
  onDocChange: (doc: string, changes: ChangeSet, positions?: Uint32Array) => void,
  onCursor: () => void,
  onPaste: (data: DataTransfer, literal: boolean) => boolean,
  positions?: Uint32Array,
): { view: EditorView; load: (doc: string, positions?: Uint32Array) => void } {
  let firstComposition = false;
  const extensions = [
    history(),
    // Firefox can deliver the first edit *after* compositionend. CodeMirror then treats
    // it as an ongoing composition and unconditionally joins the previous undo item,
    // even if the user jumped to a different cell or pasted a whole document since.
    EditorState.transactionFilter.of((tr) =>
      firstComposition && tr.docChanged && tr.annotation(Transaction.userEvent) === 'input.type.compose'
        ? [{ userEvent: 'input.type.compose.start' }, tr] : tr),
    keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
    markdown({ base: commonmarkLanguage, extensions: markdownExtensions }),
    syntaxHighlighting(highlight),
    EditorView.lineWrapping,
    EditorView.perLineTextDirection.of(true),
    bidi,
    theme,
    EditorView.contentAttributes.of({ 'aria-label': 'Markdown editor', tabindex: '0' }),
    placeholder('Write Markdown here, or drop a document'),
    jumpedLine,
    highlightActiveLine(),
    // A dropped file is the app's to open or insert, instead of having its text inserted.
    EditorView.domEventHandlers({
      compositionstart: () => { firstComposition = true; },
      drop: (e) => (e.dataTransfer?.files.length ?? 0) > 0,
      paste: (e, view) => {
        if (!e.clipboardData) return false;
        const { state } = view;
        let literal = state.selection.ranges.length > 1;
        const range = state.selection.main;
        for (let node = syntaxTree(state).resolveInner(range.head, -1); ; ) {
          if (node.from <= range.from && range.to <= node.to && (range.from > node.from || range.to < node.to) &&
            /^(?:InlineCode|FencedCode|CodeBlock|InlineMath|BlockMath|FrontMatter)$/.test(node.name)) literal = true;
          if (!node.parent) break;
          node = node.parent;
        }
        if (!onPaste(e.clipboardData, literal)) return false;
        e.preventDefault();
        return true;
      },
    }),
    EditorView.updateListener.of((update) => {
      if (firstComposition && update.transactions.some((tr) => tr.docChanged && tr.isUserEvent('input.type.compose'))) {
        firstComposition = false;
      }
      if (update.docChanged) onDocChange(update.state.doc.toString(), update.changes, update.state.field(originalPositions, false));
      if (update.docChanged || update.selectionSet) onCursor();
    }),
  ];
  const view = new EditorView({ parent, doc, extensions: [extensions, reviewPositions(positions)] });
  const load = (text: string, positions?: Uint32Array) => {
    firstComposition = false;
    view.setState(EditorState.create({ doc: text, extensions: [extensions, reviewPositions(positions)] }));
    view.scrollDOM.scrollTop = 0;
  };
  return { view, load };
}
