/**
 * Abnormal closing endings (cycle 119, 2026-12-10).
 *
 * A worked run's closing segment can be long, delivered and
 * still not be a closing at all: the agent's stream can end
 * mid-sentence while the provider reports a perfectly normal
 * finish. Battery attempt 7 build 1 (Costa Azul,
 * session_1796900743291, run_bb69b543) ended its final text with
 * "All references resolve. Now a real browser test at desktop,"
 * and closed on it — delivery reviewed and published, no closing
 * summary, no wrap-up requested. Attempt 6 build 2
 * (Zahnarztpraxis Isar, session_1796895606691) ended "…Now I'll
 * write the privacy policy in sections. That command was over
 * th…" behind one Interrupted step. In both cases the closing
 * segment was non-empty and well over the wrap-up's 200-char
 * fragment threshold, and finishReason was "stop": the finish
 * marker is copied verbatim from the provider's finish chunk
 * (services/agent-runtime langdock-agent-api) and nothing
 * downstream ever looked at HOW the segment ends, so the run
 * closed on a narration fragment as if it were the answer.
 *
 * This classifier is the missing check. It is deliberately
 * conservative, in the same style as delivery-incompleteness.ts:
 * it fires only on POSITIVE truncation signals, never on the
 * mere absence of a final period — agents routinely end complete
 * summaries with an unpunctuated last sentence, a list, a link, a
 * code span, a table or an emoji, and every one of those endings
 * is pinned as a negative in the unit tests. The signals:
 *
 *  - the stream's own finish reason is not a normal finish
 *    ("length", "error", "content-filter", "other", "unknown" —
 *    the provider saying the text did not complete); "stop" and
 *    "tool-calls" are normal, and an absent reason proves
 *    nothing either way (the route's autonomous continuation
 *    already owns the no-finish-marker case), so only the text
 *    test applies then;
 *  - the text trails off on a comma, semicolon, colon or dash —
 *    punctuation that only ever introduces more text;
 *  - the last word is a function word (conjunction, preposition,
 *    article, auxiliary — English and German) that cannot end a
 *    complete sentence;
 *  - the text ends mid-word: a final token of one or two letters
 *    that is not a word, directly after a function word
 *    ("…was over th").
 *
 * The caller (the chat route's finalize step) treats an abnormal
 * ending as a MISSING closing: it requests the wrap-up summary
 * through the existing wrap-up path, and if the wrap-up also
 * fails or comes back abnormal, closes the run with the platform
 * note instead of the fragment.
 */

const ABNORMAL_FINISH_REASONS: ReadonlySet<string> = new Set([
  "length",
  "error",
  "content-filter",
  "other",
  "unknown",
]);

/**
 * Words a complete sentence cannot end on: conjunctions,
 * prepositions, articles and auxiliaries (a complement must
 * follow). Pronouns and adverbs that legitimately close
 * sentences ("put it there", "I built this", "das geht nicht")
 * are deliberately absent.
 */
const TRAILING_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  // English
  "and",
  "or",
  "but",
  "nor",
  "yet",
  "the",
  "a",
  "an",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "for",
  "with",
  "from",
  "as",
  "via",
  "including",
  "than",
  "then",
  "when",
  "while",
  "where",
  "which",
  "who",
  "whom",
  "whose",
  "if",
  "because",
  "although",
  "though",
  "since",
  "unless",
  "until",
  "over",
  "under",
  "into",
  "onto",
  "upon",
  "about",
  "above",
  "across",
  "after",
  "before",
  "behind",
  "below",
  "beneath",
  "beside",
  "between",
  "beyond",
  "during",
  "inside",
  "outside",
  "through",
  "toward",
  "towards",
  "within",
  "without",
  "against",
  "along",
  "among",
  "around",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "am",
  "will",
  "would",
  "shall",
  "should",
  "can",
  "could",
  "may",
  "might",
  "must",
  "has",
  "have",
  "had",
  "having",
  "do",
  "does",
  "did",
  "doing",
  "i'll",
  "we'll",
  "you'll",
  "he'll",
  "she'll",
  "they'll",
  "i'm",
  "we're",
  "you're",
  "they're",
  "it's",
  "that's",
  "there's",
  "here's",
  "what's",
  // German
  "und",
  "oder",
  "aber",
  "sondern",
  "der",
  "die",
  "das",
  "den",
  "dem",
  "des",
  "ein",
  "eine",
  "einen",
  "einem",
  "einer",
  "eines",
  "zu",
  "zum",
  "zur",
  "im",
  "vom",
  "bei",
  "nach",
  "über",
  "unter",
  "vor",
  "hinter",
  "zwischen",
  "durch",
  "für",
  "gegen",
  "ohne",
  "um",
  "an",
  "ans",
  "ins",
  "ist",
  "sind",
  "war",
  "waren",
  "wird",
  "werden",
  "wurde",
  "kann",
  "können",
  "muss",
  "müssen",
  "soll",
  "sollen",
  "hat",
  "haben",
  "hatte",
  "hatten",
  "als",
  "wenn",
  "weil",
  "dass",
  "dann",
]);

/** One/two-letter tokens that ARE complete words, so the
 * mid-word fragment rule never fires on them. */
const SHORT_WORDS: ReadonlySet<string> = new Set([
  "a",
  "i",
  "is",
  "it",
  "in",
  "on",
  "at",
  "by",
  "do",
  "go",
  "no",
  "so",
  "to",
  "up",
  "us",
  "we",
  "be",
  "or",
  "an",
  "as",
  "if",
  "ok",
  "am",
  "pm",
  "hi",
  "oh",
  "ah",
  "my",
  "me",
  "he",
  "id",
  "uk",
  "us",
  // German
  "da",
  "du",
  "er",
  "es",
  "ja",
  "ob",
  "um",
]);

const WORD_AT_END = /([A-Za-zÀ-ÖØ-öø-ÿ'’-]+)$/u;

function lastWordOf(text: string): { word: string; before: string } | null {
  const match = text.match(WORD_AT_END);
  if (!match) return null;
  return {
    word: match[1].toLowerCase().replace(/’/g, "'"),
    before: text.slice(0, text.length - match[1].length),
  };
}

/**
 * True when a run's closing text ends abnormally: it trails off
 * mid-sentence, or the stream that produced it ended without a
 * normal finish. An empty text is NOT this classifier's case —
 * the route's empty-segment handling already covers it — and
 * returns false unless the finish reason itself is abnormal.
 */
export function closingTextEndsAbnormally(text: string, finishReason?: string): boolean {
  if (finishReason !== undefined && ABNORMAL_FINISH_REASONS.has(finishReason)) return true;
  const trimmed = text.trim();
  if (!trimmed) return false;

  // The ending is judged on the last non-empty line.
  const lines = trimmed.split("\n");
  let lastLine = "";
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.trim()) {
      lastLine = lines[i]!.trim();
      break;
    }
  }
  // A thematic break, a table row or a list item is a complete
  // ending by convention — list items routinely close without
  // terminal punctuation.
  if (/^[-*_]{3,}$/.test(lastLine)) return false;
  if (lastLine.startsWith("|")) return false;
  if (/^(?:[-*+•]|\d{1,3}[.)])\s/.test(lastLine)) return false;
  // A code fence or inline code span closes the text.
  if (trimmed.endsWith("`")) return false;
  // An emphasis-closed final word ("…now **live**") is complete.
  if (/(?:\*\*|__|\*|_)$/.test(trimmed)) return false;
  // A markdown link/image or a bare URL as the last token.
  if (/!?\[[^\]]*\]\([^)]*\)$/.test(trimmed)) return false;
  if (/https?:\/\/[^\s)]+$/.test(trimmed)) return false;

  // Closing quotes/brackets may follow the real ending
  // ("…delivered." / (see the preview)); judge what precedes them.
  const core = trimmed.replace(/["”’'»)\]}]+$/u, "");
  if (!core) return false;
  // An emoji ending is a complete ending. (Digits, "#" and "*"
  // are Extended_Pictographic components but ordinary text here.)
  const lastChar = [...core].at(-1)!;
  if (!/[0-9#*]/.test(lastChar) && /\p{Extended_Pictographic}/u.test(lastChar)) return false;
  // Terminal punctuation, including the ellipsis forms.
  if (/[.!?…]$/.test(core) || /\.\.\.$/.test(core)) return false;
  // Punctuation that only ever introduces more text: the
  // sentence was cut while it was still going.
  if (/[,;:—–-]$/.test(core)) return true;

  const last = lastWordOf(core);
  if (!last) return false; // ends on a digit/symbol — not a proven truncation
  if (TRAILING_FUNCTION_WORDS.has(last.word)) return true;
  // Mid-word fragment: a final token of one or two letters that
  // is not a word, directly after a function word ("…was over
  // th", "…I'll write the").
  if (last.word.length <= 2 && !SHORT_WORDS.has(last.word)) {
    const previous = lastWordOf(last.before.trimEnd());
    if (previous && TRAILING_FUNCTION_WORDS.has(previous.word)) return true;
  }
  return false;
}
