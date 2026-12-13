import { DocumentDialog } from './interop/dialog';
import { editedWhen, type Recent } from './recent';
import { recentDocs } from './restore';

/** Show the open document too. Recent normally omits it, and it may be the only copy using local storage. */
export async function chooseRemoval(current: Recent): Promise<Recent | null> {
  const copies = [current, ...await recentDocs(current.id)];
  const group = document.createElement('div');
  group.className = 'local-copies';
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', 'Local copies');
  const now = Date.now();
  const inputs = copies.map((copy) => {
    const row = document.createElement('label');
    const radio = Object.assign(document.createElement('input'), {
      type: 'radio', name: 'copy', required: true, disabled: copy.elsewhere,
    });
    const details = document.createElement('span');
    const when = copy === current ? 'Open here' : copy.elsewhere ? 'Open in another tab' : editedWhen(copy.keptAt, now);
    const line = (textContent: string) => Object.assign(document.createElement('span'), { textContent, dir: 'auto' });
    details.append(line(copy.name), line([when, copy.edited && 'Unsaved edits', copy.checked && `${copy.checked} checked`].filter(Boolean).join(' · ')));
    if (copy.originalName) details.append(line(`Includes ${copy.originalName}`));
    if (copy.preview) details.append(line(copy.preview));
    row.append(radio, details);
    group.append(row);
    return radio;
  });

  const dialog = new DocumentDialog('Local copies', '');
  try {
    if (!await dialog.choose('Local copies', [
      'Choose a draft to remove from this browser. You can reopen other drafts from the Recent menu.',
      'liveprint keeps the ten most recent copies, plus unsaved edits and reviews with checked items.',
    ], [['review', 'Review removal…']], group)) return null;
    const copy = copies[inputs.findIndex((input) => input.checked)];
    if (!copy || copy.elsewhere) return null;
    const remove = await dialog.choose('Remove local copy?', [
      `This deletes the local draft of “${copy.name}” and its images${copy.originalName ? `, including the original “${copy.originalName}”` : ''}. Files on disk stay untouched.`,
      copy.edited ? 'This draft has unsaved edits. Removing it cannot be undone.' : 'This cannot be undone.',
      copy.checked ? 'This also removes the checks you marked during review.' : '',
      copy === current ? 'A blank document will open here.' : '',
    ], [['remove', 'Remove copy']], undefined, 'remove');
    return remove ? copy : null;
  } finally { dialog.close(); }
}
