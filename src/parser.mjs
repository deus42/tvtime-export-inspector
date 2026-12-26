// Reads TV Time archives (the GDPR data-request ZIP, its unpacked CSV files, or the app's
// CSV/JSON export) and turns them into one normalized list of shows and movies.

import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { parseCsvRecords, toCsv } from "./csv.mjs";
import { DEFAULT_ZIP_LIMITS, looksLikeZip, readZipTextEntries } from "./zip.mjs";

export const LIMITS = Object.freeze({
  ...DEFAULT_ZIP_LIMITS,
  maxFiles: 60,
  maxRows: 100_000,
  maxDirectoryDepth: 6
});

/** Episodes ticked off less than five minutes apart were marked in a batch, not watched in turn. */
const BATCH_WINDOW_MS = 5 * 60 * 1000;
/** More than four films logged on one UTC day reads as back-filling, so those dates are estimates. */
const MAX_FILMS_PER_DAY = 4;
const FIRST_FILM_YEAR = 1888;

/**
 * ratings-live-votes.csv stores a film vote as a key whose last segment names the wording
 * the user picked. Mapped here to a 1–10 scale (two points per star).
 */
const MOVIE_VOTE_SCALE = { 1: 2, 27: 4, 28: 6, 29: 8, 3: 10 };

const FILE_KINDS = [
  ["gdpr-records-v2", "tracking-prod-records-v2", "csv"],
  ["gdpr-records-v1", "tracking-prod-records", "csv"],
  ["gdpr-followed-shows", "followed_tv_show", "csv"],
  ["gdpr-show-ratings", "tv_show_rate", "csv"],
  ["gdpr-movie-votes", "ratings-live-votes", "csv"],
  ["app-episodes", "tvtime-series-episodes", "csv"],
  ["app-series", "tvtime-series", "csv"],
  ["app-movies", "tvtime-movies", "csv"],
  ["app-series-json", "tvtime-series", "json"],
  ["app-movies-json", "tvtime-movies", "json"]
];

export class InspectError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InspectError";
    this.code = code;
  }
}

/**
 * Names a TV Time file by its base name. Downloads and unpackers often add a date or a copy
 * counter ("tvtime-movies-2026-07-05.csv", "tv_show_rate (1).csv"), so a suffix of digits,
 * dashes, underscores, dots, spaces or brackets is allowed before the extension.
 */
export function classifyFile(path) {
  const parts = path.toLowerCase().split(/[\\/]/);
  if (parts.includes("__macosx")) return null;
  const name = parts.at(-1) ?? "";
  for (const [kind, base, extension] of FILE_KINDS) {
    if (new RegExp(`^${base.replace(/[-_]/g, "[-_]")}(?:[-_ (.\\d][^a-z]*)?\\.${extension}$`).test(name)) return kind;
  }
  return null;
}

/** Loads every recognized file from a ZIP, a directory, or a single CSV/JSON file. */
export async function loadInput(path, limits = {}) {
  const options = { ...LIMITS, ...limits };
  const info = await stat(path);
  if (info.isDirectory()) return loadDirectory(path, options);

  if (info.size > options.maxTotalBytes) {
    throw new InspectError("too_large", `${basename(path)} is ${info.size} bytes; the limit is ${options.maxTotalBytes}`);
  }
  const bytes = await readFile(path);
  if (/\.zip$/i.test(path) || looksLikeZip(bytes)) {
    const files = readZipTextEntries(bytes, { ...options, accept: (name) => classifyFile(name) !== null });
    if (files.length > options.maxFiles) throw new InspectError("too_many_files", `More than ${options.maxFiles} TV Time files`);
    return files;
  }
  const text = bytes.toString("utf8");
  // A renamed single file is recognized by its CSV header instead.
  const kind = classifyFile(path) ?? sniffCsvKind(text);
  if (!kind) {
    throw new InspectError("unknown_file", `${basename(path)} is neither a known TV Time file name nor a recognized TV Time CSV header`);
  }
  return [{ name: basename(path), kind, text, byteLength: bytes.length }];
}

const HEADER_SIGNATURES = [
  ["gdpr-records-v2", ["key", "s_id"]],
  ["gdpr-records-v1", ["type", "entity_type"]],
  ["gdpr-movie-votes", ["vote_key"]],
  ["gdpr-show-ratings", ["tv_show_id", "rating"]],
  ["gdpr-followed-shows", ["tv_show_id", "archived"]],
  ["app-episodes", ["series_tvdb_id", "is_watched"]],
  ["app-series", ["tvdb_id", "status"]],
  ["app-movies", ["uuid", "is_watched"]]
];

/** Guesses a file kind from the first line of a CSV file. */
export function sniffCsvKind(text) {
  const firstLine = text.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
  const columns = new Set(firstLine.split(",").map((name) => name.replaceAll('"', "").trim().toLowerCase()));
  return HEADER_SIGNATURES.find(([, required]) => required.every((column) => columns.has(column)))?.[0] ?? null;
}

async function loadDirectory(root, options) {
  const files = [];
  let total = 0;
  const walk = async (directory, depth) => {
    if (depth > options.maxDirectoryDepth) return;
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name.toLowerCase() === "__macosx") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(path, depth + 1);
      } else if (entry.isFile() && classifyFile(entry.name)) {
        const { size } = await stat(path);
        if (size > options.maxEntryBytes) throw new InspectError("too_large", `${entry.name} is ${size} bytes; the limit is ${options.maxEntryBytes}`);
        total += size;
        if (total > options.maxTotalBytes) throw new InspectError("too_large", `Files exceed ${options.maxTotalBytes} bytes`);
        if (files.length >= options.maxFiles) throw new InspectError("too_many_files", `More than ${options.maxFiles} TV Time files`);
        const bytes = await readFile(path);
        files.push({ name: relative(root, path), text: bytes.toString("utf8"), byteLength: bytes.length });
      }
    }
  };
  await walk(root, 0);
  return files;
}

/** Loads and inspects a path in one call. */
export async function inspectPath(path, options = {}) {
  return inspectFiles(await loadInput(path, options.limits), options);
}

/**
 * Builds the normalized view from loaded files.
 * `now` (a Date) bounds plausible timestamps; it defaults to the current time.
 */
export function inspectFiles(files, { now = new Date(), maxRows = LIMITS.maxRows } = {}) {
  const byKind = new Map();
  const sources = [];
  let rowBudget = maxRows;
  const spend = (count, name) => {
    rowBudget -= count;
    if (rowBudget < 0) throw new InspectError("too_many_rows", `${name}: more than ${maxRows} rows across all files`);
  };

  for (const file of files) {
    const kind = file.kind ?? classifyFile(file.name);
    if (!kind) continue;
    let records;
    if (kind.endsWith("-json")) {
      records = parseJsonArray(file);
    } else {
      records = parseCsvRecords(file.text, { maxRows: Math.max(rowBudget, 0), file: file.name });
    }
    spend(records.length, file.name);
    sources.push({ name: file.name, kind, rows: records.length });
    byKind.set(kind, [...(byKind.get(kind) ?? []), ...records]);
  }
  if (sources.length === 0) throw new InspectError("no_tvtime_files", "No TV Time export files were found");

  const rows = (kind) => byKind.get(kind) ?? [];
  const has = (kind) => byKind.has(kind);
  const clock = { now: now.getTime() };
  const shows = new ShowIndex();
  const movies = new MovieIndex();

  for (const row of rows("gdpr-records-v2")) readRecordV2(row, shows, clock);
  // The older tracking file repeats episode history that v2 already holds; its film rows are unique.
  for (const row of rows("gdpr-records-v1")) readRecordV1(row, shows, movies, clock, !has("gdpr-records-v2"));
  for (const row of rows("gdpr-followed-shows")) {
    const show = shows.get(row.tv_show_id, null, row.tv_show_name);
    if (!show) continue;
    show.followed = true;
    if (row.archived === "1" || row.archived === "true") show.archived = true;
  }
  for (const row of rows("gdpr-show-ratings")) {
    const show = shows.get(row.tv_show_id, null, row.tv_show_name);
    const stars = Number(row.rating);
    if (show && stars >= 0.5 && stars <= 5 && Number.isInteger(stars * 2)) show.rating = stars * 2;
  }
  for (const row of rows("gdpr-movie-votes")) {
    if (row.episode_id && row.episode_id !== "0") continue;
    const rating = MOVIE_VOTE_SCALE[(row.vote_key ?? "").split("-").at(-1)];
    const movie = rating && movies.get(row.uuid, null, row.movie_name, null);
    if (!movie) continue;
    movie.rating = rating;
    movie.watched = true;
  }

  for (const row of rows("app-episodes")) {
    const show = shows.get(row.series_tvdb_id, row.series_imdb_id, row.title);
    if (show && row.is_watched === "true") addEpisode(show, row.season, row.episode, toDate(row.watched_at, clock), false);
  }
  const hasEpisodeHistory = rows("gdpr-records-v2").length > 0 || rows("app-episodes").length > 0 || has("app-series-json");
  for (const row of rows("app-series")) applyAppStatus(shows.get(row.tvdb_id, row.imdb_id, row.title), row.status, hasEpisodeHistory);
  for (const row of rows("app-movies")) {
    applyAppMovie(movies.get(row.uuid, row.imdb_id, row.title, toYear(row.year)), row.is_watched === "true", toDate(row.watched_at, clock));
  }
  // The app's JSON files carry the same data as its CSV files; read them only when the CSV is absent.
  if (rows("app-episodes").length === 0) {
    for (const show of rows("app-series-json")) readJsonShow(show, shows, clock, (count) => spend(count, "tvtime-series.json"));
  }
  if (!has("app-movies")) {
    for (const movie of rows("app-movies-json")) {
      const id = asObject(movie.id);
      applyAppMovie(
        movies.get(asText(movie.uuid), asText(id.imdb), asText(movie.title), toYear(asText(movie.year))),
        movie.is_watched === true,
        toDate(movie.watched_at, clock)
      );
    }
  }

  const showList = [...shows.values()].map((show) => finishShow(show, hasEpisodeHistory)).filter(Boolean);
  const movieList = finishMovies([...movies.values()]);
  return { sources, summary: summarize(showList, movieList), shows: showList, movies: movieList };
}

function readRecordV2(row, shows, clock) {
  const key = row.key ?? "";
  if (/^(re)?watch-episode-/.test(key)) {
    const show = shows.get(row.s_id, null, row.series_name);
    if (!show) return;
    // Exports fill either s_no/ep_no or season_number/episode_number.
    const useShort = positiveInt(row.ep_no) !== null;
    const season = useShort ? row.s_no : row.season_number || row.s_no;
    const episode = useShort ? row.ep_no : row.episode_number;
    addEpisode(show, season, episode, toDate(row.created_at, clock), Boolean(row.bulk_type));
  } else if (key.startsWith("user-series-")) {
    const show = shows.get(row.s_id, null, row.series_name);
    if (!show) return;
    if (row.is_followed === "true") show.followed = true;
    if (row.is_for_later === "true") show.later = true;
    if (row.is_archived === "true") show.archived = true;
  }
}

function readRecordV1(row, shows, movies, clock, readEpisodes) {
  const type = row.type ?? "";
  const epoch = Number((row.watch_date_range_key ?? "").match(/watch-date-(\d+)/)?.[1] ?? 0);
  const fromKey = epoch > 0 ? toDate(new Date(epoch * 1000).toISOString(), clock) : null;
  const watchedAt = fromKey ?? toDate(row.created_at, clock);

  if (row.entity_type === "movie") {
    if (!["watch", "rewatch", "towatch"].includes(type)) return;
    // alpha_range_key is "<type>-alpha-<english-title-slug>"; it keeps the English name of localized titles.
    const prefix = `${type}-alpha-`;
    const slug = (row.alpha_range_key ?? "").startsWith(prefix) ? row.alpha_range_key.slice(prefix.length) : "";
    const englishTitle = slug.replaceAll("-", " ").trim() || null;
    const movie = movies.get(row.uuid, null, row.movie_name || englishTitle, toYear((row.release_date ?? "").slice(0, 4)));
    if (!movie) return;
    movie.englishTitle ??= englishTitle;
    if (type === "towatch") {
      movie.planned = true;
    } else {
      movie.watched = true;
      if (watchedAt) movie.watchDates.push(watchedAt);
    }
  } else if (readEpisodes && type === "watch") {
    const show = shows.get(row.s_id || row.series_id, null, row.series_name);
    if (show) addEpisode(show, row.season_number, row.episode_number, watchedAt, Boolean(row.bulk_type));
  }
}

function applyAppStatus(show, status, hasEpisodeHistory) {
  if (!show) return;
  show.followed = true;
  if (status === "stopped") show.archived = true;
  // Without an episode file, the status is the only sign that watching had begun.
  if (!hasEpisodeHistory && ["continuing", "up_to_date", "stopped"].includes(status)) show.startedByStatus = true;
}

function applyAppMovie(movie, watched, watchedAt) {
  if (!movie) return;
  if (!watched) {
    movie.planned = true;
    return;
  }
  movie.watched = true;
  if (watchedAt) movie.watchDates.push(watchedAt);
}

function readJsonShow(entry, shows, clock, spend) {
  const id = asObject(entry.id);
  const show = shows.get(asText(id.tvdb), asText(id.imdb), asText(entry.title));
  if (!show) return;
  applyAppStatus(show, asText(entry.status), true);
  for (const season of asArray(entry.seasons)) {
    const episodes = asArray(season.episodes);
    spend(episodes.length);
    for (const episode of episodes) {
      if (episode.is_watched === true) {
        addEpisode(show, asText(season.number), asText(episode.number), toDate(episode.watched_at, clock), false);
      }
    }
  }
}

/** One show per TheTVDB id; rows without an id fall back to the normalized name. */
class ShowIndex {
  #shows = new Map();

  get(tvdb, imdb, name) {
    const tvdbId = positiveInt(tvdb);
    const title = (name ?? "").trim();
    const key = tvdbId ? `tvdb:${tvdbId}` : titleKey(title) ? `name:${titleKey(title)}` : null;
    if (!key) return null;
    let show = this.#shows.get(key);
    if (!show) {
      show = {
        key, tvdbId: tvdbId ? String(tvdbId) : null, imdbId: null, title,
        followed: false, later: false, archived: false, startedByStatus: false, rating: null, seasons: new Map()
      };
      this.#shows.set(key, show);
    }
    if (!show.title) show.title = title;
    show.imdbId ??= imdbId(imdb);
    return show;
  }

  values() {
    return this.#shows.values();
  }
}

/** One movie per TV Time uuid, else IMDb id, else normalized title and year. */
class MovieIndex {
  #movies = new Map();

  get(uuid, imdb, name, year) {
    const title = (name ?? "").trim();
    const key = (uuid ?? "").trim() || imdbId(imdb) || (titleKey(title) ? `${titleKey(title)}|${year ?? ""}` : null);
    if (!key) return null;
    let movie = this.#movies.get(key);
    if (!movie) {
      if (!title) return null;
      movie = { key, tvtimeUuid: (uuid ?? "").trim() || null, imdbId: null, title, englishTitle: null, year, watched: false, planned: false, rating: null, watchDates: [] };
      this.#movies.set(key, movie);
    }
    movie.imdbId ??= imdbId(imdb);
    movie.year ??= year;
    return movie;
  }

  values() {
    return this.#movies.values();
  }
}

function addEpisode(show, seasonValue, episodeValue, watchedAt, batch) {
  const season = seasonValue === "0" ? 0 : positiveInt(seasonValue);
  const episode = positiveInt(episodeValue);
  if (season === null || !episode) return;
  const episodes = show.seasons.get(season) ?? new Map();
  const known = episodes.get(episode);
  // Keep the earliest watch; later rows for the same episode are rewatches.
  if (!known || (watchedAt && (!known.watchedAt || watchedAt < known.watchedAt))) episodes.set(episode, { watchedAt, batch });
  show.seasons.set(season, episodes);
}

function finishShow(show, hasEpisodeHistory) {
  const seasons = [...show.seasons.entries()]
    .sort(([left], [right]) => left - right)
    .map(([number, episodes]) => ({ number, episodes: finishEpisodes(episodes) }));
  const watchedEpisodes = seasons.reduce((sum, season) => sum + season.episodes.length, 0);

  let status = null;
  if (watchedEpisodes > 0 || show.startedByStatus) status = show.archived ? "stopped" : "watching";
  else if (show.archived && hasEpisodeHistory) status = "archived";
  else if (show.followed || show.later) status = show.archived ? "archived" : "planned";
  if (!status && show.rating === null) return null;

  // TV Time disambiguates remakes as "Name (YYYY)".
  const named = show.title.match(/^(.*\S)\s+\((\d{4})\)$/);
  return {
    type: "series",
    title: named?.[1] ?? (show.title || `TheTVDB ${show.tvdbId}`),
    year: named ? toYear(named[2]) : null,
    tvdbId: show.tvdbId,
    imdbId: show.imdbId,
    status,
    rating: show.rating,
    watchedEpisodes,
    estimatedEpisodes: seasons.reduce((sum, season) => sum + season.episodes.filter((episode) => episode.estimated).length, 0),
    seasons
  };
}

function finishEpisodes(episodes) {
  const times = [...episodes.values()].flatMap(({ watchedAt }) => (watchedAt ? [watchedAt.getTime()] : [])).sort((a, b) => a - b);
  const batched = new Set();
  for (let index = 1; index < times.length; index += 1) {
    if (times[index] - times[index - 1] < BATCH_WINDOW_MS) {
      batched.add(times[index]);
      batched.add(times[index - 1]);
    }
  }
  return [...episodes.entries()]
    .sort(([left], [right]) => left - right)
    .map(([number, { watchedAt, batch }]) => ({
      number,
      watchedAt: watchedAt ? watchedAt.toISOString() : null,
      estimated: batch || (watchedAt !== null && batched.has(watchedAt.getTime()))
    }));
}

function finishMovies(movies) {
  const perDay = new Map();
  for (const movie of movies) {
    for (const day of new Set(movie.watchDates.map(utcDay))) perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  return movies
    .filter((movie) => movie.watched || movie.planned || movie.rating !== null)
    .map((movie) => {
      const dates = [...movie.watchDates].sort((left, right) => left - right);
      const first = dates[0] ?? null;
      return {
        type: "movie",
        title: movie.title,
        englishTitle: movie.englishTitle && movie.englishTitle.toLowerCase() !== movie.title.toLowerCase() ? movie.englishTitle : null,
        year: movie.year,
        imdbId: movie.imdbId,
        tvtimeUuid: movie.tvtimeUuid,
        status: movie.watched ? "watched" : movie.planned ? "planned" : null,
        rating: movie.rating,
        firstWatchedAt: first ? first.toISOString() : null,
        dateEstimated: first !== null && perDay.get(utcDay(first)) > MAX_FILMS_PER_DAY,
        watchCount: dates.length
      };
    });
}

function summarize(shows, movies) {
  const count = (list, test) => list.filter(test).length;
  return {
    shows: shows.length,
    showsWatching: count(shows, (show) => show.status === "watching"),
    showsStopped: count(shows, (show) => show.status === "stopped"),
    showsPlanned: count(shows, (show) => show.status === "planned"),
    showsArchived: count(shows, (show) => show.status === "archived"),
    watchedEpisodes: shows.reduce((sum, show) => sum + show.watchedEpisodes, 0),
    estimatedEpisodeDates: shows.reduce((sum, show) => sum + show.estimatedEpisodes, 0),
    movies: movies.length,
    moviesWatched: count(movies, (movie) => movie.status === "watched"),
    moviesPlanned: count(movies, (movie) => movie.status === "planned"),
    estimatedMovieDates: count(movies, (movie) => movie.dateEstimated),
    ratedShows: count(shows, (show) => show.rating !== null),
    ratedMovies: count(movies, (movie) => movie.rating !== null)
  };
}

export const CSV_COLUMNS = ["type", "title", "year", "tvdb_id", "imdb_id", "status", "rating_10", "season", "episode", "watched_at", "date_estimated"];

/**
 * One row per movie, one row per series, and one row per watched episode
 * (type "episode", carrying the series title and ids).
 */
export function toNormalizedCsv(result) {
  const rows = [];
  for (const show of result.shows) {
    const base = { title: show.title, year: show.year, tvdb_id: show.tvdbId, imdb_id: show.imdbId };
    rows.push({ ...base, type: "series", status: show.status, rating_10: show.rating });
    for (const season of show.seasons) {
      for (const episode of season.episodes) {
        rows.push({
          ...base, type: "episode", season: season.number, episode: episode.number,
          watched_at: episode.watchedAt, date_estimated: episode.watchedAt ? String(episode.estimated) : ""
        });
      }
    }
  }
  for (const movie of result.movies) {
    rows.push({
      type: "movie", title: movie.title, year: movie.year, imdb_id: movie.imdbId, status: movie.status,
      rating_10: movie.rating, watched_at: movie.firstWatchedAt, date_estimated: movie.firstWatchedAt ? String(movie.dateEstimated) : ""
    });
  }
  return toCsv(CSV_COLUMNS, rows);
}

export function toNormalizedJson(result) {
  return `${JSON.stringify({ format: "tvtime-export-inspector/1", ...result }, null, 2)}\n`;
}

function parseJsonArray(file) {
  let parsed;
  try {
    parsed = JSON.parse(file.text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new InspectError("invalid_json", `${file.name}: ${error.message}`);
  }
  if (!Array.isArray(parsed)) throw new InspectError("invalid_json", `${file.name}: expected a JSON array`);
  return parsed.map(asObject);
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function asArray(value) {
  return Array.isArray(value) ? value.map(asObject) : [];
}

function asText(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

function positiveInt(value) {
  const text = value === null || value === undefined ? "" : String(value).trim();
  return /^\d{1,9}$/.test(text) && Number(text) > 0 ? Number(text) : null;
}

function imdbId(value) {
  const text = (value ?? "").trim();
  return /^tt\d{5,}$/.test(text) ? text : null;
}

/** TV Time writes an unknown release date as 0001-01-01; years before 1888 are treated as missing. */
function toYear(value) {
  const text = (value ?? "").trim();
  if (!/^\d{4}$/.test(text)) return null;
  const year = Number(text);
  return year >= FIRST_FILM_YEAR ? year : null;
}

/**
 * Accepts "2021-11-12 17:11:33" and "2022-03-18T00:03:26Z" (both UTC) or a bare date.
 * Zero dates, dates before 2000 and dates after `now` count as missing.
 */
function toDate(value, clock) {
  const match = typeof value === "string" ? value.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}))?/) : null;
  if (!match) return null;
  const date = new Date(`${match[1]}T${match[2] ?? "00:00:00"}Z`);
  const time = date.getTime();
  return Number.isNaN(time) || date.getUTCFullYear() < 2000 || time > clock.now ? null : date;
}

function titleKey(title) {
  return title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function utcDay(date) {
  return date.toISOString().slice(0, 10);
}
