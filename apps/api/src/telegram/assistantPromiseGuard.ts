import { NOT_OWN_REPLY } from "../lib/emojiPlacement.js";

/**
 * ОБЕЩАЛА — ЗНАЧИТ СДЕЛАЛА (06.12.2026). «Напомню», «добавлю в критерии», «молчу» без единого действия:
 * человек верит и ждёт, а ничего не происходит. Код сверяет фразу от первого лица с тем, что в этом ходе
 * на самом деле вызвано: нет действия — предложение меняется на честное. Черновики текстов не трогаются.
 */
const sentences = new Intl.Segmenter("ru", { granularity: "sentence" });
// \w и \b по кириллице не работают: границы — через \p{L}.
const word = (body: string) => new RegExp(`(?<!\\p{L})(?<!не )(?:${body})(?!\\p{L})`, "iu");

const QUIET = word("молчу|помолчу|замолкаю|умолкаю|не буду (?:писать|мешать|встревать|влезать)|хом[ӯу]ш (?:мешавам|мебошам|мемонам)|гап намезанам");
const REMIND = word("напомню(?!\\s*(?::|,\\s*что))|хотиррасон (?:мекунам|менамоям)|ба ёдатон мерасонам");
const LATER_GREETING = word("поздравлю (?:ещё раз|еще раз|летом|позже|тогда)");
const SCORING = word("добавлю (?:этот |такой |это )?(?:в )?критери\\p{L}*|(?:учту|буду учитывать) (?:это )?(?:в|при) оценк\\p{L}*");
const TASK_TOOL = /task|remind|showing/;

const HONEST = {
  remind: { ru: "Напоминание я не поставила: напишите «поставь задачу» и когда, тогда оно придёт вовремя.", tg: "Ман ёдрасонӣ нагузоштам: нависед «вазифа гузор» ва кай, он гоҳ сари вақт меояд." },
  greeting: { ru: "Отложить поздравление на потом я не умею.", tg: "Табрикро ба вақти дигар гузошта наметавонам." },
  scoring: { ru: "Правила оценки я сама не меняю: это решает директор.", tg: "Қоидаҳои баҳогузориро ман иваз намекунам: инро директор ҳал мекунад." },
};

export interface PromiseCheck {
  reply: string;
  /** Пообещала молчать, а инструмент не звала: молчание включает код. */
  quietPromised: boolean;
}

export function checkPromises(reply: string, did: { tools: ReadonlySet<string>; cards: number }): PromiseCheck {
  if (NOT_OWN_REPLY.test(reply)) return { reply, quietPromised: false };
  const lang = /[ӣӯқғҳҷ]/iu.test(reply) ? "tg" : "ru";
  const tasked = did.cards > 0 || [...did.tools].some((name) => TASK_TOOL.test(name));
  let quietPromised = false;
  const used = new Set<string>();
  const fixed = [...sentences.segment(reply)].map(({ segment }) => {
    const said = segment.trim();
    if (!said || said.endsWith("?")) return segment;
    if (QUIET.test(said) && !did.tools.has("set_group_quiet")) quietPromised = true;
    const broken = !tasked && REMIND.test(said) ? "remind"
      : did.cards === 0 && LATER_GREETING.test(said) ? "greeting"
        : did.cards === 0 && SCORING.test(said) ? "scoring" : null;
    if (!broken) return segment;
    const honest = used.has(broken) ? "" : HONEST[broken][lang];
    used.add(broken);
    return honest ? `${honest}${/\s*$/u.exec(segment)![0]}` : "";
  }).join("");
  return { reply: fixed.trim(), quietPromised };
}
