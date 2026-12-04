// Where tasks, sections and projects are, to put them back: the undo of a
// move or of a deletion (D25). A place keeps the ids of the items that were
// before it, nearest first, so that it can be put back after the nearest one
// still there, whatever was moved or undone in between.

import { byPosition, siblingsOf, getTask } from './sync/state.js';

/** Ids that come before id in ids, nearest first. */
function earlierOf(ids, id) {
  return ids.slice(0, ids.indexOf(id)).reverse();
}

/** Placement among the current siblings: after the nearest earlier one still there, else first. */
export function placementAmong(siblings, earlier) {
  for (const e of earlier) if (siblings.includes(e)) return { after_id: e };
  return siblings.length ? { before_id: siblings[0] } : {};
}

// ---- Tasks ------------------------------------------------------------------

/** Where a task is now, or null when it does not exist. */
export function taskPlace(state, id) {
  const t = state.tasks[id];
  if (!t) return null;
  const slot = { project_id: t.project_id, section_id: t.section_id ?? null, parent_id: t.parent_id ?? null };
  return { id, ...slot, earlier: earlierOf(siblingsOf(state, slot), id) };
}

/** Whether two places of the same item are the same spot: same list, same item before it. */
export function sameSpot(a, b) {
  return Boolean(a && b) && a.project_id === b.project_id && a.section_id === b.section_id
    && a.parent_id === b.parent_id && (a.earlier[0] ?? null) === (b.earlier[0] ?? null);
}

/** The move request that puts a task back at place. */
export function taskMoveBack(state, place) {
  const siblings = siblingsOf(state, place, place.id);
  return {
    project_id: place.project_id, section_id: place.section_id, parent_id: place.parent_id,
    ...placementAmong(siblings, place.earlier),
  };
}

// ---- Sections ---------------------------------------------------------------

function sectionIds(state, projectId, excludeId = '') {
  return Object.values(state.sections)
    .filter((s) => s.project_id === projectId && s.id !== excludeId)
    .sort(byPosition).map((s) => s.id);
}

export function sectionPlace(state, id) {
  const sec = state.sections[id];
  if (!sec) return null;
  return { id, project_id: sec.project_id, earlier: earlierOf(sectionIds(state, sec.project_id), id) };
}

/** [projectId, placement] that put a section back at place. */
export function sectionMoveBack(state, place) {
  return [place.project_id, placementAmong(sectionIds(state, place.project_id, place.id), place.earlier)];
}

// ---- Projects ---------------------------------------------------------------

function projectIds(state, parentId, excludeId = '') {
  return Object.values(state.projects)
    .filter((p) => p.id !== 'inbox' && p.id !== excludeId && (p.parent_id ?? null) === parentId)
    .sort(byPosition).map((p) => p.id);
}

export function projectPlace(state, id) {
  const p = state.projects[id];
  if (!p) return null;
  const parentId = p.parent_id ?? null;
  return { id, parent_id: parentId, earlier: earlierOf(projectIds(state, parentId), id) };
}

/** [parentId, placement] that put a project back at place. */
export function projectMoveBack(state, place) {
  return [place.parent_id, placementAmong(projectIds(state, place.parent_id, place.id), place.earlier)];
}

// ---- Deletions --------------------------------------------------------------

/** The top-level tasks of the given projects (and sections), with their subtasks. */
function taskTrees(state, keep) {
  return Object.values(state.tasks)
    .filter((t) => t.parent_id == null && keep(t))
    .sort(byPosition)
    .map((t) => getTask(state, t.id));
}

/**
 * Everything a project deletion removes: the project and its subprojects
 * (parents first, in order), their sections and their tasks.
 */
export function projectContents(state, id) {
  const projects = [];
  const walk = (pid) => {
    projects.push({ ...state.projects[pid] });
    for (const child of projectIds(state, pid)) walk(child);
  };
  walk(id);
  const ids = new Set(projects.map((p) => p.id));
  return {
    place: projectPlace(state, id),
    projects,
    sections: Object.values(state.sections).filter((s) => ids.has(s.project_id)).sort(byPosition).map((s) => ({ ...s })),
    tasks: taskTrees(state, (t) => ids.has(t.project_id)),
  };
}

/** Everything a section deletion removes: the section and its tasks. */
export function sectionContents(state, id) {
  return {
    place: sectionPlace(state, id),
    section: { ...state.sections[id] },
    tasks: taskTrees(state, (t) => t.section_id === id),
  };
}
