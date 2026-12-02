# Changelog

## 2026-12-01

- HOUSERULES-8: daily main navigation is an Actions artifact only. The snapshot pull request and the tracked `graphify-snapshot/` files are retired; the commit guard rejects every graph addition and allows their removal.

## 2026-11-27

- RES-74: ignored checkout-local lifecycle and atomic source fingerprints replace local graph commits and PR freshness checks. The commit guard reserves separate tracked snapshots for daily main automation through signed PRs. Preserve semantic caches and foreign hooks.

## 2026-09-26

- House documents are now Markdown, so they reach the graph; `references/adopt.md` drops the AsciiDoc caveat and lists Eventiva's old `.adoc` files to delete.

Rolling window - the last 30 entries, newest first.

## 2026-09-26

- Unpinned: the wrapper tracks the latest Graphify release with a daily upgrade check. Added companion `graphify-vendor`.

- Created: Graphify un-retired as the house code-knowledge standard. Wrapper, ignore rules, workflow and contributor skill live in Resnovas/.github; Cognee keeps general memory.
