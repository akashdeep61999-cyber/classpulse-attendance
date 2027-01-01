(() => {
  'use strict';

  const STORAGE_KEY = 'classpulse_student_session_v1';
  const state = {
    session: null,
    studentData: null
  };

  function formatDisplayDate(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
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
    if (!container) return;
    const el = document.createElement('div');
    el.className = `toast${isError ? ' error' : ''}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3200);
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

  const authView = document.getElementById('auth-view');
  const appHeader = document.getElementById('app-header');
  const studentView = document.getElementById('student-view');
  const loginForm = document.getElementById('student-login-form');
  const authError = document.getElementById('student-auth-error');

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    authError.classList.add('hidden');
    const studentId = document.getElementById('student-id-input').value.trim();
    const pin = document.getElementById('student-pin-input').value.trim();
    const submitBtn = loginForm.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Signing in...', async () => {
      try {
        const session = await apiRequest('/api/login', {
          method: 'POST',
          body: JSON.stringify({ role: 'student', studentId, pin })
        });
        state.session = session;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
        await renderPortal();
      } catch (err) {
        authError.textContent = err.message;
        authError.classList.remove('hidden');
      }
    });
  });

  document.getElementById('logout-btn').addEventListener('click', () => {
    state.session = null;
    state.studentData = null;
    localStorage.removeItem(STORAGE_KEY);
    renderPortal();
  });

  // Student Change Password / PIN Modal
  const stuCpModal = document.getElementById('stu-password-modal');
  const stuCpForm = document.getElementById('stu-change-password-form');
  const stuCpError = document.getElementById('stu-cp-error');

  function closeStuCpModal() {
    stuCpModal.classList.add('hidden');
    stuCpForm.reset();
    stuCpError.classList.add('hidden');
  }

  document.getElementById('stu-change-pin-btn').addEventListener('click', () => {
    stuCpForm.reset();
    stuCpError.classList.add('hidden');
    stuCpModal.classList.remove('hidden');
  });
  document.getElementById('close-stu-cp-modal').addEventListener('click', closeStuCpModal);
  document.getElementById('cancel-stu-cp-modal').addEventListener('click', closeStuCpModal);
  stuCpModal.addEventListener('click', (e) => {
    if (e.target === stuCpModal) closeStuCpModal();
  });

  stuCpForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    stuCpError.classList.add('hidden');
    const currentPin = document.getElementById('stu-cp-current').value.trim();
    const newPin = document.getElementById('stu-cp-new').value.trim();
    const confirmPin = document.getElementById('stu-cp-confirm').value.trim();

    if (newPin !== confirmPin) {
      stuCpError.textContent = 'New password/PIN and confirmation do not match.';
      stuCpError.classList.remove('hidden');
      return;
    }

    const submitBtn = stuCpForm.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Updating...', async () => {
      try {
        await apiRequest('/api/student/change-password', {
          method: 'POST',
          body: JSON.stringify({
            studentId: state.session && state.session.user ? state.session.user.id : '',
            currentPin,
            newPin
          })
        });
        closeStuCpModal();
        showToast('Password / PIN updated successfully');
      } catch (err) {
        stuCpError.textContent = err.message;
        stuCpError.classList.remove('hidden');
      }
    });
  });

  async function renderPortal() {
    if (!state.session || state.session.role !== 'student') {
      authView.classList.remove('hidden');
      appHeader.classList.add('hidden');
      studentView.classList.add('hidden');
      return;
    }

    authView.classList.add('hidden');
    appHeader.classList.remove('hidden');
    studentView.classList.remove('hidden');

    document.getElementById('header-user-name').textContent = state.session.user.name;
    document.getElementById('header-user-sub').textContent = `Roll No.: ${state.session.user.id}`;
    await loadStudentData();
  }

  async function loadStudentData() {
    const stuId = state.session.user.id;
    const data = await apiRequest(`/api/student/${encodeURIComponent(stuId)}/attendance`);
    state.studentData = data;

    const { student, summary, byClass } = data;
    document.getElementById('student-welcome-name').textContent = student.name;
    const classLabel = student.classGroupName ? ` · ${student.classGroupName}` : '';
    document.getElementById('student-welcome-meta').textContent = `Roll No.: ${student.id}${classLabel} · Minimum target: 75%`;
    const overallPct = summary.totalSessions > 0 ? summary.percentage : 0;
    document.getElementById('student-overall-pct').textContent = `${overallPct}%`;

    document.getElementById('stu-kpi-attended').textContent = `${summary.attended}/${summary.totalSessions}`;
    document.getElementById('stu-kpi-present').textContent = summary.present;
    document.getElementById('stu-kpi-absent').textContent = summary.absent;

    const arc = document.getElementById('student-ring-arc');
    const radius = 52;
    const circumference = 2 * Math.PI * radius;
    arc.style.strokeDasharray = `${circumference}`;
    arc.style.strokeDashoffset = `${circumference - (overallPct / 100) * circumference}`;
    arc.style.stroke = summary.totalSessions === 0
      ? 'var(--border)'
      : (overallPct >= 75 ? 'var(--green)' : (overallPct >= 60 ? 'var(--amber)' : 'var(--red)'));

    const badge = document.getElementById('student-standing-badge');
    if (summary.totalSessions === 0) {
      badge.className = 'status-pill neutral';
      badge.textContent = 'No Lectures Recorded Yet';
    } else if (overallPct >= 75) {
      badge.className = 'status-pill present';
      badge.textContent = 'Good Standing (≥ 75%)';
    } else {
      badge.className = 'status-pill absent';
      badge.textContent = 'Low Attendance Warning (< 75%)';
    }

    const subjectGrid = document.getElementById('student-subject-grid');
    if (byClass.length === 0) {
      subjectGrid.innerHTML = `<div class="card"><p class="muted">No subjects assigned to your class yet.</p></div>`;
    } else {
      subjectGrid.innerHTML = byClass.map((cls) => {
        const pct = cls.total > 0 ? cls.percentage : 0;
        const fillClass = cls.total === 0 ? '' : (pct >= 75 ? '' : (pct >= 60 ? 'warn' : 'danger'));
        const pillClass = cls.total === 0 ? 'neutral' : (pct >= 75 ? 'present' : (pct >= 60 ? 'late' : 'absent'));
        return `
          <div class="subject-card">
            <div class="subject-top">
              <div>
                <span class="subject-code">${escapeHtml(cls.classCode)}</span>
                <h3 class="subject-name">${escapeHtml(cls.className)}</h3>
              </div>
              <span class="status-pill ${pillClass}">${pct}%</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill ${fillClass}" style="width: ${pct}%"></div>
            </div>
            <div class="subject-meta">
              <span>${cls.present} / ${cls.total} attended</span>
              <span>${cls.absent} absent</span>
            </div>
          </div>
        `;
      }).join('');
    }

    const classFilter = document.getElementById('stu-filter-class');
    classFilter.innerHTML = `<option value="all">All Subjects</option>` + byClass
      .map((c) => `<option value="${escapeHtml(c.classId)}">${escapeHtml(c.classCode)} — ${escapeHtml(c.className)}</option>`)
      .join('');

    renderHistoryTable();
  }

  function renderHistoryTable() {
    if (!state.studentData) return;
    const classFilter = document.getElementById('stu-filter-class').value;
    const statusFilter = document.getElementById('stu-filter-status').value;

    const rows = state.studentData.history.filter((item) => {
      const matchClass = classFilter === 'all' || item.classId === classFilter;
      const matchStatus = statusFilter === 'all' || item.status === statusFilter;
      return matchClass && matchStatus;
    });

    const tbody = document.getElementById('student-history-tbody');
    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding: 28px; color: var(--text-muted);">No attendance records match the selected filters.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows.map((row) => {
      const normalized = row.status === 'absent' ? 'absent' : 'present';
      const label = normalized === 'absent' ? 'Absent' : 'Present';
      return `
        <tr>
          <td><strong>${escapeHtml(formatDisplayDate(row.date))}</strong></td>
          <td class="mono">${escapeHtml(row.time ? formatDisplayTime(row.time) : '—')}</td>
          <td><span class="mono">${escapeHtml(row.classCode)}</span> · ${escapeHtml(row.className)}</td>
          <td><span class="status-pill ${normalized}">${label}</span></td>
        </tr>
      `;
    }).join('');
  }

  document.getElementById('stu-filter-class').addEventListener('change', renderHistoryTable);
  document.getElementById('stu-filter-status').addEventListener('change', renderHistoryTable);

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

  (function init() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) state.session = JSON.parse(saved);
    } catch {
      state.session = null;
    }
    renderPortal();
  })();
})();
