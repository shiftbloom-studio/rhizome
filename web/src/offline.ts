// SPDX-License-Identifier: MIT
// The export as one file: the offline viewer (viewer.html) with the export inside it.

/** The empty data slot of viewer.html. */
export const DATA_SLOT = '<script type="application/json" id="rhizome-data"></script>';

/**
 * Puts the export into the viewer. The data sits in a JSON script block, so the only thing that
 * could end it early is "<" (as in "</script>"): every "<" is written as \u003c, which JSON reads
 * back as the same character. U+2028/U+2029 are escaped too, for older parsers.
 */
export function offlineFile(viewer: string, data: unknown): string {
  const i = viewer.indexOf(DATA_SLOT);
  if (i < 0) throw new Error("the viewer has no data slot");
  const json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return `${viewer.slice(0, i)}<script type="application/json" id="rhizome-data">${json}</script>${viewer.slice(i + DATA_SLOT.length)}`;
}
