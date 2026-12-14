export function expandHolidayDates(holidays = [], rangeStart, rangeEnd) {
  const dates = new Set();
  const start = new Date(rangeStart);
  const end = new Date(rangeEnd);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return dates;
  const startDay = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  const endExclusive = end.getTime();
  for (const holiday of holidays) {
    if (!holiday || holiday.isActive === false) continue;
    const holidayStart = new Date(holiday.holidayDate);
    const holidayEnd = new Date(holiday.endDate || holiday.holidayDate);
    if (Number.isNaN(holidayStart.getTime()) || Number.isNaN(holidayEnd.getTime()) || holidayEnd < holidayStart) continue;
    const first = Date.UTC(holidayStart.getUTCFullYear(), holidayStart.getUTCMonth(), holidayStart.getUTCDate());
    const lastHolidayDay = Date.UTC(holidayEnd.getUTCFullYear(), holidayEnd.getUTCMonth(), holidayEnd.getUTCDate());
    let cursor = Math.max(first, startDay);
    const last = Math.min(lastHolidayDay, endExclusive - 1);
    while (cursor <= last) { dates.add(cursor); const next = new Date(cursor); next.setUTCDate(next.getUTCDate() + 1); cursor = next.getTime(); }
  }
  return dates;
}
export function holidaysForBranch(holidays = [], branchId) { return holidays.filter((holiday) => holiday.branchId == null || holiday.branchId === branchId); }
