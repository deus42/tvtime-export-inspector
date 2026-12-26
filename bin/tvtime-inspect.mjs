#!/usr/bin/env node
// Usage: tvtime-inspect <zip|directory|file> [--json out.json] [--csv out.csv]

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { inspectPath, toNormalizedCsv, toNormalizedJson } from "../src/parser.mjs";

const USAGE = `Usage: tvtime-inspect <path-to-zip-or-dir-or-file> [--json out.json] [--csv out.csv]

Reads a TV Time GDPR data-request ZIP (extracted or not), or the app's CSV/JSON export,
and prints what it contains. Nothing is uploaded anywhere.

Options:
  --json <file>   write the normalized shows and movies as JSON
  --csv <file>    write one CSV row per series, watched episode and movie
  -h, --help      show this help`;

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { json: { type: "string" }, csv: { type: "string" }, help: { type: "boolean", short: "h" } }
    });
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length !== 1) {
    console.error(USAGE);
    return 2;
  }

  const result = await inspectPath(positionals[0]);
  console.log(report(result));
  if (values.json) {
    await writeFile(values.json, toNormalizedJson(result));
    console.log(`\nWrote ${values.json}`);
  }
  if (values.csv) {
    await writeFile(values.csv, toNormalizedCsv(result));
    console.log(`${values.json ? "" : "\n"}Wrote ${values.csv}`);
  }
  return 0;
}

function report({ sources, summary: s }) {
  const width = Math.max(...sources.map((source) => source.name.length), 4);
  const lines = ["Files read:"];
  for (const source of sources) lines.push(`  ${source.name.padEnd(width)}  ${source.kind.padEnd(19)} ${source.rows} rows`);
  lines.push(
    "",
    "Shows:",
    `  total ${s.shows} (watching ${s.showsWatching}, stopped ${s.showsStopped}, planned ${s.showsPlanned}, archived ${s.showsArchived})`,
    `  watched episodes ${s.watchedEpisodes}, of which estimated dates ${s.estimatedEpisodeDates}`,
    `  rated ${s.ratedShows}`,
    "Movies:",
    `  total ${s.movies} (watched ${s.moviesWatched}, planned ${s.moviesPlanned})`,
    `  estimated first-watch dates ${s.estimatedMovieDates}`,
    `  rated ${s.ratedMovies}`
  );
  return lines.join("\n");
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`tvtime-inspect: ${error.message}`);
    process.exitCode = 1;
  }
);
