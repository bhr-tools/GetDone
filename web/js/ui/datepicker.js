// Date picker content: a free-text field ("fri 9am", "15/11") with the date it
// reads, the kit's month calendar, an optional time and "No date". Shown in a
// popover with the `date-popover` class (a sheet on phones), like the kit's
// dateField.

import { h } from '../dom.js';
import { joinDue, splitDue, todayISO } from '../dates.js';
import { parseQuickAdd } from '../quickadd.js';
import { monthCalendar, timeField, clockText, parseTime } from '/kit/js/datefield.js';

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
  const apply = () => onPick(joinDue(current || today, time));

  const input = h('input', {
    type: 'text', class: 'input', placeholder: 'Type a date, e.g. "fri 9am"', autocomplete: 'off',
    attrs: { 'aria-label': 'Due date' },
  });
  const hint = h('div', { class: 'datepicker-hint' });
  input.addEventListener('input', () => {
    const parsed = parseQuickAdd(input.value, { today }).tokens.find((t) => t.type === 'date');
    hint.textContent = input.value.trim() ? (parsed ? parsed.label : 'Not recognized') : '';
  });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const text = input.value.trim();
    if (/^(no date|none|clear|aucune)$/i.test(text)) return onPick(null);
    const parsed = parseQuickAdd(text, { today });
    if (parsed.dueDate) onPick(parsed.dueDate);
  });

  // "Set" shows once the time differs from the task's.
  const set = h('button', { type: 'button', class: 'button primary', hidden: true, onclick: apply }, 'Set');
  const clock = timeField({
    value: initial ? parseTime(initial) : null,
    optional: true,
    label: 'Time',
    onChange: (m) => { time = m === null ? '' : clockText(m); refresh(); },
  });
  const refresh = () => {
    const text = clock.input.value.trim();
    set.hidden = text === initial || (!text && !initial);
  };
  // ↑ / ↓ in the list write the field without an input event.
  for (const type of ['input', 'keyup']) clock.input.addEventListener(type, refresh);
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
