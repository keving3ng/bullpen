const LINE_CONTINUATION = /\\\n/g;
const COMMAND_SEPARATOR = /[;&|\n]/;
const BRACKET = /[()`]/;
const COMMAND_OR_BRACKET = /[;&|\n()`]/;
const SUBSTITUTION = /\$\([^()`]*\)|`[^()`]*`/g;
const WORD_SEPARATOR = /[\s"'()`]+/;
const PLAIN_QUOTED_WORD =
	/(?<=^|[\s=])(?:'[^'"()`$\\;&|\n]*'|"[^'"()`$\\;&|\n]*")(?=$|[\s;&|])/g;
const PLAIN_TEXT = /^[\w\s./:@%+,=^;&|>~#-]*$/;
const ASSIGNMENT = /^\w+=/;
const NUMBER = /^\d+[smhd]?$/;
const KEYWORDS: readonly string[] = [
	"if",
	"then",
	"elif",
	"else",
	"do",
	"while",
	"until",
	"for",
	"case",
	"select",
	"function",
	"coproc",
];
const WRAPPERS: readonly string[] = [
	"sudo",
	"env",
	"exec",
	"command",
	"nohup",
	"nice",
	"time",
	"timeout",
	"xargs",
	"!",
	"{",
	...KEYWORDS,
];
const SHELLS: readonly string[] = ["bash", "sh", "zsh", "dash"];
const RUNS_ITS_TEXT: readonly string[] = ["ssh", "eval", "alias"];

export function nameOf(word: string): string {
	return word.slice(word.lastIndexOf("/") + 1);
}

function commandsBetween(separated: readonly string[]): string[][] {
	return separated
		.map((part) => part.split(WORD_SEPARATOR).filter((word) => word !== ""))
		.filter((words) => words.length > 0 && words[0]?.startsWith("#") !== true);
}

export function possibleCommandsIn(command: string): string[][] {
  const text = command.replace(LINE_CONTINUATION, '');
  if (!BRACKET.test(text)) return commandsBetween(text.split(COMMAND_SEPARATOR));
  const readings = [text.replace(SUBSTITUTION, ' ').split(COMMAND_SEPARATOR), text.split(COMMAND_SEPARATOR), text.split(COMMAND_OR_BRACKET)];
  return readings.flatMap(commandsBetween);
}

function isWrapping(word: string): boolean {
	return (
		word.startsWith("-") ||
		word.startsWith("$") ||
		ASSIGNMENT.test(word) ||
		NUMBER.test(word) ||
		WRAPPERS.includes(word) ||
		SHELLS.includes(nameOf(word))
	);
}

export function programOf(words: readonly string[]): string | undefined {
	return words.find((word) => !isWrapping(word));
}

function runsUnseenCommand(words: readonly string[]): boolean {
	if (KEYWORDS.includes(words[0] ?? "")) return true;
	return words.some(
		(word, index) =>
			RUNS_ITS_TEXT.includes(nameOf(word)) ||
			(SHELLS.includes(nameOf(word)) &&
				words[index + 1]?.startsWith("-") !== false),
	);
}

export function isReadExactly(command: string): boolean {
	const unquoted = command
		.replace(LINE_CONTINUATION, "")
		.replace(PLAIN_QUOTED_WORD, "quoted");
	return (
		PLAIN_TEXT.test(unquoted) &&
		!possibleCommandsIn(command).some(runsUnseenCommand)
	);
}
