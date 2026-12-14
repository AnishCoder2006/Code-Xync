# Provenance

## Author

CodeXync has one human author, **Anish S H** (GitHub: AnishCoder2006). Every commit on `main` is
by that author.

## How it was built

CodeXync was built with AI coding assistance from **Claude** (Anthropic).

- **The human author** chose what to build and in what order, set the requirements and design
  direction, reviewed the changes, ran the system, its tests and its benchmarks, decided what to
  keep, and committed the work.
- **Claude** wrote a large share of the code, tests and documentation, under that direction and
  review.

The commit history does not record this assistance: no commit carries an AI co-author line. This
file is the record of it.

## Third-party material

Code, text and assets written by others are listed, with their sources and licenses, in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## How to check the work

- `npm test` builds every service and runs every unit test from a fresh clone (see
  [TESTING.md](TESTING.md)).
- [benchmarks/results/REPORT.md](benchmarks/results/REPORT.md) records each measurement with its
  conditions, and [docs/PROGRESS.md](docs/PROGRESS.md) is a dated log of changes and how each was
  verified.
- [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/decisions/](docs/decisions/) record the design and
  why it was chosen.
