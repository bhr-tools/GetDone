// Date picker content: a free-text field ("fri 9am", "15/11") with the date it
// reads, the kit's month calendar, an optional time and "No date". Shown in a
// popover with the `date-popover` class (a sheet on phones), like the kit's
// dateField.

import { h } from '../dom.js';
import { formatDue, joinDue, splitDue, todayISO } from '../dates.js';
import { parseQuickAdd } from '../quickadd.js';
import { monthCalendar, timeField, clockText, parseTime, parseDay } from '/kit/js/datefield.js';

/** Options of openPopover for a date picker. */
export const DATE_POPOVER = { title: 'Due date', className: 'date-popover' };

/**
 * value: current due string or null. onPick(due | null) receives the new due
 * date. Picking a day keeps the time of the time field; a time alone is
 * applied with Enter or "Set" (on today when there is no date yet).
 */
export function datePicker(value, onPick) {
  const today = todayISO();
  const { date: current, time: initial } = splitDue(value);
  let time = initial;
  const pickDay = (iso) => onPick(joinDue(iso, time));
  // The kit's reader takes "mon"; Quick Add leaves it alone (French "my").
  const readText = (text) => {
    const parsed = parseQuickAdd(text, { today });
    if (parsed.dueDate) return { due: parsed.dueDate, label: parsed.tokens.find((t) => t.type === 'date')?.label };
    const day = parseDay(text, today);
    return day ? { due: joinDue(day, time), label: formatDue(day, today).text } : null;
  };
  const apply = () => onPick(joinDue(current || today, time));

  const input = h('input', {
    type: 'text', class: 'input', placeholder: 'Type a date, e.g. "fri 9am"', autocomplete: 'off',
    attrs: { 'aria-label': 'Due date' },
  });
  const hint = h('div', { class: 'datepicker-hint' });
  input.addEventListener('input', () => {
    const parsed = readText(input.value);
    hint.textContent = input.value.trim() ? (parsed ? parsed.label : 'Not recognized') : '';
  });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const text = input.value.trim();
    if (/^(no date|none|clear|aucune)$/i.test(text)) return onPick(null);
    const parsed = readText(text);
    if (parsed) onPick(parsed.due);
  });

  // "Set" shows once the time differs from the task's.
  const set = h('button', { type: 'button', class: 'button primary', hidden: true, onclick: apply }, 'Set');
  const clock = timeField({
    value: initial ? parseTime(initial) : null,
    optional: true,
    label: 'Time',
    onChange: (m) => { time = m === null ? '' : clockText(m); refresh(); },
    onInput: () => refresh(),
  });
  const refresh = () => {
    const text = clock.input.value.trim();
    set.hidden = text === initial || (!text && !initial);
  };
  clock.input.addEventListener('keydown', (e) => {
    // The kit field has read the time on this Enter already.
    if (e.key === 'Enter' && time !== initial) apply();
  });

  const root = h('div', { class: 'datepicker' },
    input,
    hint,
    monthCalendar(current, pickDay, false),
    // As the kit's dateField: clearing on the left.
    h('div', { class: 'cal-foot' },
      h('button', { type: 'button', class: 'button', onclick: () => onPick(null) }, 'No date'),
      h('span', { class: 'datepicker-time' }, set, clock.el)));
  requestAnimationFrame(() => {
    // Don't steal focus from a field of the picker already in use.
    if (window.matchMedia('(pointer: fine)').matches && !root.contains(document.activeElement)) input.focus();
  });
  return root;
}
