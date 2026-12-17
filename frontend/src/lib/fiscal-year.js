export function getFiscalYearLabel(year, month, startMonth = 7, currency = 'NPR') {
  const numericYear = Number(year);
  const numericMonth = Number(month);
  const numericStartMonth = Number(startMonth || 7);
  if (!Number.isInteger(numericYear) || numericYear < 1900 || numericYear > 2200 || !Number.isInteger(numericMonth) || numericMonth < 1 || numericMonth > 12 || !Number.isInteger(numericStartMonth) || numericStartMonth < 1 || numericStartMonth > 12) return '';
  const startYear = numericMonth >= numericStartMonth ? numericYear : numericYear - 1;
  if (String(currency || 'NPR').toUpperCase() === 'NPR') return `${startYear + 57}/${String(startYear + 58).slice(-2)}`;
  return `${startYear}/${String(startYear + 1).slice(-2)}`;
}
