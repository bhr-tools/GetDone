// Undo of moves and deletions (D25): places taken before a change put things
// back where they were, through the same operations as the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromSnapshot, listTasks, listSections, projectTree } from '../../web/js/sync/state.js';
import { reduce } from '../../web/js/sync/reduce.js';
import {
  taskPlace, taskMoveBack, sameSpot, sectionPlace, sectionMoveBack, projectPlace, projectMoveBack,
  projectContents, sectionContents, placementAmong,
} from '../../web/js/places.js';

const today = '2026-10-07';
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P1 = uid(1);
const P2 = uid(2);
const P3 = uid(3);
const S1 = uid(4);
const S2 = uid(5);
const at = '2026-01-01T00:00:00Z';

function task(id, extra = {}) {
  return {
    id, project_id: 'inbox', section_id: null, parent_id: null, title: id, description: '',
    priority: 3, due_date: null, recurrence: null, location: null, position: 1,
    created_at: at, updated_at: at, ...extra,
  };
}

function makeState() {
  return fromSnapshot(structuredClone({
    projects: [
      { id: 'inbox', parent_id: null, name: 'Inbox', position: 0, sort_by: 'manual', created_at: at },
      { id: P1, parent_id: null, name: 'Work', position: 1, sort_by: 'priority', created_at: at },
      { id: P2, parent_id: P1, name: 'Clients', position: 1, sort_by: 'manual', created_at: at },
      { id: P3, parent_id: null, name: 'Home', position: 2, sort_by: 'manual', created_at: at },
    ],
    sections: [
      { id: S1, project_id: P1, name: 'Todo', position: 1, created_at: at },
      { id: S2, project_id: P1, name: 'Later', position: 2, created_at: at },
    ],
    tasks: [
      task('a', { position: 1 }), task('b', { position: 2 }), task('c', { position: 3 }),
      task('b1', { parent_id: 'b', position: 1 }),
      task('w1', { project_id: P1, position: 1 }),
      task('w2', { project_id: P1, section_id: S1, position: 1 }),
      task('w3', { project_id: P1, section_id: S1, parent_id: 'w2', position: 1 }),
      task('k1', { project_id: P2, position: 1 }),
    ],
  }));
}

const apply = (state, type, args) => reduce(state, { id: uid(99), type, args });
const inboxIds = (s) => listTasks(s, 'inbox', '', 'manual', today).map((t) => t.id);
const names = (tree) => tree.map((p) => [p.name, names(p.children)]);

test('placementAmong: after the nearest earlier item still there, else first', () => {
  assert.deepEqual(placementAmong(['x', 'y'], ['y', 'x']), { after_id: 'y' });
  assert.deepEqual(placementAmong(['x', 'y'], ['gone', 'x']), { after_id: 'x' });
  assert.deepEqual(placementAmong(['x', 'y'], ['gone']), { before_id: 'x' });
  assert.deepEqual(placementAmong([], ['gone']), {});
});

test('a reordered task goes back to its place', () => {
  const s = makeState();
  const before = taskPlace(s, 'a');
  apply(s, 'task.move', { id: 'a', project_id: 'inbox', after_id: 'c' });
  assert.deepEqual(inboxIds(s), ['b', 'c', 'a']);
  assert.ok(!sameSpot(before, taskPlace(s, 'a')));
  apply(s, 'task.move', { id: 'a', ...taskMoveBack(s, before) });
  assert.deepEqual(inboxIds(s), ['a', 'b', 'c']);
  assert.ok(sameSpot(before, taskPlace(s, 'a')));
});

test('two tasks moved to a project come back in order, whatever the undo order', () => {
  for (const order of [['b', 'c'], ['c', 'b']]) {
    const s = makeState();
    const places = ['b', 'c'].map((id) => taskPlace(s, id));
    apply(s, 'task.move', { id: 'b', project_id: P3 });
    apply(s, 'task.move', { id: 'c', project_id: P3, after_id: 'b' });
    assert.deepEqual(inboxIds(s), ['a']);
    for (const id of order) {
      const p = places.find((x) => x.id === id);
      apply(s, 'task.move', { id, ...taskMoveBack(s, p) });
    }
    assert.deepEqual(inboxIds(s), ['a', 'b', 'c']);
    assert.equal(s.tasks.b1.parent_id, 'b'); // the subtask followed
  }
});

test('a nested task is un-nested back', () => {
  const s = makeState();
  const before = taskPlace(s, 'b1');
  apply(s, 'task.move', { id: 'b1', project_id: 'inbox', parent_id: null, after_id: 'b' });
  assert.equal(s.tasks.b1.parent_id, null);
  apply(s, 'task.move', { id: 'b1', ...taskMoveBack(s, before) });
  assert.equal(s.tasks.b1.parent_id, 'b');
});

test('a section moved to another project comes back with its tasks', () => {
  const s = makeState();
  const before = sectionPlace(s, S1);
  apply(s, 'section.move', { id: S1, project_id: P3 });
  assert.equal(s.tasks.w2.project_id, P3);
  const [projectId, placement] = sectionMoveBack(s, before);
  apply(s, 'section.move', { id: S1, project_id: projectId, ...placement });
  assert.deepEqual(listSections(s, P1).map((x) => x.id), [S1, S2]);
  assert.equal(s.tasks.w2.project_id, P1);
  assert.equal(s.tasks.w3.project_id, P1);
});

test('a project moved in the sidebar goes back', () => {
  const s = makeState();
  const before = projectPlace(s, P3);
  apply(s, 'project.move', { id: P3, parent_id: P1 });
  assert.deepEqual(names(projectTree(s)), [['Work', [['Clients', []], ['Home', []]]]]);
  const [parentId, placement] = projectMoveBack(s, before);
  apply(s, 'project.move', { id: P3, parent_id: parentId, ...placement });
  assert.deepEqual(names(projectTree(s)), [['Work', [['Clients', []]]], ['Home', []]]);
});

test('a deleted project comes back with its subprojects, sections, sort and tasks', () => {
  const s = makeState();
  const saved = projectContents(s, P1);
  apply(s, 'project.delete', { id: P1 });
  assert.equal(s.projects[P2], undefined);
  assert.equal(s.tasks.w3, undefined);
  // As App.restoreProject does it.
  for (const p of saved.projects) {
    apply(s, 'project.create', { id: p.id, name: p.name, parent_id: p.parent_id });
    if (p.sort_by !== 'manual') apply(s, 'project.sort', { id: p.id, sort_by: p.sort_by });
  }
  const [parentId, placement] = projectMoveBack(s, saved.place);
  apply(s, 'project.move', { id: P1, parent_id: parentId, ...placement });
  for (const sec of saved.sections) apply(s, 'section.create', { id: sec.id, project_id: sec.project_id, name: sec.name });
  apply(s, 'task.restore', { tasks: saved.tasks, updates: [] });
  assert.deepEqual(names(projectTree(s)), [['Work', [['Clients', []]]], ['Home', []]]);
  assert.equal(s.projects[P1].sort_by, 'priority');
  assert.deepEqual(listSections(s, P1).map((x) => x.name), ['Todo', 'Later']);
  assert.deepEqual([s.tasks.w2.section_id, s.tasks.w3.parent_id, s.tasks.k1.project_id], [S1, 'w2', P2]);
});

test('a deleted section comes back in its place with its tasks', () => {
  const s = makeState();
  const saved = sectionContents(s, S1);
  apply(s, 'section.delete', { id: S1 });
  apply(s, 'section.create', { id: S1, project_id: P1, name: saved.section.name });
  const [projectId, placement] = sectionMoveBack(s, saved.place);
  apply(s, 'section.move', { id: S1, project_id: projectId, ...placement });
  apply(s, 'task.restore', { tasks: saved.tasks, updates: [] });
  assert.deepEqual(listSections(s, P1).map((x) => x.id), [S1, S2]);
  assert.deepEqual([s.tasks.w2.section_id, s.tasks.w3.parent_id], [S1, 'w2']);
});
