// SPDX-License-Identifier: MIT
//
// Text can hold characters that no screen shows: tag characters that spell a whole sentence, zero-width spaces,
// controls that reverse the reading direction. A person who confirms a note has to have seen all of it, and an agent
// reads what is there and not what is shown. So text loses them on its way into a note. The explorer uses the
// same rule before it shows a text that is still to be saved (web/src/marked.ts).

// The flags of England, Scotland and Wales are spelled with tag characters.
const FLAG = "\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F}";
/** A flag, a run of characters that are not shown, or control characters other than tab and line breaks. */
const HIDDEN = new RegExp(`${FLAG}|\\p{Default_Ignorable_Code_Point}+|[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\ufff9-\\ufffb]+`, "gu");
/** What scripts and emoji need: one joiner, direction mark or variation selector. More of them in a row only hide something. */
const NEEDED = /^(?:[\u200c-\u200f\ufe0e\ufe0f\u180b-\u180d\u180f]|\ufe0f\u200d)$/;
/** A variant of the Chinese character before it, as in Japanese names. */
const HAN_VARIANT = /^[\u{E0100}-\u{E01EF}]$/u;
const HAN = /\p{Script=Han}$/u;

/** The text without what a reader could not see. */
export function visible(text: string): string {
  return text.replace(HIDDEN, (run, at: number) =>
    run.startsWith("\u{1F3F4}") || NEEDED.test(run) || (HAN_VARIANT.test(run) && HAN.test(text.slice(Math.max(0, at - 2), at))) ? run : "",
  );
}
