/**
 * Does a text ask the human to apply for, enter, sign up for, file or renew something? Fixed patterns, no model call.
 * After changing one, run scripts/opportunity-ask-replay.cjs over the live board: a pattern that also catches
 * ordinary asks makes agents answer the check without reading it.
 */

/** An event people submit to. With one of these anywhere in the text, any ENTER_WORD makes it an application. */
const EVENT = /\bfestivals?\b|\b\w*(?<!mani|\bin)fests?\b|\bcontests?\b|(?<!\bthe )\bcompetitions?\b|\bhackathons?\b|\bgame ?jams?\b|\bfellowships?\b|\bscholarships?\b|\baccelerators?\b|\bincubators?\b/i;
/** Also ordinary words, so an APPLY_WORD must stand in the same sentence. */
const MAYBE_EVENT = /\bshowcases?\b|\bawards\b|\bexpos?\b|\bconferences?\b|\bresidenc(?:y|ies)\b/i;

const ENTER_WORD = /\bappl(?:y|ying|ied|ications?)\b|\bsubmi(?:t|ts|tted|tting|ssions?)\b|(?<!\b(?:press|hit|tap) )\benter(?:ing|ed)?\b|\bentr(?:y|ies)\b|\bsign(?:ing|ed)?[ -]?ups?\b|\bregist(?:er|ering|ered|ration)\b|\bparticipat(?:e|es|ing|ion)\b|\b(?:join|joining|take part|taking part|opt(?:ing)? in)\b|\beligib(?:le|ility)\b|\bforms?\b|\bdeadlines?\b/i;
const APPLY_WORD = /\bappl(?:y|ying|ied) (?:for|to)\b|\bapplications?\b|\bsubmi(?:t|tting|ssions?)\b|\bsign(?:ing)?[ -]?up\b|\bregist(?:er|ering) (?:for|with|at)\b|\bregistration\b|\bdeadlines?\b/i;

/** What gets renewed: the noun, or a domain written bare (examplestudio.com). */
const RENEWABLE = /\b(?:domains?|licen[sc]es?|registrations?|memberships?|subscriptions?|trademarks?|insurance|passports?|[a-z0-9][a-z0-9-]*\.(?:com|net|org|dev|io|app|games?|studio))\b/i;
const RENEW_WORD = /\brenew(?:al|als|ing|ed|s)?\b/i;
const FILABLE = String.raw`(?:tax(?:es)?|tax returns?|trademarks?|copyright (?:registration|claim)|annual reports?|LLC|patents?)`;
const FILE_IT = /\bfil(?:e|ing) (?:it|this|that|them)\b(?! (?:as|under|in|on|with)\b)/i;

// A programme's name often holds no event word (Indie Fund, IGF, Day of the Devs), so a capitalized name after
// the verb stands for it. The verb must be asked or ordered ("Should we submit to"), not told ("the rule applies to").
const ASKED = String.raw`(?<=^|[.!?:;]\s|\n|\b(?:[Tt]o|[Ww]e|I|[Yy]ou|[Mm]e|[Uu]s|[Pp]lease) )`;
/** A proper name, other than a place the studio's own work goes to. */
const NAMED = String.raw`(?:the )?(?!(?:Lime|Camp|Boss|Snivy|Steam|GitHub|Unity|Linux|Windows|Results|All)\b)[A-Z]`;
const OURS = String.raw`(?:us|me|WWR|(?:the|our) (?:game|demo|studio|team|trailer))`;
/** "Apply?" alone: it says to what only in another sentence. */
const BARE_ASK = /(?<=^|[.!?]\s|\n)(?:(?:[Ss]hould (?:we|I)|[Ss]hall (?:we|I)|[Ww]ant me to|[Dd]o you want to) )?(?:[Aa]pply|[Ee]nter|[Ss]ubmit|[Rr]egister)\?/;
const OPEN_CALL = new RegExp(String.raw`${MAYBE_EVENT.source}|\bopen (?:until|till|through)\b|\bcloses\b|\bdeadline\b`, 'i');

/** Enough on their own. */
const DIRECT: readonly RegExp[] = [
  new RegExp(String.raw`\b[Ss]ign(?:ing)?(?:[ -]?| ${OURS} )up (?:for|with)\b`),
  new RegExp(String.raw`${ASKED}[Aa]pply(?:ing)? (?:to|for) ${NAMED}`),
  new RegExp(String.raw`${ASKED}[Ss]ubmit(?:ting)? (?:(?!to\b)[\w'-]+ ){0,6}to ${NAMED}`),
  new RegExp(String.raw`${ASKED}[Ee]nter(?:ing)? (?:(?:the|our) (?:game|demo|trailer)|(?!(?:The|the)\b)[A-Z][\w'-]*(?: (?:[A-Z][\w'-]*|of|the|and))*) (?:in|into|for) ${NAMED}`),
  new RegExp(String.raw`${ASKED}[Rr]egist(?:er|ering) (?:${OURS} )?for ${NAMED}`),
  // A form to send in names no event when the link alone does (card task-20261222010651-603).
  /\bform and submit it\b|\byou submit (?:the|this|our|your) (?:[\w-]+ ){0,4}form\b/i,
  /\bapply(?:ing)? for (?:an?|our|your|the|this) \w+/i,
  /\bgrants? (?:applications?|proposals?|deadlines?|programs?)\b/i,
  /\bapplication (?:forms?|deadlines?|fees?)\b/i,
  /\b(?:send|sending|submit|submitting) (?:the|your|our|this) (?:[\w-]+ ){0,3}applications?\b/i,
  /\b(?:registrations?|applications|submissions|entries|sign-?ups) (?:close|closes|are due|deadline)\b/i,
  /\bcall for (?:entries|submissions|papers|games)\b/i,
  new RegExp(String.raw`\bfil(?:e|ing) (?:for )?(?:(?!(?:for|in|on|of|about|to|with|as|under|and|or)\b)[\w'-]+ ){0,4}${FILABLE}\b`, 'i')
];
/** Each half means little alone; together, anywhere in one text, they are an application. */
const PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [RENEWABLE, RENEW_WORD],
  [new RegExp(String.raw`\b${FILABLE}\b`, 'i'), FILE_IT],
  [EVENT, ENTER_WORD],
  [OPEN_CALL, BARE_ASK]
];

/** Media, addresses, and code names such as a branch or a path are not the text's own wording. Bold marks go too, so a sentence starts where it reads. */
const strip = (text: string): string => text
  .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s)>\]]*/gi, ' ')
  .replace(/`[^`\s]*[/._-][^`\s]*`/g, ' ')
  .replace(/\*\*/g, '');

/** The words that make the text about something to apply for, enter, sign up for, file or renew; null when it is not. */
export function opportunityCue(text: string): string | null {
  const t = strip(text);
  for (const re of DIRECT) {
    const hit = re.exec(t);
    if (hit) return hit[0];
  }
  const pair = (s: string, noun: RegExp, verb: RegExp): string | null => {
    const n = noun.exec(s);
    const v = n && verb.exec(s);
    return n && v ? `${n[0]}, ${v[0]}` : null;
  };
  for (const [noun, verb] of PAIRS) {
    const hit = pair(t, noun, verb);
    if (hit) return hit;
  }
  for (const sentence of t.split(/[.!?]\s|\n/)) {
    const hit = pair(sentence, MAYBE_EVENT, APPLY_WORD);
    if (hit) return hit;
  }
  return null;
}
