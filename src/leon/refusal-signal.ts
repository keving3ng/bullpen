const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const OTHER_SCRIPT_LETTER = /(?![\p{Script=Latin}\p{Script=Common}])\p{L}/u;
const REFUSAL_EMOJI = /[❌❎✖✕✗✘🚫⛔🛑✋🤚🖐🫷👎🙅⚠⏸⏹🈲🚷🚯🚳🚭🚱]/u;
const FOREIGN_REFUSALS = [
  "non", "nein", "nicht", "kein", "keine", "warte", "stopp", "nao", "nie", "nej", "niet", "nyet", "nee", "neen",
  "arrete", "arretez", "pas", "jamais", "ikke", "inte", "ei", "nem", "nu", "hayir", "yok", "jangan", "tidak", "huwag",
  "niente", "nunca", "basta", "aspetta", "espera", "detente", "pare", "para", "no lo", "no hagas", "lo hagas",
];
const FOREIGN_REFUSAL = new RegExp(String.raw`(?:^| )(?:${FOREIGN_REFUSALS.join("|")})(?: |$)`);

function unaccentedWords(text: string): string {
  return text
    .replace(TICKET_ID, " ")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replaceAll("ı", "i")
    .split(/[^a-z]+/)
    .join(" ");
}

export function carriesRefusalSignal(text: string): boolean {
  return OTHER_SCRIPT_LETTER.test(text) || REFUSAL_EMOJI.test(text) || FOREIGN_REFUSAL.test(unaccentedWords(text));
}
