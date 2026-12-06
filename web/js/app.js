// Get Done web app: state, actions and orchestration of the views.

import { api, ApiError, engine, onUnauthorized } from './api.js';
import { h, icon, isMobile } from './dom.js';
import { todayISO, splitDue, withDate, addDays, parseISO, WEEKDAYS_SHORT, MONTHS_SHORT } from './dates.js';
import { openModal, closeAllModals, closePopover, confirmDialog, promptDialog, openMenu, openPopover, toast, topModal } from '/kit/js/overlay.js';
import { createUndo } from '/kit/js/undo.js';
import { openHelp as showHelp } from '/kit/js/help.js';
import { createLock, authApi } from '/kit/js/lock.js';
import { tabBar } from '/kit/js/tabbar.js';
import { selectionBar } from '/kit/js/selbar.js';
import { displayKey } from '/kit/js/keymap.js';
import { edgeSwipe } from '/kit/js/swipe.js';
import { datePicker, DATE_POPOVER } from './ui/datepicker.js';
import { openPicker } from './ui/picker.js';
import { createComposer, PRIORITY_LABELS } from './views/composer.js';
import { renderTasks, renderWeekStrip } from './views/tasks.js';
import { renderSidebar, sidebarRows } from './views/sidebar.js';
import { TaskDetail } from './views/detail.js';
import { initDragAndDrop } from './dnd.js';
import { listGaps, nearestGap, pickDepth, resolveDrop } from '/kit/js/dropgaps.js';
import { initKeys, keyTable } from './keys.js';
import { UPCOMING_SORT } from './sync/state.js';
import {
  taskPlace, taskMoveBack, sectionPlace, sectionMoveBack, projectPlace, projectMoveBack,
  sameSpot, projectContents, sectionContents,
} from './places.js';

/** Toast of a move: "Task moved to Work", "3 tasks moved to Work". */
const movedTo = (name) => (n) => `${n === 1 ? 'Task' : `${n} tasks`} moved to ${name}`;
const SORT_LABELS = { manual: 'Manual order', date: 'Due date', priority: 'Priority', title: 'Alphabetical' };
const $ = (id) => document.getElementById(id);

// Indentation of one nesting level, in px (.subtasks and .project-children in style.css).
const TASK_INDENT = 28;
const PROJECT_INDENT = 20;

/** Nesting depth of el inside root: how many `cls` containers it is in. */
function depthIn(el, root, cls) {
  let depth = 0;
  for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
    if (p.classList.contains(cls)) depth++;
  }
  return depth;
}

/** Rows as drop gaps see them: geometry and depth, without the dragged subtree. */
function gapRows(els, root, cls, excluded) {
  return [...els].filter((el) => !excluded.contains(el)).map((el) => {
    const r = el.getBoundingClientRect();
    return { id: el.dataset.id, depth: depthIn(el, root, cls), top: r.top, bottom: r.bottom };
  });
}

/** The before_id / after_id of a gap target ({} when it becomes the only child). */
function placementOf(target) {
  if (target.afterId) return { after_id: target.afterId };
  if (target.beforeId) return { before_id: target.beforeId };
  return {};
}

class App {
  constructor() {
    this.state = {
      auth: { no_auth: false, has_password: true, authenticated: false },
      view: 'inbox',          // inbox | upcoming | project
      projectId: null,
      projects: [],           // tree, without the inbox
      inboxSort: 'manual',
      sections: [],           // sections of the current project
      tasks: [],              // tasks of the current view (tree, or flat for upcoming)
      counts: { inbox: 0, upcoming: 0, projects: {} },
      cursorId: null,         // task under the keyboard cursor
      selection: new Set(),   // tasks selected with Space, Ctrl+click or in select mode
      selecting: false,       // select mode (phone): a tap selects instead of opening
      focus: 'tasks',         // tasks | sidebar
      sidebarIndex: 0,
      today: todayISO(),
    };
    this.order = [];          // tasks in display order
    this.lists = new Map();   // list key -> element, for the inline composer
    this.cursorIndex = 0;
    this.undos = createUndo({ toast });  // u: every change, see record()
    this.lockScreen = createLock({
      appName: 'Get Done',
      beforeLock: () => this.confirmLock(),
      afterLock: () => engine.reset(),
      onUnlocked: () => this.afterLogin(),
    });
    this.composer = null;     // { el, key, target, afterId }
    this.loadId = 0;
    this.detail = new TaskDetail(this);
  }

  async start() {
    this.bindChrome();
    initKeys(this);
    initDragAndDrop(this);
    onUnauthorized(() => this.showLogin());
    // Follow the calendar when the app stays open past midnight.
    const checkDay = () => {
      if (todayISO() !== this.state.today && this.state.auth.authenticated) this.refresh();
    };
    setInterval(checkDay, 60_000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkDay();
    });
    await engine.init();
    engine.onStatus = (s) => this.renderSync(s);
    engine.onRejected = (messages) => toast(`Not saved: ${messages[0]}${messages.length > 1 ? ` (+${messages.length - 1})` : ''}`, { type: 'error' });
    engine.onAuthRequired = () => this.showLogin();
    engine.onChange = () => this.onRemoteChange();
    engine.start();
    this.registerServiceWorker();
    await this.boot();
  }

  async boot() {
    let status;
    try {
      status = await authApi.status();
    } catch (err) {
      // No network: start from the data kept on this device, if any.
      if (!engine.ready) {
        this.showFatal(err);
        return;
      }
      status = { no_auth: false, has_password: true, authenticated: true, offline: true };
    }
    this.state.auth = status;
    $('auth-menu').hidden = status.no_auth;
    if (!status.no_auth && !status.has_password) return this.showSetup();
    if (!status.authenticated) return this.showLogin();
    if (!status.offline) await engine.sync();
    if (!engine.ready) {
      this.showFatal(new ApiError('Cannot load your tasks. Check your connection.', 0));
      return;
    }
    await this.loadProjects();
    await this.switchView('inbox');
  }

  // -------------------------------------------------------------------------
  // Loading and rendering
  // -------------------------------------------------------------------------

  /** The local data changed under us (server answer, other tab). */
  async onRemoteChange() {
    if (!this.state.auth.authenticated) return;
    await this.loadProjects();
    await this.refresh();
    // fill() leaves a text field being edited alone, so typing is not lost.
    if (this.detail.isOpen) this.detail.reload();
  }

  /** Status bar: offline state and changes waiting for the server. */
  renderSync({ status, pending }) {
    const el = $('status-sync');
    const text = {
      offline: pending ? `offline · ${pending} pending` : 'offline',
      auth: 'sign in to sync',
      error: `sync error · ${pending} pending`,
    }[status] ?? (pending ? `${pending} pending` : '');
    el.textContent = text;
    el.hidden = !text;
    el.className = `status-sync ${status}`;
  }

  registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) toast('Get Done was updated', { action: { label: 'Reload', run: () => location.reload() } });
    });
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  async loadProjects() {
    try {
      const [projects, inbox] = await Promise.all([api.projects.list(), api.projects.get('inbox')]);
      this.state.projects = projects;
      this.state.inboxSort = inbox.sort_by;
    } catch (err) {
      this.reportError(err);
    }
  }

  /**
   * Shows another view. A task being written in the inline composer is only
   * dropped once confirmed, unless force (the view is gone, a reload): resolves
   * to false when the user keeps editing.
   */
  async switchView(view, projectId = null, { keepFocus = false, force = false } = {}) {
    const s = this.state;
    if (force) this.closeInlineComposer();
    else if (this.composer && !await this.composer.el.requestCancel()) return false;
    s.view = view;
    s.projectId = view === 'project' ? projectId : null;
    s.cursorId = null;
    this.cursorIndex = 0;
    s.selection.clear();
    s.selecting = false;
    if (!keepFocus) s.focus = 'tasks';
    if (!keepFocus) this.closeSidebar();
    document.body.classList.remove('show-projects');
    s.tasks = [];
    s.sections = [];
    await this.refresh();
    $('main').scrollTop = 0;
    return true;
  }

  /** Reloads the current view and the sidebar counts. */
  async refresh() {
    const s = this.state;
    const id = ++this.loadId;
    s.today = todayISO();
    try {
      const [tasks, counts, sections] = await Promise.all([
        api.tasks.list(s.view, { projectId: s.projectId || '', sort: this.currentSort() }),
        api.counts(),
        s.view === 'project' ? api.sections.list(s.projectId) : [],
      ]);
      if (id !== this.loadId) return; // a newer refresh superseded this one
      Object.assign(s, { tasks, counts, sections });
      this.render();
    } catch (err) {
      if (id !== this.loadId) return;
      if (err.status === 404 && s.view === 'project') {
        await this.loadProjects();
        await this.switchView('inbox', null, { force: true });
        return;
      }
      this.reportError(err);
    }
  }

  render() {
    // Redrawing during a drag would bring back the hidden item and detach the
    // rows being measured: wait for the drop (see dragEnded).
    if (document.body.classList.contains('is-dragging')) {
      this.renderLater = true;
      return;
    }
    const s = this.state;
    renderSidebar(this, $('nav'), $('project-tree'));
    this.renderHeader();
    const strip = $('week-strip');
    strip.hidden = s.view !== 'upcoming';
    if (s.view === 'upcoming') renderWeekStrip(this, strip);
    // Rendering can happen while the user types (a sync answer): the list is
    // rebuilt and the composer detached, so note its focus before.
    const composerFocused = Boolean(this.composer?.el.contains(document.activeElement));
    const { order, lists } = renderTasks(this, $('tasks'));
    this.order = order;
    this.lists = lists;
    this.placeComposer(composerFocused);
    if (s.cursorId && !order.some((t) => t.id === s.cursorId)) s.cursorId = null;
    if (!s.cursorId && order.length) s.cursorId = order[Math.min(this.cursorIndex, order.length - 1)].id;
    for (const id of [...s.selection]) if (!order.some((t) => t.id === id)) s.selection.delete(id);
    this.renderCursor(false);
    this.renderSidebarCursor();
  }

  renderHeader() {
    const s = this.state;
    const project = s.view === 'project' ? this.findProject(s.projectId) : null;
    $('view-title').textContent = s.view === 'upcoming' ? 'Upcoming' : project ? project.name : 'Inbox';
    document.title = `${$('view-title').textContent} · Get Done`;
    $('sort-button').hidden = s.view === 'upcoming';
    $('sort-label').textContent = SORT_LABELS[this.currentSort()];
    $('add-section').hidden = s.view !== 'project';
    $('delete-project').hidden = s.view !== 'project';
  }

  renderCursor(scroll = true) {
    const s = this.state;
    const area = $('tasks');
    for (const row of area.querySelectorAll('.task-row.cursor')) row.classList.remove('cursor');
    const index = this.order.findIndex((t) => t.id === s.cursorId);
    if (index >= 0) this.cursorIndex = index;
    const row = s.cursorId ? area.querySelector(`.task-row[data-id="${CSS.escape(s.cursorId)}"]`) : null;
    if (row && s.focus === 'tasks') {
      row.classList.add('cursor');
      if (scroll) row.scrollIntoView({ block: 'nearest' });
    }
    for (const r of area.querySelectorAll('.task-row')) r.classList.toggle('selected', s.selection.has(r.dataset.id));
    this.renderStatus();
    this.renderSelectionBar();
    this.renderTabs();
  }

  /** The bar of group actions (kit), shown while tasks are selected or in select mode. */
  renderSelectionBar() {
    const s = this.state;
    if (!this.selectionBar) {
      if (!s.selection.size && !s.selecting) return;
      const ids = () => this.targetIds();
      this.selectionBar = selectionBar({
        actions: [
          { label: 'Date', icon: 'calendar', hint: 't', run: (b) => this.pickDateForTasks(ids(), b) },
          { label: 'Location', icon: 'pin', hint: 'w', run: () => this.pickLocationForTasks(ids()) },
          { label: 'Priority', icon: 'flag', hint: displayKey('1–3'), run: (b) => this.pickPriorityForTasks(ids(), b) },
          { label: 'Project', icon: 'hash', hint: 'm', run: () => this.pickProjectForTasks(ids()) },
          { label: 'Complete', icon: 'check', hint: 'd', run: () => this.completeTasks(ids()) },
        ],
        onClear: () => this.clearSelection(),
      });
      this.selectionBar.el.id = 'selection-bar';
    }
    this.selectionBar.update(s.selection.size, {
      selecting: s.selecting, prompt: isMobile() ? 'Tap tasks to select' : 'Click tasks to select',
    });
  }

  renderSidebarCursor() {
    const rows = sidebarRows();
    for (const r of rows) r.classList.remove('cursor');
    $('sidebar').classList.toggle('keyboard', this.state.focus === 'sidebar');
    if (this.state.focus !== 'sidebar') return;
    const row = rows[Math.min(this.state.sidebarIndex, rows.length - 1)];
    row?.classList.add('cursor');
    row?.scrollIntoView({ block: 'nearest' });
  }

  /** Updates the status bar. mode: 'INSERT' while typing, else derived. */
  renderStatus(mode = null) {
    const s = this.state;
    const label = mode || (s.selection.size || s.selecting ? `VISUAL (${s.selection.size})` : s.focus === 'sidebar' ? 'SIDEBAR' : 'NORMAL');
    const modeEl = $('status-mode');
    modeEl.textContent = `-- ${label} --`;
    modeEl.className = `status-mode mode-${label.split(' ')[0].toLowerCase()}`;
    const index = this.order.findIndex((t) => t.id === s.cursorId);
    $('status-position').textContent = `${index >= 0 ? index + 1 : 0} / ${this.order.length}`;
  }

  currentSort() {
    const s = this.state;
    if (s.view === 'inbox') return s.inboxSort;
    if (s.view === 'project') return this.findProject(s.projectId)?.sort_by || 'manual';
    return 'manual';
  }

  // -------------------------------------------------------------------------
  // Lookups
  // -------------------------------------------------------------------------

  findProject(id, list = this.state.projects) {
    for (const p of list) {
      if (p.id === id) return p;
      const found = this.findProject(id, p.children || []);
      if (found) return found;
    }
    return null;
  }

  /** All projects, depth-first, with their depth. */
  flatProjects(list = this.state.projects, depth = 0, out = []) {
    for (const p of list) {
      out.push({ project: p, depth });
      this.flatProjects(p.children || [], depth + 1, out);
    }
    return out;
  }

  projectSiblings(parentId) {
    return parentId ? this.findProject(parentId)?.children || [] : this.state.projects;
  }

  findTask(id, list = this.state.tasks) {
    for (const t of list) {
      if (t.id === id) return t;
      const found = this.findTask(id, t.subtasks || []);
      if (found) return found;
    }
    return null;
  }

  /** Tasks displayed next to `task` in the same list, in display order. */
  siblingsOf(task) {
    if (this.state.view === 'upcoming') return [];
    if (task.parent_id) {
      const parent = this.findTask(task.parent_id);
      if (parent) return parent.subtasks;
    }
    return this.state.tasks.filter((t) => !t.parent_id || !this.findTask(t.parent_id))
      .filter((t) => (t.section_id || null) === (task.section_id || null));
  }

  async sectionsOf(projectId) {
    if (projectId === this.state.projectId) return this.state.sections;
    try {
      return await api.sections.list(projectId);
    } catch (err) {
      this.reportError(err);
      return [];
    }
  }

  cursorTask() {
    return this.state.cursorId ? this.findTask(this.state.cursorId) : null;
  }

  /** Tasks targeted by a command: the selection, or the task under the cursor. */
  targetIds() {
    const s = this.state;
    if (s.selection.size) return this.order.filter((t) => s.selection.has(t.id)).map((t) => t.id);
    return s.cursorId ? [s.cursorId] : [];
  }

  // -------------------------------------------------------------------------
  // Errors
  // -------------------------------------------------------------------------

  reportError(err) {
    if (!(err instanceof ApiError)) console.error(err);
    if (err instanceof ApiError && err.status === 401) return; // the login dialog is shown
    toast(err.message || 'Something went wrong', { type: 'error' });
  }

  /** Runs an async action, reporting failures. Returns its result or undefined. */
  async run(action) {
    try {
      return await action();
    } catch (err) {
      this.reportError(err);
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Keyboard cursor and selection
  // -------------------------------------------------------------------------

  setFocus(area) {
    const s = this.state;
    if (area === 'sidebar') {
      const rows = sidebarRows();
      const active = rows.findIndex((r) => r.classList.contains('active'));
      s.sidebarIndex = Math.max(0, active);
    }
    s.focus = area;
    this.renderCursor();
    this.renderSidebarCursor();
  }

  moveCursor(delta) {
    if (!this.order.length) return;
    const index = this.order.findIndex((t) => t.id === this.state.cursorId);
    const next = Math.max(0, Math.min(this.order.length - 1, (index < 0 ? 0 : index + delta)));
    this.state.cursorId = this.order[next].id;
    this.renderCursor();
  }

  moveCursorTo(index) {
    if (!this.order.length) return;
    this.state.cursorId = this.order.at(index).id;
    this.renderCursor();
  }

  toggleSelection() {
    const s = this.state;
    if (!s.cursorId) return;
    if (s.selection.has(s.cursorId)) s.selection.delete(s.cursorId);
    else s.selection.add(s.cursorId);
    this.moveCursor(1);
    this.renderCursor();
  }

  clearSelection() {
    this.state.selection.clear();
    this.state.selecting = false;
    this.renderCursor(false);
  }

  /** Select mode, from the ⋯ menu: on a phone, a long press drags. */
  startSelecting() {
    this.state.selecting = true;
    this.renderCursor(false);
  }

  /**
   * A click on a task row: Shift selects the range from the last clicked task,
   * Ctrl/Cmd (or any tap in select mode) adds or removes the task. Returns
   * false for a plain click, which opens the task.
   */
  selectClick(id, e) {
    const s = this.state;
    if (e.shiftKey) {
      const ids = this.order.map((t) => t.id);
      const from = ids.indexOf(this.selectAnchor ?? s.cursorId);
      const to = ids.indexOf(id);
      if (from < 0) s.selection.add(id);
      else for (const x of ids.slice(Math.min(from, to), Math.max(from, to) + 1)) s.selection.add(x);
    } else if (e.ctrlKey || e.metaKey || s.selecting) {
      if (s.selection.has(id)) s.selection.delete(id);
      else s.selection.add(id);
      this.selectAnchor = id;
    } else {
      return false;
    }
    s.cursorId = id;
    this.renderCursor(false);
    return true;
  }

  openCursorDetail() {
    const t = this.cursorTask();
    if (t) this.openDetail(t.id);
  }

  openDetail(id) {
    this.state.cursorId = id;
    this.renderCursor(false);
    this.detail.open(id);
  }

  moveSidebarCursor(delta) {
    const rows = sidebarRows();
    const s = this.state;
    s.sidebarIndex = Math.max(0, Math.min(rows.length - 1, s.sidebarIndex + delta));
    const row = rows[s.sidebarIndex];
    this.renderSidebarCursor();
    if (!row) return;
    // Moving in the sidebar previews the view, like the original app.
    const view = row.dataset.nav;
    if (view === 'project') this.switchView('project', row.dataset.id, { keepFocus: true });
    else this.switchView(view, null, { keepFocus: true });
  }

  // -------------------------------------------------------------------------
  // Task actions
  // -------------------------------------------------------------------------

  async completeTasks(ids) {
    if (!ids.length) return;
    const items = [];
    for (const id of ids) {
      try {
        const result = await api.tasks.complete(id);
        items.push(result);
      } catch (err) {
        if (err.status !== 404) this.reportError(err); // 404: removed with its parent
      }
    }
    this.state.selection.clear();
    this.state.selecting = false;
    if (!items.length) return;
    const recurring = items.filter((c) => !c.deleted);
    let message = items.length === 1 ? 'Task completed' : `${items.length} tasks completed`;
    if (items.length === 1 && recurring.length === 1) {
      message = `Next occurrence: ${this.dueText(recurring[0].task.due_date)}`;
    }
    this.undos.push({
      label: message,
      undone: items.length === 1 ? `Restored "${items[0].task.title}"` : `Restored ${items.length} tasks`,
      undo: () => this.restoreCompleted(items),
    });
    await this.refresh();
  }

  dueText(due) {
    const { date, time } = splitDue(due);
    const d = parseISO(date);
    if (!d) return due;
    return `${WEEKDAYS_SHORT[d.getDay()]} ${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}${time ? ` ${time}` : ''}`;
  }

  undo() {
    return this.undos.run();
  }

  /**
   * Offers to undo a change: a toast with Undo (unless quiet) and u.
   * undo() makes the change back; the views are reloaded after it. Pushed
   * right after the local change, before the server answers.
   */
  record(label, undo, { quiet = false, undone } = {}) {
    return this.undos.push({
      label,
      undone,
      undo: async () => {
        await undo();
        await this.reloadAll();
      },
    }, { quiet });
  }

  /** Reloads the projects, the view and the open task details. */
  async reloadAll() {
    await this.loadProjects();
    await this.refresh();
    if (this.detail.isOpen) await this.detail.reload();
  }

  /** The toast of a change to some fields of one task. */
  fieldsLabel(fields) {
    const keys = Object.keys(fields);
    if (keys.length !== 1) return 'Task changed';
    const v = fields[keys[0]];
    switch (keys[0]) {
      case 'due_date': return v ? `Due ${this.dueText(v)}` : 'Date removed';
      case 'recurrence': return v ? 'Repeat changed' : 'Repeat removed';
      case 'priority': return PRIORITY_LABELS[v];
      case 'location': return v ? 'Location set' : 'Location removed';
      case 'title': return 'Title changed';
      case 'description': return 'Description changed';
      default: return 'Task changed';
    }
  }

  /** Undoes completions: deleted trees come back, recurring tasks get their date back. */
  async restoreCompleted(items) {
    const trees = items.filter((c) => c.deleted).map((c) => c.task);
    const updates = items.filter((c) => !c.deleted).map((c) => ({ id: c.task.id, due_date: c.previous_due_date }));
    if (await this.run(() => api.tasks.restore(trees, updates)) === undefined) return false;
    this.state.cursorId = items[0].task.id;
    await this.refresh();
    return true;
  }

  setPriority(ids, priority) {
    return this.editTasks(ids, 'priority', () => priority,
      (n) => (n === 1 ? PRIORITY_LABELS[priority] : `${n} tasks: ${PRIORITY_LABELS[priority]}`));
  }

  /**
   * Moves tasks one after the other, as one undoable change. target is a
   * move request (see api.tasks.move); with several tasks, each lands after
   * the previous one. label(n) is the toast (default "Task moved").
   */
  async moveTasks(ids, target, label = null) {
    const before = ids.map((id) => taskPlace(engine.state, id)).filter(Boolean);
    let placement = { before_id: target.before_id, after_id: target.after_id };
    for (const id of ids) {
      const moved = await this.run(() => api.tasks.move(id, { ...target, ...placement }));
      if (!moved) break;
      if (placement.before_id || placement.after_id) placement = { after_id: moved.id };
    }
    this.state.selection.clear();
    this.state.selecting = false;
    const moved = before.filter((p) => !sameSpot(p, taskPlace(engine.state, p.id)));
    if (moved.length) {
      const n = moved.length;
      this.record(label?.(n) ?? (n === 1 ? 'Task moved' : `${n} tasks moved`), async () => {
        for (const p of moved) await api.tasks.move(p.id, taskMoveBack(engine.state, p));
      });
    }
    await this.refresh();
  }

  /**
   * Parents before their subtasks: changing a task's day shifts its subtasks
   * by as many days, so subtasks updated afterwards end up where asked.
   */
  byDepth(ids) {
    const tasks = engine.state.tasks;
    const depth = (id) => {
      let n = 0;
      for (let t = tasks[id]; t?.parent_id; t = tasks[t.parent_id]) n++;
      return n;
    };
    return [...ids].sort((a, b) => depth(a) - depth(b));
  }

  /** Moves tasks to a day, keeping their times (a drop on a day, s in Upcoming). */
  rescheduleTasks(ids, date) {
    this.state.selection.clear();
    this.state.selecting = false;
    return this.editTasks(ids, 'due_date', (t) => withDate(t.due_date, date),
      (n) => (n === 1 ? `Due ${this.dueText(date)}` : `${n} tasks due ${this.dueText(date)}`));
  }

  /**
   * Sets one field on several tasks, each to valueFor(task), as one
   * undoable change: every task gets its own previous value back. The
   * selection stays, to set another field on the same tasks.
   */
  async editTasks(ids, field, valueFor, message) {
    const tasks = engine.state.tasks;
    // Values before any change: a parent's new date shifts its subtasks.
    const previous = new Map(ids.filter((id) => tasks[id]).map((id) => [id, tasks[id][field] ?? null]));
    const changed = [];
    for (const id of this.byDepth(ids)) {
      const task = engine.state.tasks[id];
      if (!task) continue;
      const value = valueFor(task);
      if (value === (task[field] ?? null)) continue;
      if (await this.run(() => api.tasks.update(id, { [field]: value })) === undefined) break;
      changed.push(id);
    }
    if (changed.length) {
      this.record(message(ids.length), async () => {
        for (const id of changed) await api.tasks.update(id, { [field]: previous.get(id) });
      });
    }
    await this.refresh();
  }

  /** The value of a field when all the tasks share it, else null. */
  commonValue(ids, field) {
    const values = new Set(ids.map((id) => this.findTask(id)?.[field] ?? null));
    return values.size === 1 ? [...values][0] : null;
  }

  taskRowEl(id) {
    return id ? $('tasks').querySelector(`.task-row[data-id="${CSS.escape(id)}"]`) : null;
  }

  /** t: due date of the selected tasks, or of the task under the cursor. */
  pickDateForTasks(ids, anchor = this.taskRowEl(ids[0]) || $('view-title')) {
    if (!ids.length) return;
    const many = ids.length > 1;
    openPopover(anchor, datePicker(this.commonValue(ids, 'due_date'), (due) => {
      closePopover();
      // With several tasks, picking a day keeps each task's own time.
      const valueFor = (t) => (due === null || !many || splitDue(due).time ? due : withDate(t.due_date, due));
      this.editTasks(ids, 'due_date', valueFor, (n) => {
        if (due === null) return n === 1 ? 'Date removed' : `Date removed from ${n} tasks`;
        return n === 1 ? `Due ${this.dueText(due)}` : `${n} tasks due ${this.dueText(due)}`;
      });
    }), { ...DATE_POPOVER, title: many ? `Due date · ${ids.length} tasks` : DATE_POPOVER.title });
  }

  /** w: location of the selected tasks, or of the task under the cursor. */
  async pickLocationForTasks(ids) {
    if (!ids.length) return;
    const answer = await promptDialog(ids.length > 1 ? `Location of ${ids.length} tasks` : 'Location', {
      value: this.commonValue(ids, 'location') || '', placeholder: 'Place or address (empty to remove)',
      maxLength: 500, allowEmpty: true,
    });
    if (answer === null) return; // cancelled
    const location = answer || null;
    await this.editTasks(ids, 'location', () => location, (n) => {
      const tasks = n === 1 ? 'task' : `${n} tasks`;
      return location ? `Location set on ${tasks}` : `Location removed from ${tasks}`;
    });
  }

  pickPriorityForTasks(ids, anchor) {
    if (!ids.length) return;
    const current = this.commonValue(ids, 'priority');
    openMenu(anchor, [1, 2, 3].map((p) => ({
      label: PRIORITY_LABELS[p], icon: 'flag', className: `p${p}`, selected: current === p,
      run: () => this.setPriority(ids, p),
    })), { title: 'Priority' });
  }

  canReorder() {
    if (this.state.view === 'upcoming') {
      toast('Upcoming tasks are ordered by date. Drop a task on a day to reschedule it.');
      return false;
    }
    if (this.currentSort() !== 'manual') {
      toast(`Sorted by ${SORT_LABELS[this.currentSort()].toLowerCase()}: switch to manual order to reorder tasks.`);
      return false;
    }
    return true;
  }

  /** Shift+J / Shift+K: swaps the task with its next / previous sibling. */
  reorderCursor(delta) {
    const task = this.cursorTask();
    if (!task || !this.canReorder()) return;
    const siblings = this.siblingsOf(task);
    const index = siblings.findIndex((t) => t.id === task.id);
    const neighbor = siblings[index + delta];
    if (!neighbor) return;
    this.moveTasks([task.id], {
      project_id: task.project_id, section_id: task.section_id, parent_id: task.parent_id,
      ...(delta > 0 ? { after_id: neighbor.id } : { before_id: neighbor.id }),
    }, () => (delta > 0 ? 'Task moved down' : 'Task moved up'));
  }

  /** Shift+L: makes the task a subtask of the task above it. */
  indentCursor() {
    const task = this.cursorTask();
    if (!task) return;
    if (this.state.view === 'upcoming') {
      toast('Subtasks are arranged in the inbox or project views.');
      return;
    }
    const siblings = this.siblingsOf(task);
    const above = siblings[siblings.findIndex((t) => t.id === task.id) - 1];
    if (above) this.moveTasks([task.id], { parent_id: above.id }, () => `Subtask of "${above.title}"`);
  }

  /** Shift+H: moves a subtask up one level, right after its parent. */
  outdentCursor() {
    const task = this.cursorTask();
    if (!task?.parent_id || this.state.view === 'upcoming') return;
    const parent = this.findTask(task.parent_id);
    if (!parent) return;
    this.moveTasks([task.id], {
      project_id: parent.project_id, section_id: parent.section_id, parent_id: parent.parent_id, after_id: parent.id,
    }, () => 'Task un-nested');
  }

  pickProjectForTasks(ids) {
    if (!ids.length) return;
    openPicker({
      placeholder: 'Move to project…',
      items: (q) => [{ id: 'inbox', name: 'Inbox' }, ...this.flatProjects().map((x) => x.project)]
        .filter((p) => p.name.toLowerCase().includes(q.toLowerCase()))
        .map((p) => ({
          label: p.name, icon: p.id === 'inbox' ? 'inbox' : 'hash', badge: 'Project',
          run: () => this.moveTasks(ids, { project_id: p.id, section_id: null }, movedTo(p.name)),
        })),
    });
  }

  pickSectionForTasks(ids) {
    if (!ids.length) return;
    const s = this.state;
    if (s.view === 'inbox') {
      toast('The inbox has no sections. Use m to move tasks to a project.');
      return;
    }
    let choices;
    if (s.view === 'upcoming') {
      choices = Array.from({ length: 7 }, (_, i) => {
        const iso = addDays(s.today, i);
        const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : this.dueText(iso);
        return { label, icon: 'calendar', badge: 'Day', run: () => this.rescheduleTasks(ids, iso) };
      });
    } else {
      choices = [{ label: 'No section', icon: 'folder', badge: 'Section', run: () => this.moveTasks(ids, { project_id: s.projectId, section_id: null }, movedTo('no section')) },
        ...s.sections.map((sec) => ({ label: sec.name, icon: 'folder', badge: 'Section', run: () => this.moveTasks(ids, { project_id: s.projectId, section_id: sec.id }, movedTo(sec.name)) }))];
    }
    openPicker({
      placeholder: s.view === 'upcoming' ? 'Reschedule to…' : 'Move to section…',
      items: (q) => choices.filter((c) => c.label.toLowerCase().includes(q.toLowerCase())),
    });
  }

  // -------------------------------------------------------------------------
  // Adding tasks
  // -------------------------------------------------------------------------

  /** Builds a create request from composer fields and a list target. */
  taskRequest(fields, target) {
    const request = { ...fields };
    if (target.parentId) request.parent_id = target.parentId;
    if (target.afterId) request.after_id = target.afterId;
    if (target.date) request.project_id = 'inbox';
    else {
      request.project_id = target.projectId || 'inbox';
      request.section_id = target.sectionId || null;
    }
    return request;
  }

  /** A task just added can be taken back with u. */
  recordAdded(task, { quiet = true, label = 'Task added' } = {}) {
    this.record(label, () => api.tasks.remove(task.id), { quiet, undone: `Removed "${task.title}"` });
  }

  /** Opens the inline composer at the end of a list (or after a task). */
  openInlineComposer(key, target) {
    if (isMobile()) {
      this.openQuickAdd({ target });
      return;
    }
    this.closeInlineComposer();
    const composer = { key, target: { ...target }, el: null };
    composer.el = createComposer({
      defaults: { dueDate: target.date || null },
      submit: async (fields) => {
        const created = await this.run(() => api.tasks.create(this.taskRequest(fields, composer.target)));
        if (!created) return false;
        this.recordAdded(created, { quiet: true });
        if (composer.target.afterId) composer.target.afterId = created.id;
        await this.refresh();
        return true;
      },
      cancel: () => this.closeInlineComposer(),
    });
    this.composer = composer;
    this.placeComposer();
    composer.el.focusTitle();
  }

  /** Puts the open composer back in place after a render. */
  placeComposer(hadFocus = this.composer?.el.contains(document.activeElement)) {
    const c = this.composer;
    if (!c) return;
    const after = c.target.afterId && $('tasks').querySelector(`.task-row[data-id="${CSS.escape(c.target.afterId)}"]`);
    if (after) {
      const tree = after.parentElement.classList.contains('task-tree') ? after.parentElement : after;
      tree.after(c.el);
    } else if (this.lists.has(c.key)) {
      this.lists.get(c.key).after(c.el);
    } else {
      this.closeInlineComposer();
      return;
    }
    if (hadFocus && !c.el.contains(document.activeElement)) c.el.focusTitle();
  }

  closeInlineComposer() {
    if (!this.composer) return;
    this.composer.el.remove();
    this.composer = null;
    closePopover();
  }

  /** a: adds a task right below the cursor. */
  addBelowCursor() {
    const s = this.state;
    const task = this.cursorTask();
    if (s.view === 'upcoming') {
      const date = task ? splitDue(task.due_date).date : s.today;
      const iso = date < s.today ? s.today : date;
      this.openInlineComposer(`day:${iso}`, { date: iso });
      return;
    }
    if (!task) {
      this.openInlineComposer('root', { projectId: s.view === 'inbox' ? 'inbox' : s.projectId });
      return;
    }
    const key = task.section_id ? `section:${task.section_id}` : 'root';
    this.openInlineComposer(key, {
      projectId: task.project_id, sectionId: task.section_id, parentId: task.parent_id, afterId: task.id,
    });
  }

  /**
   * Quick add dialog. Without a target it adds to the current view (the FAB);
   * with inbox: true it always adds to the inbox (the q key).
   */
  openQuickAdd({ inbox = false, target = null, onAdded = null, submitLabel } = {}) {
    const s = this.state;
    if (!target) {
      if (inbox || s.view === 'inbox') target = { projectId: 'inbox' };
      else if (s.view === 'upcoming') target = { date: s.today };
      else target = { projectId: s.projectId };
    }
    let modal;
    const composer = createComposer({
      defaults: { dueDate: target.date || null },
      submitLabel,
      submit: async (fields) => {
        const created = await this.run(() => api.tasks.create(this.taskRequest(fields, target)));
        if (!created) return false;
        modal.close();
        const where = created.project_id === 'inbox' ? 'Inbox' : created.project_name;
        // Said when the task lands out of sight; u takes it back either way.
        const elsewhere = !onAdded && (created.project_id !== s.projectId || s.view === 'upcoming');
        this.recordAdded(created, { quiet: !elsewhere, label: `Task added to ${where}` });
        if (onAdded) onAdded(created);
        await this.refresh();
        return true;
      },
      cancel: () => modal.close(),
    });
    // A click outside asks too, like Escape, before dropping what was typed.
    // The composer has its own Cancel and Add: no generated footer.
    modal = openModal({ className: 'quick-add', body: composer, footer: [], onEscape: () => composer.requestCancel() });
  }

  // -------------------------------------------------------------------------
  // Drag and drop
  // -------------------------------------------------------------------------

  canDrag(kind) {
    return !topModal() && (kind !== 'task' || !this.composerHasFocus());
  }

  composerHasFocus() {
    return !!this.composer?.el.contains(document.activeElement);
  }

  closeTransientUi() {
    closePopover();
  }

  /**
   * Interprets the position of a dragged item. pull is how far it was moved
   * right since the drag started (it picks the nesting depth); previous is
   * the last target. Returns null, an element to highlight
   * { el, place: 'before' | 'after' | 'into', ...data }, or a line in a gap
   * { line: { left, top, width }, place: 'gap', depth, parentId, beforeId?, afterId?, ... }.
   */
  dropTarget(kind, id, under, x, y, pull = 0, previous = null) {
    const s = this.state;
    if (kind === 'project') {
      return under.closest('#project-tree') ? this.projectGap(id, y, pull, previous) : null;
    }

    if (kind === 'section') {
      const block = under.closest('[data-drop="section"]');
      if (block && block.dataset.sectionId !== id) {
        // The kit line, in the middle of the gap above or below the section.
        const r = block.getBoundingClientRect();
        const place = y < r.top + Math.min(r.height / 2, 40) ? 'before' : 'after';
        const gap = parseFloat(getComputedStyle(block.parentElement).rowGap) || 0;
        const top = place === 'before' ? r.top - gap / 2 : r.bottom + gap / 2;
        return { place, sectionId: block.dataset.sectionId, line: { left: r.left, top, width: r.width } };
      }
      const project = under.closest('.project-row[data-drop="project"]');
      if (project && project.dataset.id !== s.projectId) return { el: project, place: 'into', projectId: project.dataset.id };
      return null;
    }

    // Tasks
    const navInbox = under.closest('[data-drop="inbox"]');
    if (navInbox) return { el: navInbox, place: 'into', projectId: 'inbox' };
    const project = under.closest('.project-row[data-drop="project"]');
    if (project) return { el: project, place: 'into', projectId: project.dataset.id };

    if (s.view === 'upcoming') {
      // As between sections: only the line, no tinted day. A recurring task
      // is not dragged to another day: that would shift its whole series.
      if (this.dragIds(id).some((t) => engine.state.tasks[t]?.recurrence)) return null;
      const day = under.closest('.main') && this.nearestDay(y);
      return day ? { place: 'into', date: day.dataset.date, line: this.dayLine(id, day) } : null;
    }
    return under.closest('.main') ? this.taskGap(id, y, pull, previous) : null;
  }

  /**
   * Called when a drag starts. Remembers the depth of the dragged task or
   * project and where its circle (or icon) sits, so the line's dot lines up
   * with that column at every depth. Returns the element to hide while
   * dragging: the item and its subtasks, subprojects or tasks (a section)
   * leave the list, which closes up, as in Todoist.
   */
  dragStart(kind, el) {
    if (kind === 'section') return el.closest('.task-group'); // the section and its tasks (D6)
    if (kind !== 'task' && kind !== 'project') return null;
    const task = kind === 'task';
    const root = task ? el.closest('.task-list') : $('project-tree');
    if (!root) return null;
    const cls = task ? 'subtasks' : 'project-children';
    const indent = task ? TASK_INDENT : PROJECT_INDENT;
    const depth = depthIn(el, root, cls);
    const mark = (el.querySelector(task ? '.task-check' : '.project-icon, .status-dot') || el).getBoundingClientRect();
    this.dragInfo = { depth, mark: mark.left + mark.width / 2 - root.getBoundingClientRect().left - depth * indent };
    if (!task) return el.closest('.project-node');
    const tree = el.parentElement;
    return tree.classList.contains('task-tree') && tree.firstElementChild === el ? tree : el;
  }

  /** The tasks a drag moves: the selection when the dragged task is in it. */
  dragIds(id) {
    return this.state.selection.has(id) ? this.targetIds() : [id];
  }

  /** Called when a drag ends, dropped or cancelled. */
  dragEnded() {
    this.dragInfo = null;
    if (this.renderLater) {
      this.renderLater = false;
      this.render();
    }
  }

  /** The gap line for a task: in any list of the view, at any depth allowed there. */
  taskGap(id, y, pull, previous) {
    const source = document.querySelector(`#tasks .task-row[data-id="${CSS.escape(id)}"]`);
    if (!source || !this.dragInfo) return null;
    const subtree = source.parentElement.classList.contains('task-tree') && source.parentElement.firstElementChild === source
      ? source.parentElement : source;
    let best = null;
    for (const list of document.querySelectorAll('#tasks .task-list[data-drop="list"]')) {
      const rows = gapRows(list.querySelectorAll('.task-row[data-drop="task"]'), list, 'subtasks', subtree);
      const box = list.getBoundingClientRect();
      const gap = nearestGap(listGaps(rows, box.top + box.height / 2), y);
      if (gap && (!best || Math.abs(gap.y - y) < Math.abs(best.gap.y - y))) best = { list, rows, gap, box };
    }
    if (!best) return null;
    const { list, rows, gap, box } = best;
    const raw = this.dragInfo.depth + pull / TASK_INDENT;
    const depth = pickDepth(raw, gap, previous?.place === 'gap' && previous.list === list ? previous.depth : null);
    const left = box.left + this.dragInfo.mark + depth * TASK_INDENT;
    return {
      place: 'gap', list, depth,
      line: { left, top: gap.y, width: box.right - left },
      projectId: list.dataset.projectId, sectionId: list.dataset.sectionId || null,
      ...resolveDrop(rows, gap.index, depth),
    };
  }

  /** The day under y in Upcoming, or the closest one: no dead space between days. */
  nearestDay(y) {
    let best = null;
    let bestDistance = Infinity;
    for (const day of $('tasks').querySelectorAll('[data-drop="list"][data-date]')) {
      const r = day.getBoundingClientRect();
      const distance = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
      if (distance < bestDistance) [best, bestDistance] = [day, distance];
    }
    return best;
  }

  /**
   * Where a task dropped on a day lands among the tasks of that day: they
   * are ordered by time, priority and position (UPCOMING_SORT), so the line
   * follows that order, not the pointer.
   */
  dayLine(id, day) {
    const list = day.querySelector('.task-list');
    const task = engine.state.tasks[id];
    if (!list || !task || !this.dragInfo) return null;
    const moved = { ...task, due_date: withDate(task.due_date, day.dataset.date) };
    const rows = [...list.querySelectorAll('.task-row[data-drop="task"]')]
      .filter((r) => r.dataset.id !== id && engine.state.tasks[r.dataset.id])
      .map((r) => {
        const b = r.getBoundingClientRect();
        return { id: r.dataset.id, depth: 0, top: b.top, bottom: b.bottom };
      });
    const before = rows.filter((r) => UPCOMING_SORT(engine.state.tasks[r.id], moved) < 0).length;
    const box = list.getBoundingClientRect();
    const gap = listGaps(rows, box.top + box.height / 2)[before];
    const left = box.left + this.dragInfo.mark;
    return { left, top: gap.y, width: box.right - left };
  }

  /** The gap line for a project in the sidebar tree. */
  projectGap(id, y, pull, previous) {
    const tree = $('project-tree');
    const source = tree.querySelector(`.project-row[data-id="${CSS.escape(id)}"]`);
    if (!source || !this.dragInfo) return null;
    const rows = gapRows(tree.querySelectorAll('.project-row[data-drop="project"]'), tree, 'project-children', source.closest('.project-node'));
    const box = tree.getBoundingClientRect();
    const gap = nearestGap(listGaps(rows, box.top + 8), y);
    const depth = pickDepth(this.dragInfo.depth + pull / PROJECT_INDENT, gap, previous?.place === 'gap' ? previous.depth : null);
    const left = box.left + this.dragInfo.mark + depth * PROJECT_INDENT;
    return {
      place: 'gap', depth,
      line: { left, top: gap.y, width: box.right - 10 - left },
      ...resolveDrop(rows, gap.index, depth),
    };
  }

  async drop(kind, id, target) {
    if (kind === 'project') return this.moveProject(id, target.parentId, placementOf(target));

    if (kind === 'section') {
      if (target.projectId) return this.moveSection(id, target.projectId, {});
      return this.moveSection(id, '', { [`${target.place}_id`]: target.sectionId });
    }

    const s = this.state;
    const ids = this.dragIds(id);
    if (target.date) return this.rescheduleTasks(ids, target.date);
    if (target.place === 'gap') {
      return this.moveTasks(ids, {
        project_id: target.projectId, section_id: target.sectionId, parent_id: target.parentId, ...placementOf(target),
      });
    }
    const name = target.projectId === 'inbox' ? 'Inbox' : this.findProject(target.projectId)?.name;
    return this.moveTasks(ids, { project_id: target.projectId, section_id: target.sectionId || null }, movedTo(name));
  }

  // -------------------------------------------------------------------------
  // Projects and sections
  // -------------------------------------------------------------------------

  createProject() {
    const name = h('input', { type: 'text', class: 'input', placeholder: 'e.g. Work, Home, Finances', maxLength: 200, autocomplete: 'off' });
    const parent = h('select', { class: 'input' },
      h('option', { value: '' }, 'None (top level)'),
      this.flatProjects().map(({ project, depth }) => h('option', { value: project.id }, `${'  '.repeat(depth)}${project.name}`)));
    if (this.state.view === 'project') parent.value = '';
    const save = async () => {
      if (!name.value.trim()) {
        name.focus();
        return;
      }
      const created = await this.run(() => api.projects.create(name.value.trim(), parent.value || null));
      if (!created) return;
      modal.close();
      this.record(`Project "${created.name}" created`, () => api.projects.remove(created.id), { quiet: true });
      await this.loadProjects();
      await this.switchView('project', created.id);
    };
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        save();
      }
    });
    const modal = openModal({
      title: 'New project',
      className: 'dialog',
      body: [
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Name'), name),
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Inside'), parent),
      ],
      footer: [
        h('button', { type: 'button', class: 'button', onclick: () => modal.close() }, 'Cancel'),
        h('button', { type: 'button', class: 'button primary', onclick: save }, 'Create'),
      ],
    });
  }

  async renameProject(project) {
    const name = await promptDialog('Rename project', { value: project.name, placeholder: 'Project name' });
    if (!name || name === project.name) return;
    if (await this.run(() => api.projects.rename(project.id, name))) {
      this.record('Project renamed', () => api.projects.rename(project.id, project.name));
      await this.loadProjects();
      this.render();
    }
  }

  /** Deletes a project with its subprojects and tasks; undoable, so not confirmed (D1). */
  async deleteProject(project) {
    const saved = projectContents(engine.state, project.id);
    if (await this.run(() => api.projects.remove(project.id)) === undefined) return;
    this.record(`Deleted "${project.name}"`, () => this.restoreProject(saved), { undone: `Restored "${project.name}"` });
    await this.loadProjects();
    const s = this.state;
    if (s.view === 'project' && !this.findProject(s.projectId)) await this.switchView('inbox', null, { force: true });
    else await this.refresh();
  }

  /** Recreates a deleted project (ids kept), its subprojects, sections and tasks. */
  async restoreProject({ place, projects, sections, tasks }) {
    for (const p of projects) {
      await api.projects.create(p.name, p.parent_id, p.id);
      if (p.sort_by && p.sort_by !== 'manual') await api.projects.setSort(p.id, p.sort_by);
    }
    await api.projects.move(place.id, ...projectMoveBack(engine.state, place));
    for (const sec of sections) await api.sections.create(sec.project_id, sec.name, sec.id);
    if (tasks.length) await api.tasks.restore(tasks, []);
  }

  /** Moves a project (drag, J / K / L / H in the sidebar), undoably. */
  async moveProject(id, parentId, placement) {
    const before = projectPlace(engine.state, id);
    if (await this.run(() => api.projects.move(id, parentId, placement)) === undefined) return false;
    if (!sameSpot(before, projectPlace(engine.state, id))) {
      this.record('Project moved', () => api.projects.move(id, ...projectMoveBack(engine.state, before)));
    }
    await this.loadProjects();
    this.render();
    return true;
  }

  async moveSidebarProject(direction) {
    const row = sidebarRows()[this.state.sidebarIndex];
    if (row?.dataset.nav !== 'project') return;
    const project = this.findProject(row.dataset.id);
    const siblings = this.projectSiblings(project.parent_id);
    const index = siblings.findIndex((p) => p.id === project.id);
    let move = null;
    if (direction === 'up' && index > 0) move = [project.parent_id, { before_id: siblings[index - 1].id }];
    if (direction === 'down' && index < siblings.length - 1) move = [project.parent_id, { after_id: siblings[index + 1].id }];
    if (direction === 'indent' && index > 0) move = [siblings[index - 1].id, {}];
    if (direction === 'outdent' && project.parent_id) {
      const parent = this.findProject(project.parent_id);
      move = [parent.parent_id, { after_id: parent.id }];
    }
    if (!move || !await this.moveProject(project.id, ...move)) return;
    this.state.sidebarIndex = sidebarRows().findIndex((r) => r.dataset.id === project.id);
    this.renderSidebarCursor();
  }

  async setSort(sort) {
    const s = this.state;
    const projectId = s.view === 'inbox' ? 'inbox' : s.projectId;
    const before = this.currentSort();
    if (await this.run(() => api.projects.setSort(projectId, sort)) === undefined) return;
    if (before !== sort) this.record('Sort changed', () => api.projects.setSort(projectId, before));
    if (s.view === 'inbox') s.inboxSort = sort;
    else {
      const p = this.findProject(projectId);
      if (p) p.sort_by = sort;
    }
    await this.refresh();
  }

  async addSection() {
    const name = await promptDialog('New section', { placeholder: 'e.g. In progress, Ideas', okText: 'Add' });
    if (!name) return;
    const created = await this.run(() => api.sections.create(this.state.projectId, name));
    if (!created) return;
    this.record(`Section "${created.name}" added`, () => api.sections.remove(created.id), { quiet: true });
    await this.refresh();
  }

  async renameSection(section) {
    const name = await promptDialog('Rename section', { value: section.name, placeholder: 'Section name' });
    if (!name || name === section.name) return;
    if (!await this.run(() => api.sections.rename(section.id, name))) return;
    this.record('Section renamed', () => api.sections.rename(section.id, section.name));
    await this.refresh();
  }

  /** Deletes a section with its tasks; undoable, so not confirmed (D1). */
  async deleteSection(section) {
    const saved = sectionContents(engine.state, section.id);
    if (await this.run(() => api.sections.remove(section.id)) === undefined) return;
    this.record(`Deleted "${section.name}"`, async () => {
      const { place, section: sec, tasks } = saved;
      await api.sections.create(sec.project_id, sec.name, sec.id);
      await api.sections.move(sec.id, ...sectionMoveBack(engine.state, place));
      if (tasks.length) await api.tasks.restore(tasks, []);
    }, { undone: `Restored "${section.name}"` });
    await this.refresh();
  }

  /** Moves a section among its project's sections or to another project, undoably. */
  async moveSection(id, projectId, placement) {
    const before = sectionPlace(engine.state, id);
    if (await this.run(() => api.sections.move(id, projectId, placement)) === undefined) return;
    if (!sameSpot(before, sectionPlace(engine.state, id))) {
      const to = projectId && projectId !== before.project_id ? this.findProject(projectId)?.name : null;
      this.record(to ? `Section moved to ${to}` : 'Section moved',
        () => api.sections.move(id, ...sectionMoveBack(engine.state, before)));
    }
    await this.refresh();
  }

  pickSectionDestination(section) {
    openPicker({
      placeholder: `Move "${section.name}" to…`,
      items: (q) => this.flatProjects().map((x) => x.project)
        .filter((p) => p.id !== this.state.projectId && p.name.toLowerCase().includes(q.toLowerCase()))
        .map((p) => ({
          label: p.name, icon: 'hash', badge: 'Project',
          run: () => this.moveSection(section.id, p.id, {}),
        })),
      emptyText: 'No other project',
    });
  }

  // -------------------------------------------------------------------------
  // Search, CSV, help
  // -------------------------------------------------------------------------

  openSearch() {
    openPicker({
      placeholder: 'Search tasks and projects…',
      emptyText: 'Type to search',
      items: async (q) => {
        if (!q) return [];
        const lower = q.toLowerCase();
        const projects = [{ id: 'inbox', name: 'Inbox' }, ...this.flatProjects().map((x) => x.project)]
          .filter((p) => p.name.toLowerCase().includes(lower))
          .map((p) => ({
            label: p.name, icon: p.id === 'inbox' ? 'inbox' : 'hash', badge: 'Project',
            run: () => (p.id === 'inbox' ? this.switchView('inbox') : this.switchView('project', p.id)),
          }));
        let tasks = [];
        try {
          tasks = await api.search(q);
        } catch (err) {
          this.reportError(err);
        }
        return [...projects, ...tasks.map((t) => ({
          label: t.title, icon: 'check', badge: t.project_id === 'inbox' ? 'Inbox' : t.project_name,
          run: async () => {
            const shown = await (t.project_id === 'inbox' ? this.switchView('inbox') : this.switchView('project', t.project_id));
            if (shown) this.openDetail(t.id);
          },
        }))];
      },
    });
  }

  csvProjectId() {
    return this.state.view === 'project' ? this.state.projectId : 'inbox';
  }

  async exportCSV() {
    const file = await this.run(() => api.projects.exportCSV(this.csvProjectId()));
    if (!file) return;
    const url = URL.createObjectURL(file.blob);
    const link = h('a', { href: url, download: file.filename });
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast(`Exported ${file.filename}`, { type: 'success' });
  }

  importCSV() {
    const input = h('input', { type: 'file', accept: '.csv,text/csv' });
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      const result = await this.run(() => api.projects.importCSV(this.csvProjectId(), file));
      if (!result) return;
      const sections = result.sections_count ? ` and ${result.sections_count} section(s)` : '';
      toast(`Imported ${result.tasks_count} task(s)${sections}`, { type: 'success' });
      await engine.sync();
      await this.loadProjects();
      await this.refresh();
    });
    input.click();
  }

  openHelp() {
    showHelp('Keyboard shortcuts', keyTable(this));
  }

  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  showSetup() {
    closeAllModals({ keepUndismissible: false });
    this.state.auth.authenticated = false;
    this.lockScreen.showSetup();
  }

  showLogin() {
    this.detail.modal = null;
    this.state.auth.authenticated = false;
    this.lockScreen.showLogin();
  }

  async afterLogin() {
    this.state.auth = { ...this.state.auth, has_password: true, authenticated: true };
    await engine.sync();
    if (!engine.ready) {
      this.showFatal(new ApiError('Cannot load your tasks. Check your connection.', 0));
      return;
    }
    await this.loadProjects();
    await this.switchView(this.state.view, this.state.projectId, { force: true });
  }

  /** Before locking: changes not on the server yet are lost, unless synced now. */
  async confirmLock() {
    if (engine.pending) await engine.sync();
    if (!engine.pending) return true;
    return confirmDialog('Unsynced changes',
      `${engine.pending} change(s) have not reached the server yet and will be lost. Lock anyway?`, { okText: 'Lock' });
  }

  showFatal(err) {
    const retry = h('button', { type: 'button', class: 'button primary', onclick: () => { modal.close(); this.boot(); } }, 'Retry');
    const modal = openModal({
      title: 'Get Done is unavailable',
      className: 'dialog',
      dismissible: false,
      body: h('p', { class: 'dialog-message' }, err.message),
      footer: retry,
    });
  }

  // -------------------------------------------------------------------------
  // Static chrome (header, sidebar, status bar)
  // -------------------------------------------------------------------------

  // Phones: a tab bar (Inbox, Upcoming, Projects, Search) instead of the
  // sidebar drawer; the sidebar becomes the Projects page, and a project is
  // a page pushed from it (back: the header button or a swipe from the edge).

  selectTab(id) {
    if (id === 'search') return this.openSearch();
    if (id === 'projects') return this.showProjects();
    return this.switchView(id);
  }

  showProjects() {
    document.body.classList.add('show-projects');
    this.renderTabs();
  }

  renderTabs() {
    const s = this.state;
    const projects = document.body.classList.contains('show-projects') || s.view === 'project';
    this.tabs?.setActive(projects ? 'projects' : s.view);
    document.body.classList.toggle('in-project', s.view === 'project');
  }

  openSidebar() {
    $('sidebar').classList.add('open');
    $('sidebar-backdrop').classList.add('open');
  }

  closeSidebar() {
    $('sidebar').classList.remove('open');
    $('sidebar-backdrop').classList.remove('open');
  }

  bindChrome() {
    const setIcon = (id, name) => $(id).prepend(icon(name));
    setIcon('brand', 'brandLogo');
    setIcon('auth-menu', 'lock');
    setIcon('add-project', 'plus');
    // Phones only: back from a project to the Projects page.
    $('menu-toggle').append(icon('chevronLeft'), h('span', { class: 'back-label' }, 'Projects'));
    setIcon('sort-button', 'sort');
    setIcon('add-section', 'plus');
    setIcon('delete-project', 'trash');
    setIcon('more-button', 'more');
    setIcon('fab', 'plus');

    $('menu-toggle').addEventListener('click', () => (isMobile() && this.state.view === 'project' ? this.showProjects() : this.openSidebar()));
    this.tabs = tabBar($('tabbar'), [
      { id: 'inbox', label: 'Inbox', icon: 'inbox' },
      { id: 'upcoming', label: 'Upcoming', icon: 'calendar' },
      { id: 'projects', label: 'Projects', icon: 'hash' },
      { id: 'search', label: 'Search', icon: 'search' },
    ], { onSelect: (id) => this.selectTab(id) });
    edgeSwipe($('main'), () => {
      if (isMobile() && this.state.view === 'project') this.showProjects();
    });
    $('sidebar-backdrop').addEventListener('click', () => this.closeSidebar());
    $('add-project').addEventListener('click', () => this.createProject());
    $('auth-menu').addEventListener('click', () => this.lockScreen.menu($('auth-menu')));
    $('sort-button').addEventListener('click', () => openMenu($('sort-button'), Object.entries(SORT_LABELS).map(([sort, label]) => ({
      label, selected: this.currentSort() === sort, run: () => this.setSort(sort),
    })), { title: 'Sort by' }));
    $('add-section').addEventListener('click', () => this.addSection());
    $('delete-project').addEventListener('click', () => {
      const p = this.findProject(this.state.projectId);
      if (p) this.deleteProject(p);
    });
    $('more-button').addEventListener('click', () => {
      const key = (k) => (isMobile() ? undefined : k); // no key hints on phones (D20)
      const items = [
        this.state.selecting
          ? { label: 'Stop selecting', icon: 'close', hint: key('Esc'), run: () => this.clearSelection() }
          : { label: 'Select tasks', icon: 'select', run: () => this.startSelecting() },
        { label: 'Undo', icon: 'undo', hint: key('u'), run: () => this.undo() },
      ];
      if (this.state.view !== 'upcoming') {
        items.push('separator',
          { label: 'Export as CSV', icon: 'download', run: () => this.exportCSV() },
          { label: 'Import a CSV', icon: 'upload', run: () => this.importCSV() });
      }
      openMenu($('more-button'), items);
    });
    // On the Projects page the + adds a project, elsewhere a task.
    $('fab').addEventListener('click', () => (document.body.classList.contains('show-projects') ? this.createProject() : this.openQuickAdd()));
    $('status-help').addEventListener('click', () => this.openHelp());
  }
}

const app = new App();
window.addEventListener('DOMContentLoaded', () => app.start());
