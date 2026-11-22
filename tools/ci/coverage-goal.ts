// Synced from Resnovas/.github templates/tools/ci/coverage-goal.ts. Edit it there,
// not here: the next house sync overwrites local edits.
//
// Warns when a test project's coverage is below the goal. vitest.shared.ts
// fails a run below the enforced minimum (90%); between that and the goal
// (100%) the run passes, and this reporter says how far short it fell, as a
// warning annotation on CI and a plain line locally, so a gap is never silent.

import type { Reporter } from 'vitest/node'

/**
 * The coverage totals Vitest measures, in percent.
 *
 * @since 0.0.1
 * @example
 * const metric: Metric = 'lines'
 */
export type Metric = 'lines' | 'statements' | 'functions' | 'branches'
const METRICS: ReadonlyArray<Metric> = ['lines', 'statements', 'functions', 'branches']

/**
 * How the reporter is set up in vitest.shared.ts.
 *
 * @since 0.0.1
 * @example
 * const options: CoverageGoalOptions = { project: 'schema', goal: 100 }
 */
export interface CoverageGoalOptions {
  /** The test project, named in the warning. */
  readonly project?: string
  /** The coverage to aim for, in percent; 100 when omitted. */
  readonly goal?: number
}

// Workflow command escaping, as in @actions/core.
/**
 * Escape workflow annotation data so coverage messages cannot inject additional commands.
 *
 * @param text - Raw warning message text to embed in a GitHub Actions command.
 * @returns The percent-encoded annotation message with CR and LF escaped.
 */
const escapeData = (text: string) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')

/**
 * Reads the totals from the coverage map Vitest hands its reporters.
 *
 * @since 0.0.1
 * @param coverage - The istanbul coverage map from `onCoverage`.
 * @returns Each metric's percentage, 100 for a metric with nothing to cover, or `undefined` when the value is not a coverage map.
 * @example
 * const totals = coverageTotals(coverageMap)
 */
export const coverageTotals = (coverage: unknown): Record<Metric, number> | undefined => {
  // Reporter input is unknown; recognize the coverage-map entry point before invoking its vendor-owned summary API.
  if (typeof coverage !== 'object' || coverage === null || !('getCoverageSummary' in coverage)) return undefined
  const summarise = coverage.getCoverageSummary
  if (typeof summarise !== 'function') return undefined
  const json = (
    summarise.call(coverage) as {
      /** Serialize Istanbul's aggregate metric percentages. */ toJSON: () => Record<string, { pct: number | string }>
    }
  ).toJSON()
  /**
   * Treat Istanbul's nonnumeric empty-metric sentinel as fully covered.
   *
   * @param metric - Coverage category to read from the serialized summary.
   * @returns Numeric percentage for the metric, or 100 when Istanbul reports a nonnumeric sentinel.
   */
  const pct = (metric: Metric) => {
    const value = json[metric]?.pct
    return typeof value === 'number' ? value : 100
  }
  return { lines: pct('lines'), statements: pct('statements'), functions: pct('functions'), branches: pct('branches') }
}

/**
 * Warn about aspirational coverage gaps without changing Vitest's independently enforced failure threshold.
 *
 * @example
 * const reporter = new CoverageGoalReporter({ project: 'schema', goal: 100 })
 */
export default class CoverageGoalReporter implements Reporter {
  /**
   * Retain optional project labeling and goal; an omitted goal means 100 percent.
   *
   * @param options - Optional project name and target coverage percentage.
   * @example
   * new CoverageGoalReporter({ project: 'contracts', goal: 95 })
   */
  constructor(private readonly options: CoverageGoalOptions = {}) {}

  /**
   * Emit one escaped CI annotation or local warning when measured metrics fall short of the goal.
   *
   * @param coverage - Coverage payload delivered by Vitest after test execution completes.
   * @example
   * reporter.onCoverage(coverageMap)
   */
  onCoverage(coverage: unknown) {
    // Unrecognized payloads and projects already at goal produce no advisory warning.
    const totals = coverageTotals(coverage)
    if (totals === undefined) return
    const goal = this.options.goal ?? 100
    const short = METRICS.filter(
      /**
       * Report only metrics below the advisory goal, not the hard failure threshold.
       *
       * @param metric - Coverage category to check against the target percentage.
       * @returns Whether the measured percentage falls strictly below the configured goal.
       */
      (metric) => totals[metric] < goal,
    ).map(
      /**
       * Include the measured percentage beside each deficient metric.
       *
       * @param metric - Coverage category that fell short of the goal.
       * @returns Human-readable label pairing the category name with its percentage.
       */
      (metric) => `${metric} ${totals[metric]}%`,
    )
    if (short.length === 0) return
    const message = `${this.options.project ?? 'The tests'} cover less than the ${goal}% goal: ${short.join(', ')}. The run still passes above the enforced minimum; add the missing tests when you can.`
    console.log(
      process.env['GITHUB_ACTIONS'] === 'true'
        ? `::warning title=Coverage below the goal::${escapeData(message)}`
        : `warning: ${message}`,
    )
  }
}
