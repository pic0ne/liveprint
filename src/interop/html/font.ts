import url from '@fontsource/stix-two-math/files/stix-two-math-latin-400-normal.woff2?url';
import license from '@fontsource/stix-two-math/LICENSE?raw';
import { check } from '../limits';

/** MathML variables can print as blank spaces when no math face is installed on the reader's machine. */
export async function mathFont(signal?: AbortSignal) {
  const response = await fetch(url, { signal });
  const bytes = new Uint8Array(await response.arrayBuffer());
  check(response.ok && new TextDecoder().decode(bytes.subarray(0, 4)) === 'wOF2', 'Could not load the math font for this HTML file. Reload liveprint and try again.');
  return { bytes, license };
}
