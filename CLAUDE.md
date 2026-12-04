# Get Done

Personal task manager (Go + SQLite + vanilla JS on the kit, `github.com/bhr-tools/kit`); the reference app of the family.

Read `~/Dev/bhr-tools/Kit/CONVENTIONS.md` before changing the interface; a fix here is checked in the other apps.

- Go tests: `nix shell nixpkgs#go -c go test ./...`
- JS tests: `nix shell nixpkgs#nodejs -c node --import ./vendor/github.com/bhr-tools/kit/web/node/register.mjs --test "tests/js/*.test.mjs"`
- e2e (Playwright, Chromium): `sh tests/e2e/run.sh` (screenshots in `tests/e2e/out`)
- Screenshots of every view, desktop/phone × light/dark:
  `APP=GetDone SCRIPT=shots-getdone.py ~/Dev/bhr-tools/Kit/tools/run.sh <rev|WORK> <port> <outdir>`
- SQL migrations (`internal/db/store.go`): never edit a published one, add one.
