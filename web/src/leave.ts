// SPDX-License-Identifier: MIT
//
// A page that would lose something says so before the address turns to another one (Start.tsx), by a link or by the
// browser's own Back. Closing the tab is the browser's question (beforeunload), not this one.

let question: string | null = null;

/** What to ask before this page is left; null when nothing would be lost. */
export const askBeforeLeaving = (text: string | null): void => {
  question = text;
};
export const mayLeave = (): boolean => question === null || window.confirm(question);
