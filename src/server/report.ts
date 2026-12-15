/**
 * The one place `@strutvane/dashboards` writes to the terminal (listed in package.json
 * `strutvane.allowConsole`): the boot report of a widget or dashboard that was switched off, in
 * `APP_ENV=local`.
 *
 * Why the console and not only the logger: the default log channel (`stack` → `daily`) writes to
 * `storage/logs/`, which a developer doesn't watch while `npm run dev` starts. A widget that was
 * switched off must be impossible to miss there, so in local development the provider also prints
 * it. Everywhere else only the logger reports it (`dashboards.widget_invalid`). The text never
 * holds a value from the database or a request: only names from the definition, the definition
 * mistake and the file it was defined in.
 *
 * @module
 */

/**
 * Print a boot report to stderr, framed so it stands out from the start-up output.
 *
 * @example
 * printBootReport(['Widget "by_email" of dashboard "content" is switched off.', 'Fix: …'])
 */
export function printBootReport(lines: readonly string[]): void {
  const rule = '='.repeat(78)
  console.error(['', rule, ...lines, rule, ''].join('\n'))
}
