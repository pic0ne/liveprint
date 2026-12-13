/** Fonts the worker loads at start-up, by path under public/. */
export const FONT_FILES = [
  'fonts/LibertinusSerif-Regular.otf',
  'fonts/LibertinusSerif-Bold.otf',
  'fonts/LibertinusSerif-Italic.otf',
  'fonts/LibertinusSerif-BoldItalic.otf',
  'fonts/NewCMMath-Regular.otf',
  'fonts/DejaVuSansMono.ttf',
  'fonts/DejaVuSansMono-Bold.ttf',
  'fonts/DejaVuSansMono-Oblique.ttf',
] as const;

export const PAPER_FONTS = [
  'fonts/NewCM10-Regular.otf',
  'fonts/NewCM10-Italic.otf',
  'fonts/NewCM10-Bold.otf',
  'fonts/NewCM10-BoldItalic.otf',
] as const;

export const MODERN_FONTS = [
  'fonts/IBMPlexSans-Regular.otf',
  'fonts/IBMPlexSans-Italic.otf',
  'fonts/IBMPlexSans-Bold.otf',
  'fonts/IBMPlexSans-BoldItalic.otf',
  'fonts/IBMPlexSans-SemiBold.otf',
  'fonts/IBMPlexMono-Regular.otf',
  'fonts/IBMPlexMono-Italic.otf',
] as const;

/** Package tarballs keyed `name:version`, by path under public/. */
export const PACKAGE_FILES: Record<string, string> = {
  'mitex:0.2.6': 'packages/mitex-0.2.6.tar.gz',
};

/**
 * What the service worker downloads on install: paths relative to the base URL, and a hash of their contents. The
 * theme fonts, cached when a theme is first chosen, have a hash of their own, so an update that leaves them alone
 * keeps them.
 */
export interface Precache {
  version: string;
  files: string[];
  fontsVersion: string;
  ocrVersion: string;
  resources: Record<string, { bytes: number; integrity: string }>;
}

/** Snapshot of just the active installation, including any interrupted or evicted downloads. */
export interface OfflineInventory {
  missing: string[];
  cached: string[];
  bytes: Record<string, number>;
}
