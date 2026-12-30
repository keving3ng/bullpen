const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const OTHER_SCRIPT_LETTER = /(?![\p{Script=Latin}\p{Script=Common}])\p{L}/u;
const REFUSAL_EMOJI = /[❌❎✖✕✗✘🚫⛔🛑✋🤚🖐🫷👎🙅⚠⏸⏹🔴☒🈲🚷🚯🚳🚭🚱]/u;
const ENGLISH_NON_COMPOUND = /\bnon[-‐‑](?=(?:urgent|blocking|critical|trivial|essential|breaking|negotiable)\b)/giu;
const CLOSING_STOP = /(?:^| )(?:pare|para) *$/;
const FOREIGN_REFUSALS = [
  "non", "nein", "nicht", "kein", "keine", "warte", "stopp", "nao", "nie", "nej", "niet", "nyet", "nei", "khong", "halt", "nee", "neen", "pas", "inte", "ei", "nu",
  "arrete", "arretez", "jamais", "ikke", "nem", "hayir", "yok", "jangan", "tidak", "huwag",
  "niente", "nunca", "basta", "aspetta", "espera", "detente", "no lo", "no hagas", "lo hagas",
];
const FOREIGN_REFUSAL = new RegExp(String.raw`(?:^| )(?:${FOREIGN_REFUSALS.join("|")})(?: |$)`);

function unaccentedWords(text: string): string {
  return text
    .replace(TICKET_ID, " ")
    .replace(ENGLISH_NON_COMPOUND, "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replaceAll("ı", "i")
    .split(/[^a-z]+/)
    .join(" ");
}

export function carriesRefusalSignal(text: string): boolean {
  return OTHER_SCRIPT_LETTER.test(text) || REFUSAL_EMOJI.test(text) || FOREIGN_REFUSAL.test(unaccentedWords(text)) || CLOSING_STOP.test(unaccentedWords(text));
}
