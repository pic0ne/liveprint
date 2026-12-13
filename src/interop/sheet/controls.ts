import { shorterRange } from './address';

/** An explicit selection is always required to shorten a sheet, a CSV or pasted cells. */
export function rangeControls() {
  const cells = Object.assign(document.createElement('input'), {
    type: 'text', spellcheck: false, maxLength: 50, required: true, autocomplete: 'off', placeholder: 'B2:F20',
  });
  const details = Object.assign(document.createElement('div'), { className: 'table-details', id: 'selection-details' });
  cells.setAttribute('aria-describedby', details.id);
  const suggest = Object.assign(document.createElement('button'), { type: 'button', className: 'quiet' });
  const help = Object.assign(document.createElement('div'), { className: 'range-help', hidden: true });
  const note = document.createElement('span');
  help.append(note, suggest);
  const offer = (address: string, error?: string) => {
    const short = shorterRange(address);
    help.hidden = !short;
    if (!short) return;
    note.textContent = error ? 'Try a smaller selection.' : 'Large tables can slow down each edit.';
    suggest.textContent = 'Select ' + short;
    suggest.onclick = () => {
      cells.value = short;
      cells.focus();
      cells.select();
      cells.dispatchEvent(new Event('input'));
    };
  };
  return { cells, details, help, offer };
}
