# Older tracker data migration — 2026-10-19

Imported `C:\Users\bigbo\Downloads\data.tar.gz` into the existing `tracker/data/` dataset on October 19, 2026 (America/New_York). The archive contains only `./data/chunks.csv` and `./data/players.csv`. Both headers match the current tracker exactly; no schema conversion was needed.

Archive SHA-256: `fefa70dfc6a1e153d004dcac1be0d189b522ea6f1c6f1687bc7b6775c11ca890`.

## Result

Counts exclude CSV headers. “Added” means raw log observations, including lifecycle/error rows, rather than distinct rendered tiles or player sessions.

| File | Existing rows | Archive rows | Added | Exact source duplicates skipped | Final rows |
| --- | ---: | ---: | ---: | ---: | ---: |
| `chunks.csv` | 1,869,714 | 1,605,672 | 1,604,472 | 1,200 | 3,474,186 |
| `players.csv` | 21,539 | 2,656 | 2,621 | 35 | 24,160 |

The imported observations run from `2026-10-13T02:16:17Z` through `2026-10-20T02:45:04Z` for chunks, and through `2026-10-20T02:44:21Z` for players. In New York, that is October 12 at 10:16:17 p.m. through October 19 at 10:45:04 p.m. The combined dataset retains history beginning `2026-07-23T06:27:45Z`.

## Preservation policy

- Preserve every existing row and its multiplicity, including existing duplicate or inconsistent records.
- Compare all parsed CSV fields when identifying exact source duplicates. Add a source row only if its complete value tuple is absent from the existing dataset and earlier imported rows.
- Retain separate observations of the same tile/render when their observation times or other fields differ. The viewer already deduplicates rendered events by tile URL and render timestamp in `tracker/viewer/js/model.js`.
- Sort both combined files by original observation time. Keep all original field values, timestamps, URLs, error messages, and lifecycle markers. CSV quoting and line endings are rewritten by the standard CSV writer.
- Keep auxiliary logs, tilecache, configuration, calibration, and overrides in place. The archive has no images or auxiliary observations to backfill. No clock correction, solver, inference, or viewer algorithm was changed.

Thirteen player snapshot times occur in both inputs. At `2026-10-18T01:23:35Z`, the existing file already contains two roster entries for a reported count of one; the source entry is already present. The migration adds no roster/count pair at that conflicting timestamp and leaves the original observation intact.

## Verification

The independent verifier reads the original backups, extracted source, and complete merged outputs. It uses length-prefixed field fingerprints rather than the staging database's JSON row keys to verify the expected multiset of records.

All checks passed:

- Every existing field tuple and its original multiplicity survives.
- Every source row is represented; importing this archive again would add zero rows.
- Headers match, every row has the expected field count, and both outputs are ordered by observation time.
- The import introduces no conflicting count/player pair at a shared snapshot timestamp.
- SHA-256 checks before replacement reject a destination changed since preparation. Applied files match their verified outputs.
- SHA-256 checks confirm `block_changes.csv`, `changes.csv`, `collection.csv`, `configuration.json`, `feed_polls.csv`, `image_metadata.csv`, and `world.csv` are unchanged.

Final `chunks.csv` SHA-256: `20999f1c3de3c43a67f2cfd69fca21600342eef333e638af6e2c654e467e160c`.

Final `players.csv` SHA-256: `abb4ec263a33ff9f8944186cdb7b4852afefd4dfd005c6c6450cde8ec1c49986`.

## Local provenance and recovery

The gitignored bundle `tracker/data/migrations/2026-10-19-legacy-import/` retains:

- `data.tar.gz`: a byte-for-byte source archive copy.
- `source/`: the two source CSVs, copied through a strict archive-member allowlist without general path extraction.
- `backup/`: the exact original destination files before migration.
- `merged/`: the verified combined CSVs.
- `migrate.py` and `verify.py`: preparation/application and independent verification scripts.
- `plan.json`, `verification.json`, and `applied.json`: provenance, counts, hashes, check results, and application timestamp.
- `*.sqlite`: the disposable preparation indexes.

No local Python tracker writer or running Docker daemon was found before replacement. Each replacement uses a staged file on the destination filesystem; the application script restores replaced originals if an application-time check fails.

To restore the pre-migration dataset, first stop any tracker writing to this directory, then copy **both** CSVs from the bundle's `backup/` over the corresponding files in `tracker/data/`. This intentionally removes observations added after the backup, so retain a copy of the current CSVs before restoring. Reload any open viewer after importing or restoring: its live tailer uses byte offsets that belonged to the previous file layout.

Raw player data, source files, backups, and preparation artifacts remain gitignored. This note contains no player identities.
