/**
 * A tiny "morning summary" that depends on four public APIs, written the way
 * Readback recommends: every response is typed with the types generated from
 * the contract lockfile (readback-types.ts), never with hand-written types.
 *
 *   node examples/consumer/morning.ts
 *
 * CI keeps this honest (.github/workflows/contracts.yml):
 *   readback lock verify   the four APIs still return the locked shapes
 *   readback types --check readback-types.ts matches the lockfile
 *   readback lock scan     the lockfile lists exactly the fields this file reads,
 *                          so a change to any other field never fails the build
 */
import type { GithubRestApi, HttpbinJson, OpenMeteoForecast, YoutubeOembed } from "./readback-types.ts";

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return (await res.json()) as T;
}

export async function morningSummary(): Promise<string[]> {
  const [weather, video, slides, github] = await Promise.all([
    getJson<OpenMeteoForecast>("https://api.open-meteo.com/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m,wind_speed_10m"),
    getJson<YoutubeOembed>("https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=dQw4w9WgXcQ&format=json"),
    getJson<HttpbinJson>("https://httpbin.org/json"),
    getJson<GithubRestApi>("https://api.github.com/"),
  ]);

  const { temperature_2m, wind_speed_10m } = weather.current;
  const { title, author_name: channel } = video;
  return [
    `Berlin: ${temperature_2m}${weather.current_units.temperature_2m}, wind ${wind_speed_10m}${weather.current_units.wind_speed_10m}`,
    `Today's video: "${title}" by ${channel}`,
    `Slides for "${slides.slideshow.title}": ${slides.slideshow.slides.map((s) => s.title).join(", ")}`,
    `GitHub rate limits: ${github.rate_limit_url}`,
  ];
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/").replace(/^(?=[A-Za-z]:)/, "/")}`) {
  for (const line of await morningSummary()) console.log(line);
}
