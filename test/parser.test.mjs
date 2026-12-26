import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCsvRecords, parseCsvRows } from "../src/csv.mjs";
import {
  CSV_COLUMNS,
  classifyFile,
  inspectFiles,
  inspectPath,
  loadInput,
  sniffCsvKind,
  toNormalizedCsv,
  toNormalizedJson
} from "../src/parser.mjs";
import { listZipEntries, readZipTextEntries, safeEntryName, ZipError } from "../src/zip.mjs";
import { buildZip } from "../test-utils/build-zip.mjs";

const examples = fileURLToPath(new URL("../examples/", import.meta.url));
const NOW = new Date("2026-12-26T00:00:00Z");
// All ids, titles and dates below are synthetic.
const file = (name, text) => ({ name, text, byteLength: Buffer.byteLength(text) });

let workdir;
before(async () => {
  workdir = await mkdtemp(join(tmpdir(), "tvtime-inspect-"));
});
after(async () => {
  await rm(workdir, { recursive: true, force: true });
});

describe("zip reader", () => {
  it("reads stored and deflated entries", () => {
    const zip = buildZip([
      { name: "a.csv", data: "x,y\n1,2\n", method: 0 },
      { name: "folder/b.csv", data: "z\n".repeat(500), method: 8 }
    ]);
    const files = readZipTextEntries(zip);
    assert.deepEqual(files.map((entry) => entry.name), ["a.csv", "folder/b.csv"]);
    assert.equal(files[0].text, "x,y\n1,2\n");
    assert.equal(files[1].text.length, 1000);
  });

  it("skips entries the filter rejects without inflating them", () => {
    const zip = buildZip([
      { name: "keep.csv", data: "1" },
      { name: "skip.bin", data: "2", method: 99 }
    ]);
    assert.deepEqual(readZipTextEntries(zip, { accept: (name) => name.endsWith(".csv") }).map((entry) => entry.name), ["keep.csv"]);
  });

  it("rejects path traversal, absolute paths and drive letters", () => {
    for (const name of ["../evil.csv", "data/../../evil.csv", "/etc/passwd", "C:\\Windows\\x.csv", "a\\..\\..\\b.csv"]) {
      assert.throws(() => listZipEntries(buildZip([{ name, data: "x" }])), (error) => error instanceof ZipError && error.code === "unsafe_path", name);
    }
    assert.equal(safeEntryName("dir\\file.csv"), "dir/file.csv");
  });

  it("rejects archives with too many entries", () => {
    const zip = buildZip(Array.from({ length: 4 }, (_, index) => ({ name: `f${index}.csv`, data: "x" })));
    assert.throws(() => listZipEntries(zip, { maxEntries: 3 }), { code: "too_many_entries" });
  });

  it("rejects entries over the size limit before inflating", () => {
    const zip = buildZip([{ name: "big.csv", data: "x".repeat(2048) }]);
    assert.throws(() => readZipTextEntries(zip, { maxEntryBytes: 1024 }), { code: "entry_too_large" });
    assert.throws(() => readZipTextEntries(zip, { maxTotalBytes: 1024 }), { code: "archive_too_large" });
  });

  it("rejects a deflate bomb whose header understates its size", () => {
    const zip = buildZip([{ name: "bomb.csv", data: "0".repeat(64 * 1024), declaredSize: 10 }]);
    assert.throws(() => readZipTextEntries(zip, { maxEntryBytes: 1024 }), (error) => error instanceof ZipError && error.code === "corrupt");
  });

  it("rejects encrypted entries, CRC mismatches, unknown methods and non-ZIP data", () => {
    assert.throws(() => readZipTextEntries(buildZip([{ name: "a.csv", data: "x", flags: 0x0801 }])), { code: "encrypted" });
    assert.throws(() => readZipTextEntries(buildZip([{ name: "a.csv", data: "x", crc: 1 }])), { code: "corrupt" });
    assert.throws(() => readZipTextEntries(buildZip([{ name: "a.csv", data: "x", method: 12 }])), { code: "unsupported" });
    assert.throws(() => readZipTextEntries(Buffer.from("not a zip archive at all, sorry")), { code: "not_zip" });
  });
});

describe("csv", () => {
  it("handles quotes, escaped quotes, CRLF, BOM and blank lines", () => {
    const rows = parseCsvRows('\uFEFFa,b\r\n"one, two","say ""hi"""\r\n\r\n"multi\nline",x\n');
    assert.deepEqual(rows, [["a", "b"], ["one, two", 'say "hi"'], ["multi\nline", "x"]]);
  });

  it("keeps the first non-empty value of a repeated header", () => {
    assert.deepEqual(parseCsvRecords("Name,name,Year\n,Kept,2020\n"), [{ name: "Kept", year: "2020" }]);
  });

  it("throws on an unterminated quote", () => {
    assert.throws(() => parseCsvRows('a\n"open'), /unterminated/);
  });
});

describe("file classification", () => {
  it("knows every TV Time file name, including download suffixes", () => {
    const cases = {
      "tracking-prod-records-v2.csv": "gdpr-records-v2",
      "gdpr/tracking-prod-records.csv": "gdpr-records-v1",
      "followed_tv_show (1).csv": "gdpr-followed-shows",
      "tv_show_rate.csv": "gdpr-show-ratings",
      "ratings-live-votes.csv": "gdpr-movie-votes",
      "tvtime-series-episodes-2026-07-05.csv": "app-episodes",
      "tvtime-series.csv": "app-series",
      "tvtime-movies_2.csv": "app-movies",
      "tvtime-series.json": "app-series-json",
      "tvtime-movies.json": "app-movies-json"
    };
    for (const [name, kind] of Object.entries(cases)) assert.equal(classifyFile(name), kind, name);
    for (const name of ["__MACOSX/tvtime-movies.csv", "tvtime-movies.txt", "user_comments.csv", "tvtime-moviesx.csv"]) {
      assert.equal(classifyFile(name), null, name);
    }
  });
});

describe("GDPR archive", () => {
  it("reads the v2 tracking file: episodes, rewatches, batches and series states", async () => {
    const text = await readFile(join(examples, "sample-gdpr-records-v2.csv"), "utf8");
    const result = inspectFiles([file("tracking-prod-records-v2.csv", text)], { now: NOW });
    const harbor = result.shows.find((show) => show.tvdbId === "100001");
    assert.equal(harbor.status, "watching");
    assert.equal(harbor.watchedEpisodes, 5);
    const season1 = harbor.seasons.find((season) => season.number === 1).episodes;
    // The rewatch in 2025 must not replace the first watch.
    assert.equal(season1[0].watchedAt, "2024-01-05T20:10:00.000Z");
    // Episodes 3 and 4 were ticked 90 seconds apart.
    assert.deepEqual(season1.map((episode) => episode.estimated), [false, false, true, true]);
    // season_number/episode_number layout with a bulk mark.
    assert.deepEqual(harbor.seasons.find((season) => season.number === 2).episodes, [{ number: 1, watchedAt: "2024-03-02T20:00:00.000Z", estimated: true }]);

    const orchard = result.shows.find((show) => show.tvdbId === "100002");
    assert.deepEqual([orchard.title, orchard.year, orchard.status], ["Quiet Orchard", 2019, "planned"]);
    assert.equal(result.shows.find((show) => show.tvdbId === "100003").status, "archived");
    assert.equal(result.shows.find((show) => show.tvdbId === "100004").status, "stopped");
    assert.equal(result.summary.estimatedEpisodeDates, 3);
  });

  it("uses v1 episode rows only when there is no v2 file, and always reads its films", () => {
    const v1 = [
      "type,entity_type,uuid,movie_name,release_date,watch_date_range_key,alpha_range_key,created_at,s_id,series_name,season_number,episode_number",
      "watch,episode,,,,,,2023-05-01 20:00:00,200001,Low Tide,1,1",
      "watch,movie,m-1,Le Voyage Lent,2014-03-01,watch-date-1683000000,watch-alpha-the-slow-journey,2023-05-02 10:00:00,,,,",
      "towatch,movie,m-2,Night Ferry,0001-01-01,,towatch-alpha-night-ferry,2023-05-03 10:00:00,,,,"
    ].join("\n");
    const alone = inspectFiles([file("tracking-prod-records.csv", v1)], { now: NOW });
    assert.equal(alone.summary.watchedEpisodes, 1);
    const film = alone.movies.find((movie) => movie.tvtimeUuid === "m-1");
    assert.deepEqual(
      [film.title, film.englishTitle, film.year, film.status, film.firstWatchedAt],
      ["Le Voyage Lent", "the slow journey", 2014, "watched", "2023-05-02T04:00:00.000Z"]
    );
    const planned = alone.movies.find((movie) => movie.tvtimeUuid === "m-2");
    assert.deepEqual([planned.year, planned.status], [null, "planned"]);

    const withV2 = inspectFiles([file("tracking-prod-records.csv", v1), file("tracking-prod-records-v2.csv", "key,s_id\n")], { now: NOW });
    assert.equal(withV2.summary.watchedEpisodes, 0);
    assert.equal(withV2.summary.moviesWatched, 1);
  });

  it("reads follows, show ratings and film votes", () => {
    const result = inspectFiles(
      [
        file("followed_tv_show.csv", "tv_show_id,tv_show_name,archived\n300001,Copper Bay,0\n300002,Old Pier,1\n"),
        file("tv_show_rate.csv", "tv_show_id,tv_show_name,rating\n300001,Copper Bay,4.5\n300002,Old Pier,9\n"),
        file("ratings-live-votes.csv", "uuid,movie_name,vote_key,episode_id\nm-9,Dust Road,vote-27,0\nm-10,Ep Vote,vote-3,555\nm-11,Bad Key,vote-99,\n")
      ],
      { now: NOW }
    );
    const copper = result.shows.find((show) => show.tvdbId === "300001");
    assert.deepEqual([copper.status, copper.rating], ["planned", 9]);
    const pier = result.shows.find((show) => show.tvdbId === "300002");
    assert.deepEqual([pier.status, pier.rating], ["archived", null]);
    assert.deepEqual(result.movies.map((movie) => [movie.title, movie.rating, movie.status]), [["Dust Road", 4, "watched"]]);
  });

  it("reads a whole GDPR ZIP and ignores files it does not use", async () => {
    const v2 = await readFile(join(examples, "sample-gdpr-records-v2.csv"), "utf8");
    const zipPath = join(workdir, "tvtime-gdpr.zip");
    await writeFile(
      zipPath,
      buildZip([
        { name: "gdpr/tracking-prod-records-v2.csv", data: v2 },
        { name: "gdpr/tv_show_rate.csv", data: "tv_show_id,tv_show_name,rating\n100001,Harbor Lights,5\n", method: 0 },
        { name: "gdpr/user_comments.csv", data: "not,read\n" },
        { name: "__MACOSX/gdpr/._tv_show_rate.csv", data: "junk" },
        { name: "gdpr/empty_file.csv", data: "" }
      ])
    );
    const result = await inspectPath(zipPath, { now: NOW });
    assert.deepEqual(result.sources.map((source) => source.kind), ["gdpr-records-v2", "gdpr-show-ratings"]);
    assert.equal(result.shows.find((show) => show.tvdbId === "100001").rating, 10);
  });

  it("fails clearly on a ZIP with an unsafe entry", async () => {
    const zipPath = join(workdir, "unsafe.zip");
    await writeFile(zipPath, buildZip([{ name: "../tracking-prod-records-v2.csv", data: "key\n" }]));
    await assert.rejects(inspectPath(zipPath), { code: "unsafe_path" });
  });
});

describe("app export", () => {
  it("reads the movies CSV and flags back-filled days", async () => {
    const text = await readFile(join(examples, "sample-app-movies.csv"), "utf8");
    const result = inspectFiles([file("tvtime-movies.csv", text)], { now: NOW });
    assert.equal(result.summary.moviesWatched, 6);
    assert.equal(result.summary.moviesPlanned, 1);
    // Five films logged on 2023-01-15 exceed the four-per-day threshold.
    assert.equal(result.summary.estimatedMovieDates, 5);
    const first = result.movies.find((movie) => movie.title === "Paper Moonrise");
    assert.equal(first.dateEstimated, false);
    assert.equal(result.movies.find((movie) => movie.title === "Unreleased Draft").year, null);
    assert.ok(result.movies.some((movie) => movie.title === "North, by Lantern"));
  });

  it("reads episode and series CSV files", () => {
    const result = inspectFiles(
      [
        file(
          "tvtime-series-episodes.csv",
          "series_tvdb_id,series_imdb_id,title,season,episode,is_watched,watched_at\n400001,tt0000000,Grey Coast,1,1,true,2022-03-18T00:03:26Z\n400001,tt0000000,Grey Coast,1,2,false,\n"
        ),
        file("tvtime-series.csv", "tvdb_id,imdb_id,title,status\n400001,tt0000000,Grey Coast,stopped\n400002,,Wide Plain,not_started_yet\n")
      ],
      { now: NOW }
    );
    const grey = result.shows.find((show) => show.tvdbId === "400001");
    assert.deepEqual([grey.status, grey.imdbId, grey.watchedEpisodes], ["stopped", "tt0000000", 1]);
    assert.equal(result.shows.find((show) => show.tvdbId === "400002").status, "planned");
  });

  it("treats a series status as watching when no episode file exists", () => {
    const result = inspectFiles([file("tvtime-series.csv", "tvdb_id,imdb_id,title,status\n400003,,Far Lake,continuing\n")], { now: NOW });
    assert.equal(result.shows[0].status, "watching");
  });

  it("reads JSON exports and ignores them when the CSV twin is present", () => {
    const seriesJson = JSON.stringify([
      { id: { tvdb: 500001, imdb: "tt0000001" }, title: "Stone Harbour", status: "up_to_date", seasons: [{ number: 1, episodes: [{ number: 1, is_watched: true, watched_at: "2021-02-03 04:05:06" }, { number: 2, is_watched: false }] }] }
    ]);
    const moviesJson = JSON.stringify([{ uuid: "j-1", id: { imdb: "tt0000002" }, title: "Kite Season", year: 2010, is_watched: true, watched_at: "2021-06-07T08:09:10Z" }]);
    const result = inspectFiles([file("tvtime-series.json", seriesJson), file("tvtime-movies.json", moviesJson)], { now: NOW });
    assert.equal(result.summary.watchedEpisodes, 1);
    assert.deepEqual([result.movies[0].imdbId, result.movies[0].year], ["tt0000002", 2010]);

    const twin = inspectFiles(
      [file("tvtime-movies.json", moviesJson), file("tvtime-movies.csv", "uuid,imdb_id,title,year,is_watched,watched_at\nc-1,,Only Csv,2000,true,\n")],
      { now: NOW }
    );
    assert.deepEqual(twin.movies.map((movie) => movie.title), ["Only Csv"]);
  });

  it("rejects invalid JSON and inputs with no TV Time files", () => {
    assert.throws(() => inspectFiles([file("tvtime-movies.json", "{ nope")]), { code: "invalid_json" });
    assert.throws(() => inspectFiles([file("tvtime-movies.json", '{"not":"array"}')]), { code: "invalid_json" });
    assert.throws(() => inspectFiles([file("notes.txt", "hello")]), { code: "no_tvtime_files" });
  });

  it("drops timestamps that are zero, before 2000 or in the future", () => {
    const csv = "uuid,imdb_id,title,year,is_watched,watched_at\n1,,A,2000,true,0000-00-00 00:00:00\n2,,B,2000,true,1999-12-31\n3,,C,2000,true,2030-01-01\n";
    const result = inspectFiles([file("tvtime-movies.csv", csv)], { now: NOW });
    assert.deepEqual(result.movies.map((movie) => movie.firstWatchedAt), [null, null, null]);
  });
});

describe("directory input and export", () => {
  it("walks an unpacked folder, skipping hidden and __MACOSX entries", async () => {
    const root = join(workdir, "unpacked");
    await mkdir(join(root, "nested"), { recursive: true });
    await mkdir(join(root, "__MACOSX"), { recursive: true });
    await writeFile(join(root, "nested", "tvtime-movies.csv"), await readFile(join(examples, "sample-app-movies.csv")));
    await writeFile(join(root, "__MACOSX", "tvtime-movies.csv"), "garbage");
    await writeFile(join(root, ".tvtime-series.csv"), "garbage");
    await writeFile(join(root, "readme.txt"), "ignored");
    const files = await loadInput(root);
    assert.deepEqual(files.map((entry) => entry.name), [join("nested", "tvtime-movies.csv")]);
  });

  it("recognizes a renamed single file by its header and rejects unknown ones", async () => {
    const [movies] = await loadInput(join(examples, "sample-app-movies.csv"));
    assert.equal(movies.kind, "app-movies");
    const [records] = await loadInput(join(examples, "sample-gdpr-records-v2.csv"));
    assert.equal(records.kind, "gdpr-records-v2");
    assert.equal(sniffCsvKind("tv_show_id,tv_show_name,rating\n"), "gdpr-show-ratings");
    const path = join(workdir, "random.csv");
    await writeFile(path, "a,b\n");
    await assert.rejects(loadInput(path), { code: "unknown_file" });
  });

  it("writes normalized CSV and JSON", async () => {
    const v2 = await readFile(join(examples, "sample-gdpr-records-v2.csv"), "utf8");
    const movies = await readFile(join(examples, "sample-app-movies.csv"), "utf8");
    const result = inspectFiles([file("tracking-prod-records-v2.csv", v2), file("tvtime-movies.csv", movies)], { now: NOW });

    const csv = toNormalizedCsv(result);
    const rows = parseCsvRecords(csv);
    assert.equal(csv.split("\n")[0], CSV_COLUMNS.join(","));
    assert.equal(rows.filter((row) => row.type === "series").length, result.shows.length);
    assert.equal(rows.filter((row) => row.type === "episode").length, result.summary.watchedEpisodes);
    assert.equal(rows.filter((row) => row.type === "movie").length, result.movies.length);
    assert.ok(csv.includes('"Signal, Lost"'));
    assert.deepEqual(rows.find((row) => row.type === "episode" && row.season === "1" && row.episode === "4"), {
      type: "episode", title: "Harbor Lights", year: "", tvdb_id: "100001", imdb_id: "", status: "", rating_10: "",
      season: "1", episode: "4", watched_at: "2024-01-20T18:01:30.000Z", date_estimated: "true"
    });

    const json = JSON.parse(toNormalizedJson(result));
    assert.equal(json.format, "tvtime-export-inspector/1");
    assert.deepEqual(json.summary, result.summary);
    assert.equal(json.movies.length, 7);
  });
});
