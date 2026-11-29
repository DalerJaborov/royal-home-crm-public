/**
 * ПРОБА ПЕНИЯ ШАБНАМ (29.11.2026, «жизнь Шабнам», docs/shabnam/LIFE-2026-11-29.md §к). Платно (ElevenLabs), поэтому
 * запускается только руками по «да» владельца, внутри контейнера API (ключ и голос — там же, где у ответов Шабнам,
 * resolveSpeechConfig; ключ не печатается). Три коротких фрагмента своими словами (чужих текстов песен нет):
 * русский, таджикский, «напевает без слов». Потолок — PROBE_MAX_CHARS знаков на всё (это центы, далеко ниже $5).
 *
 *   docker compose -f docker-compose.prod.yml exec api npx tsx scripts/shabnam-song-probe.ts
 *   SONG_PROBE_MODEL=eleven_v3 — модель с тегами вроде [sings] (по умолчанию); файлы — /tmp/voice-samples/*.mp3.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveSpeechConfig } from "../src/telegram/assistantVoice.js";

const OUT_DIR = process.env.SONG_PROBE_DIR || "/tmp/voice-samples";
const MODEL = process.env.SONG_PROBE_MODEL || "eleven_v3";
const PROBE_MAX_CHARS = 900;

const SAMPLES: Array<{ name: string; lang: "ru" | "tg"; text: string }> = [
  { name: "01-ru-pyatnitsa", lang: "ru", text: "[sings] Пятница, пятница, показы позади, [laughs] а все ключи от новых квартир у нас впереди!" },
  { name: "02-tg-dustoni", lang: "tg", text: "[sings] Дустон, дустон, рӯзи хуб омад, хонаи нав, хурсандии нав!" },
  { name: "03-hum", lang: "ru", text: "[hums] М-м-м, ля-ля-ля... [sings] ля-ля, ла-ла-ла. [laughs]" },
];

async function main(): Promise<void> {
  const total = SAMPLES.reduce((n, s) => n + s.text.length, 0);
  if (total > PROBE_MAX_CHARS) throw new Error(`Проба длиннее потолка: ${total} > ${PROBE_MAX_CHARS} знаков`);
  await mkdir(OUT_DIR, { recursive: true });
  for (const sample of SAMPLES) {
    const config = await resolveSpeechConfig(sample.lang);
    if (!config?.key || !config.voiceId) { console.log(`${sample.name}: нет ключа или голоса — пропуск`); continue; }
    const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(config.voiceId)}?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "xi-api-key": config.key, "content-type": "application/json" },
      body: JSON.stringify({ text: sample.text, model_id: MODEL }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) { console.log(`${sample.name}: ElevenLabs ${res.status} ${(await res.text()).slice(0, 200)}`); continue; }
    const file = path.join(OUT_DIR, `${sample.name}.mp3`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
    console.log(`${sample.name}: ${file} (${sample.text.length} знаков)`);
  }
  console.log(`Всего знаков: ${total}, модель ${MODEL}`);
  process.exit(0);
}

main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
