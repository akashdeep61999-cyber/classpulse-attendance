(() => {
  'use strict';

  const STORAGE_KEY = 'classpulse_student_session_v1';
  const now = new Date();
  const state = {
    session: null,
    studentData: null,
    viewMode: 'table',
    calYear: now.getFullYear(),
    calMonth: now.getMonth(),
    selectedCalDate: '',
    activeRequestRecordId: ''
  };

  function calcTargetText(present, total) {
    if (total === 0) return 'No lectures recorded yet';
    const pct = (present / total) * 100;
    if (pct >= 75) {
      const canMiss = Math.max(0, Math.floor(present / 0.75 - total));
      return canMiss > 0
        ? `Safe margin: can miss up to ${canMiss} class${canMiss === 1 ? '' : 'es'} and stay ≥ 75%`
        : 'On the border (75%) — attend the next lecture to keep ≥ 75%';
    }
    const need = Math.max(1, Math.ceil((0.75 * total - present) / 0.25));
    return `Need next ${need} class${need === 1 ? '' : 'es'} in a row to reach 75%`;
  }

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

    const { student, summary, byClass, notices = [], correctionRequests = [] } = data;
    document.getElementById('student-welcome-name').textContent = student.name;
    const classLabel = student.classGroupName ? ` · ${student.classGroupName}` : '';
    document.getElementById('student-welcome-meta').textContent = `Roll No.: ${student.id}${classLabel} · Minimum target: 75%`;
    document.getElementById('stu-overall-target-msg').textContent = calcTargetText(summary.attended, summary.totalSessions);
    document.getElementById('stu-last-updated').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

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

    // Per-subject low attendance alert banner
    const lowSubjects = byClass.filter((c) => c.total > 0 && c.percentage < 75);
    const alertBanner = document.getElementById('stu-low-alert-banner');
    if (lowSubjects.length > 0) {
      alertBanner.innerHTML = `<strong>Attendance Alert (&lt; 75%):</strong> ${lowSubjects.map((c) => `${escapeHtml(c.classCode)} (${c.percentage}%)`).join(', ')}. Attend upcoming classes to meet the 75% requirement.`;
      alertBanner.classList.remove('hidden');
    } else {
      alertBanner.classList.add('hidden');
    }

    // Subject cards with teacher, schedule & target info
    const subjectGrid = document.getElementById('student-subject-grid');
    if (byClass.length === 0) {
      subjectGrid.innerHTML = `<div class="card"><p class="muted">No subjects assigned to your class yet.</p></div>`;
    } else {
      subjectGrid.innerHTML = byClass.map((cls) => {
        const pct = cls.total > 0 ? cls.percentage : 0;
        const fillClass = cls.total === 0 ? '' : (pct >= 75 ? '' : (pct >= 60 ? 'warn' : 'danger'));
        const pillClass = cls.total === 0 ? 'neutral' : (pct >= 75 ? 'present' : (pct >= 60 ? 'late' : 'absent'));
        const teacherLabel = Array.isArray(cls.teacherNames) && cls.teacherNames.length
          ? cls.teacherNames.join(', ')
          : 'Faculty TBA';
        const schedLabel = cls.schedule || 'Schedule TBA';
        const targetLabel = calcTargetText(cls.present, cls.total);
        return `
          <div class="subject-card subject-card-clickable" data-select-subject="${escapeHtml(cls.classId)}" title="Click to filter attendance log">
            <div class="subject-top">
              <div>
                <span class="subject-code">${escapeHtml(cls.classCode)}</span>
                <h3 class="subject-name">${escapeHtml(cls.className)}</h3>
                <p class="subject-teacher muted">${escapeHtml(teacherLabel)} · ${escapeHtml(schedLabel)}</p>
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
            <p class="subject-target muted">${escapeHtml(targetLabel)}</p>
          </div>
        `;
      }).join('');
    }

    // Populate filters & simulator options
    const classFilter = document.getElementById('stu-filter-class');
    const prevFilter = classFilter.value;
    classFilter.innerHTML = `<option value="all">All Subjects</option>` + byClass
      .map((c) => `<option value="${escapeHtml(c.classId)}">${escapeHtml(c.classCode)} — ${escapeHtml(c.className)}</option>`)
      .join('');
    if (prevFilter && Array.from(classFilter.options).some((o) => o.value === prevFilter)) {
      classFilter.value = prevFilter;
    }

    const simSelect = document.getElementById('sim-subject-select');
    const prevSim = simSelect.value;
    simSelect.innerHTML = `<option value="overall">Overall (${summary.attended}/${summary.totalSessions})</option>` + byClass
      .map((c) => `<option value="${escapeHtml(c.classId)}">${escapeHtml(c.classCode)} — ${escapeHtml(c.className)} (${c.present}/${c.total})</option>`)
      .join('');
    if (prevSim && Array.from(simSelect.options).some((o) => o.value === prevSim)) {
      simSelect.value = prevSim;
    }

    renderSimulator();
    renderNotices(notices);
    renderMyRequests(correctionRequests);
    renderLogView();
  }

  function renderSimulator() {
    if (!state.studentData) return;
    const targetVal = document.getElementById('sim-subject-select').value;
    const addAttend = Math.max(0, parseInt(document.getElementById('sim-attend-input').value || '0', 10) || 0);
    const addMiss = Math.max(0, parseInt(document.getElementById('sim-miss-input').value || '0', 10) || 0);

    let baseAtt = state.studentData.summary.attended;
    let baseTot = state.studentData.summary.totalSessions;
    let label = 'Overall';

    if (targetVal !== 'overall') {
      const subj = state.studentData.byClass.find((c) => c.classId === targetVal);
      if (subj) {
        baseAtt = subj.present;
        baseTot = subj.total;
        label = `${subj.classCode} — ${subj.className}`;
      }
    }

    const newAtt = baseAtt + addAttend;
    const newTot = baseTot + addAttend + addMiss;
    const projPct = newTot > 0 ? Math.round((newAtt / newTot) * 100) : 0;
    const pillClass = newTot === 0 ? 'neutral' : (projPct >= 75 ? 'present' : (projPct >= 60 ? 'late' : 'absent'));
    const targetLine = calcTargetText(newAtt, newTot);

    document.getElementById('sim-result-box').innerHTML = `
      <div class="sim-result-top">
        <div>
          <span class="muted" style="font-size:0.8rem;">Projected for ${escapeHtml(label)}</span>
          <div><strong>${newAtt} / ${newTot} attended</strong></div>
        </div>
        <span class="status-pill ${pillClass}">${projPct}%</span>
      </div>
      <p class="muted" style="margin-top:6px;">${escapeHtml(targetLine)}</p>
    `;
  }

  function renderNotices(notices) {
    const listEl = document.getElementById('stu-notices-list');
    if (!notices || notices.length === 0) {
      listEl.innerHTML = `<p class="muted">No announcements right now.</p>`;
      return;
    }
    listEl.innerHTML = notices.map((n) => `
      <div class="notice-item">
        <div class="notice-head">
          <strong>${escapeHtml(n.title)}</strong>
          <span class="code-chip">${escapeHtml(n.targetLabel || 'All Classes')}</span>
        </div>
        <p>${escapeHtml(n.message)}</p>
        <p class="muted" style="font-size:0.76rem; margin-top:4px;">Posted by ${escapeHtml(n.authorName)} · ${escapeHtml(new Date(n.createdAt).toLocaleDateString())}</p>
      </div>
    `).join('');
  }

  function renderMyRequests(requests) {
    const card = document.getElementById('stu-my-requests-card');
    const listEl = document.getElementById('stu-my-requests-list');
    if (!requests || requests.length === 0) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    listEl.innerHTML = requests.map((q) => {
      const pill = q.status === 'approved' ? 'present' : (q.status === 'rejected' ? 'absent' : 'late');
      const statusText = q.status === 'approved' ? 'Approved (Marked Present)' : (q.status === 'rejected' ? 'Rejected' : 'Pending Review');
      const timeTag = q.time ? ` · ${formatDisplayTime(q.time)}` : '';
      return `
        <div class="notice-item">
          <div class="notice-head">
            <strong>${escapeHtml(q.classCode)} · ${escapeHtml(formatDisplayDate(q.date))}${escapeHtml(timeTag)}</strong>
            <span class="status-pill ${pill}">${statusText}</span>
          </div>
          <p><strong>Reason:</strong> ${escapeHtml(q.reason)}</p>
          ${q.teacherNote ? `<p class="muted" style="margin-top:4px;"><strong>Teacher Note:</strong> ${escapeHtml(q.teacherNote)}</p>` : ''}
        </div>
      `;
    }).join('');
  }

  function getFilteredHistoryRows() {
    if (!state.studentData) return [];
    const classFilter = document.getElementById('stu-filter-class').value;
    const statusFilter = document.getElementById('stu-filter-status').value;
    const fromDate = document.getElementById('stu-filter-from').value;
    const toDate = document.getElementById('stu-filter-to').value;

    return state.studentData.history.filter((item) => {
      const matchClass = classFilter === 'all' || item.classId === classFilter;
      const matchStatus = statusFilter === 'all' || item.status === statusFilter;
      const matchFrom = !fromDate || item.date >= fromDate;
      const matchTo = !toDate || item.date <= toDate;
      return matchClass && matchStatus && matchFrom && matchTo;
    });
  }

  function renderLogView() {
    document.getElementById('stu-view-table-btn').classList.toggle('active', state.viewMode === 'table');
    document.getElementById('stu-view-calendar-btn').classList.toggle('active', state.viewMode === 'calendar');
    document.getElementById('stu-table-wrap').classList.toggle('hidden', state.viewMode !== 'table');
    document.getElementById('stu-calendar-wrap').classList.toggle('hidden', state.viewMode !== 'calendar');

    if (state.viewMode === 'table') renderHistoryTable();
    else renderCalendarView();
  }

  function renderHistoryTable() {
    if (!state.studentData) return;
    const rows = getFilteredHistoryRows();
    const requests = state.studentData.correctionRequests || [];

    const tbody = document.getElementById('student-history-tbody');
    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding: 28px; color: var(--text-muted);">No attendance records match the selected filters.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows.map((row) => {
      const normalized = row.status === 'absent' ? 'absent' : 'present';
      const label = normalized === 'absent' ? 'Absent' : 'Present';
      const existingReq = row.recordId
        ? requests.find((q) => q.recordId === row.recordId)
        : null;

      let actionHtml = '<span class="muted">—</span>';
      if (existingReq) {
        const pill = existingReq.status === 'approved' ? 'present' : (existingReq.status === 'rejected' ? 'absent' : 'late');
        const txt = existingReq.status === 'approved' ? 'Approved' : (existingReq.status === 'rejected' ? 'Rejected' : 'Requested');
        actionHtml = `<span class="status-pill ${pill}">${txt}</span>`;
      } else if (normalized === 'absent' && row.recordId) {
        actionHtml = `<button type="button" class="btn btn-outline btn-sm" data-request-correction="${escapeHtml(row.recordId)}">Request Review</button>`;
      }

      return `
        <tr>
          <td><strong>${escapeHtml(formatDisplayDate(row.date))}</strong></td>
          <td class="mono">${escapeHtml(row.time ? formatDisplayTime(row.time) : '—')}</td>
          <td><span class="mono">${escapeHtml(row.classCode)}</span> · ${escapeHtml(row.className)}</td>
          <td><span class="status-pill ${normalized}">${label}</span></td>
          <td>${actionHtml}</td>
        </tr>
      `;
    }).join('');
  }

  function renderCalendarView() {
    if (!state.studentData) return;
    const rows = getFilteredHistoryRows();
    const byDate = {};
    rows.forEach((r) => {
      if (!byDate[r.date]) byDate[r.date] = [];
      byDate[r.date].push(r);
    });

    const year = state.calYear;
    const month = state.calMonth;
    const monthStart = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const startWeekday = monthStart.getDay();

    document.getElementById('stu-cal-month-label').textContent = monthStart.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

    const cells = [];
    for (let i = 0; i < startWeekday; i += 1) {
      cells.push('<div class="cal-cell empty"></div>');
    }

    for (let d = 1; d <= daysInMonth; d += 1) {
      const iso = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const dayRows = byDate[iso] || [];
      let stateClass = '';
      if (dayRows.length > 0) {
        const presentCnt = dayRows.filter((r) => r.status !== 'absent').length;
        if (presentCnt === dayRows.length) stateClass = 'cal-all-present';
        else if (presentCnt === 0) stateClass = 'cal-all-absent';
        else stateClass = 'cal-mixed';
      }
      const isSelected = state.selectedCalDate === iso ? 'selected' : '';
      const dotText = dayRows.length > 0 ? `<span class="cal-count">${dayRows.length}</span>` : '';
      cells.push(`
        <button type="button" class="cal-cell ${stateClass} ${isSelected}" data-cal-date="${iso}">
          <span class="cal-day-num">${d}</span>
          ${dotText}
        </button>
      `);
    }

    document.getElementById('stu-cal-grid').innerHTML = cells.join('');

    const detailEl = document.getElementById('stu-cal-day-detail');
    if (!state.selectedCalDate) {
      detailEl.innerHTML = `<p class="muted">Click any highlighted date above to view that day's lectures.</p>`;
      return;
    }
    const selRows = byDate[state.selectedCalDate] || [];
    if (selRows.length === 0) {
      detailEl.innerHTML = `<strong>${escapeHtml(formatDisplayDate(state.selectedCalDate))}</strong><p class="muted">No recorded lectures on this date (for current filters).</p>`;
      return;
    }
    detailEl.innerHTML = `
      <strong>${escapeHtml(formatDisplayDate(state.selectedCalDate))}</strong>
      <div class="cal-day-list">
        ${selRows.map((r) => {
          const norm = r.status === 'absent' ? 'absent' : 'present';
          const timeTag = r.time ? formatDisplayTime(r.time) : '—';
          return `<div class="cal-day-row"><span>${escapeHtml(timeTag)} · <strong>${escapeHtml(r.classCode)}</strong> ${escapeHtml(r.className)}</span><span class="status-pill ${norm}">${norm === 'absent' ? 'Absent' : 'Present'}</span></div>`;
        }).join('')}
      </div>
    `;
  }

  function downloadStudentCSV() {
    if (!state.studentData) return;
    const { student, summary, byClass } = state.studentData;
    const rows = getFilteredHistoryRows();
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

    const lines = [
      ['Student Name', student.name, 'Roll No.', student.id].map(esc).join(','),
      ['Overall Attended', summary.attended, 'Total Lectures', summary.totalSessions, 'Percentage', `${summary.percentage}%`].map(esc).join(','),
      '',
      ['Subject Code', 'Subject Name', 'Teacher', 'Schedule', 'Attended', 'Total', 'Absent', 'Percentage'].map(esc).join(',')
    ];

    byClass.forEach((c) => {
      lines.push([
        c.classCode,
        c.className,
        (c.teacherNames || []).join('; '),
        c.schedule || '',
        c.present,
        c.total,
        c.absent,
        `${c.percentage}%`
      ].map(esc).join(','));
    });

    lines.push('');
    lines.push(['Date', 'Time', 'Subject Code', 'Subject Name', 'Status'].map(esc).join(','));
    rows.forEach((r) => {
      lines.push([
        r.date,
        r.time ? formatDisplayTime(r.time) : '',
        r.classCode,
        r.className,
        r.status === 'absent' ? 'Absent' : 'Present'
      ].map(esc).join(','));
    });

    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${student.id}_Attendance_Report.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Downloaded attendance report');
  }

  document.getElementById('stu-refresh-btn').addEventListener('click', async () => {
    const btn = document.getElementById('stu-refresh-btn');
    await withBtnLoading(btn, 'Refreshing...', async () => {
      try {
        await loadStudentData();
        showToast('Attendance updated');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  document.getElementById('stu-export-btn').addEventListener('click', downloadStudentCSV);
  document.getElementById('stu-print-btn').addEventListener('click', () => window.print());

  document.getElementById('student-subject-grid').addEventListener('click', (e) => {
    const card = e.target.closest('[data-select-subject]');
    if (!card) return;
    document.getElementById('stu-filter-class').value = card.dataset.selectSubject;
    renderLogView();
    document.getElementById('stu-log-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  document.getElementById('sim-subject-select').addEventListener('change', renderSimulator);
  document.getElementById('sim-attend-input').addEventListener('input', renderSimulator);
  document.getElementById('sim-miss-input').addEventListener('input', renderSimulator);

  document.getElementById('stu-filter-class').addEventListener('change', renderLogView);
  document.getElementById('stu-filter-status').addEventListener('change', renderLogView);
  document.getElementById('stu-filter-from').addEventListener('change', renderLogView);
  document.getElementById('stu-filter-to').addEventListener('change', renderLogView);
  document.getElementById('stu-filter-reset').addEventListener('click', () => {
    document.getElementById('stu-filter-class').value = 'all';
    document.getElementById('stu-filter-status').value = 'all';
    document.getElementById('stu-filter-from').value = '';
    document.getElementById('stu-filter-to').value = '';
    state.selectedCalDate = '';
    renderLogView();
  });

  document.getElementById('stu-view-table-btn').addEventListener('click', () => {
    state.viewMode = 'table';
    renderLogView();
  });
  document.getElementById('stu-view-calendar-btn').addEventListener('click', () => {
    state.viewMode = 'calendar';
    renderLogView();
  });

  document.getElementById('stu-cal-prev').addEventListener('click', () => {
    state.calMonth -= 1;
    if (state.calMonth < 0) {
      state.calMonth = 11;
      state.calYear -= 1;
    }
    state.selectedCalDate = '';
    renderCalendarView();
  });
  document.getElementById('stu-cal-next').addEventListener('click', () => {
    state.calMonth += 1;
    if (state.calMonth > 11) {
      state.calMonth = 0;
      state.calYear += 1;
    }
    state.selectedCalDate = '';
    renderCalendarView();
  });
  document.getElementById('stu-cal-grid').addEventListener('click', (e) => {
    const cell = e.target.closest('[data-cal-date]');
    if (!cell) return;
    state.selectedCalDate = cell.dataset.calDate;
    renderCalendarView();
  });

  // Correction / Leave Request Modal
  const reqModal = document.getElementById('stu-correction-modal');
  const reqForm = document.getElementById('stu-correction-form');
  const reqError = document.getElementById('stu-req-error');

  function closeReqModal() {
    reqModal.classList.add('hidden');
    reqForm.reset();
    reqError.classList.add('hidden');
    state.activeRequestRecordId = '';
  }

  document.getElementById('close-stu-req-modal').addEventListener('click', closeReqModal);
  document.getElementById('cancel-stu-req-modal').addEventListener('click', closeReqModal);
  reqModal.addEventListener('click', (e) => {
    if (e.target === reqModal) closeReqModal();
  });

  document.getElementById('student-history-tbody').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-request-correction]');
    if (!btn || !state.studentData) return;
    const recordId = btn.dataset.requestCorrection;
    const row = state.studentData.history.find((h) => h.recordId === recordId);
    if (!row) return;
    state.activeRequestRecordId = recordId;
    const timeTag = row.time ? ` · ${formatDisplayTime(row.time)}` : '';
    document.getElementById('stu-req-modal-sub').textContent = `${row.classCode} — ${row.className} · ${formatDisplayDate(row.date)}${timeTag}`;
    reqForm.reset();
    reqError.classList.add('hidden');
    reqModal.classList.remove('hidden');
  });

  reqForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    reqError.classList.add('hidden');
    const reason = document.getElementById('stu-req-reason').value.trim();
    if (!state.activeRequestRecordId || !reason) return;
    const submitBtn = reqForm.querySelector('[type="submit"]');
    await withBtnLoading(submitBtn, 'Submitting...', async () => {
      try {
        await apiRequest('/api/student/correction-request', {
          method: 'POST',
          body: JSON.stringify({
            studentId: state.session && state.session.user ? state.session.user.id : '',
            recordId: state.activeRequestRecordId,
            reason
          })
        });
        closeReqModal();
        showToast('Review request sent to teacher');
        await loadStudentData();
      } catch (err) {
        reqError.textContent = err.message;
        reqError.classList.remove('hidden');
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
