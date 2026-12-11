import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addCalendarDays,
  addCalendarMonths,
  dublinDateKey,
  dublinDateTimeToInstant,
  dublinDayBounds,
  dublinTimeValue,
  formatDublinDateKey,
  isDateKey,
} from '../src/calendar-time.ts';
import { dublinLocalReminderInstant } from '../src/inbox-client.ts';
import { filterCalendarContextByDateRange, sortTodayCalendarContext } from '../src/integration-model.ts';

type Item = { title: string; startsAt: string | null; startsOn: string | null; allDay?: boolean };

function dateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function monthKeys(year: number, month: number): string[] {
  const keys: string[] = [];
  for (let day = 1; day <= 31; day += 1) {
    const key = dateKey(year, month, day);
    if (isDateKey(key)) keys.push(key);
  }
  return keys;
}

function lengthHours(dateKeyValue: string): number | null {
  const bounds = dublinDayBounds(dateKeyValue);
  if (!bounds) return null;
  return (Date.parse(bounds.end) - Date.parse(bounds.start)) / 3_600_000;
}

function titles(items: readonly Item[]): string[] {
  return items.map(item => item.title);
}

test('Europe/Dublin spring-forward days last 23h and the 01:30 gap is not an instant', () => {
  for (let year = 1996; year <= 2035; year += 1) {
    const short = monthKeys(year, 3).filter(key => lengthHours(key) === 23);
    assert.equal(short.length, 1, `${year} March`);
    const day = short[0];
    assert.ok(day);
    assert.equal(dublinDateTimeToInstant(day, '01:30'), null);
    assert.equal(dublinLocalReminderInstant(`${day}T01:30`), null);
    const early = dublinDateTimeToInstant(day, '00:30');
    const late = dublinDateTimeToInstant(day, '02:30');
    assert.ok(early && late);
    assert.equal(Date.parse(late) - Date.parse(early), 60 * 60 * 1000);
    assert.equal(dublinDateKey(new Date(early)), day);
    assert.equal(dublinTimeValue(early), '00:30');
    assert.equal(dublinDateKey(new Date(late)), day);
    assert.equal(dublinTimeValue(late), '02:30');
    const previous = addCalendarDays(day, -1);
    const next = addCalendarDays(day, 1);
    assert.equal(lengthHours(previous), 24);
    assert.equal(lengthHours(next), 24);
  }
  assert.equal(dublinDateTimeToInstant('2026-03-29', '01:30'), null);
  assert.equal(dublinDayBounds('2026-03-29')?.start, '2026-03-29T00:00:00.000Z');
});

test('Europe/Dublin fall-back days last 25h and the repeated 01:30 is not an instant', () => {
  for (let year = 1996; year <= 2035; year += 1) {
    const long = monthKeys(year, 10).filter(key => lengthHours(key) === 25);
    assert.equal(long.length, 1, `${year} October`);
    const day = long[0];
    assert.ok(day);
    assert.equal(dublinDateTimeToInstant(day, '01:30'), null);
    assert.equal(dublinLocalReminderInstant(`${day}T01:30`), null);
    const early = dublinDateTimeToInstant(day, '00:30');
    const late = dublinDateTimeToInstant(day, '02:30');
    assert.ok(early && late);
    assert.equal(Date.parse(late) - Date.parse(early), 3 * 60 * 60 * 1000);
    assert.equal(dublinTimeValue(early), '00:30');
    assert.equal(dublinTimeValue(late), '02:30');
    assert.equal(dublinDateKey(new Date(early)), day);
    assert.equal(dublinDateKey(new Date(late)), day);
    assert.equal(lengthHours(addCalendarDays(day, -1)), 24);
    assert.equal(lengthHours(addCalendarDays(day, 1)), 24);
    const firstRepeat = new Date(Date.parse(early) + 60 * 60 * 1000);
    const secondRepeat = new Date(Date.parse(early) + 2 * 60 * 60 * 1000);
    assert.equal(dublinTimeValue(firstRepeat), '01:30');
    assert.equal(dublinTimeValue(secondRepeat), '01:30');
    assert.notEqual(firstRepeat.toISOString(), secondRepeat.toISOString());
  }
  assert.equal(dublinDateTimeToInstant('2026-10-25', '01:30'), null);
});

test('leap days and year boundaries stay on the civil date', () => {
  assert.equal(isDateKey('2000-02-29'), true);
  assert.equal(isDateKey('2024-02-29'), true);
  assert.equal(isDateKey('1900-02-29'), false);
  assert.equal(isDateKey('2100-02-29'), false);
  assert.equal(isDateKey('2026-02-29'), false);
  assert.equal(addCalendarDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addCalendarDays('2024-02-29', 1), '2024-03-01');
  assert.equal(addCalendarDays('2023-02-28', 1), '2023-03-01');
  assert.equal(addCalendarMonths('2024-01-31', 1), '2024-02-29');
  assert.equal(addCalendarMonths('2100-01-31', 1), '2100-02-28');
  assert.equal(addCalendarDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addCalendarDays('2027-01-01', -1), '2026-12-31');
  assert.equal(addCalendarDays('0001-01-01', 0), '0001-01-01');
  assert.throws(() => addCalendarDays('0001-01-01', -1), RangeError);
  assert.throws(() => addCalendarDays('9999-12-31', 1), RangeError);
  assert.equal(lengthHours('2024-02-29'), 24);
  assert.equal(dublinDayBounds('1900-02-29'), null);
  assert.equal(dublinDayBounds('2026-02-29'), null);
  assert.equal(dublinDateKey(new Date('2026-12-31T23:30:00.000Z')), '2026-12-31');
  assert.equal(dublinTimeValue('2026-12-31T23:30:00.000Z'), '23:30');
  assert.equal(dublinDateKey(new Date('2027-01-01T00:30:00.000Z')), '2027-01-01');
  assert.equal(dublinDateKey(new Date('2026-06-30T23:30:00.000Z')), '2026-07-01');
  assert.equal(dublinTimeValue('2026-06-30T23:30:00.000Z'), '00:30');
  assert.equal(dublinDateKey(new Date('1969-12-31T23:30:00.000Z')), '1970-01-01');
  assert.equal(dublinTimeValue('1969-12-31T23:30:00.000Z'), '00:30');
  assert.equal(dublinLocalReminderInstant('2026-12-31T23:30'), '2026-12-31T23:30:00.000Z');
  assert.equal(dublinLocalReminderInstant('2026-07-01T00:30'), '2026-06-30T23:30:00.000Z');
  assert.equal(dublinLocalReminderInstant('2026-03-29T01:30'), null);
  assert.throws(() => dublinDateKey(new Date(Number.NaN)), RangeError);
  assert.throws(() => formatDublinDateKey('1900-02-29'), RangeError);
  assert.equal(isDateKey('2024-02-29'), true);
});

test('formatDublinDateKey keeps separate cache entries for different option objects', () => {
  const day = '2026-06-15';
  const winter = '2026-01-15';
  const longOptions = { weekday: 'long' as const, day: 'numeric' as const, month: 'short' as const };
  const reordered = { month: 'short' as const, day: 'numeric' as const, weekday: 'long' as const };
  const withZone = { ...longOptions, timeZone: 'Pacific/Kiritimati' };
  const shortOptions = { weekday: 'short' as const, day: 'numeric' as const, month: 'short' as const };
  const longForm = formatDublinDateKey(day, longOptions);
  assert.equal(longForm, formatDublinDateKey(day));
  assert.equal(formatDublinDateKey(day, reordered), longForm);
  assert.equal(formatDublinDateKey(day, withZone), longForm);
  assert.equal(formatDublinDateKey(day, longOptions), longForm);
  const shortForm = formatDublinDateKey(day, shortOptions);
  assert.notEqual(shortForm, longForm);
  assert.equal(formatDublinDateKey(day, longOptions), longForm);
  assert.equal(formatDublinDateKey('2024-02-29', longOptions).includes('29'), true);
  assert.notEqual(formatDublinDateKey('2024-02-29', longOptions), formatDublinDateKey('2025-02-28', longOptions));

  const mutable: Intl.DateTimeFormatOptions = { weekday: 'long', day: 'numeric', month: 'short' };
  const before = formatDublinDateKey(day, mutable);
  mutable.weekday = 'short';
  const after = formatDublinDateKey(day, mutable);
  assert.equal(before, longForm);
  assert.equal(after, shortForm);
  assert.equal(formatDublinDateKey(day, { weekday: 'long', day: 'numeric', month: 'short' }), longForm);

  const clock = { day: 'numeric' as const, month: 'short' as const, hour: '2-digit' as const, minute: '2-digit' as const, hourCycle: 'h23' as const };
  const summerClock = formatDublinDateKey(day, clock);
  const winterClock = formatDublinDateKey(winter, clock);
  assert.match(summerClock, /13:00/);
  assert.match(winterClock, /12:00/);
  assert.match(formatDublinDateKey('2026-03-29', clock), /13:00/);
  assert.match(formatDublinDateKey('2026-10-25', clock), /12:00/);
  assert.equal(formatDublinDateKey(day, { day: 'numeric', month: 'short' }).includes('13'), false);
  assert.throws(() => formatDublinDateKey('2026-02-30', clock), RangeError);
  assert.match(formatDublinDateKey(day, clock), /13:00/);
});

test('calendar filters use the Dublin date when UTC midnight falls on the other day', () => {
  const summerNow = new Date('2026-07-15T23:30:00.000Z');
  assert.equal(dublinDateKey(summerNow), '2026-07-16');
  const summer: Item[] = [
    { title: 'utc-still-15', startsAt: '2026-07-15T22:00:00.000Z', startsOn: null },
    { title: 'dublin-16-early', startsAt: '2026-07-15T23:45:00.000Z', startsOn: null },
    { title: 'all-day-16', startsAt: '2026-07-15T22:00:00.000Z', startsOn: '2026-07-16', allDay: true },
    { title: 'dublin-16-late', startsAt: '2026-07-16T21:00:00.000Z', startsOn: null },
    { title: 'all-day-14', startsAt: null, startsOn: '2026-07-14' },
  ];
  assert.deepEqual(titles(filterCalendarContextByDateRange(summer, '2026-07-16', '2026-07-16')), [
    'all-day-16', 'dublin-16-early', 'dublin-16-late',
  ]);
  assert.deepEqual(titles(sortTodayCalendarContext(summer, summerNow)), [
    'all-day-16', 'dublin-16-early', 'dublin-16-late', 'utc-still-15', 'all-day-14',
  ]);

  const winterNow = new Date('2026-01-15T23:30:00.000Z');
  assert.equal(dublinDateKey(winterNow), '2026-01-15');
  const winter: Item[] = [
    { title: 'still-today', startsAt: '2026-01-15T23:45:00.000Z', startsOn: null },
    { title: 'next-dublin-day', startsAt: '2026-01-16T00:30:00.000Z', startsOn: null },
    { title: 'yesterday', startsAt: '2026-01-14T23:30:00.000Z', startsOn: null },
  ];
  assert.deepEqual(titles(filterCalendarContextByDateRange(winter, '2026-01-15', '2026-01-15')), ['still-today']);
  assert.deepEqual(titles(sortTodayCalendarContext(winter, winterNow)), ['still-today', 'next-dublin-day', 'yesterday']);

  const newYear = new Date('1969-12-31T23:30:00.000Z');
  const boundary: Item[] = [
    { title: 'utc-nye', startsAt: '1969-12-31T22:00:00.000Z', startsOn: null },
    { title: 'dublin-new-year', startsAt: '1969-12-31T23:30:00.000Z', startsOn: null },
  ];
  assert.deepEqual(titles(filterCalendarContextByDateRange(boundary, '1969-12-31', '1969-12-31')), ['utc-nye']);
  assert.deepEqual(titles(filterCalendarContextByDateRange(boundary, '1970-01-01', '1970-01-01')), ['dublin-new-year']);
  assert.deepEqual(titles(sortTodayCalendarContext(boundary, newYear)), ['dublin-new-year', 'utc-nye']);

  const spring: Item[] = [
    { title: 'before-gap', startsAt: '2026-03-29T00:30:00.000Z', startsOn: null },
    { title: 'previous-evening', startsAt: '2026-03-28T23:30:00.000Z', startsOn: null },
    { title: 'next-dublin-morning', startsAt: '2026-03-29T23:30:00.000Z', startsOn: null },
  ];
  assert.deepEqual(titles(filterCalendarContextByDateRange(spring, '2026-03-29', '2026-03-29')), ['before-gap']);
  assert.deepEqual(titles(filterCalendarContextByDateRange(spring, '2026-03-30', '2026-03-30')), ['next-dublin-morning']);

  const autumn: Item[] = [
    { title: 'into-fallback', startsAt: '2026-10-24T23:30:00.000Z', startsOn: null },
    { title: 'after-repeat', startsAt: '2026-10-25T01:30:00.000Z', startsOn: null },
    { title: 'day-before', startsAt: null, startsOn: '2026-10-24' },
  ];
  assert.deepEqual(titles(filterCalendarContextByDateRange(autumn, '2026-10-24', '2026-10-24')), ['day-before']);
  assert.deepEqual(titles(filterCalendarContextByDateRange(autumn, '2026-10-25', '2026-10-25')), ['into-fallback', 'after-repeat']);
  assert.deepEqual(filterCalendarContextByDateRange(summer, '2026-07-20', '2026-07-01'), []);
  assert.deepEqual(filterCalendarContextByDateRange(summer, '2026-02-30', '2026-07-16'), []);
});
