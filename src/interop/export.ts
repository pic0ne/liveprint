import { pdfName } from '../doc';
import type { ExportKind } from '../exportMenu';
import { download } from '../files';
import type { Bytes } from '../protocol';
import { DocumentDialog } from './dialog';
import { EPUB, ODT, WORD } from './detect';
import { documentTask } from './jobs';
import type { Source } from './source';

export interface Snapshot extends Source {
  name: string;
}

export async function exportCopy(kind: Exclude<ExportKind, 'clipboard' | 'xlsx'>, snapshot: Snapshot, pdf: (attachment: Bytes, signal: AbortSignal) => Promise<Bytes>): Promise<void> {
  const stem = pdfName(snapshot.name).slice(0, -4);
  if (kind !== 'editable' && kind !== 'zip') return publishCopy(kind, stem, snapshot);
  await savePackage(snapshot, kind === 'editable' ? pdf : undefined);
}

/** Multiple downloads may be blocked and flatten subfolders. Offer one portable ZIP on browsers without folder access. */
export async function savePackage(
  snapshot: Snapshot,
  pdf?: (attachment: Bytes, signal: AbortSignal) => Promise<Bytes>,
  saving = false,
): Promise<boolean> {
  const stem = pdfName(snapshot.name).slice(0, -4);
  const isPdf = !!pdf;
  const name = stem + (isPdf ? '.editable.pdf' : '.zip');
  const title = saving ? 'Save Markdown with its images?' : 'Include editable source?';
  const dialog = new DocumentDialog(title, name);
  try {
    dialog.progress('Checking referenced images…');
    const paths = await documentTask({ kind: 'paths', text: snapshot.text }, dialog.signal);
    const included = paths.filter((p) => snapshot.images.has(p));
    const missing = paths.length - included.length;
    const size = included.reduce((sum, path) => sum + snapshot.images.get(path)!.size, 0);
    const images = included.length === 0 ? '' : ` and ${included.length} original image${included.length === 1 ? '' : 's'} (${Math.max(1, Math.round(size / 1024))} KB)`;
    const lines = [
      saving ? 'This browser cannot save a folder. A ZIP keeps your images beside the Markdown and can be reopened in liveprint.' : '',
      `Anyone with this ${isPdf ? 'PDF' : 'ZIP'} can read the entire Markdown, including comments and unprinted front matter. The package also contains page settings${images}.`,
      included.length ? 'Original image files can contain private metadata such as location.' : '',
      missing ? `${missing} missing image${missing === 1 ? '' : 's'} will be left out.` : '',
      snapshot.settings.theme === 'custom' ? 'Custom templates and logos stay here. The source will reopen in Book.' : '',
      isPdf ? 'For sharing without source, use Download .pdf.' : '',
    ];
    const details = document.createElement('details');
    details.append(Object.assign(document.createElement('summary'), { textContent: 'Files in the source package' }));
    const list = document.createElement('ul');
    for (const path of ['document.md', 'liveprint.json', ...included]) list.append(Object.assign(document.createElement('li'), { textContent: path }));
    details.append(list);
    const actions: ['yes' | 'text', string][] = [['yes', isPdf ? 'Download editable PDF' : 'Download ZIP']];
    if (saving) actions.push(['text', 'Markdown only']);
    const ok = await dialog.choose(title, lines, actions, details);
    if (!ok) return false;
    if (ok === 'text') {
      download(snapshot.name, new Blob([snapshot.text], { type: 'text/markdown' }));
      return true;
    }
    dialog.progress('Preparing source…');
    const zip = await documentTask({ kind: 'pack', source: snapshot }, dialog.signal);
    if (dialog.signal.aborted) return false;
    const bytes = isPdf ? await pdf(zip, dialog.signal) : zip;
    if (!dialog.signal.aborted) download(name, new Blob([bytes], { type: isPdf ? 'application/pdf' : 'application/zip' }));
    return !dialog.signal.aborted;
  } catch (error) {
    if (!dialog.signal.aborted) throw error;
    return false;
  } finally {
    dialog.close();
  }
}

async function publishCopy(kind: 'docx' | 'odt' | 'html' | 'epub', stem: string, snapshot: Snapshot): Promise<void> {
  const name = stem + '.' + kind;
  const [label, type] = {
    html: ['HTML', 'text/html;charset=utf-8'], docx: ['Word', WORD], odt: ['OpenDocument', ODT], epub: ['EPUB', EPUB],
  }[kind];
  const dialog = new DocumentDialog(`Export to ${label}`, name);
  try {
    let details;
    if (kind === 'epub') {
      dialog.progress('Reading the title and language…');
      const defaults = await documentTask({ kind: 'bookDetails', text: snapshot.text }, dialog.signal);
      const { chooseDetails } = await import('./epub/choose');
      details = await chooseDetails(dialog, defaults);
      if (!details) return;
    }
    dialog.progress('Preparing a copy…');
    const { bytes, images, warnings } = await documentTask({ kind: 'publish', format: kind, source: snapshot, details }, dialog.signal);
    dialog.signal.throwIfAborted();
    if ((images && !details) || warnings.length) {
      const ok = await dialog.choose(`Download ${label} copy?`, [
        ...warnings,
        images ? 'This copy includes images. Common photo metadata is removed, but images can still contain private details.' : '',
      ], [['yes', `Download ${label}`]]);
      if (!ok) return;
    }
    download(name, new Blob([bytes], { type }));
  } catch (error) {
    if (!dialog.signal.aborted) throw error;
  } finally { dialog.close(); }
}
