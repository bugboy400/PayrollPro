/**
 * Convert a Gregorian fiscal-year start year to the application's display label.
 * Nepal's Bikram Sambat fiscal year starts 57 years ahead of the Gregorian
 * start year for the July-to-June tax year (e.g. 2026 -> 2083/84).
 */
export function getFiscalYearLabel(startYear, currency = 'NPR') {
  const year = Number(startYear);
  if (!Number.isInteger(year) || year < 1900 || year > 2200) {
    throw new RangeError('Fiscal-year start year must be a valid Gregorian year.');
  }
  if (String(currency || 'NPR').toUpperCase() === 'NPR') {
    return `${year + 57}/${String(year + 58).slice(-2)}`;
  }
  return `${year}/${String(year + 1).slice(-2)}`;
}
