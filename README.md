# tvtime-export-inspector

See what is inside a saved TV Time export, and convert it to one clean CSV or JSON file.

TV Time shut down on 15 July 2026. If you saved your data before then, you have one of two archives:

- the **GDPR data-request ZIP** (roughly 50 CSV files, sent by email with a separate password), or
- the **app export**: `tvtime-series-episodes.csv`, `tvtime-series.csv`, `tvtime-movies.csv`, or the same series and movies as JSON.

This tool reads either one, prints a summary (shows, watched episodes, movies, ratings, rows with estimated dates) and can write a normalized file that is easier to import elsewhere or keep as a backup.

- Node.js 20 or newer. No dependencies.
- Runs locally. Nothing is uploaded.
- MIT licensed.

## Usage

```sh
git clone https://github.com/deus42/tvtime-export-inspector.git
cd tvtime-export-inspector
node bin/tvtime-inspect.mjs <path-to-zip-or-dir-or-file> [--json out.json] [--csv out.csv]
```

The path can be:

| Input | Example |
| --- | --- |
| A ZIP archive | `node bin/tvtime-inspect.mjs ~/Downloads/tvtime-gdpr.zip` |
| An unpacked folder (searched recursively) | `node bin/tvtime-inspect.mjs ~/Downloads/tvtime-gdpr/` |
| One CSV or JSON file | `node bin/tvtime-inspect.mjs tvtime-movies.csv` |

The GDPR ZIP is password-protected. The built-in ZIP reader does not decrypt, so unpack it first with the password from TV Time's second email (Finder/Explorer, 7-Zip, or `unzip -P '<password>' tvtime-gdpr.zip -d tvtime-gdpr`), then pass the folder.

Example output for the files in [`examples/`](examples):

```text
Files read:
  tracking-prod-records-v2.csv  gdpr-records-v2     11 rows
  tvtime-movies.csv             app-movies          7 rows

Shows:
  total 4 (watching 1, stopped 1, planned 1, archived 1)
  watched episodes 6, of which estimated dates 3
  rated 0
Movies:
  total 7 (watched 6, planned 1)
  estimated first-watch dates 5
  rated 0
```

As a library:

```js
import { writeFile } from "node:fs/promises";
import { inspectPath, toNormalizedCsv } from "./src/parser.mjs";

const result = await inspectPath("./tvtime-gdpr");
console.log(result.summary);
await writeFile("tvtime.csv", toNormalizedCsv(result));
```

## Files it reads

Files are matched by name. Suffixes added by browsers or unpackers, such as `-2026-07-05` or ` (1)`, are allowed. A single file with a different name is recognized by its CSV header. Every other file in the archive is skipped, and so is `__MACOSX/`.

### GDPR data-request ZIP

| File | What it holds | Columns used |
| --- | --- | --- |
| `tracking-prod-records-v2.csv` | One row per event, told apart by `key`: `watch-episode-*`, `rewatch-episode-*`, `user-series-*` | `key`, `s_id` (TheTVDB id), `series_name`, `s_no`/`ep_no` or `season_number`/`episode_number`, `created_at`, `bulk_type`, `is_followed`, `is_for_later`, `is_archived` |
| `tracking-prod-records.csv` | Older event log. Film rows (`watch`, `rewatch`, `towatch`) are always read. Episode rows are read only when there is no v2 file, because v2 repeats them | `type`, `entity_type`, `uuid`, `movie_name`, `release_date`, `watch_date_range_key` (`watch-date-<unix seconds>`), `alpha_range_key` (`<type>-alpha-<english-title-slug>`), `created_at`, `s_id`/`series_id`, `series_name`, `season_number`, `episode_number`, `bulk_type` |
| `followed_tv_show.csv` | Follows older than the v2 log | `tv_show_id`, `tv_show_name`, `archived` |
| `tv_show_rate.csv` | Series ratings, 0.5 to 5 stars | `tv_show_id`, `tv_show_name`, `rating` |
| `ratings-live-votes.csv` | Film votes. The last segment of `vote_key` names the wording picked; rows with an `episode_id` are episode votes and are skipped | `uuid`, `movie_name`, `vote_key`, `episode_id` |

Film vote keys map to a 1–10 scale: `1` → 2, `27` → 4, `28` → 6, `29` → 8, `3` → 10.

### App export

| File | Columns used |
| --- | --- |
| `tvtime-series-episodes*.csv` | `series_tvdb_id`, `series_imdb_id`, `title`, `season`, `episode`, `is_watched`, `watched_at` |
| `tvtime-series*.csv` | `tvdb_id`, `imdb_id`, `title`, `status` (`continuing`, `up_to_date`, `stopped`, …) |
| `tvtime-movies*.csv` | `uuid`, `imdb_id`, `title`, `year`, `is_watched`, `watched_at` |
| `tvtime-series*.json` | `[{ id: { tvdb, imdb }, title, status, seasons: [{ number, episodes: [{ number, is_watched, watched_at }] }] }]` |
| `tvtime-movies*.json` | `[{ uuid, id: { imdb }, title, year, is_watched, watched_at }]` |

The JSON files repeat the CSV files, so they are read only when the matching CSV is missing.

## How the data is normalized

- **Shows** are keyed by TheTVDB id, or by normalized name when an old row has no id. A trailing `(YYYY)` in a TV Time show name becomes the `year`.
- **Movies** are keyed by TV Time `uuid`, then IMDb id, then title and year. An unknown release date (`0001-01-01`) becomes `null`.
- **Episodes** keep their first watch. Later rows for the same episode are treated as rewatches and are not counted again.
- **Timestamps** in `2021-11-12 17:11:33` and `2022-03-18T00:03:26Z` form are read as UTC. Zero dates, dates before 2000 and dates in the future are dropped.
- **Show status**: `watching` (episodes watched), `stopped` (episodes watched, then archived), `planned` (followed or saved for later, nothing watched), `archived` (archived before any episode).

### Estimated dates

TV Time recorded when something was *marked*, which is not always when it was *watched*. Rows are flagged `date_estimated: true` when:

- an episode row has `bulk_type` set (marked with a whole season or show),
- two episodes of the same season were marked less than 5 minutes apart, or
- more than 4 films share the same first-watch day (UTC), which usually means history was back-filled.

The dates are kept either way. The flag tells an importer which dates to trust less.

## Output

`--csv` writes one row per series, one per watched episode, and one per movie:

```text
type,title,year,tvdb_id,imdb_id,status,rating_10,season,episode,watched_at,date_estimated
series,Harbor Lights,,100001,,watching,,,,,
episode,Harbor Lights,,100001,,,,1,4,2024-01-20T18:01:30.000Z,true
movie,Paper Moonrise,2011,,,watched,,,,2022-04-02T21:30:00.000Z,false
```

`--json` writes `{ format, sources, summary, shows, movies }`, with each show carrying its seasons and episodes.

## Safety limits

The ZIP reader only uses `node:zlib`. It reads stored and deflate entries and refuses:

- entry names with `..` segments, absolute paths, drive letters or NUL bytes,
- more than 500 entries, entries over 10 MiB, or more than 24 MiB of selected data,
- entries whose inflated size or CRC-32 does not match the header (this also stops deflate bombs),
- encrypted entries, ZIP64 archives and other compression methods.

Inputs are also capped at 60 TV Time files and 100,000 rows in total.

## Not read

Lists, favorites, comments, episode votes and the other files in the GDPR archive. Repeat watches of episodes are collapsed into the first watch.

## Where to import your TV Time archive in 2026

The services below say they accept a TV Time archive. Check each one's current documentation before relying on it; importers change.

| Service | TV Time import | Platforms | Also tracks | Source |
| --- | --- | --- | --- | --- |
| [Trakt](https://trakt.tv/) | GDPR ZIP upload on the website (Settings → Data), announced November 2024 | Web, Android, iOS | Movies, TV | [AlternativeTo news](https://alternativeto.net/news/2024/11/trakt-presents-new-tv-time-data-importer) |
| [Simkl](https://simkl.com/) | GDPR ZIP upload with the archive password; the guide covers series watch history | Web, Android, iOS | Movies, TV, anime | [Simkl docs](https://docs.simkl.org/how-to-use-simkl/advanced-usage/import-export-data/importing-to-simkl/supported-platforms/tv-time) |
| [Serializd](https://www.serializd.com/) | Imports from TV Time and Trakt | Web, Android, iOS | TV | [Serializd FAQ](https://www.serializd.com/) |
| [AllCheck](https://allcheck.app/alternatives/tv-time) | GDPR ZIP, unpacked CSVs, or the app's CSV/JSON. Series bring watched episodes, films bring dates and plans; ratings come only from the GDPR ZIP | Web only (no mobile app yet) | Movies, TV, games, books | [AllCheck TV Time page](https://allcheck.app/alternatives/tv-time) |

Disclosure: the author of this tool also builds AllCheck. The parser here is a separate, standalone implementation of the same file formats.

## Development

```sh
node --test
```

The fixtures in `examples/` and in the tests are synthetic: invented titles, ids and dates.

## License

[MIT](LICENSE) © 2026 Oleksii Gapchenko
