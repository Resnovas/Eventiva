// Synced from Resnovas/.github templates/tools/release/nightly-version.ts. Edit it there,
// not here: the next house sync overwrites local edits.
//
// Names a nightly pre-release and decides whether it takes the major tag, for
// tools/release/nightly.ts. A nightly counts on from the newest stable release
// of the major (the next patch), or from <major>.0.0 before the first one, so
// it sorts before the release it previews. Until that first stable release the
// v<major> tag that workflows pin follows the nightlies; afterwards it moves
// only with stable releases.

const STABLE = /^v(\d+)\.(\d+)\.(\d+)$/

/**
 * The stable `v<major>.<minor>.<patch>` tags of one major, newest first.
 *
 * @param tags - Every Git tag name in the repository.
 * @param major - The major version line to filter and sort.
 * @returns Matching `[major, minor, patch]` numeric tuples ordered from newest to oldest.
 */
const stableTags = (tags: ReadonlyArray<string>, major: number): ReadonlyArray<[number, number, number]> =>
  tags
    .map(
      /**
       * Parse only full stable tags, leaving nightly and major aliases unmatched.
       *
       * @param tag - One raw Git tag name to test against the stable tag pattern.
       * @returns The regex match array for a stable `vX.Y.Z` tag, or null otherwise.
       */
      (tag) => STABLE.exec(tag),
    )
    .filter(
      /**
       * Keep stable releases from the requested major line only.
       *
       * @param match - A regex match result from testing a tag name.
       * @returns Whether the tag matched a stable release under the requested major version.
       */
      (match) => match !== null && Number(match[1]) === major,
    )
    .map(
      /**
       * Convert already filtered version components to numeric sort keys.
       *
       * @param match - A verified stable-tag regex match containing three captured components.
       * @returns The parsed `[major, minor, patch]` numeric tuple.
       */
      (match) => [Number(match![1]), Number(match![2]), Number(match![3])] as [number, number, number],
    )
    .sort(
      /**
       * Order semantic components numerically with the newest stable release first.
       *
       * @param a - The first `[major, minor, patch]` tuple to compare.
       * @param b - The second `[major, minor, patch]` tuple to compare.
       * @returns A negative number when `a` is newer than `b`, positive when `b` is newer, or zero when equal.
       */
      (a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2],
    )

/**
 * The version of a nightly pre-release cut on a date.
 *
 * @since 0.0.1
 * @param tags - Every tag in the repository.
 * @param major - The major version the nightlies preview.
 * @param date - When the nightly is cut; its UTC day names it.
 * @returns `<version>-nightly.<yyyymmdd>`, with `.<n>` added when that day already has a nightly.
 * @example
 * nightlyVersion(['v2.0.0'], 2, new Date('2026-04-01T00:00:00Z'))
 */
export const nightlyVersion = (tags: ReadonlyArray<string>, major: number, date: Date): string => {
  // Preview the next stable patch, or the major's first release, and use existing tags to disambiguate the UTC day.
  const newest = stableTags(tags, major)[0]
  const next = newest === undefined ? `${major}.0.0` : `${newest[0]}.${newest[1]}.${newest[2] + 1}`
  const day = date.toISOString().slice(0, 10).replaceAll('-', '')
  const base = `${next}-nightly.${day}`
  const taken = new Set(tags)
  if (!taken.has(`v${base}`)) return base
  let n = 1
  while (taken.has(`v${base}.${n}`)) n += 1
  return `${base}.${n}`
}

/**
 * Whether a nightly moves the `v<major>` tag.
 *
 * @since 0.0.1
 * @param tags - Every tag in the repository.
 * @param major - The major version the nightlies preview.
 * @returns True until a stable release of that major exists.
 * @example
 * nightlyTakesMajor(['v2.0.0-nightly.20260401'], 2)
 */
export const nightlyTakesMajor = (tags: ReadonlyArray<string>, major: number): boolean =>
  stableTags(tags, major).length === 0
