const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIsoDate(value) {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Corrige a inversão dia/mês somente quando a data importada antecede o
 * recebimento e a inversão produz uma data válida, posterior ao recebimento.
 */
export function resolveReceivingEntryDate(entryDate, receivedDate) {
  if (!isValidIsoDate(entryDate) || !isValidIsoDate(receivedDate)) {
    return { date: null, corrected: false, invalid: true };
  }
  if (entryDate >= receivedDate) return { date: entryDate, corrected: false, invalid: false };

  const match = DATE_PATTERN.exec(entryDate);
  const [, year, monthText, dayText] = match;
  const month = Number(monthText);
  const day = Number(dayText);
  if (month <= 12 && day <= 12) {
    const swapped = `${year}-${String(day).padStart(2, "0")}-${String(month).padStart(2, "0")}`;
    if (isValidIsoDate(swapped) && swapped >= receivedDate) {
      return { date: swapped, corrected: true, invalid: false };
    }
  }
  return { date: null, corrected: false, invalid: true };
}
