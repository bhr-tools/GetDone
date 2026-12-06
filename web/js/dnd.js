// Drag and drop for tasks, sections and projects, with the mouse or by
// long-pressing on touch screens: the kit's dragTo (pointer, long press,
// ghost, line, auto-scroll). Draggable elements carry data-drag
// ("task" | "section" | "project") and data-id; the app decides what a drop
// position means (see App.dropTarget / App.drop). A target is an element to
// light up (a project in the sidebar), a line drawn in a gap between rows
// (indented to the depth the item will have), or both.

import { dragTo } from '/kit/js/drag.js';

const IGNORE = 'button, a, input, textarea, select, .task-check';

export function initDragAndDrop(app) {
  document.addEventListener('pointerdown', (down) => {
    if (down.button !== 0 || down.target.closest(IGNORE)) return;
    const el = down.target.closest('[data-drag]');
    if (!el || !app.canDrag(el.dataset.drag)) return;
    const { drag: kind, id } = el.dataset;
    let hidden = null;
    dragTo(down, el, {
      // The dragged item leaves its list while dragged (the line shows where
      // it will land); app.dragStart says what leaves with it.
      lifted: () => {
        hidden = app.dragStart(kind, el);
        return [hidden || el];
      },
      label: () => el.querySelector('.task-title, .group-title, .project-name')?.textContent.trim() || el.textContent.trim(),
      scroll: '.main, .project-tree',
      onStart: () => app.closeTransientUi(),
      locate: (p, previous) => {
        const under = document.elementFromPoint(p.x, p.y);
        return under ? app.dropTarget(kind, id, under, p.x, p.y, p.x - down.clientX, previous) : null;
      },
      onEnd: () => app.dragEnded(),
      drop: (target) => app.drop(kind, id, target),
    });
  });
}
