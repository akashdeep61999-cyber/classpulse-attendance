(() => {
  'use strict';

  const STORAGE_KEY = 'classpulse_session_v1';
  const LOCAL_DB_KEY = 'classpulse_local_db_v1';
  const IS_FILE_MODE = window.location.protocol === 'file:';

  const state = {
    session: null,
    teacherData: null,
    adminData: null,
    activeTeacherTab: 'take',
    activeAdminTab: 'overview',
    selectedClassId: '',
    selectedDate: todayISO(),
    selectedTime: currentTimeHHMM(),
    editingRecordId: null,
    forceNewSession: false,
    searchQuery: '',
    adminStudentSearch: '',
    adminStudentGroupFilter: 'all',
    adminSubjectSearch: '',
    adminSubjectGroupFilter: 'all',
    draftEntries: {},
    hasUnsavedChanges: false
  };

  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function currentTimeHHMM() {
    const d = new Date();
    const h = String(d.getHours()).padStart(2, '0');
    const m = String(d.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }

  function formatDisplayTime(hhmm) {
    if (!hhmm) return '';
    const parts = String(hhmm).split(':');
    if (parts.length < 2) return hhmm;
    const h = parseInt(parts[0], 10);
    const m = parts[1];
    if (Number.isNaN(h)) return hhmm;
    const period = h >= 12 ? 'PM' : 'AM';
    const hour12 = h % 12 || 12;
    return `${String(hour12).padStart(2, '0')}:${m} ${period}`;
  }

  function formatDisplayDate(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(message, isError = false) {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = `toast${isError ? ' error' : ''}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3200);
  }

  // Fallback localStorage database when opened via file:// without server.js
  function getLocalDB() {
    const existing = localStorage.getItem(LOCAL_DB_KEY);
    if (existing) {
      const parsed = JSON.parse(existing);
      if (!parsed.admin) parsed.admin = { name: 'Administrator', passcode: 'ADMIN123' };
      if (!Array.isArray(parsed.teachers)) {
        parsed.teachers = [];
        delete parsed.teacher;
      }
      return parsed;
    }
    const seed = {
      admin: { name: 'Administrator', passcode: 'ADMIN123' },
      teachers: [],
      classes: [],
      students: [],
      records: []
    };
    localStorage.setItem(LOCAL_DB_KEY, JSON.stringify(seed));
    return seed;
  }

  function saveLocalDB(db) {
    localStorage.setItem(LOCAL_DB_KEY, JSON.stringify(db));
  }

  function computeLocalStudentStats(db, studentId) {
    const student = db.students.find((s) => s.id.toUpperCase() === studentId.toUpperCase());
    if (!student) return null;
    const enrolled = db.classes.filter((c) => student.classIds.includes(c.id));
    const map = {};
    enrolled.forEach((c) => {
      map[c.id] = { classId: c.id, className: c.name, classCode: c.code, schedule: c.schedule, present: 0, late: 0, absent: 0, total: 0, percentage: 0 };
    });
    const history = [];
    [...db.records].sort((a, b) => b.date.localeCompare(a.date)).forEach((rec) => {
      const entry = rec.entries[student.id];
      if (!entry) return;
      const cls = db.classes.find((c) => c.id === rec.classId);
      history.push({ date: rec.date, classId: rec.classId, classCode: cls ? cls.code : rec.classId, className: cls ? cls.name : rec.classId, status: entry.status, note: entry.note || '' });
      if (map[rec.classId]) {
        map[rec.classId].total += 1;
        map[rec.classId][entry.status] += 1;
      }
    });
    let p = 0, l = 0, a = 0, t = 0;
    const byClass = Object.values(map).map((b) => {
      const att = b.present + b.late;
      b.percentage = b.total ? Math.round((att / b.total) * 100) : 0;
      p += b.present; l += b.late; a += b.absent; t += b.total;
      return b;
    });
    const att = p + l;
    return {
      student: { id: student.id, name: student.name, classIds: student.classIds },
      summary: { totalSessions: t, present: p, late: l, absent: a, attended: att, percentage: t ? Math.round((att / t) * 100) : 0 },
      byClass,
      history
    };
  }

  let activeRequests = 0;
  function beginLoading() {
    activeRequests += 1;
    const loader = document.getElementById('global-loader');
    const pill = document.getElementById('processing-pill');
    if (loader) loader.classList.remove('hidden');
    if (pill) pill.classList.remove('hidden');
  }

  function endLoading() {
    activeRequests = Math.max(0, activeRequests - 1);
    if (activeRequests === 0) {
      const loader = document.getElementById('global-loader');
      const pill = document.getElementById('processing-pill');
      if (loader) loader.classList.add('hidden');
      if (pill) pill.classList.add('hidden');
    }
  }

  async function withBtnLoading(btn, loadingText, fn) {
    if (!btn) return fn();
    if (btn.disabled) return;
    const prevHtml = btn.innerHTML;
    const prevDisabled = btn.disabled;
    btn.disabled = true;
    btn.classList.add('is-loading');
    btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${escapeHtml(loadingText)}</span>`;
    try {
      return await fn();
    } finally {
      btn.classList.remove('is-loading');
      btn.innerHTML = prevHtml;
      btn.disabled = prevDisabled;
    }
  }

  async function apiRequest(url, options = {}) {
    if (!IS_FILE_MODE) {
      beginLoading();
      try {
        const res = await fetch(url, {
          headers: { 'Content-Type': 'application/json' },
          ...options
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Request failed');
        return data;
      } finally {
        endLoading();
      }
    }

    // file:// fallback
    const db = getLocalDB();
    const method = (options.method || 'GET').toUpperCase();
    const body = options.body ? JSON.parse(options.body) : {};

    if (url === '/api/login' && method === 'POST') {
      if (body.role === 'admin') {
        const uname = String(body.username || '').trim().toLowerCase();
        const expected = String(db.admin.username || 'admin').toLowerCase();
        if (!uname || uname !== expected || body.passcode !== db.admin.passcode) {
          throw new Error('Invalid admin username or passcode.');
        }
        return { role: 'admin', user: { username: db.admin.username || 'admin', name: db.admin.name, title: 'Administrator' } };
      }
      if (body.role === 'teacher') {
        const uname = String(body.username || '').trim().toLowerCase();
        const t = db.teachers.find((item) => ((item.username || '').toLowerCase() === uname || item.id.toLowerCase() === uname) && item.passcode === body.passcode);
        if (!t) throw new Error('Invalid teacher username or passcode.');
        return { role: 'teacher', user: { id: t.id, username: t.username, name: t.name, department: t.department, classIds: t.classIds } };
      }
      const stu = db.students.find((s) => s.id.toUpperCase() === String(body.studentId || '').toUpperCase());
      if (!stu || stu.pin !== body.pin) throw new Error('Invalid Roll No. or PIN.');
      return { role: 'student', user: { id: stu.id, name: stu.name } };
    }
    if (url === '/api/teacher/change-password' && method === 'POST') {
      const t = db.teachers.find((x) => x.id.toUpperCase() === String(body.teacherId || '').toUpperCase());
      if (!t || t.passcode !== body.currentPasscode) throw new Error('Current password is incorrect.');
      if (!body.newPasscode || String(body.newPasscode).trim().length < 4) throw new Error('New password must be at least 4 characters.');
      t.passcode = String(body.newPasscode).trim();
      saveLocalDB(db);
      return { ok: true };
    }
    if (url.startsWith('/api/teacher/state')) {
      const qTeacherId = url.includes('teacherId=') ? decodeURIComponent(url.split('teacherId=')[1]) : null;
      const t = (qTeacherId && db.teachers.find((x) => x.id === qTeacherId)) || db.teachers[0];
      const classes = t && t.classIds?.length ? db.classes.filter((c) => t.classIds.includes(c.id)) : db.classes;
      return {
        teacher: { id: t?.id, name: t?.name || 'Faculty', department: t?.department || 'General' },
        classes,
        students: db.students.map((s) => {
          const st = computeLocalStudentStats(db, s.id);
          return { id: s.id, name: s.name, classIds: s.classIds, overallPercentage: st.summary.percentage, totalSessions: st.summary.totalSessions };
        }),
        records: db.records
      };
    }
    if (url === '/api/admin/state') {
      const students = db.students.map((s) => {
        const st = computeLocalStudentStats(db, s.id);
        return { id: s.id, name: s.name, pin: s.pin, classIds: s.classIds, overallPercentage: st.summary.percentage, totalSessions: st.summary.totalSessions, attended: st.summary.attended, absent: st.summary.absent };
      });
      const classes = db.classes.map((c) => {
        const recs = db.records.filter((r) => r.classId === c.id);
        let tot = 0, att = 0;
        recs.forEach((r) => Object.values(r.entries).forEach((e) => { tot += 1; if (e.status === 'present' || e.status === 'late') att += 1; }));
        return {
          ...c,
          enrolledCount: db.students.filter((s) => s.classIds.includes(c.id)).length,
          sessionCount: recs.length,
          attendanceRate: tot ? Math.round((att / tot) * 100) : 100,
          assignedTeachers: db.teachers.filter((t) => t.classIds.includes(c.id)).map((t) => t.name)
        };
      });
      let totalE = 0, totalA = 0;
      db.records.forEach((r) => Object.values(r.entries).forEach((e) => { totalE += 1; if (e.status === 'present' || e.status === 'late') totalA += 1; }));
      const atRiskStudents = students.filter((s) => s.totalSessions > 0 && s.overallPercentage < 75);
      return {
        admin: { name: db.admin.name },
        summary: { totalStudents: students.length, totalTeachers: db.teachers.length, totalClasses: classes.length, totalSessions: db.records.length, schoolRate: totalE ? Math.round((totalA / totalE) * 100) : 100, atRiskCount: atRiskStudents.length },
        teachers: db.teachers,
        classes,
        students,
        atRiskStudents
      };
    }
    if (url === '/api/admin/teachers' && method === 'POST') {
      if (db.teachers.some((t) => t.passcode === body.passcode)) throw new Error('Passcode already in use.');
      const id = `TCH${String(db.teachers.length + 1).padStart(3, '0')}`;
      const t = { id, name: body.name, department: body.department || 'General', passcode: body.passcode, classIds: Array.isArray(body.classIds) ? body.classIds : [] };
      db.teachers.push(t);
      saveLocalDB(db);
      return { ok: true, teacher: t };
    }
    if (url.startsWith('/api/admin/teachers/') && method === 'PATCH') {
      const id = decodeURIComponent(url.replace('/api/admin/teachers/', '')).toUpperCase();
      const t = db.teachers.find((x) => x.id === id);
      if (!t) throw new Error('Teacher not found.');
      if (body.passcode) t.passcode = body.passcode;
      if (Array.isArray(body.classIds)) t.classIds = body.classIds;
      saveLocalDB(db);
      return { ok: true, teacher: t };
    }
    if (url.startsWith('/api/admin/teachers/') && method === 'DELETE') {
      const id = decodeURIComponent(url.replace('/api/admin/teachers/', '')).toUpperCase();
      db.teachers = db.teachers.filter((t) => t.id !== id);
      saveLocalDB(db);
      return { ok: true };
    }
    if (url.startsWith('/api/admin/students/') && method === 'PATCH') {
      const id = decodeURIComponent(url.replace('/api/admin/students/', '')).toUpperCase();
      const s = db.students.find((x) => x.id === id);
      if (!s) throw new Error('Student not found.');
      if (body.pin) s.pin = body.pin;
      saveLocalDB(db);
      return { ok: true, student: s };
    }
    if (url.startsWith('/api/classes/') && method === 'DELETE') {
      const id = decodeURIComponent(url.replace('/api/classes/', '')).toUpperCase();
      db.classes = db.classes.filter((c) => c.id !== id);
      db.students.forEach((s) => { s.classIds = s.classIds.filter((x) => x !== id); });
      db.teachers.forEach((t) => { t.classIds = t.classIds.filter((x) => x !== id); });
      db.records = db.records.filter((r) => r.classId !== id);
      saveLocalDB(db);
      return { ok: true };
    }
    if (url === '/api/attendance' && method === 'POST') {
      const id = body.recordId || (body.time ? `${body.classId}_${body.date}_${body.time}` : `${body.classId}_${body.date}`);
      const rec = { id, classId: body.classId, date: body.date, time: body.time || '', updatedAt: new Date().toISOString(), entries: body.entries };
      const idx = db.records.findIndex((r) => r.id === id);
      if (idx >= 0) db.records[idx] = rec; else db.records.push(rec);
      saveLocalDB(db);
      return { ok: true, record: rec };
    }
    if (url === '/api/students' && method === 'POST') {
      const id = (body.id || `STU${String(db.students.length + 1).padStart(3, '0')}`).toUpperCase();
      if (db.students.some((s) => s.id === id)) throw new Error('Roll No. already exists.');
      const stu = { id, name: body.name, pin: body.pin || '1234', classIds: db.classes.map((c) => c.id) };
      db.students.push(stu);
      saveLocalDB(db);
      return { ok: true, student: stu };
    }
    if (url.startsWith('/api/students/') && method === 'DELETE') {
      const id = url.replace('/api/students/', '').toUpperCase();
      db.students = db.students.filter((s) => s.id !== id);
      saveLocalDB(db);
      return { ok: true };
    }
    if (url === '/api/classes' && method === 'POST') {
      const id = body.code.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const cls = { id, name: body.name, code: body.code.toUpperCase(), schedule: body.schedule || 'Mon - Fri' };
      db.classes.push(cls);
      db.students.forEach((s) => s.classIds.push(id));
      saveLocalDB(db);
      return { ok: true, classItem: cls };
    }
    if (url.startsWith('/api/student/')) {
      const id = decodeURIComponent(url.split('/')[3]);
      return computeLocalStudentStats(db, id);
    }
    throw new Error('Unknown route');
  }

  // DOM Elements
  const authView = document.getElementById('auth-view');
  const appHeader = document.getElementById('app-header');
  const teacherView = document.getElementById('teacher-view');
  const adminView = document.getElementById('admin-view');

  const tabRoleTeacher = document.getElementById('tab-role-teacher');
  const tabRoleAdmin = document.getElementById('tab-role-admin');
  const teacherLoginForm = document.getElementById('teacher-login-form');
  const adminLoginForm = document.getElementById('admin-login-form');

  function switchAuthRole(role) {
    tabRoleTeacher.classList.toggle('active', role === 'teacher');
    tabRoleAdmin.classList.toggle('active', role === 'admin');
    tabRoleTeacher.setAttribute('aria-selected', String(role === 'teacher'));
    tabRoleAdmin.setAttribute('aria-selected', String(role === 'admin'));
    teacherLoginForm.classList.toggle('hidden', role !== 'teacher');
    adminLoginForm.classList.toggle('hidden', role !== 'admin');
  }

  tabRoleTeacher.addEventListener('click', () => switchAuthRole('teacher'));
  tabRoleAdmin.addEventListener('click', () => switchAuthRole('admin'));

  async function performLogin(payload, errorEl, submitBtn) {
    errorEl.classList.add('hidden');
    await withBtnLoading(submitBtn, 'Signing in...', async () => {
      try {
        const session = await apiRequest('/api/login', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        state.session = session;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
        await renderApp();
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.classList.remove('hidden');
      }
    });
  }

  teacherLoginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const username = document.getElementById('teacher-username').value;
    const passcode = document.getElementById('teacher-passcode').value;
    performLogin(
      { role: 'teacher', username, passcode },
      document.getElementById('teacher-auth-error'),
      e.target.querySelector('[type="submit"]')
    );
  });

  adminLoginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const username = document.getElementById('admin-username').value;
    const passcode = document.getElementById('admin-passcode').value;
    performLogin(
      { role: 'admin', username, passcode },
      document.getElementById('admin-auth-error'),
      e.target.querySelector('[type="submit"]')
    );
  });

  document.getElementById('logout-btn').addEventListener('click', () => {
    state.session = null;
    state.teacherData = null;
    state.adminData = null;
    state.hasUnsavedChanges = false;
    localStorage.removeItem(STORAGE_KEY);
    renderApp();
  });

  async function renderApp() {
    if (!state.session || (state.session.role !== 'admin' && state.session.role !== 'teacher')) {
      state.session = null;
      authView.classList.remove('hidden');
      appHeader.classList.add('hidden');
      teacherView.classList.add('hidden');
      adminView.classList.add('hidden');
      return;
    }

    authView.classList.add('hidden');
    appHeader.classList.remove('hidden');

    if (state.session.role === 'admin') {
      teacherView.classList.add('hidden');
      adminView.classList.remove('hidden');
      document.getElementById('change-password-btn').classList.add('hidden');
      document.getElementById('header-role-badge').textContent = 'Admin';
      document.getElementById('header-user-name').textContent = state.session.user.name;
      document.getElementById('header-user-sub').textContent = state.session.user.title || 'Administrator';
      await loadAdminPanel();
    } else {
      adminView.classList.add('hidden');
      teacherView.classList.remove('hidden');
      document.getElementById('change-password-btn').classList.remove('hidden');
      document.getElementById('header-role-badge').textContent = 'Teacher';
      document.getElementById('header-user-name').textContent = state.session.user.name;
      document.getElementById('header-user-sub').textContent = state.session.user.department || 'Faculty';
      await loadTeacherDashboard();
    }
  }

  // ==================== TEACHER DASHBOARD ====================
  async function loadTeacherDashboard() {
    const teacherIdParam = state.session.user.id ? `?teacherId=${encodeURIComponent(state.session.user.id)}` : '';
    const data = await apiRequest(`/api/teacher/state${teacherIdParam}`);
    state.teacherData = data;

    if (!state.selectedClassId || !data.classes.some((c) => c.id === state.selectedClassId)) {
      state.selectedClassId = data.classes[0] ? data.classes[0].id : '';
    }

    populateClassSelectors();
    document.getElementById('take-date-input').value = state.selectedDate;
    const reportTo = document.getElementById('report-to-date');
    if (!reportTo.value) reportTo.value = todayISO();
    loadSessionDraft();
    renderTeacherTabs();
    renderRollCallTable();
    renderHistoryTab();
    renderTeacherRequestsAndNotices();
  }

  function populateClassSelectors() {
    const classes = state.teacherData.classes;
    const takeSelect = document.getElementById('take-class-select');
    const reportSelect = document.getElementById('report-class-filter');
    const exportSelect = document.getElementById('export-class-select');
    const noticeTarget = document.getElementById('notice-target-class');

    const formatLabel = (c) => c.classGroupName
      ? `${c.code} — ${c.name} (${c.classGroupName})`
      : `${c.code} — ${c.name}`;

    if (classes.length === 0) {
      takeSelect.innerHTML = `<option value="">No subjects assigned</option>`;
    } else {
      takeSelect.innerHTML = classes
        .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(formatLabel(c))}</option>`)
        .join('');
      takeSelect.value = state.selectedClassId;
    }
    document.getElementById('save-attendance-btn').disabled = classes.length === 0;

    const allOptions = `<option value="all">All My Subjects</option>` + classes
      .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(formatLabel(c))}</option>`)
      .join('');
    const prevReportVal = reportSelect.value;
    reportSelect.innerHTML = allOptions;
    if (prevReportVal && Array.from(reportSelect.options).some((o) => o.value === prevReportVal)) {
      reportSelect.value = prevReportVal;
    }
    exportSelect.innerHTML = allOptions;
    if (noticeTarget) {
      const prevNoticeTarget = noticeTarget.value;
      noticeTarget.innerHTML = `<option value="">All Students</option>` + classes
        .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(formatLabel(c))}</option>`)
        .join('');
      if (prevNoticeTarget && Array.from(noticeTarget.options).some((o) => o.value === prevNoticeTarget)) {
        noticeTarget.value = prevNoticeTarget;
      }
    }
  }

  function getEnrolledStudents(classId) {
    return state.teacherData.students.filter((s) => s.classIds.includes(classId));
  }

  function loadSessionDraft() {
    const { records } = state.teacherData;
    const record = state.forceNewSession
      ? null
      : (state.editingRecordId
          ? records.find((r) => r.id === state.editingRecordId)
          : records.find((r) => r.classId === state.selectedClassId && r.date === state.selectedDate && (r.time || '') === state.selectedTime));
    const enrolled = getEnrolledStudents(state.selectedClassId);
    const draft = {};

    enrolled.forEach((stu) => {
      const existing = record && record.entries[stu.id];
      const status = existing && existing.status === 'absent' ? 'absent' : 'present';
      draft[stu.id] = { status };
    });

    state.draftEntries = draft;
    if (record) {
      state.editingRecordId = record.id;
      state.selectedTime = record.time || '';
    } else {
      state.editingRecordId = null;
    }
    const timeEl = document.getElementById('take-time-input');
    if (timeEl) timeEl.value = state.selectedTime;
    state.hasUnsavedChanges = false;
    updateUnsavedBanner(Boolean(record), record ? record.updatedAt : null);
  }

  function updateUnsavedBanner(alreadySaved, updatedAt) {
    const banner = document.getElementById('unsaved-banner');
    const hint = document.getElementById('session-status-hint');
    const modeBar = document.getElementById('session-mode-bar');
    const modeLabel = document.getElementById('session-mode-label');
    const newSessionBtn = document.getElementById('new-session-btn');
    const isEditing = Boolean(state.editingRecordId);

    if (newSessionBtn) newSessionBtn.classList.toggle('hidden', !isEditing);
    if (modeBar) modeBar.classList.toggle('is-editing', isEditing);
    if (modeLabel) {
      if (isEditing) {
        const timeStr = state.selectedTime ? ` (${formatDisplayTime(state.selectedTime)})` : '';
        modeLabel.textContent = `Saved session${timeStr} — edit below, or click "+ New Attendance" for another lecture`;
      } else {
        modeLabel.textContent = 'New attendance session — saving will record a new lecture';
      }
    }

    if (state.hasUnsavedChanges) {
      banner.classList.remove('hidden');
      hint.textContent = (alreadySaved || isEditing) ? 'Editing saved session — save to update' : 'New session — not saved yet';
    } else {
      banner.classList.add('hidden');
      hint.textContent = updatedAt ? `Last saved ${new Date(updatedAt).toLocaleString()}` : '';
    }
  }

  function updateKPIs() {
    const entries = Object.values(state.draftEntries);
    const total = entries.length;
    let present = 0;
    let absent = 0;

    entries.forEach((e) => {
      if (e.status === 'absent') absent += 1;
      else present += 1;
    });

    const rate = total > 0 ? Math.round((present / total) * 100) : 0;
    document.getElementById('kpi-total').textContent = total;
    document.getElementById('kpi-present').textContent = present;
    document.getElementById('kpi-absent').textContent = absent;
    document.getElementById('kpi-rate').textContent = `${rate}%`;
  }

  function renderRollCallTable() {
    const tbody = document.getElementById('rollcall-tbody');
    const query = state.searchQuery.trim().toLowerCase();
    const enrolled = getEnrolledStudents(state.selectedClassId).filter((s) => {
      if (!query) return true;
      return s.name.toLowerCase().includes(query) || s.id.toLowerCase().includes(query);
    });

    updateKPIs();

    if (enrolled.length === 0) {
      tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; padding: 28px; color: var(--text-muted);">No matching students found for this subject.</td></tr>`;
      return;
    }

    tbody.innerHTML = enrolled.map((stu) => {
      const entry = state.draftEntries[stu.id] || { status: 'present' };
      const isAbsent = entry.status === 'absent';
      return `
        <tr data-student-id="${escapeHtml(stu.id)}">
          <td class="mono">${escapeHtml(stu.id)}</td>
          <td><strong>${escapeHtml(stu.name)}</strong></td>
          <td>
            <div class="status-toggle-group" role="group" aria-label="Attendance for ${escapeHtml(stu.name)}">
              <button type="button" class="status-btn present ${!isAbsent ? 'active' : ''}" data-status="present">Present</button>
              <button type="button" class="status-btn absent ${isAbsent ? 'active' : ''}" data-status="absent">Absent</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  // Event delegation for roll-call toggles
  document.getElementById('rollcall-tbody').addEventListener('click', (e) => {
    const btn = e.target.closest('.status-btn');
    if (!btn) return;
    const row = btn.closest('tr');
    const stuId = row.dataset.studentId;
    const newStatus = btn.dataset.status;

    state.draftEntries[stuId] = { status: newStatus };

    row.querySelectorAll('.status-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.status === newStatus);
    });
    state.hasUnsavedChanges = true;
    updateUnsavedBanner(false);
    updateKPIs();
  });

  document.getElementById('take-class-select').addEventListener('change', (e) => {
    state.selectedClassId = e.target.value;
    state.editingRecordId = null;
    state.forceNewSession = false;
    loadSessionDraft();
    renderRollCallTable();
  });

  document.getElementById('take-date-input').addEventListener('change', (e) => {
    state.selectedDate = e.target.value || todayISO();
    state.editingRecordId = null;
    state.forceNewSession = false;
    loadSessionDraft();
    renderRollCallTable();
  });

  document.getElementById('take-time-input').addEventListener('change', (e) => {
    state.selectedTime = e.target.value || currentTimeHHMM();
    state.editingRecordId = null;
    state.forceNewSession = false;
    loadSessionDraft();
    renderRollCallTable();
  });

  document.getElementById('new-session-btn').addEventListener('click', () => {
    state.editingRecordId = null;
    state.forceNewSession = true;
    state.selectedTime = currentTimeHHMM();
    loadSessionDraft();
    renderRollCallTable();
    showToast('Ready to mark a new attendance session.');
  });

  document.getElementById('take-search-input').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderRollCallTable();
  });

  function markAll(status) {
    Object.keys(state.draftEntries).forEach((stuId) => {
      state.draftEntries[stuId].status = status;
    });
    state.hasUnsavedChanges = true;
    updateUnsavedBanner(false);
    renderRollCallTable();
  }

  document.getElementById('mark-all-present-btn').addEventListener('click', () => markAll('present'));
  document.getElementById('mark-all-absent-btn').addEventListener('click', () => markAll('absent'));

  document.getElementById('save-attendance-btn').addEventListener('click', async () => {
    const btn = document.getElementById('save-attendance-btn');
    await withBtnLoading(btn, 'Saving...', async () => {
      try {
        const res = await apiRequest('/api/attendance', {
          method: 'POST',
          body: JSON.stringify({
            recordId: state.editingRecordId,
            classId: state.selectedClassId,
            date: state.selectedDate,
            time: state.selectedTime,
            entries: state.draftEntries,
            actorId: state.session && state.session.user ? (state.session.user.id || '') : '',
            actorName: state.session && state.session.user ? (state.session.user.name || 'Teacher') : 'Teacher',
            actorRole: state.session ? state.session.role : 'teacher'
          })
        });
        state.forceNewSession = false;
        state.editingRecordId = res.record ? res.record.id : state.editingRecordId;
        state.hasUnsavedChanges = false;
        const timeLabel = state.selectedTime ? ` at ${formatDisplayTime(state.selectedTime)}` : '';
        showToast(`Attendance saved for ${formatDisplayDate(state.selectedDate)}${timeLabel}`);
        await loadTeacherDashboard();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  // Teacher Tabs
  document.querySelectorAll('[data-teacher-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      state.activeTeacherTab = tabBtn.dataset.teacherTab;
      renderTeacherTabs();
    });
  });

  function renderTeacherTabs() {
    document.querySelectorAll('[data-teacher-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.teacherTab === state.activeTeacherTab);
    });
    ['take', 'history', 'notices'].forEach((t) => {
      document.getElementById(`teacher-tab-${t}`).classList.toggle('hidden', state.activeTeacherTab !== t);
    });
  }

  function renderTeacherRequestsAndNotices() {
    if (!state.teacherData) return;
    const requests = state.teacherData.correctionRequests || [];
    const notices = state.teacherData.notices || [];
    const pendingCount = requests.filter((q) => q.status === 'pending').length;

    const badge = document.getElementById('teacher-req-badge');
    if (badge) {
      badge.textContent = String(pendingCount);
      badge.classList.toggle('hidden', pendingCount === 0);
    }

    const reqList = document.getElementById('teacher-requests-list');
    if (requests.length === 0) {
      reqList.innerHTML = `<p class="muted">No student correction or leave requests yet.</p>`;
    } else {
      reqList.innerHTML = requests.map((q) => {
        const pill = q.status === 'approved' ? 'present' : (q.status === 'rejected' ? 'absent' : 'late');
        const label = q.status === 'approved' ? 'Approved' : (q.status === 'rejected' ? 'Rejected' : 'Pending');
        const timeTag = q.time ? ` · ${formatDisplayTime(q.time)}` : '';
        const actionsHtml = q.status === 'pending'
          ? `
            <div class="req-actions">
              <button type="button" class="btn btn-soft-green btn-sm" data-req-id="${escapeHtml(q.id)}" data-req-action="approved">Approve (Mark Present)</button>
              <button type="button" class="btn btn-soft-red btn-sm" data-req-id="${escapeHtml(q.id)}" data-req-action="rejected">Reject</button>
            </div>
          `
          : (q.teacherNote ? `<p class="muted" style="margin-top:4px;"><strong>Note:</strong> ${escapeHtml(q.teacherNote)}</p>` : '');
        return `
          <div class="notice-item">
            <div class="notice-head">
              <div>
                <strong>${escapeHtml(q.studentName)}</strong> <span class="mono">(${escapeHtml(q.studentId)})</span>
                <p class="muted">${escapeHtml(q.classCode)} · ${escapeHtml(formatDisplayDate(q.date))}${escapeHtml(timeTag)}</p>
              </div>
              <span class="status-pill ${pill}">${label}</span>
            </div>
            <p>${escapeHtml(q.reason)}</p>
            ${actionsHtml}
          </div>
        `;
      }).join('');
    }

    const noticeList = document.getElementById('teacher-notices-list');
    if (notices.length === 0) {
      noticeList.innerHTML = `<p class="muted">No notices posted yet.</p>`;
    } else {
      noticeList.innerHTML = notices.map((n) => `
        <div class="notice-item">
          <div class="notice-head">
            <div>
              <strong>${escapeHtml(n.title)}</strong>
              <span class="code-chip">${escapeHtml(n.targetLabel || 'All Students')}</span>
            </div>
            <button type="button" class="btn btn-danger-ghost btn-sm" data-delete-notice="${escapeHtml(n.id)}">Delete</button>
          </div>
          <p>${escapeHtml(n.message)}</p>
          <p class="muted" style="font-size:0.76rem; margin-top:4px;">By ${escapeHtml(n.authorName)} · ${escapeHtml(new Date(n.createdAt).toLocaleDateString())}</p>
        </div>
      `).join('');
    }
  }

  document.getElementById('teacher-requests-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-req-action]');
    if (!btn) return;
    const reqId = btn.dataset.reqId;
    const status = btn.dataset.reqAction;
    let teacherNote = '';
    if (status === 'rejected') {
      const note = window.prompt('Optional note for student (or leave blank):');
      if (note === null) return;
      teacherNote = note.trim();
    }
    await withBtnLoading(btn, status === 'approved' ? 'Approving...' : 'Rejecting...', async () => {
      try {
        await apiRequest(`/api/teacher/correction-requests/${encodeURIComponent(reqId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status,
            teacherNote,
            actorId: state.session && state.session.user ? (state.session.user.id || '') : '',
            actorName: state.session && state.session.user ? (state.session.user.name || 'Teacher') : 'Teacher'
          })
        });
        showToast(status === 'approved' ? 'Request approved & attendance updated to Present' : 'Request rejected');
        await loadTeacherDashboard();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('teacher-notice-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const classId = document.getElementById('notice-target-class').value;
    const title = document.getElementById('notice-title').value.trim();
    const message = document.getElementById('notice-message').value.trim();
    const submitBtn = e.target.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Posting...', async () => {
      try {
        await apiRequest('/api/notices', {
          method: 'POST',
          body: JSON.stringify({
            title,
            message,
            classId,
            authorId: state.session && state.session.user ? state.session.user.id : '',
            authorName: state.session && state.session.user ? state.session.user.name : 'Faculty',
            authorRole: 'teacher'
          })
        });
        e.target.reset();
        showToast('Notice published');
        await loadTeacherDashboard();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('teacher-notices-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-delete-notice]');
    if (!btn) return;
    const noticeId = btn.dataset.deleteNotice;
    await withBtnLoading(btn, 'Deleting...', async () => {
      try {
        await apiRequest(`/api/notices/${encodeURIComponent(noticeId)}`, { method: 'DELETE' });
        showToast('Notice deleted');
        await loadTeacherDashboard();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  function getFilteredRecordsFromDataset(dataset, { classId, fromDate, toDate }) {
    const allowedIds = new Set((dataset.classes || []).map((c) => c.id));
    return (dataset.records || [])
      .filter((r) => {
        if (!allowedIds.has(r.classId)) return false;
        if (classId && classId !== 'all' && r.classId !== classId) return false;
        if (fromDate && r.date < fromDate) return false;
        if (toDate && r.date > toDate) return false;
        return true;
      })
      .sort((a, b) => {
        const dateCmp = b.date.localeCompare(a.date);
        return dateCmp !== 0 ? dateCmp : String(b.time || '').localeCompare(String(a.time || ''));
      });
  }

  function computeReportRowsFromDataset(dataset, { classId, fromDate, toDate, thresholdMode, customPct }) {
    const filteredRecords = getFilteredRecordsFromDataset(dataset, { classId, fromDate, toDate });
    const students = (dataset.students || []).filter((s) => {
      if (classId && classId !== 'all') return s.classIds.includes(classId);
      return (dataset.classes || []).some((c) => s.classIds.includes(c.id));
    });

    const rows = students.map((stu) => {
      let delivered = 0;
      let attended = 0;
      let present = 0;
      let absent = 0;
      const logs = [];

      filteredRecords.forEach((rec) => {
        const entry = rec.entries[stu.id];
        if (!entry) return;
        delivered += 1;
        const normalizedStatus = entry.status === 'absent' ? 'absent' : 'present';
        if (normalizedStatus === 'present') {
          present += 1;
          attended += 1;
        } else {
          absent += 1;
        }
        const cls = (dataset.classes || []).find((c) => c.id === rec.classId);
        logs.push({
          date: rec.date,
          time: rec.time || '',
          classCode: cls ? cls.code : rec.classId,
          className: cls ? cls.name : rec.classId,
          status: normalizedStatus
        });
      });

      const percentage = delivered > 0 ? Math.round((attended / delivered) * 100) : 0;
      return { id: stu.id, name: stu.name, attended, delivered, present, absent, percentage, logs };
    });

    let limit = null;
    if (thresholdMode === '75') limit = 75;
    else if (thresholdMode === '50') limit = 50;
    else if (thresholdMode === 'custom') {
      const parsed = Number(customPct);
      if (Number.isFinite(parsed) && parsed > 0) limit = parsed;
    }

    const filteredRows = limit === null
      ? rows
      : rows.filter((r) => r.delivered > 0 && r.percentage < limit);

    return { filteredRecords, rows: filteredRows, limit };
  }

  function computeTeacherReportRows(filters) {
    return computeReportRowsFromDataset(state.teacherData || {}, filters);
  }

  function readReportFilterControls(prefix) {
    return {
      classId: document.getElementById(`${prefix}class-filter`).value || 'all',
      fromDate: document.getElementById(`${prefix}from-date`).value || '',
      toDate: document.getElementById(`${prefix}to-date`).value || '',
      thresholdMode: document.getElementById(`${prefix}threshold-mode`).value || 'all',
      customPct: document.getElementById(`${prefix}custom-pct`).value || '65'
    };
  }

  function getReportFilterState() {
    return readReportFilterControls('report-');
  }

  function getAdminReportFilterState() {
    return readReportFilterControls('adm-report-');
  }

  function renderReportResults({ dataset, filters, sessionsListEl, subtitleEl, standingBodyEl }) {
    const { classes } = dataset;
    const { filteredRecords, rows, limit } = computeReportRowsFromDataset(dataset, filters);

    if (filteredRecords.length === 0) {
      sessionsListEl.innerHTML = `<p class="muted">No attendance sessions match this date/subject filter.</p>`;
    } else {
      sessionsListEl.innerHTML = filteredRecords.map((rec) => {
        const cls = classes.find((c) => c.id === rec.classId);
        const vals = Object.values(rec.entries);
        const presentCount = vals.filter((v) => v.status === 'present' || v.status === 'late').length;
        const pct = vals.length ? Math.round((presentCount / vals.length) * 100) : 0;
        const timeTag = rec.time ? ` · ${formatDisplayTime(rec.time)}` : '';
        return `
          <div class="session-item" data-record-id="${escapeHtml(rec.id)}" data-class-id="${escapeHtml(rec.classId)}" data-date="${escapeHtml(rec.date)}">
            <div>
              <strong>${escapeHtml(cls ? cls.code : rec.classId)} · ${escapeHtml(formatDisplayDate(rec.date))}${escapeHtml(timeTag)}</strong>
              <p class="muted">${escapeHtml(cls ? cls.name : '')} — ${presentCount}/${vals.length} attended</p>
            </div>
            <div class="session-item-actions">
              <span class="status-pill ${pct >= 75 ? 'present' : 'absent'}">${pct}%</span>
              <button type="button" class="btn btn-danger-ghost btn-sm" data-delete-record="${escapeHtml(rec.id)}">Delete</button>
            </div>
          </div>
        `;
      }).join('');
    }

    const tillLabel = filters.toDate ? `till ${formatDisplayDate(filters.toDate)}` : 'all dates';
    subtitleEl.textContent = limit === null
      ? `Showing ${rows.length} student(s) (${tillLabel}). Click a row for full log.`
      : `Showing ${rows.length} student(s) below ${limit}% (${tillLabel}). Click a row for full log.`;

    if (rows.length === 0) {
      standingBodyEl.innerHTML = `<tr><td colspan="5" style="text-align:center; padding: 24px; color: var(--text-muted);">No students match the selected filter.</td></tr>`;
      return;
    }

    standingBodyEl.innerHTML = rows.map((s, idx) => {
      const pillClass = s.delivered === 0 ? 'late' : (s.percentage >= 75 ? 'present' : (s.percentage >= 50 ? 'late' : 'absent'));
      const rateText = s.delivered > 0 ? `${s.percentage}%` : 'N/A';
      return `
        <tr class="clickable-row" data-detail-student="${escapeHtml(s.id)}">
          <td class="mono">${idx + 1}</td>
          <td class="mono">${escapeHtml(s.id)}</td>
          <td><strong>${escapeHtml(s.name)}</strong></td>
          <td>${s.attended} / ${s.delivered}</td>
          <td><span class="status-pill ${pillClass}">${rateText}</span></td>
        </tr>
      `;
    }).join('');
  }

  function renderHistoryTab() {
    renderReportResults({
      dataset: state.teacherData,
      filters: getReportFilterState(),
      sessionsListEl: document.getElementById('sessions-list'),
      subtitleEl: document.getElementById('report-summary-subtitle'),
      standingBodyEl: document.getElementById('standing-tbody')
    });
  }

  document.getElementById('report-class-filter').addEventListener('change', renderHistoryTab);
  document.getElementById('report-from-date').addEventListener('change', renderHistoryTab);
  document.getElementById('report-to-date').addEventListener('change', renderHistoryTab);
  document.getElementById('report-threshold-mode').addEventListener('change', (e) => {
    document.getElementById('report-custom-pct-wrap').classList.toggle('hidden', e.target.value !== 'custom');
    renderHistoryTab();
  });
  document.getElementById('report-custom-pct').addEventListener('input', renderHistoryTab);

  document.getElementById('report-reset-btn').addEventListener('click', () => {
    document.getElementById('report-class-filter').value = 'all';
    document.getElementById('report-from-date').value = '';
    document.getElementById('report-to-date').value = todayISO();
    document.getElementById('report-threshold-mode').value = 'all';
    document.getElementById('report-custom-pct-wrap').classList.add('hidden');
    renderHistoryTab();
  });

  document.getElementById('sessions-list').addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-delete-record]');
    if (delBtn) {
      e.stopPropagation();
      const recordId = delBtn.dataset.deleteRecord;
      if (!window.confirm('Delete this recorded attendance session? This cannot be undone.')) return;
      await withBtnLoading(delBtn, 'Deleting...', async () => {
        try {
          const teacherId = state.session && state.session.user ? (state.session.user.id || '') : '';
          const teacherName = state.session && state.session.user ? (state.session.user.name || 'Teacher') : 'Teacher';
          const q = new URLSearchParams({ deletedById: teacherId, deletedByName: teacherName }).toString();
          await apiRequest(`/api/attendance/${encodeURIComponent(recordId)}?${q}`, { method: 'DELETE' });
          if (state.editingRecordId === recordId) {
            state.editingRecordId = null;
            state.forceNewSession = false;
          }
          showToast('Attendance session deleted');
          await loadTeacherDashboard();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      return;
    }

    const item = e.target.closest('.session-item');
    if (!item) return;
    state.selectedClassId = item.dataset.classId;
    state.selectedDate = item.dataset.date;
    state.forceNewSession = false;
    state.editingRecordId = item.dataset.recordId || null;
    state.activeTeacherTab = 'take';
    document.getElementById('take-class-select').value = state.selectedClassId;
    document.getElementById('take-date-input').value = state.selectedDate;
    loadSessionDraft();
    renderTeacherTabs();
    renderRollCallTable();
  });

  // Student Detail Modal (Shared Teacher & Admin view)
  const detailModal = document.getElementById('student-detail-modal');
  function openStudentDetailModal(dataset, filters, stuId) {
    if (!dataset) return;
    const { rows } = computeReportRowsFromDataset(dataset, filters);
    const stu = rows.find((r) => r.id === stuId);
    if (!stu) return;

    document.getElementById('detail-modal-title').textContent = `${stu.name} (${stu.id})`;
    const rangeParts = [];
    if (filters.fromDate) rangeParts.push(`From ${formatDisplayDate(filters.fromDate)}`);
    if (filters.toDate) rangeParts.push(`Till ${formatDisplayDate(filters.toDate)}`);
    document.getElementById('detail-modal-subtitle').textContent = rangeParts.length ? rangeParts.join(' · ') : 'All recorded dates';

    document.getElementById('detail-modal-kpis').innerHTML = `
      <div class="mini-kpi"><span class="kpi-label">Attended / Delivered</span><strong class="kpi-value">${stu.attended}/${stu.delivered}</strong></div>
      <div class="mini-kpi kpi-present"><span class="kpi-label">Present</span><strong class="kpi-value">${stu.present}</strong></div>
      <div class="mini-kpi kpi-absent"><span class="kpi-label">Absent (${stu.percentage}%)</span><strong class="kpi-value">${stu.absent}</strong></div>
    `;

    const tbody = document.getElementById('detail-modal-tbody');
    if (stu.logs.length === 0) {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding: 20px; color: var(--text-muted);">No sessions recorded in this date range.</td></tr>`;
    } else {
      tbody.innerHTML = stu.logs.map((log) => {
        const label = log.status === 'absent' ? 'Absent' : 'Present';
        return `
          <tr>
            <td><strong>${escapeHtml(formatDisplayDate(log.date))}</strong></td>
            <td class="mono">${escapeHtml(log.time ? formatDisplayTime(log.time) : '—')}</td>
            <td><span class="mono">${escapeHtml(log.classCode)}</span> · ${escapeHtml(log.className)}</td>
            <td><span class="status-pill ${escapeHtml(log.status)}">${escapeHtml(label)}</span></td>
          </tr>
        `;
      }).join('');
    }
    detailModal.classList.remove('hidden');
  }

  document.getElementById('standing-tbody').addEventListener('click', (e) => {
    const row = e.target.closest('[data-detail-student]');
    if (!row || !state.teacherData) return;
    openStudentDetailModal(state.teacherData, getReportFilterState(), row.dataset.detailStudent);
  });

  document.getElementById('close-detail-modal').addEventListener('click', () => detailModal.classList.add('hidden'));
  detailModal.addEventListener('click', (e) => {
    if (e.target === detailModal) detailModal.classList.add('hidden');
  });

  // Export Excel Modal & Download
  const exportModal = document.getElementById('export-modal');

  function openExportModal() {
    if (!state.teacherData) return;
    const filters = getReportFilterState();
    document.getElementById('export-class-select').value = filters.classId;
    document.getElementById('export-from-date').value = filters.fromDate;
    document.getElementById('export-to-date').value = filters.toDate || todayISO();
    document.getElementById('export-threshold-mode').value = filters.thresholdMode;
    document.getElementById('export-custom-pct').value = filters.customPct;
    document.getElementById('export-custom-pct-wrap').classList.toggle('hidden', filters.thresholdMode !== 'custom');
    exportModal.classList.remove('hidden');
  }

  function downloadExcelReportFromDataset(dataset, filters) {
    if (!dataset) return;
    const { rows } = computeReportRowsFromDataset(dataset, filters);
    const header = ['Sr. No.', 'Student Name', 'Roll No.', 'Total Lectures Attended', 'Total Lectures Delivered'];
    const dataRows = rows.map((stu, idx) => [
      idx + 1,
      stu.name,
      stu.id,
      stu.attended,
      stu.delivered
    ]);

    const csv = '\uFEFF' + [header, ...dataRows]
      .map((r) => r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
      .join('\n');

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const suffix = filters.toDate || todayISO();
    link.download = `attendance-excel-${suffix}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    showToast(`Exported ${rows.length} student(s) to Excel`);
  }

  function downloadExcelReport(filters) {
    downloadExcelReportFromDataset(state.teacherData, filters);
  }

  document.getElementById('teacher-refresh-btn').addEventListener('click', async () => {
    const btn = document.getElementById('teacher-refresh-btn');
    await withBtnLoading(btn, 'Refreshing...', async () => {
      try {
        await loadTeacherDashboard();
        showToast('Teacher dashboard refreshed');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('open-export-modal-btn').addEventListener('click', openExportModal);
  document.getElementById('report-export-btn').addEventListener('click', () => {
    downloadExcelReport(getReportFilterState());
  });
  document.getElementById('close-export-modal').addEventListener('click', () => exportModal.classList.add('hidden'));
  document.getElementById('cancel-export-modal').addEventListener('click', () => exportModal.classList.add('hidden'));
  exportModal.addEventListener('click', (e) => {
    if (e.target === exportModal) exportModal.classList.add('hidden');
  });

  document.getElementById('export-threshold-mode').addEventListener('change', (e) => {
    document.getElementById('export-custom-pct-wrap').classList.toggle('hidden', e.target.value !== 'custom');
  });

  document.getElementById('export-excel-form').addEventListener('submit', (e) => {
    e.preventDefault();
    downloadExcelReport({
      classId: document.getElementById('export-class-select').value || 'all',
      fromDate: document.getElementById('export-from-date').value || '',
      toDate: document.getElementById('export-to-date').value || '',
      thresholdMode: document.getElementById('export-threshold-mode').value || 'all',
      customPct: document.getElementById('export-custom-pct').value || '65'
    });
    exportModal.classList.add('hidden');
  });

  // ==================== ADMIN PANEL ====================
  function parseBulkText(rawText) {
    const lines = String(rawText || '').split(/\r?\n/);
    const parsed = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let id = '';
      let name = '';
      if (trimmed.includes('\t')) {
        const parts = trimmed.split('\t').map((p) => p.trim()).filter(Boolean);
        id = parts[0] || '';
        name = parts.slice(1).join(' ');
      } else if (trimmed.includes(',')) {
        const parts = trimmed.split(',').map((p) => p.trim()).filter(Boolean);
        id = parts[0] || '';
        name = parts.slice(1).join(' ');
      } else {
        const m = /^(\S+)\s+(.+)$/.exec(trimmed);
        if (m) {
          id = m[1].trim();
          name = m[2].trim();
        } else {
          id = trimmed;
          name = '';
        }
      }
      if (id) {
        parsed.push({ id: id.toUpperCase(), name: name.replace(/\s+/g, ' ').trim() });
      }
    }
    return parsed;
  }

  document.querySelectorAll('[data-admin-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', async () => {
      state.activeAdminTab = tabBtn.dataset.adminTab;
      renderAdminTabs();
      if (state.activeAdminTab === 'overview' || state.activeAdminTab === 'reports' || state.activeAdminTab === 'logs') {
        try {
          await loadAdminPanel();
        } catch (err) {
          showToast(err.message, true);
        }
      }
    });
  });

  document.getElementById('adm-refresh-btn').addEventListener('click', async () => {
    const btn = document.getElementById('adm-refresh-btn');
    await withBtnLoading(btn, 'Refreshing...', async () => {
      try {
        await loadAdminPanel();
        showToast('Admin data refreshed');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  function renderAdminTabs() {
    document.querySelectorAll('[data-admin-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.adminTab === state.activeAdminTab);
    });
    ['overview', 'classgroups', 'classes', 'teachers', 'students', 'reports', 'logs'].forEach((t) => {
      document.getElementById(`admin-tab-${t}`).classList.toggle('hidden', state.activeAdminTab !== t);
    });
  }

  function populateAdminGroupSelects() {
    const groups = state.adminData.classGroups || [];
    const options = groups.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join('');

    const subjGroup = document.getElementById('adm-subject-group');
    const prevSubj = subjGroup.value;
    subjGroup.innerHTML = `<option value="">All Students (No specific class)</option>` + options;
    if (prevSubj) subjGroup.value = prevSubj;

    const singleChecks = document.getElementById('adm-new-student-groups');
    const checkedBefore = new Set(Array.from(singleChecks.querySelectorAll('input[name="newStuGroup"]:checked')).map((el) => el.value));
    if (groups.length === 0) {
      singleChecks.innerHTML = `<p class="muted">No classes yet. Create classes in the Classes tab first.</p>`;
    } else {
      singleChecks.innerHTML = groups.map((g) => `
        <label class="check-pill">
          <input type="checkbox" name="newStuGroup" value="${escapeHtml(g.id)}" ${checkedBefore.has(g.id) ? 'checked' : ''} />
          <span>${escapeHtml(g.name)}</span>
        </label>
      `).join('');
    }

    const bulkGroup = document.getElementById('adm-bulk-group');
    const prevBulk = bulkGroup.value;
    bulkGroup.innerHTML = `<option value="">No specific class</option>` + options;
    if (prevBulk) bulkGroup.value = prevBulk;

    const filterGroup = document.getElementById('adm-student-group-filter');
    const prevFilter = filterGroup.value;
    filterGroup.innerHTML = `<option value="all">All Classes</option>` + options;
    if (prevFilter && Array.from(filterGroup.options).some((o) => o.value === prevFilter)) {
      filterGroup.value = prevFilter;
    }

    const subjFilterGroup = document.getElementById('adm-subject-group-filter');
    const prevSubjFilter = subjFilterGroup.value;
    subjFilterGroup.innerHTML = `<option value="all">All Classes</option>` + options;
    if (prevSubjFilter && Array.from(subjFilterGroup.options).some((o) => o.value === prevSubjFilter)) {
      subjFilterGroup.value = prevSubjFilter;
    }

    const admNoticeGroup = document.getElementById('adm-notice-group');
    if (admNoticeGroup) {
      const prevAdmNotice = admNoticeGroup.value;
      admNoticeGroup.innerHTML = `<option value="">All Classes</option>` + options;
      if (prevAdmNotice && Array.from(admNoticeGroup.options).some((o) => o.value === prevAdmNotice)) {
        admNoticeGroup.value = prevAdmNotice;
      }
    }

    const admReportClass = document.getElementById('adm-report-class-filter');
    if (admReportClass) {
      const allClasses = state.adminData.classes || [];
      const prevAdmRep = admReportClass.value;
      admReportClass.innerHTML = `<option value="all">All Subjects</option>` + allClasses
        .map((c) => {
          const label = c.classGroupName ? `${c.code} — ${c.name} (${c.classGroupName})` : `${c.code} — ${c.name}`;
          return `<option value="${escapeHtml(c.id)}">${escapeHtml(label)}</option>`;
        })
        .join('');
      if (prevAdmRep && Array.from(admReportClass.options).some((o) => o.value === prevAdmRep)) {
        admReportClass.value = prevAdmRep;
      }
    }

    const breakdownGroup = document.getElementById('adm-breakdown-group-filter');
    if (breakdownGroup) {
      const prevBg = breakdownGroup.value;
      breakdownGroup.innerHTML = `<option value="all">All Classes</option>` + options;
      if (prevBg && Array.from(breakdownGroup.options).some((o) => o.value === prevBg)) {
        breakdownGroup.value = prevBg;
      }
    }

    const logClassSelect = document.getElementById('adm-log-class-filter');
    if (logClassSelect) {
      const allClasses = state.adminData.classes || [];
      const prevLogCls = logClassSelect.value;
      logClassSelect.innerHTML = `<option value="all">All Subjects</option>` + allClasses
        .map((c) => {
          const label = c.classGroupName ? `${c.code} — ${c.name} (${c.classGroupName})` : `${c.code} — ${c.name}`;
          return `<option value="${escapeHtml(c.id)}">${escapeHtml(label)}</option>`;
        })
        .join('');
      if (prevLogCls && Array.from(logClassSelect.options).some((o) => o.value === prevLogCls)) {
        logClassSelect.value = prevLogCls;
      }
    }
  }

  function renderAdminReports() {
    if (!state.adminData) return;
    renderReportResults({
      dataset: state.adminData,
      filters: getAdminReportFilterState(),
      sessionsListEl: document.getElementById('adm-sessions-list'),
      subtitleEl: document.getElementById('adm-report-summary-subtitle'),
      standingBodyEl: document.getElementById('adm-standing-tbody')
    });
  }

  function renderAdminAuditLogs() {
    if (!state.adminData) return;
    const logs = state.adminData.auditLogs || [];
    const classFilter = document.getElementById('adm-log-class-filter').value || 'all';
    const actionFilter = document.getElementById('adm-log-action-filter').value || 'all';
    const fromDate = document.getElementById('adm-log-from-date').value || '';
    const toDate = document.getElementById('adm-log-to-date').value || '';
    const q = document.getElementById('adm-log-search').value.trim().toLowerCase();

    const filtered = logs.filter((log) => {
      if (classFilter !== 'all' && log.classId !== classFilter) return false;
      if (actionFilter !== 'all' && log.action !== actionFilter) return false;
      const logDay = String(log.createdAt || '').slice(0, 10);
      if (fromDate && logDay < fromDate && log.date < fromDate) return false;
      if (toDate && logDay > toDate && log.date > toDate) return false;
      if (q) {
        const changesText = (log.changes || []).map((c) => `${c.studentId} ${c.studentName}`).join(' ');
        const hay = `${log.actorName} ${log.classCode} ${log.className} ${log.details} ${changesText}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sub = document.getElementById('adm-log-subtitle');
    if (sub) sub.textContent = `Showing ${filtered.length} modification log entry(s).`;

    const tbody = document.getElementById('adm-audit-logs-tbody');
    if (!tbody) return;
    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding: 26px; color: var(--text-muted);">No audit log entries match the selected filters.</td></tr>`;
      return;
    }

    const actionLabels = {
      created: { text: 'Created', cls: 'present' },
      updated: { text: 'Modified', cls: 'late' },
      approved_request: { text: 'Request Approved', cls: 'present' },
      deleted: { text: 'Deleted', cls: 'absent' },
      restored: { text: 'Restored', cls: 'neutral' }
    };

    tbody.innerHTML = filtered.map((log) => {
      const badge = actionLabels[log.action] || { text: log.action, cls: 'neutral' };
      const timeTag = log.time ? ` · ${formatDisplayTime(log.time)}` : '';
      const changedAt = log.createdAt ? new Date(log.createdAt).toLocaleString() : '—';
      const diffsHtml = Array.isArray(log.changes) && log.changes.length > 0
        ? `<div class="audit-diff-list">${log.changes.slice(0, 12).map((ch) => `<span class="audit-diff-chip"><strong>${escapeHtml(ch.studentId)}</strong> ${escapeHtml(ch.studentName)}: ${escapeHtml(ch.from)} → ${escapeHtml(ch.to)}</span>`).join('')}${log.changes.length > 12 ? `<span class="muted">+${log.changes.length - 12} more</span>` : ''}</div>`
        : '';
      return `
        <tr>
          <td style="white-space:nowrap;">${escapeHtml(changedAt)}</td>
          <td>
            <strong>${escapeHtml(log.actorName || 'User')}</strong>
            <div class="muted" style="font-size:0.75rem;">${escapeHtml((log.actorRole || 'teacher').toUpperCase())}</div>
          </td>
          <td><span class="status-pill ${badge.cls}">${escapeHtml(badge.text)}</span></td>
          <td>
            <strong>${escapeHtml(log.classCode)} — ${escapeHtml(log.className)}</strong>
            <div class="muted" style="font-size:0.78rem;">${escapeHtml(log.classGroupName || '')} · Lecture: ${escapeHtml(formatDisplayDate(log.date))}${escapeHtml(timeTag)}</div>
          </td>
          <td>
            <div>${escapeHtml(log.details)}</div>
            ${diffsHtml}
          </td>
        </tr>
      `;
    }).join('');
  }

  async function loadAdminPanel() {
    const data = await apiRequest('/api/admin/state');
    state.adminData = data;
    const admReportTo = document.getElementById('adm-report-to-date');
    if (admReportTo && !admReportTo.value) admReportTo.value = todayISO();
    populateAdminGroupSelects();
    renderAdminTabs();
    renderAdminOverview();
    renderAdminClassGroups();
    renderAdminClasses();
    renderAdminTeachers();
    renderAdminStudents();
    renderAdminReports();
    renderAdminAuditLogs();
  }

  document.getElementById('adm-log-class-filter').addEventListener('change', renderAdminAuditLogs);
  document.getElementById('adm-log-action-filter').addEventListener('change', renderAdminAuditLogs);
  document.getElementById('adm-log-from-date').addEventListener('change', renderAdminAuditLogs);
  document.getElementById('adm-log-to-date').addEventListener('change', renderAdminAuditLogs);
  document.getElementById('adm-log-search').addEventListener('input', renderAdminAuditLogs);
  document.getElementById('adm-log-reset-btn').addEventListener('click', () => {
    document.getElementById('adm-log-class-filter').value = 'all';
    document.getElementById('adm-log-action-filter').value = 'all';
    document.getElementById('adm-log-from-date').value = '';
    document.getElementById('adm-log-to-date').value = '';
    document.getElementById('adm-log-search').value = '';
    renderAdminAuditLogs();
  });

  document.getElementById('adm-report-class-filter').addEventListener('change', renderAdminReports);
  document.getElementById('adm-report-from-date').addEventListener('change', renderAdminReports);
  document.getElementById('adm-report-to-date').addEventListener('change', renderAdminReports);
  document.getElementById('adm-report-threshold-mode').addEventListener('change', (e) => {
    document.getElementById('adm-report-custom-pct-wrap').classList.toggle('hidden', e.target.value !== 'custom');
    renderAdminReports();
  });
  document.getElementById('adm-report-custom-pct').addEventListener('input', renderAdminReports);
  document.getElementById('adm-report-reset-btn').addEventListener('click', () => {
    document.getElementById('adm-report-class-filter').value = 'all';
    document.getElementById('adm-report-from-date').value = '';
    document.getElementById('adm-report-to-date').value = todayISO();
    document.getElementById('adm-report-threshold-mode').value = 'all';
    document.getElementById('adm-report-custom-pct-wrap').classList.add('hidden');
    renderAdminReports();
  });
  document.getElementById('adm-report-export-btn').addEventListener('click', () => {
    downloadExcelReportFromDataset(state.adminData, getAdminReportFilterState());
  });
  document.getElementById('adm-standing-tbody').addEventListener('click', (e) => {
    const row = e.target.closest('[data-detail-student]');
    if (!row || !state.adminData) return;
    openStudentDetailModal(state.adminData, getAdminReportFilterState(), row.dataset.detailStudent);
  });
  document.getElementById('adm-sessions-list').addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-delete-record]');
    if (!delBtn) return;
    e.stopPropagation();
    const recordId = delBtn.dataset.deleteRecord;
    if (!window.confirm('Delete this recorded attendance session?')) return;
    await withBtnLoading(delBtn, 'Deleting...', async () => {
      try {
        const adminName = state.session && state.session.user ? (state.session.user.name || 'Administrator') : 'Administrator';
        const q = new URLSearchParams({ deletedById: 'ADMIN', deletedByName: adminName }).toString();
        await apiRequest(`/api/attendance/${encodeURIComponent(recordId)}?${q}`, { method: 'DELETE' });
        showToast('Attendance session deleted');
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  function renderAdminOverview() {
    const { summary, atRiskStudents, classes } = state.adminData;
    document.getElementById('adm-kpi-students').textContent = summary.totalStudents;
    document.getElementById('adm-kpi-classgroups').textContent = summary.totalClassGroups;
    document.getElementById('adm-kpi-classes').textContent = summary.totalClasses;
    document.getElementById('adm-kpi-teachers').textContent = summary.totalTeachers;
    document.getElementById('adm-kpi-rate').textContent = `${summary.schoolRate}%`;
    document.getElementById('adm-kpi-risk').textContent = summary.atRiskCount;

    const riskBody = document.getElementById('adm-risk-tbody');
    if (atRiskStudents.length === 0) {
      riskBody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding: 22px; color: var(--text-muted);">No students below 75%.</td></tr>`;
    } else {
      riskBody.innerHTML = atRiskStudents.map((s) => `
        <tr>
          <td class="mono">${escapeHtml(s.id)}</td>
          <td><strong>${escapeHtml(s.name)}</strong></td>
          <td>${s.attended}/${s.totalSessions}</td>
          <td><span class="status-pill absent">${s.overallPercentage}%</span></td>
        </tr>
      `).join('');
    }

    const barsContainer = document.getElementById('adm-class-bars');
    const breakdownGroupFilter = document.getElementById('adm-breakdown-group-filter')
      ? document.getElementById('adm-breakdown-group-filter').value
      : 'all';
    const visibleClasses = classes.filter((c) => breakdownGroupFilter === 'all' || (c.classGroupId || '') === breakdownGroupFilter);

    if (visibleClasses.length === 0) {
      barsContainer.innerHTML = `<p class="muted">${classes.length === 0 ? 'No subjects created yet. Add subjects in the Subjects tab.' : 'No subjects match the selected class filter.'}</p>`;
    } else {
      const byCode = new Map();
      visibleClasses.forEach((c) => {
        const key = (c.code || c.id).toUpperCase();
        if (!byCode.has(key)) byCode.set(key, []);
        byCode.get(key).push(c);
      });

      barsContainer.innerHTML = Array.from(byCode.entries()).map(([code, groupItems]) => {
        if (groupItems.length === 1) {
          const c = groupItems[0];
          const fillClass = c.sessionCount === 0 ? '' : (c.attendanceRate >= 75 ? '' : (c.attendanceRate >= 60 ? 'warn' : 'danger'));
          const pillClass = c.sessionCount === 0 ? 'neutral' : (c.attendanceRate >= 75 ? 'present' : (c.attendanceRate >= 60 ? 'late' : 'absent'));
          const deletedTag = c.deletedCount > 0 ? ` · <span style="color:var(--red-text); font-weight:600;">${c.deletedCount} deleted by teacher</span>` : '';
          return `
            <div class="admin-class-bar-item">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                <div>
                  <strong>${escapeHtml(c.code)} — ${escapeHtml(c.name)}</strong>
                  <p class="muted">${escapeHtml(c.classGroupName)} · ${c.sessionCount} sessions${deletedTag} · Faculty: ${escapeHtml(c.assignedTeachers.join(', ') || 'Unassigned')}</p>
                </div>
                <span class="status-pill ${pillClass}">${c.attendanceRate}%</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill ${fillClass}" style="width: ${c.attendanceRate}%"></div>
              </div>
            </div>
          `;
        }

        const totalSess = groupItems.reduce((sum, x) => sum + x.sessionCount, 0);
        const totalDel = groupItems.reduce((sum, x) => sum + (x.deletedCount || 0), 0);
        const activeItems = groupItems.filter((x) => x.sessionCount > 0);
        const avgRate = activeItems.length > 0
          ? Math.round(activeItems.reduce((sum, x) => sum + x.attendanceRate, 0) / activeItems.length)
          : 0;
        const sumPill = totalSess === 0 ? 'neutral' : (avgRate >= 75 ? 'present' : (avgRate >= 60 ? 'late' : 'absent'));
        const delNote = totalDel > 0 ? ` · <span style="color:var(--red-text); font-weight:600;">${totalDel} deleted</span>` : '';

        return `
          <details class="breakdown-group">
            <summary class="breakdown-group-summary">
              <div>
                <strong>${escapeHtml(code)}</strong>
                <span class="code-chip">${groupItems.length} batches</span>
                <p class="muted">${totalSess} total sessions${delNote} · Click to expand batches</p>
              </div>
              <span class="status-pill ${sumPill}">${avgRate}%</span>
            </summary>
            <div class="breakdown-group-items">
              ${groupItems.map((c) => {
                const subPill = c.sessionCount === 0 ? 'neutral' : (c.attendanceRate >= 75 ? 'present' : (c.attendanceRate >= 60 ? 'late' : 'absent'));
                const deletedTag = c.deletedCount > 0 ? ` · <span style="color:var(--red-text); font-weight:600;">${c.deletedCount} deleted</span>` : '';
                return `
                  <div class="breakdown-subrow">
                    <div>
                      <strong>${escapeHtml(c.classGroupName || c.name)}</strong>
                      <p class="muted" style="font-size:0.78rem;">${c.sessionCount} sessions${deletedTag} · Faculty: ${escapeHtml(c.assignedTeachers.join(', ') || 'Unassigned')}</p>
                    </div>
                    <span class="status-pill ${subPill}">${c.attendanceRate}%</span>
                  </div>
                `;
              }).join('')}
            </div>
          </details>
        `;
      }).join('');
    }

    const deletedList = document.getElementById('adm-deleted-sessions-list');
    const deletedRecords = state.adminData.deletedRecords || [];
    const deletedCountEl = document.getElementById('adm-deleted-count');
    if (deletedCountEl) deletedCountEl.textContent = String(deletedRecords.length);
    if (deletedList) {
      if (deletedRecords.length === 0) {
        deletedList.innerHTML = `<p class="muted">No attendance sessions deleted by teachers.</p>`;
      } else {
        deletedList.innerHTML = deletedRecords.map((d) => {
          const timeTag = d.time ? ` · ${formatDisplayTime(d.time)}` : '';
          return `
            <div class="notice-item">
              <div class="notice-head">
                <div>
                  <strong>${escapeHtml(d.classCode)} — ${escapeHtml(d.className)}</strong>
                  <span class="code-chip">${escapeHtml(d.classGroupName)}</span>
                  <p class="muted">${escapeHtml(formatDisplayDate(d.date))}${escapeHtml(timeTag)} · ${d.presentCount}/${d.totalCount} attended</p>
                </div>
                <div class="subj-actions">
                  <button type="button" class="btn btn-outline btn-sm" data-restore-deleted="${escapeHtml(d.id)}">Restore</button>
                  <button type="button" class="btn btn-danger-ghost btn-sm" data-clear-deleted="${escapeHtml(d.id)}">Clear Log</button>
                </div>
              </div>
              <p class="muted" style="font-size:0.78rem; margin-top:4px;">Deleted by <strong>${escapeHtml(d.deletedByName)}</strong> on ${escapeHtml(new Date(d.deletedAt).toLocaleString())}</p>
            </div>
          `;
        }).join('');
      }
    }

    const latestLogsList = document.getElementById('adm-latest-logs-list');
    const latestLogs = (state.adminData.auditLogs || []).slice(0, 10);
    if (latestLogsList) {
      if (latestLogs.length === 0) {
        latestLogsList.innerHTML = `<p class="muted">No attendance activity recorded yet.</p>`;
      } else {
        const actionLabels = {
          created: { text: 'Created', cls: 'present' },
          updated: { text: 'Modified', cls: 'late' },
          approved_request: { text: 'Request Approved', cls: 'present' },
          deleted: { text: 'Deleted', cls: 'absent' },
          restored: { text: 'Restored', cls: 'neutral' }
        };
        latestLogsList.innerHTML = latestLogs.map((log) => {
          const badge = actionLabels[log.action] || { text: log.action, cls: 'neutral' };
          const timeTag = log.time ? ` · ${formatDisplayTime(log.time)}` : '';
          const changedAt = log.createdAt ? new Date(log.createdAt).toLocaleString() : '—';
          const diffsHtml = Array.isArray(log.changes) && log.changes.length > 0
            ? `<div class="audit-diff-list">${log.changes.slice(0, 6).map((ch) => `<span class="audit-diff-chip"><strong>${escapeHtml(ch.studentId)}</strong> ${escapeHtml(ch.studentName)}: ${escapeHtml(ch.from)} → ${escapeHtml(ch.to)}</span>`).join('')}${log.changes.length > 6 ? `<span class="muted">+${log.changes.length - 6} more</span>` : ''}</div>`
            : '';
          return `
            <div class="notice-item">
              <div class="notice-head">
                <div>
                  <strong>${escapeHtml(log.classCode)} — ${escapeHtml(log.className)}</strong>
                  <p class="muted">Lecture: ${escapeHtml(formatDisplayDate(log.date))}${escapeHtml(timeTag)}</p>
                </div>
                <span class="status-pill ${badge.cls}">${escapeHtml(badge.text)}</span>
              </div>
              <p>${escapeHtml(log.details)}</p>
              ${diffsHtml}
              <p class="muted" style="font-size:0.76rem; margin-top:6px;">By <strong>${escapeHtml(log.actorName || 'User')}</strong> (${escapeHtml(log.actorRole || 'teacher')}) · ${escapeHtml(changedAt)}</p>
            </div>
          `;
        }).join('');
      }
    }

    const noticesList = document.getElementById('adm-notices-list');
    const notices = state.adminData.notices || [];
    if (noticesList) {
      if (notices.length === 0) {
        noticesList.innerHTML = `<p class="muted">No notices published yet.</p>`;
      } else {
        noticesList.innerHTML = notices.map((n) => `
          <div class="notice-item">
            <div class="notice-head">
              <div>
                <strong>${escapeHtml(n.title)}</strong>
                <span class="code-chip">${escapeHtml(n.targetLabel || 'All Classes')}</span>
              </div>
              <button type="button" class="btn btn-danger-ghost btn-sm" data-delete-adm-notice="${escapeHtml(n.id)}">Delete</button>
            </div>
            <p>${escapeHtml(n.message)}</p>
            <p class="muted" style="font-size:0.76rem; margin-top:4px;">By ${escapeHtml(n.authorName)} · ${escapeHtml(new Date(n.createdAt).toLocaleDateString())}</p>
          </div>
        `).join('');
      }
    }
  }

  document.getElementById('adm-notice-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const classGroupId = document.getElementById('adm-notice-group').value;
    const title = document.getElementById('adm-notice-title').value.trim();
    const message = document.getElementById('adm-notice-message').value.trim();
    const submitBtn = e.target.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Publishing...', async () => {
      try {
        await apiRequest('/api/notices', {
          method: 'POST',
          body: JSON.stringify({
            title,
            message,
            classGroupId,
            authorId: 'ADMIN',
            authorName: state.session && state.session.user ? state.session.user.name : 'Administrator',
            authorRole: 'admin'
          })
        });
        e.target.reset();
        showToast('Notice published');
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('adm-open-logs-btn').addEventListener('click', () => {
    state.activeAdminTab = 'logs';
    renderAdminTabs();
    renderAdminAuditLogs();
  });

  document.getElementById('adm-breakdown-group-filter').addEventListener('change', renderAdminOverview);

  document.getElementById('adm-deleted-sessions-list').addEventListener('click', async (e) => {
    const restoreBtn = e.target.closest('[data-restore-deleted]');
    if (restoreBtn) {
      const id = restoreBtn.dataset.restoreDeleted;
      await withBtnLoading(restoreBtn, 'Restoring...', async () => {
        try {
          const actorName = state.session && state.session.user ? (state.session.user.name || 'Administrator') : 'Administrator';
          await apiRequest(`/api/admin/deleted-records/${encodeURIComponent(id)}/restore`, {
            method: 'POST',
            body: JSON.stringify({ actorName })
          });
          showToast('Attendance session restored');
          await loadAdminPanel();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      return;
    }

    const clearBtn = e.target.closest('[data-clear-deleted]');
    if (clearBtn) {
      const id = clearBtn.dataset.clearDeleted;
      await withBtnLoading(clearBtn, 'Clearing...', async () => {
        try {
          await apiRequest(`/api/admin/deleted-records/${encodeURIComponent(id)}`, { method: 'DELETE' });
          showToast('Deleted session log removed');
          await loadAdminPanel();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }
  });

  document.getElementById('adm-notices-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-delete-adm-notice]');
    if (!btn) return;
    const id = btn.dataset.deleteAdmNotice;
    await withBtnLoading(btn, 'Deleting...', async () => {
      try {
        await apiRequest(`/api/notices/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast('Notice deleted');
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  function renderAdminClassGroups() {
    const groups = state.adminData.classGroups || [];
    const listEl = document.getElementById('adm-groups-list');
    if (groups.length === 0) {
      listEl.innerHTML = `<p class="muted">No classes created yet (e.g. B.Tech CSE 5th Sem).</p>`;
      return;
    }
    listEl.innerHTML = groups.map((g) => `
      <div class="class-item">
        <div>
          <strong>${escapeHtml(g.name)}</strong>
          <p class="muted">${g.studentCount} students · ${g.subjectCount} subjects</p>
        </div>
        <button type="button" class="btn btn-danger-ghost" data-delete-group="${escapeHtml(g.id)}">Delete</button>
      </div>
    `).join('');
  }

  document.getElementById('adm-add-group-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('adm-group-name').value.trim();
    const submitBtn = e.target.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Adding...', async () => {
      try {
        const res = await apiRequest('/api/admin/class-groups', {
          method: 'POST',
          body: JSON.stringify({ name })
        });
        e.target.reset();
        showToast(`Created class "${res.classGroup.name}"`);
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('adm-groups-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-delete-group]');
    if (!btn) return;
    const id = btn.dataset.deleteGroup;
    await withBtnLoading(btn, 'Deleting...', async () => {
      try {
        await apiRequest(`/api/admin/class-groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast('Deleted class');
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  function renderAssignSubjectsChecklist() {
    const { teachers, classes } = state.adminData;
    const selectEl = document.getElementById('adm-assign-teacher-select');
    const checksEl = document.getElementById('adm-assign-subject-checks');
    const saveBtn = document.getElementById('adm-save-assign-btn');
    const selectedTeacher = teachers.find((t) => t.id === selectEl.value) || teachers[0];

    if (!selectedTeacher || classes.length === 0) {
      checksEl.innerHTML = `<p class="muted">${!selectedTeacher ? 'Create a teacher first.' : 'No subjects yet. Create subjects in the Subjects tab first.'}</p>`;
      saveBtn.disabled = true;
      return;
    }

    const assignedSet = new Set(selectedTeacher.classIds || []);
    checksEl.innerHTML = classes.map((c) => `
      <label class="check-pill">
        <input type="checkbox" name="assignTeacherSubject" value="${escapeHtml(c.id)}" ${assignedSet.has(c.id) ? 'checked' : ''} />
        <span>${escapeHtml(c.code)} — ${escapeHtml(c.name)} (${escapeHtml(c.classGroupName)})</span>
      </label>
    `).join('');
    saveBtn.disabled = false;
  }

  function renderAdminTeachers() {
    const { teachers, classes } = state.adminData;
    const selectEl = document.getElementById('adm-assign-teacher-select');
    const prevTeacherId = selectEl.value;

    if (teachers.length === 0) {
      selectEl.innerHTML = `<option value="">No teachers available</option>`;
    } else {
      selectEl.innerHTML = teachers
        .map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${escapeHtml(t.id)})</option>`)
        .join('');
      if (prevTeacherId && teachers.some((t) => t.id === prevTeacherId)) {
        selectEl.value = prevTeacherId;
      }
    }
    renderAssignSubjectsChecklist();

    const listEl = document.getElementById('adm-teachers-list');
    if (teachers.length === 0) {
      listEl.innerHTML = `<p class="muted">No teacher accounts added yet.</p>`;
      return;
    }
    listEl.innerHTML = teachers.map((t) => {
      const assignedChips = (t.classIds || []).map((cid) => {
        const subj = classes.find((c) => c.id === cid);
        return `<span class="code-chip">${escapeHtml(subj ? subj.code : cid)}</span>`;
      }).join('');

      return `
        <div class="roster-item">
          <div>
            <strong>${escapeHtml(t.name)}</strong> <span class="mono">(${escapeHtml(t.id)})</span>
            <p class="muted">${escapeHtml(t.department)} · Username: <code>${escapeHtml(t.username || t.id.toLowerCase())}</code> · Passcode: <code>${escapeHtml(t.passcode)}</code></p>
            <div class="badge-list" style="margin-top:6px;">${assignedChips || '<span class="muted">No subjects assigned</span>'}</div>
          </div>
          <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
            <button type="button" class="btn btn-outline btn-sm" data-assign-teacher="${escapeHtml(t.id)}">Assign Subjects</button>
            <button type="button" class="btn btn-outline btn-sm" data-reset-teacher="${escapeHtml(t.id)}">Change Code</button>
            <button type="button" class="btn btn-danger-ghost" data-delete-teacher="${escapeHtml(t.id)}">Remove</button>
          </div>
        </div>
      `;
    }).join('');
  }

  document.getElementById('adm-assign-teacher-select').addEventListener('change', renderAssignSubjectsChecklist);

  document.getElementById('adm-add-teacher-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('adm-teacher-name').value.trim();
    const department = document.getElementById('adm-teacher-dept').value.trim();
    const username = document.getElementById('adm-teacher-username').value.trim();
    const passcode = document.getElementById('adm-teacher-code').value.trim();
    const submitBtn = e.target.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Creating...', async () => {
      try {
        const res = await apiRequest('/api/admin/teachers', {
          method: 'POST',
          body: JSON.stringify({ name, department, username, passcode, classIds: [] })
        });
        e.target.reset();
        showToast(`Created teacher account for ${res.teacher.name}`);
        await loadAdminPanel();
        document.getElementById('adm-assign-teacher-select').value = res.teacher.id;
        renderAssignSubjectsChecklist();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('adm-assign-subjects-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const teacherId = document.getElementById('adm-assign-teacher-select').value;
    if (!teacherId) return;
    const classIds = Array.from(document.querySelectorAll('input[name="assignTeacherSubject"]:checked')).map((el) => el.value);
    const saveBtn = document.getElementById('adm-save-assign-btn');
    await withBtnLoading(saveBtn, 'Saving...', async () => {
      try {
        await apiRequest(`/api/admin/teachers/${encodeURIComponent(teacherId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ classIds })
        });
        showToast(`Updated assigned subjects for ${teacherId}`);
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('adm-teachers-list').addEventListener('click', async (e) => {
    const assignBtn = e.target.closest('[data-assign-teacher]');
    if (assignBtn) {
      const id = assignBtn.dataset.assignTeacher;
      const selectEl = document.getElementById('adm-assign-teacher-select');
      selectEl.value = id;
      renderAssignSubjectsChecklist();
      selectEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    const delBtn = e.target.closest('[data-delete-teacher]');
    if (delBtn) {
      const id = delBtn.dataset.deleteTeacher;
      await withBtnLoading(delBtn, 'Removing...', async () => {
        try {
          await apiRequest(`/api/admin/teachers/${encodeURIComponent(id)}`, { method: 'DELETE' });
          showToast(`Removed teacher ${id}`);
          await loadAdminPanel();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      return;
    }

    const resetBtn = e.target.closest('[data-reset-teacher]');
    if (resetBtn) {
      const id = resetBtn.dataset.resetTeacher;
      const newCode = window.prompt(`Enter new login passcode for ${id}:`);
      if (!newCode || !newCode.trim()) return;
      await withBtnLoading(resetBtn, 'Updating...', async () => {
        try {
          await apiRequest(`/api/admin/teachers/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ passcode: newCode.trim() })
          });
          showToast(`Updated passcode for ${id}`);
          await loadAdminPanel();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }
  });

  function renderAdminStudents() {
    const { students } = state.adminData;
    const q = state.adminStudentSearch.trim().toLowerCase();
    const grpFilter = state.adminStudentGroupFilter;
    const filtered = students.filter((s) => {
      const stuGroups = Array.isArray(s.classGroupIds) ? s.classGroupIds : (s.classGroupId ? [s.classGroupId] : []);
      const matchGroup = grpFilter === 'all' || stuGroups.includes(grpFilter);
      const matchSearch = !q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q);
      return matchGroup && matchSearch;
    });
    const tbody = document.getElementById('adm-students-tbody');

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding: 24px; color: var(--text-muted);">No matching students.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered.map((s) => {
      const pillClass = s.overallPercentage >= 75 ? 'present' : (s.overallPercentage >= 60 ? 'late' : 'absent');
      const groupNames = Array.isArray(s.classGroupNames) && s.classGroupNames.length
        ? s.classGroupNames
        : (s.classGroupName && s.classGroupName !== 'Unassigned' ? [s.classGroupName] : []);
      const groupChips = groupNames.length
        ? groupNames.map((n) => `<span class="code-chip">${escapeHtml(n)}</span>`).join('')
        : '<span class="muted">Unassigned</span>';
      return `
        <tr data-adm-stu="${escapeHtml(s.id)}">
          <td class="mono">${escapeHtml(s.id)}</td>
          <td><strong>${escapeHtml(s.name)}</strong></td>
          <td><div class="badge-list">${groupChips}</div></td>
          <td><input type="text" class="inline-pin-input" value="${escapeHtml(s.pin)}" aria-label="PIN for ${escapeHtml(s.name)}" /></td>
          <td><span class="status-pill ${pillClass}">${s.overallPercentage}%</span></td>
          <td>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button type="button" class="btn btn-outline btn-sm" data-edit-stu-classes="${escapeHtml(s.id)}">Classes</button>
              <button type="button" class="btn btn-outline btn-sm" data-save-pin="${escapeHtml(s.id)}">Save PIN</button>
              <button type="button" class="btn btn-danger-ghost" data-adm-del-stu="${escapeHtml(s.id)}">Remove</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  document.getElementById('adm-student-search').addEventListener('input', (e) => {
    state.adminStudentSearch = e.target.value;
    renderAdminStudents();
  });

  document.getElementById('adm-student-group-filter').addEventListener('change', (e) => {
    state.adminStudentGroupFilter = e.target.value;
    renderAdminStudents();
  });

  document.getElementById('adm-add-student-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const classGroupIds = Array.from(document.querySelectorAll('input[name="newStuGroup"]:checked')).map((el) => el.value);
    const name = document.getElementById('adm-new-student-name').value.trim();
    const id = document.getElementById('adm-new-student-id').value.trim();
    const pin = document.getElementById('adm-new-student-pin').value.trim() || '1234';
    const submitBtn = e.target.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Adding...', async () => {
      try {
        const res = await apiRequest('/api/students', {
          method: 'POST',
          body: JSON.stringify({ name, id, pin, classGroupIds })
        });
        e.target.reset();
        document.getElementById('adm-new-student-pin').value = '1234';
        showToast(`Added student ${res.student.name} (${res.student.id})`);
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  // Bulk Import Students
  document.getElementById('adm-bulk-pin-mode').addEventListener('change', (e) => {
    document.getElementById('adm-bulk-fixed-pin-wrap').classList.toggle('hidden', e.target.value !== 'fixed');
  });

  document.getElementById('adm-bulk-textarea').addEventListener('input', (e) => {
    const parsed = parseBulkText(e.target.value);
    document.getElementById('adm-bulk-count').textContent = `(${parsed.length} detected)`;
  });

  document.getElementById('adm-bulk-student-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const classGroupId = document.getElementById('adm-bulk-group').value;
    const pinMode = document.getElementById('adm-bulk-pin-mode').value;
    const pin = document.getElementById('adm-bulk-pin').value.trim() || '1234';
    const text = document.getElementById('adm-bulk-textarea').value;
    const students = parseBulkText(text);

    if (students.length === 0) {
      showToast('Paste at least one valid line (Roll No. and Name, or Roll No. for existing students).', true);
      return;
    }

    const submitBtn = e.target.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Importing...', async () => {
      try {
        const res = await apiRequest('/api/admin/students/bulk', {
          method: 'POST',
          body: JSON.stringify({ students, pinMode, pin, classGroupId })
        });
        document.getElementById('adm-bulk-textarea').value = '';
        document.getElementById('adm-bulk-count').textContent = '(0 detected)';
        const parts = [];
        if (res.addedCount) parts.push(`Imported ${res.addedCount} new`);
        if (res.updatedCount) parts.push(`updated ${res.updatedCount} existing`);
        if (res.skippedCount) parts.push(`${res.skippedCount} skipped (missing name)`);
        showToast(parts.join(', ') || 'No changes made');
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  const stuClassesModal = document.getElementById('stu-classes-modal');
  let editingClassesStudentId = '';

  function closeStuClassesModal() {
    stuClassesModal.classList.add('hidden');
    editingClassesStudentId = '';
  }

  document.getElementById('close-stu-classes-modal').addEventListener('click', closeStuClassesModal);
  document.getElementById('cancel-stu-classes-modal').addEventListener('click', closeStuClassesModal);
  stuClassesModal.addEventListener('click', (e) => {
    if (e.target === stuClassesModal) closeStuClassesModal();
  });

  document.getElementById('stu-classes-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!editingClassesStudentId) return;
    const classGroupIds = Array.from(document.querySelectorAll('input[name="editStuGroup"]:checked')).map((el) => el.value);
    const submitBtn = e.target.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Saving...', async () => {
      try {
        await apiRequest(`/api/admin/students/${encodeURIComponent(editingClassesStudentId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ classGroupIds })
        });
        showToast(`Updated classes for ${editingClassesStudentId}`);
        closeStuClassesModal();
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('adm-students-tbody').addEventListener('click', async (e) => {
    const classesBtn = e.target.closest('[data-edit-stu-classes]');
    if (classesBtn) {
      const id = classesBtn.dataset.editStuClasses;
      const stu = state.adminData.students.find((s) => s.id === id);
      if (!stu) return;
      editingClassesStudentId = id;
      document.getElementById('stu-classes-modal-title').textContent = `Classes for ${stu.name} (${stu.id})`;
      const currentSet = new Set(Array.isArray(stu.classGroupIds) ? stu.classGroupIds : []);
      const checksEl = document.getElementById('stu-classes-checks');
      if (state.adminData.classGroups.length === 0) {
        checksEl.innerHTML = `<p class="muted">No classes created yet.</p>`;
      } else {
        checksEl.innerHTML = state.adminData.classGroups.map((g) => `
          <label class="check-pill">
            <input type="checkbox" name="editStuGroup" value="${escapeHtml(g.id)}" ${currentSet.has(g.id) ? 'checked' : ''} />
            <span>${escapeHtml(g.name)}</span>
          </label>
        `).join('');
      }
      stuClassesModal.classList.remove('hidden');
      return;
    }

    const saveBtn = e.target.closest('[data-save-pin]');
    if (saveBtn) {
      const id = saveBtn.dataset.savePin;
      const row = saveBtn.closest('tr');
      const pin = row.querySelector('.inline-pin-input').value.trim();
      if (!pin) return showToast('PIN cannot be empty', true);
      try {
        await apiRequest(`/api/admin/students/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ pin })
        });
        showToast(`Updated PIN for ${id}`);
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    const delBtn = e.target.closest('[data-adm-del-stu]');
    if (delBtn) {
      const id = delBtn.dataset.admDelStu;
      try {
        await apiRequest(`/api/students/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast(`Removed student ${id}`);
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  function renderAdminClasses() {
    const { classes } = state.adminData;
    const countEl = document.getElementById('adm-subjects-count');
    if (countEl) countEl.textContent = String(classes.length);

    const listEl = document.getElementById('adm-classes-list');
    if (classes.length === 0) {
      listEl.innerHTML = `<p class="muted">No subjects created yet.</p>`;
      return;
    }

    const q = state.adminSubjectSearch.trim().toLowerCase();
    const groupFilter = state.adminSubjectGroupFilter;
    const filtered = classes.filter((c) => {
      const matchGroup = groupFilter === 'all' || (c.classGroupId || '') === groupFilter;
      const matchQuery = !q ||
        c.code.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        (c.classGroupName || '').toLowerCase().includes(q);
      return matchGroup && matchQuery;
    });

    if (filtered.length === 0) {
      listEl.innerHTML = `<p class="muted">No subjects match the selected filter.</p>`;
      return;
    }

    listEl.innerHTML = filtered.map((c) => `
      <div class="class-item">
        <div>
          <strong>${escapeHtml(c.code)} — ${escapeHtml(c.name)}</strong>
          <p class="muted">${escapeHtml(c.classGroupName)} · ${escapeHtml(c.schedule)} · ${c.enrolledCount} students · ${c.sessionCount} sessions</p>
        </div>
        <div class="subj-actions">
          <button type="button" class="btn btn-outline btn-sm" data-view-subj-students="${escapeHtml(c.id)}">View Students (${c.enrolledCount})</button>
          <button type="button" class="btn btn-danger-ghost" data-delete-class="${escapeHtml(c.id)}">Delete</button>
        </div>
      </div>
    `).join('');
  }

  document.getElementById('adm-subject-group-filter').addEventListener('change', (e) => {
    state.adminSubjectGroupFilter = e.target.value;
    renderAdminClasses();
  });

  document.getElementById('adm-subject-search').addEventListener('input', (e) => {
    state.adminSubjectSearch = e.target.value;
    renderAdminClasses();
  });

  const subjStudentsModal = document.getElementById('subj-students-modal');
  function closeSubjStudentsModal() {
    subjStudentsModal.classList.add('hidden');
  }
  document.getElementById('close-subj-students-modal').addEventListener('click', closeSubjStudentsModal);
  subjStudentsModal.addEventListener('click', (e) => {
    if (e.target === subjStudentsModal) closeSubjStudentsModal();
  });

  document.getElementById('adm-add-class-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const classGroupId = document.getElementById('adm-subject-group').value;
    const code = document.getElementById('adm-class-code').value.trim();
    const name = document.getElementById('adm-class-name').value.trim();
    const schedule = document.getElementById('adm-class-schedule').value.trim() || 'Mon - Fri';
    const submitBtn = e.target.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Adding...', async () => {
      try {
        const res = await apiRequest('/api/classes', {
          method: 'POST',
          body: JSON.stringify({ code, name, schedule, classGroupId })
        });
        e.target.reset();
        showToast(`Created subject ${res.classItem.code}`);
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('adm-classes-list').addEventListener('click', async (e) => {
    const viewBtn = e.target.closest('[data-view-subj-students]');
    if (viewBtn) {
      const id = viewBtn.dataset.viewSubjStudents;
      const subj = state.adminData.classes.find((c) => c.id === id);
      if (!subj) return;
      const enrolled = state.adminData.students.filter((s) => Array.isArray(s.classIds) && s.classIds.includes(id));
      document.getElementById('subj-students-title').textContent = `${subj.code} — ${subj.name}`;
      document.getElementById('subj-students-sub').textContent = `${subj.classGroupName} · ${enrolled.length} enrolled students`;
      const tbody = document.getElementById('subj-students-tbody');
      if (enrolled.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding: 24px; color: var(--text-muted);">No students enrolled in this subject yet.</td></tr>`;
      } else {
        tbody.innerHTML = enrolled.map((s, idx) => `
          <tr>
            <td>${idx + 1}</td>
            <td class="mono">${escapeHtml(s.id)}</td>
            <td><strong>${escapeHtml(s.name)}</strong></td>
            <td>${escapeHtml(s.classGroupName || 'Unassigned')}</td>
          </tr>
        `).join('');
      }
      subjStudentsModal.classList.remove('hidden');
      return;
    }

    const btn = e.target.closest('[data-delete-class]');
    if (!btn) return;
    const id = btn.dataset.deleteClass;
    await withBtnLoading(btn, 'Deleting...', async () => {
      try {
        await apiRequest(`/api/classes/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast(`Deleted subject ${id}`);
        await loadAdminPanel();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  // Teacher Change Password Modal
  const cpModal = document.getElementById('change-password-modal');
  const cpForm = document.getElementById('change-password-form');
  const cpError = document.getElementById('cp-error');

  function closeCpModal() {
    cpModal.classList.add('hidden');
    cpForm.reset();
    cpError.classList.add('hidden');
  }

  document.getElementById('change-password-btn').addEventListener('click', () => {
    cpForm.reset();
    cpError.classList.add('hidden');
    cpModal.classList.remove('hidden');
  });
  document.getElementById('close-cp-modal').addEventListener('click', closeCpModal);
  document.getElementById('cancel-cp-modal').addEventListener('click', closeCpModal);
  cpModal.addEventListener('click', (e) => {
    if (e.target === cpModal) closeCpModal();
  });

  cpForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    cpError.classList.add('hidden');
    const currentPasscode = document.getElementById('cp-current').value.trim();
    const newPasscode = document.getElementById('cp-new').value.trim();
    const confirmPasscode = document.getElementById('cp-confirm').value.trim();

    if (newPasscode !== confirmPasscode) {
      cpError.textContent = 'New password and confirmation do not match.';
      cpError.classList.remove('hidden');
      return;
    }

    const submitBtn = cpForm.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Updating...', async () => {
      try {
        await apiRequest('/api/teacher/change-password', {
          method: 'POST',
          body: JSON.stringify({
            teacherId: state.session && state.session.user ? state.session.user.id : '',
            currentPasscode,
            newPasscode
          })
        });
        closeCpModal();
        showToast('Password updated successfully');
      } catch (err) {
        cpError.textContent = err.message;
        cpError.classList.remove('hidden');
      }
    });
  });

  const EYE_OPEN_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.toggle-pw-btn');
    if (!btn) return;
    const wrap = btn.closest('.password-wrap');
    const input = wrap ? wrap.querySelector('input') : null;
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    btn.innerHTML = show ? EYE_OFF_SVG : EYE_OPEN_SVG;
  });

  // Restore saved session on page load
  (function init() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        state.session = JSON.parse(saved);
      }
    } catch {
      state.session = null;
    }
    renderApp();
  })();
})();
