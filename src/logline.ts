// SPDX-License-Identifier: LicenseRef-Proprietary
//
// Text that came from outside (an error's message, an answer of stem, a value from the directory) goes
// into a log line only through oneLine(): line breaks and other control characters become a space, so
// such text cannot forge a log line, and the length is capped.

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const MAX = 500;

/** An error's message, or any value as text, on one line and at most 500 characters long. */
export function oneLine(value: unknown): string {
  const text = (value instanceof Error ? value.message : String(value)).replace(CONTROL, " ").replace(/ {2,}/g, " ").trim();
  return text.length > MAX ? `${text.slice(0, MAX - 1)}…` : text;
}
