try {
  require('dotenv').config();
} catch {
  // dotenv is optional if environment variables are provided by the host
}

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const db = require('./db');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin'
};

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
}

function createRateLimiter({ windowMs, max }) {
  const buckets = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of buckets.entries()) {
      if (v.resetAt <= now) buckets.delete(k);
    }
  }, Math.min(windowMs, 5 * 60 * 1000));
  if (timer.unref) timer.unref();

  function getBucket(key) {
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    return entry;
  }

  return {
    consume(key) {
      const entry = getBucket(key);
      entry.count += 1;
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000));
      return {
        allowed: entry.count <= max,
        remaining: Math.max(0, max - entry.count),
        retryAfterSec
      };
    },
    isBlocked(key) {
      const entry = buckets.get(key);
      if (!entry || entry.resetAt <= Date.now()) return { blocked: false, retryAfterSec: 0 };
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000));
      return { blocked: entry.count >= max, retryAfterSec };
    },
    reset(key) {
      buckets.delete(key);
    }
  };
}

const apiLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 180 });
const authIpLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 40 });
const authFailLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 8 });

function sendRateLimited(res, retryAfterSec, message) {
  const mins = Math.max(1, Math.ceil(retryAfterSec / 60));
  return sendJSON(
    res,
    429,
    { error: message || `Too many attempts. Please try again in ${mins} minute(s).` },
    { 'Retry-After': String(retryAfterSec) }
  );
}

function sendJSON(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
  return true;
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2e6) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function getStudentGroupIds(student) {
  if (Array.isArray(student.classGroupIds)) return student.classGroupIds;
  return student.classGroupId ? [student.classGroupId] : [];
}

function subjectsForGroupIds(state, groupIds) {
  if (!Array.isArray(groupIds) || groupIds.length === 0) {
    return state.classes.filter((c) => !c.classGroupId).map((c) => c.id);
  }
  const set = new Set(groupIds);
  return state.classes
    .filter((c) => !c.classGroupId || set.has(c.classGroupId))
    .map((c) => c.id);
}

function computeStudentStats(state, studentId) {
  const student = state.students.find((s) => s.id.toUpperCase() === studentId.toUpperCase());
  if (!student) return null;

  const enrolledSubjects = state.classes.filter((c) => student.classIds.includes(c.id));
  const groupIds = getStudentGroupIds(student);
  const groupNames = groupIds
    .map((gid) => state.classGroups.find((g) => g.id === gid))
    .filter(Boolean)
    .map((g) => g.name);
  const history = [];
  const byClassMap = {};

  enrolledSubjects.forEach((subj) => {
    const teacherNames = state.teachers
      .filter((t) => Array.isArray(t.classIds) && t.classIds.includes(subj.id))
      .map((t) => t.name);
    byClassMap[subj.id] = {
      classId: subj.id,
      className: subj.name,
      classCode: subj.code,
      schedule: subj.schedule,
      teacherNames,
      present: 0,
      late: 0,
      absent: 0,
      total: 0,
      percentage: 0
    };
  });

  const sortedRecords = [...state.records].sort((a, b) => {
    const dateCmp = b.date.localeCompare(a.date);
    return dateCmp !== 0 ? dateCmp : String(b.time || '').localeCompare(String(a.time || ''));
  });

  sortedRecords.forEach((rec) => {
    if (!student.classIds.includes(rec.classId)) return;
    const entry = rec.entries[student.id];
    if (!entry) return;

    const subj = state.classes.find((c) => c.id === rec.classId);
    const status = entry.status === 'absent' ? 'absent' : 'present';
    history.push({
      recordId: rec.id,
      date: rec.date,
      time: rec.time || '',
      classId: rec.classId,
      classCode: subj ? subj.code : rec.classId,
      className: subj ? subj.name : rec.classId,
      status
    });

    if (byClassMap[rec.classId]) {
      const bucket = byClassMap[rec.classId];
      bucket.total += 1;
      if (status === 'present') bucket.present += 1;
      else bucket.absent += 1;
    }
  });

  let totalPresent = 0;
  let totalLate = 0;
  let totalAbsent = 0;
  let totalSessions = 0;

  const byClass = Object.values(byClassMap).map((b) => {
    const attended = b.present + b.late;
    b.percentage = b.total > 0 ? Math.round((attended / b.total) * 100) : 0;
    totalPresent += b.present;
    totalLate += b.late;
    totalAbsent += b.absent;
    totalSessions += b.total;
    return b;
  });

  const overallAttended = totalPresent + totalLate;
  const overallPercentage = totalSessions > 0 ? Math.round((overallAttended / totalSessions) * 100) : 0;

  const notices = (state.notices || [])
    .filter((n) => {
      if (!n.classId && !n.classGroupId) return true;
      if (n.classId && student.classIds.includes(n.classId)) return true;
      if (n.classGroupId && groupIds.includes(n.classGroupId)) return true;
      return false;
    })
    .map((n) => {
      const subj = n.classId ? state.classes.find((c) => c.id === n.classId) : null;
      const grp = n.classGroupId ? state.classGroups.find((g) => g.id === n.classGroupId) : null;
      return {
        ...n,
        targetLabel: subj ? `${subj.code} — ${subj.name}` : (grp ? grp.name : 'All Classes')
      };
    })
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

  const correctionRequests = (state.correctionRequests || [])
    .filter((q) => q.studentId.toUpperCase() === student.id.toUpperCase())
    .map((q) => {
      const subj = state.classes.find((c) => c.id === q.classId);
      return {
        ...q,
        classCode: subj ? subj.code : q.classId,
        className: subj ? subj.name : q.classId
      };
    })
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

  return {
    student: {
      id: student.id,
      name: student.name,
      classGroupId: groupIds[0] || '',
      classGroupIds: groupIds,
      classGroupName: groupNames.join(', '),
      classGroupNames: groupNames,
      classIds: student.classIds
    },
    summary: {
      totalSessions,
      present: totalPresent,
      late: totalLate,
      absent: totalAbsent,
      attended: overallAttended,
      percentage: overallPercentage
    },
    byClass,
    history,
    notices,
    correctionRequests
  };
}

function computeSubjectStats(state, subj) {
  const subjRecords = state.records.filter((r) => r.classId === subj.id);
  const deletedCount = (state.deletedRecords || []).filter((d) => d.classId === subj.id).length;
  let totalEntries = 0;
  let attendedEntries = 0;
  subjRecords.forEach((rec) => {
    Object.values(rec.entries).forEach((e) => {
      totalEntries += 1;
      if (e.status === 'present' || e.status === 'late') attendedEntries += 1;
    });
  });
  const enrolledCount = state.students.filter((s) => s.classIds.includes(subj.id)).length;
  const assignedTeachers = state.teachers.filter((t) => t.classIds.includes(subj.id)).map((t) => t.name);
  const group = state.classGroups.find((g) => g.id === subj.classGroupId);
  return {
    ...subj,
    classGroupName: group ? group.name : 'All Classes',
    enrolledCount,
    sessionCount: subjRecords.length,
    deletedCount,
    attendanceRate: totalEntries > 0 ? Math.round((attendedEntries / totalEntries) * 100) : 0,
    assignedTeachers
  };
}

function parseBulkStudentsText(rawText) {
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

async function handleApi(req, res, parsedUrl) {
  const pathname = parsedUrl.pathname;

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJSON(res, 200, {
      status: 'ok',
      database: db.getStorageMode()
    });
  }

  if (req.method === 'POST' && pathname === '/api/login') {
    const ip = getClientIp(req);
    const ipCheck = authIpLimiter.consume(ip);
    if (!ipCheck.allowed) {
      return sendRateLimited(res, ipCheck.retryAfterSec, 'Too many login requests from this network. Please wait a few minutes.');
    }

    const body = await parseBody(req);
    const state = await db.getFullState();
    const role = body.role;

    if (role === 'admin') {
      const username = String(body.username || '').trim().toLowerCase();
      const code = String(body.passcode || '').trim();
      const failKey = `${ip}:admin:${username || 'unknown'}`;
      const block = authFailLimiter.isBlocked(failKey);
      if (block.blocked) return sendRateLimited(res, block.retryAfterSec);

      const expectedUser = String(state.admin.username || 'admin').toLowerCase();
      if (!username || username !== expectedUser || code !== state.admin.passcode) {
        const failRes = authFailLimiter.consume(failKey);
        if (!failRes.allowed) return sendRateLimited(res, failRes.retryAfterSec);
        return sendJSON(res, 401, { error: 'Invalid admin username or passcode.' });
      }
      authFailLimiter.reset(failKey);
      return sendJSON(res, 200, {
        role: 'admin',
        user: { username: state.admin.username || 'admin', name: state.admin.name, title: 'Administrator' }
      });
    }

    if (role === 'teacher') {
      const username = String(body.username || '').trim().toLowerCase();
      const code = String(body.passcode || '').trim();
      const failKey = `${ip}:teacher:${username || 'unknown'}`;
      const block = authFailLimiter.isBlocked(failKey);
      if (block.blocked) return sendRateLimited(res, block.retryAfterSec);

      const teacher = state.teachers.find((t) => {
        const matchUser = (t.username && t.username.toLowerCase() === username) || t.id.toLowerCase() === username;
        return matchUser && t.passcode === code;
      });
      if (!teacher) {
        const failRes = authFailLimiter.consume(failKey);
        if (!failRes.allowed) return sendRateLimited(res, failRes.retryAfterSec);
        return sendJSON(res, 401, { error: 'Invalid teacher username or passcode.' });
      }
      authFailLimiter.reset(failKey);
      return sendJSON(res, 200, {
        role: 'teacher',
        user: {
          id: teacher.id,
          username: teacher.username,
          name: teacher.name,
          department: teacher.department,
          classIds: teacher.classIds
        }
      });
    }

    if (role === 'student') {
      const studentId = String(body.studentId || '').trim().toUpperCase();
      const pin = String(body.pin || '').trim();
      const failKey = `${ip}:student:${studentId || 'unknown'}`;
      const block = authFailLimiter.isBlocked(failKey);
      if (block.blocked) return sendRateLimited(res, block.retryAfterSec);

      const student = state.students.find((s) => s.id.toUpperCase() === studentId);
      if (!student) {
        const failRes = authFailLimiter.consume(failKey);
        if (!failRes.allowed) return sendRateLimited(res, failRes.retryAfterSec);
        return sendJSON(res, 404, { error: `Roll No. "${studentId}" not found.` });
      }
      if (student.pin !== pin) {
        const failRes = authFailLimiter.consume(failKey);
        if (!failRes.allowed) return sendRateLimited(res, failRes.retryAfterSec);
        return sendJSON(res, 401, { error: 'Incorrect PIN.' });
      }
      authFailLimiter.reset(failKey);
      return sendJSON(res, 200, {
        role: 'student',
        user: { id: student.id, name: student.name }
      });
    }

    return sendJSON(res, 400, { error: 'Invalid role specified.' });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/change-password') {
    const ip = getClientIp(req);
    const ipCheck = authIpLimiter.consume(ip);
    if (!ipCheck.allowed) return sendRateLimited(res, ipCheck.retryAfterSec);

    const body = await parseBody(req);
    const teacherId = String(body.teacherId || '').trim().toUpperCase();
    const currentPasscode = String(body.currentPasscode || '').trim();
    const newPasscode = String(body.newPasscode || '').trim();
    const failKey = `${ip}:teacher-cp:${teacherId || 'unknown'}`;
    const block = authFailLimiter.isBlocked(failKey);
    if (block.blocked) return sendRateLimited(res, block.retryAfterSec);

    if (!teacherId || !currentPasscode || !newPasscode) {
      return sendJSON(res, 400, { error: 'Current password and new password are required.' });
    }
    if (newPasscode.length < 4) {
      return sendJSON(res, 400, { error: 'New password must be at least 4 characters.' });
    }

    const state = await db.getFullState();
    const teacher = state.teachers.find((t) => t.id.toUpperCase() === teacherId);
    if (!teacher) {
      return sendJSON(res, 404, { error: 'Teacher account not found.' });
    }
    if (teacher.passcode !== currentPasscode) {
      const failRes = authFailLimiter.consume(failKey);
      if (!failRes.allowed) return sendRateLimited(res, failRes.retryAfterSec);
      return sendJSON(res, 401, { error: 'Current password is incorrect.' });
    }

    authFailLimiter.reset(failKey);
    teacher.passcode = newPasscode;
    await db.updateTeacher(teacher);
    return sendJSON(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/student/change-password') {
    const ip = getClientIp(req);
    const ipCheck = authIpLimiter.consume(ip);
    if (!ipCheck.allowed) return sendRateLimited(res, ipCheck.retryAfterSec);

    const body = await parseBody(req);
    const studentId = String(body.studentId || '').trim().toUpperCase();
    const currentPin = String(body.currentPin || '').trim();
    const newPin = String(body.newPin || '').trim();
    const failKey = `${ip}:student-cp:${studentId || 'unknown'}`;
    const block = authFailLimiter.isBlocked(failKey);
    if (block.blocked) return sendRateLimited(res, block.retryAfterSec);

    if (!studentId || !currentPin || !newPin) {
      return sendJSON(res, 400, { error: 'Current password/PIN and new password/PIN are required.' });
    }
    if (newPin.length < 4) {
      return sendJSON(res, 400, { error: 'New password/PIN must be at least 4 characters.' });
    }

    const state = await db.getFullState();
    const student = state.students.find((s) => s.id.toUpperCase() === studentId);
    if (!student) {
      return sendJSON(res, 404, { error: 'Student account not found.' });
    }
    if (student.pin !== currentPin) {
      const failRes = authFailLimiter.consume(failKey);
      if (!failRes.allowed) return sendRateLimited(res, failRes.retryAfterSec);
      return sendJSON(res, 401, { error: 'Current password/PIN is incorrect.' });
    }

    authFailLimiter.reset(failKey);
    student.pin = newPin;
    await db.updateStudent(student);
    return sendJSON(res, 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/teacher/state') {
    const state = await db.getFullState();
    const teacherId = parsedUrl.searchParams.get('teacherId');
    const teacher = teacherId
      ? state.teachers.find((t) => t.id === teacherId)
      : state.teachers[0];

    const subjects = (teacher && Array.isArray(teacher.classIds)
      ? state.classes.filter((c) => teacher.classIds.includes(c.id))
      : []
    ).map((c) => {
      const grp = state.classGroups.find((g) => g.id === c.classGroupId);
      return { ...c, classGroupName: grp ? grp.name : '' };
    });

    const studentsWithStats = state.students.map((s) => {
      const stats = computeStudentStats(state, s.id);
      const groupIds = getStudentGroupIds(s);
      const groupNames = groupIds
        .map((gid) => state.classGroups.find((g) => g.id === gid))
        .filter(Boolean)
        .map((g) => g.name);
      return {
        id: s.id,
        name: s.name,
        classGroupId: groupIds[0] || '',
        classGroupIds: groupIds,
        classGroupName: groupNames.join(', '),
        classIds: s.classIds,
        overallPercentage: stats.summary.percentage,
        totalSessions: stats.summary.totalSessions
      };
    });

    const subjectIdsSet = new Set(subjects.map((c) => c.id));
    const notices = (state.notices || [])
      .filter((n) => (!n.classId && !n.classGroupId) || (n.classId && subjectIdsSet.has(n.classId)) || (teacher && n.authorId === teacher.id))
      .map((n) => {
        const subj = n.classId ? state.classes.find((c) => c.id === n.classId) : null;
        const grp = n.classGroupId ? state.classGroups.find((g) => g.id === n.classGroupId) : null;
        return {
          ...n,
          targetLabel: subj ? `${subj.code} — ${subj.name}` : (grp ? grp.name : 'All Classes')
        };
      })
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    const correctionRequests = (state.correctionRequests || [])
      .filter((q) => subjectIdsSet.has(q.classId))
      .map((q) => {
        const stu = state.students.find((s) => s.id.toUpperCase() === q.studentId.toUpperCase());
        const subj = state.classes.find((c) => c.id === q.classId);
        return {
          ...q,
          studentName: stu ? stu.name : q.studentId,
          classCode: subj ? subj.code : q.classId,
          className: subj ? subj.name : q.classId
        };
      })
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    return sendJSON(res, 200, {
      teacher: teacher
        ? { id: teacher.id, name: teacher.name, department: teacher.department }
        : { name: 'Faculty', department: 'General' },
      classes: subjects,
      students: studentsWithStats,
      records: state.records,
      notices,
      correctionRequests
    });
  }

  // ==================== ADMIN ENDPOINTS ====================
  if (req.method === 'GET' && pathname === '/api/admin/state') {
    const state = await db.getFullState();
    const classGroups = state.classGroups.map((g) => ({
      ...g,
      studentCount: state.students.filter((s) => getStudentGroupIds(s).includes(g.id)).length,
      subjectCount: state.classes.filter((c) => c.classGroupId === g.id).length
    }));

    const students = state.students.map((s) => {
      const stats = computeStudentStats(state, s.id);
      const groupIds = getStudentGroupIds(s);
      const groupNames = groupIds
        .map((gid) => state.classGroups.find((g) => g.id === gid))
        .filter(Boolean)
        .map((g) => g.name);
      return {
        id: s.id,
        name: s.name,
        pin: s.pin,
        classGroupId: groupIds[0] || '',
        classGroupIds: groupIds,
        classGroupNames: groupNames,
        classGroupName: groupNames.length ? groupNames.join(', ') : 'Unassigned',
        classIds: s.classIds,
        overallPercentage: stats.summary.percentage,
        totalSessions: stats.summary.totalSessions,
        attended: stats.summary.attended,
        absent: stats.summary.absent
      };
    });

    const classes = state.classes.map((c) => computeSubjectStats(state, c));

    let totalEntries = 0;
    let totalAttended = 0;
    state.records.forEach((rec) => {
      Object.values(rec.entries).forEach((e) => {
        totalEntries += 1;
        if (e.status === 'present' || e.status === 'late') totalAttended += 1;
      });
    });

    const schoolRate = totalEntries > 0 ? Math.round((totalAttended / totalEntries) * 100) : 0;
    const atRiskStudents = students.filter((s) => s.totalSessions > 0 && s.overallPercentage < 75);

    const deletedRecords = (state.deletedRecords || []).map((d) => {
      const subj = state.classes.find((c) => c.id === d.classId);
      const grp = subj && subj.classGroupId ? state.classGroups.find((g) => g.id === subj.classGroupId) : null;
      const vals = Object.values(d.entries || {});
      const presentCount = vals.filter((v) => v.status === 'present' || v.status === 'late').length;
      return {
        id: d.id,
        originalRecordId: d.originalRecordId,
        classId: d.classId,
        classCode: subj ? subj.code : d.classId,
        className: subj ? subj.name : d.classId,
        classGroupName: grp ? grp.name : 'All Classes',
        date: d.date,
        time: d.time || '',
        presentCount,
        totalCount: vals.length,
        deletedById: d.deletedById || '',
        deletedByName: d.deletedByName || 'Teacher',
        deletedAt: d.deletedAt
      };
    });

    return sendJSON(res, 200, {
      admin: { name: state.admin.name },
      summary: {
        totalStudents: students.length,
        totalTeachers: state.teachers.length,
        totalClassGroups: classGroups.length,
        totalClasses: classes.length,
        totalSessions: state.records.length,
        deletedSessionsCount: deletedRecords.length,
        schoolRate,
        atRiskCount: atRiskStudents.length
      },
      classGroups,
      teachers: state.teachers,
      classes,
      students,
      atRiskStudents,
      records: state.records,
      deletedRecords,
      auditLogs: (state.auditLogs || []).map((a) => {
        const subj = state.classes.find((c) => c.id === a.classId);
        const grp = subj && subj.classGroupId ? state.classGroups.find((g) => g.id === subj.classGroupId) : null;
        return {
          ...a,
          classCode: subj ? subj.code : a.classId,
          className: subj ? subj.name : a.classId,
          classGroupName: grp ? grp.name : 'All Classes'
        };
      }),
      notices: (state.notices || []).map((n) => {
        const subj = n.classId ? state.classes.find((c) => c.id === n.classId) : null;
        const grp = n.classGroupId ? state.classGroups.find((g) => g.id === n.classGroupId) : null;
        return {
          ...n,
          targetLabel: subj ? `${subj.code} — ${subj.name}` : (grp ? grp.name : 'All Classes')
        };
      })
    });
  }

  // Class Groups (e.g. "B.Tech CSE 5th Sem")
  if (req.method === 'POST' && pathname === '/api/admin/class-groups') {
    const body = await parseBody(req);
    const name = String(body.name || '').trim().replace(/\s+/g, ' ');
    if (!name) {
      return sendJSON(res, 400, { error: 'Class name is required (e.g. B.Tech CSE 5th Sem).' });
    }
    const state = await db.getFullState();
    if (state.classGroups.some((g) => g.name.toLowerCase() === name.toLowerCase())) {
      return sendJSON(res, 409, { error: `Class "${name}" already exists.` });
    }
    const baseId = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'CLASS';
    let id = baseId;
    let n = 2;
    while (state.classGroups.some((g) => g.id === id)) {
      id = `${baseId}_${n++}`;
    }
    const group = await db.createClassGroup({ id, name });
    return sendJSON(res, 201, { ok: true, classGroup: group });
  }

  const groupDeleteMatch = /^\/api\/admin\/class-groups\/([^/]+)$/.exec(pathname);
  if (req.method === 'DELETE' && groupDeleteMatch) {
    const groupId = decodeURIComponent(groupDeleteMatch[1]).trim().toUpperCase();
    const deleted = await db.deleteClassGroup(groupId);
    if (!deleted) return sendJSON(res, 404, { error: 'Class not found.' });
    return sendJSON(res, 200, { ok: true });
  }

  // Bulk Import Students (creates new students or assigns existing students to additional classes)
  if (req.method === 'POST' && pathname === '/api/admin/students/bulk') {
    const body = await parseBody(req);
    const targetGroupIds = Array.isArray(body.classGroupIds)
      ? body.classGroupIds.map((g) => String(g).trim()).filter(Boolean)
      : (body.classGroupId ? [String(body.classGroupId).trim()] : []);
    const pinMode = body.pinMode === 'rollno' ? 'rollno' : 'fixed';
    const fixedPin = String(body.pin || '1234').trim() || '1234';
    const parsedRows = Array.isArray(body.students)
      ? body.students
      : parseBulkStudentsText(body.text);

    if (parsedRows.length === 0) {
      return sendJSON(res, 400, { error: 'No valid student rows found. Paste lines with Roll No. and Name.' });
    }

    const state = await db.getFullState();
    const byId = new Map(state.students.map((s) => [s.id.toUpperCase(), s]));
    const targetSubjectIds = subjectsForGroupIds(state, targetGroupIds);

    const toInsert = [];
    const toUpdate = [];
    const skippedIds = [];
    const seenInBatch = new Set();

    for (const row of parsedRows) {
      const id = String(row.id || '').trim().toUpperCase();
      const name = String(row.name || '').trim().replace(/\s+/g, ' ');
      if (!id || seenInBatch.has(id)) continue;
      seenInBatch.add(id);

      const existing = byId.get(id);
      if (existing) {
        const mergedGroups = [...new Set([...getStudentGroupIds(existing), ...targetGroupIds])];
        const mergedSubjects = [...new Set([...(existing.classIds || []), ...targetSubjectIds])];
        const updated = {
          ...existing,
          classGroupId: mergedGroups[0] || '',
          classGroupIds: mergedGroups,
          classIds: mergedSubjects
        };
        toUpdate.push(updated);
        byId.set(id, updated);
        continue;
      }

      if (!name) {
        skippedIds.push(id);
        continue;
      }

      const created = {
        id,
        name,
        pin: pinMode === 'rollno' ? id : fixedPin,
        classGroupId: targetGroupIds[0] || '',
        classGroupIds: [...targetGroupIds],
        classIds: [...targetSubjectIds]
      };
      toInsert.push(created);
      byId.set(id, created);
    }

    if (toInsert.length > 0) {
      await db.createStudentsBulk(toInsert);
    }
    if (toUpdate.length > 0) {
      await db.updateStudentsBulk(toUpdate);
    }

    return sendJSON(res, 201, {
      ok: true,
      addedCount: toInsert.length,
      updatedCount: toUpdate.length,
      skippedCount: skippedIds.length,
      skippedIds
    });
  }

  if (req.method === 'POST' && pathname === '/api/admin/teachers') {
    const body = await parseBody(req);
    const name = String(body.name || '').trim();
    const username = String(body.username || '').trim().toLowerCase();
    const department = String(body.department || 'General').trim();
    const passcode = String(body.passcode || '').trim();
    if (!name || !username || !passcode) {
      return sendJSON(res, 400, { error: 'Teacher name, username, and passcode are required.' });
    }
    const state = await db.getFullState();
    if (state.teachers.some((t) => (t.username || '').toLowerCase() === username)) {
      return sendJSON(res, 409, { error: `Username "${username}" is already taken.` });
    }
    const maxNum = state.teachers.reduce((max, t) => {
      const m = /^TCH(\d+)$/i.exec(t.id);
      return m ? Math.max(max, parseInt(m[1], 10)) : max;
    }, 0);
    const id = `TCH${String(maxNum + 1).padStart(3, '0')}`;
    const classIds = Array.isArray(body.classIds) ? body.classIds : [];

    const newTeacher = await db.createTeacher({ id, username, name, department, passcode, classIds });
    return sendJSON(res, 201, { ok: true, teacher: newTeacher });
  }

  const teacherPatchMatch = /^\/api\/admin\/teachers\/([^/]+)$/.exec(pathname);
  if (req.method === 'PATCH' && teacherPatchMatch) {
    const teacherId = decodeURIComponent(teacherPatchMatch[1]).trim().toUpperCase();
    const body = await parseBody(req);
    const state = await db.getFullState();
    const teacher = state.teachers.find((t) => t.id.toUpperCase() === teacherId);
    if (!teacher) return sendJSON(res, 404, { error: 'Teacher not found.' });

    if (body.name !== undefined) teacher.name = String(body.name).trim() || teacher.name;
    if (body.department !== undefined) teacher.department = String(body.department).trim() || teacher.department;
    if (body.username !== undefined) {
      const u = String(body.username).trim().toLowerCase();
      if (!u) return sendJSON(res, 400, { error: 'Username cannot be empty.' });
      if (state.teachers.some((t) => t.id !== teacher.id && (t.username || '').toLowerCase() === u)) {
        return sendJSON(res, 409, { error: `Username "${u}" is already taken.` });
      }
      teacher.username = u;
    }
    if (body.passcode !== undefined) {
      const code = String(body.passcode).trim();
      if (!code) return sendJSON(res, 400, { error: 'Passcode cannot be empty.' });
      teacher.passcode = code;
    }
    if (Array.isArray(body.classIds)) {
      teacher.classIds = body.classIds;
    }
    await db.updateTeacher(teacher);
    return sendJSON(res, 200, { ok: true, teacher });
  }

  if (req.method === 'DELETE' && teacherPatchMatch) {
    const teacherId = decodeURIComponent(teacherPatchMatch[1]).trim().toUpperCase();
    const deleted = await db.deleteTeacher(teacherId);
    if (!deleted) return sendJSON(res, 404, { error: 'Teacher not found.' });
    return sendJSON(res, 200, { ok: true });
  }

  const studentPatchMatch = /^\/api\/admin\/students\/([^/]+)$/.exec(pathname);
  if (req.method === 'PATCH' && studentPatchMatch) {
    const studentId = decodeURIComponent(studentPatchMatch[1]).trim().toUpperCase();
    const body = await parseBody(req);
    const state = await db.getFullState();
    const student = state.students.find((s) => s.id.toUpperCase() === studentId);
    if (!student) return sendJSON(res, 404, { error: 'Student not found.' });

    if (body.name !== undefined) student.name = String(body.name).trim() || student.name;
    if (body.pin !== undefined) student.pin = String(body.pin).trim() || student.pin;
    if (Array.isArray(body.classGroupIds)) {
      const cleanGroups = [...new Set(body.classGroupIds.map((g) => String(g).trim()).filter(Boolean))];
      student.classGroupIds = cleanGroups;
      student.classGroupId = cleanGroups[0] || '';
      student.classIds = subjectsForGroupIds(state, cleanGroups);
    } else if (body.classGroupId !== undefined) {
      const gid = String(body.classGroupId).trim();
      student.classGroupId = gid;
      student.classGroupIds = gid ? [gid] : [];
      student.classIds = subjectsForGroupIds(state, student.classGroupIds);
    }
    if (Array.isArray(body.classIds)) student.classIds = body.classIds;
    await db.updateStudent(student);
    return sendJSON(res, 200, { ok: true, student });
  }

  const classIdMatch = /^\/api\/classes\/([^/]+)$/.exec(pathname);
  if (req.method === 'PATCH' && classIdMatch) {
    const classId = decodeURIComponent(classIdMatch[1]).trim().toUpperCase();
    const body = await parseBody(req);
    const state = await db.getFullState();
    const cls = state.classes.find((c) => c.id.toUpperCase() === classId);
    if (!cls) return sendJSON(res, 404, { error: 'Subject not found.' });
    if (body.name !== undefined) cls.name = String(body.name).trim() || cls.name;
    if (body.code !== undefined) cls.code = String(body.code).trim().toUpperCase() || cls.code;
    if (body.schedule !== undefined) cls.schedule = String(body.schedule).trim() || cls.schedule;
    if (body.classGroupId !== undefined) cls.classGroupId = String(body.classGroupId).trim();
    await db.updateClass(cls);
    return sendJSON(res, 200, { ok: true, classItem: cls });
  }

  if (req.method === 'DELETE' && classIdMatch) {
    const classId = decodeURIComponent(classIdMatch[1]).trim().toUpperCase();
    const deleted = await db.deleteClass(classId);
    if (!deleted) return sendJSON(res, 404, { error: 'Subject not found.' });
    return sendJSON(res, 200, { ok: true });
  }

  // ==================== TEACHER / ATTENDANCE ENDPOINTS ====================
  if (req.method === 'POST' && pathname === '/api/attendance') {
    const body = await parseBody(req);
    const { classId, date, entries } = body;
    const time = String(body.time || '').trim().slice(0, 20);
    if (!classId || !date || !entries || typeof entries !== 'object') {
      return sendJSON(res, 400, { error: 'classId, date, and entries are required.' });
    }
    const state = await db.getFullState();
    const cls = state.classes.find((c) => c.id === classId);
    if (!cls) {
      return sendJSON(res, 404, { error: 'Subject not found.' });
    }

    const sanitizedEntries = {};
    Object.keys(entries).forEach((stuId) => {
      const item = entries[stuId];
      const status = item && item.status === 'absent' ? 'absent' : 'present';
      sanitizedEntries[stuId] = { status };
    });

    const actorId = String(body.actorId || '').trim();
    const actorName = String(body.actorName || 'Teacher').trim().slice(0, 80);
    const actorRole = body.actorRole === 'admin' ? 'admin' : 'teacher';

    let recordId = body.recordId ? String(body.recordId).trim() : '';
    if (!recordId) {
      const baseId = time ? `${classId}_${date}_${time}` : `${classId}_${date}`;
      recordId = baseId;
      if (state.records.some((r) => r.id === recordId)) {
        let suffix = 2;
        while (state.records.some((r) => r.id === `${baseId}_${suffix}`)) {
          suffix += 1;
        }
        recordId = `${baseId}_${suffix}`;
      }
    }

    const prevRecord = state.records.find((r) => r.id === recordId);
    const nowIso = new Date().toISOString();

    const newRecord = await db.upsertAttendanceRecord({
      id: recordId,
      classId,
      date,
      time,
      updatedAt: nowIso,
      entries: sanitizedEntries
    });

    if (!prevRecord) {
      const vals = Object.values(sanitizedEntries);
      const presentCnt = vals.filter((v) => v.status === 'present').length;
      await db.createAuditLog({
        id: `LOG_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        action: 'created',
        recordId,
        classId,
        date,
        time,
        actorId,
        actorName,
        actorRole,
        details: `Marked initial attendance (${presentCnt}/${vals.length} present)`,
        changes: [],
        createdAt: nowIso
      });
    } else {
      const prevEntries = prevRecord.entries || {};
      const allStuIds = new Set([...Object.keys(prevEntries), ...Object.keys(sanitizedEntries)]);
      const changes = [];
      allStuIds.forEach((stuId) => {
        const oldStatus = prevEntries[stuId] ? (prevEntries[stuId].status === 'absent' ? 'absent' : 'present') : 'none';
        const newStatus = sanitizedEntries[stuId] ? sanitizedEntries[stuId].status : 'none';
        if (oldStatus !== newStatus) {
          const stu = state.students.find((s) => s.id === stuId);
          changes.push({
            studentId: stuId,
            studentName: stu ? stu.name : stuId,
            from: oldStatus,
            to: newStatus
          });
        }
      });
      const timeChanged = (prevRecord.time || '') !== time;
      const parts = [];
      if (changes.length > 0) parts.push(`${changes.length} student status change(s)`);
      if (timeChanged) parts.push(`Time changed (${prevRecord.time || 'none'} → ${time || 'none'})`);
      await db.createAuditLog({
        id: `LOG_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        action: 'updated',
        recordId,
        classId,
        date,
        time,
        actorId,
        actorName,
        actorRole,
        details: parts.length ? parts.join(' · ') : 'Re-saved session (no student changes)',
        changes,
        createdAt: nowIso
      });
    }

    return sendJSON(res, 200, { ok: true, record: newRecord });
  }

  const attendanceDeleteMatch = /^\/api\/attendance\/([^/]+)$/.exec(pathname);
  if (req.method === 'DELETE' && attendanceDeleteMatch) {
    const recordId = decodeURIComponent(attendanceDeleteMatch[1]).trim();
    const deletedById = String(parsedUrl.searchParams.get('deletedById') || '').trim();
    const deletedByName = String(parsedUrl.searchParams.get('deletedByName') || 'Teacher').trim();

    const state = await db.getFullState();
    const existing = state.records.find((r) => r.id === recordId);
    if (!existing) {
      return sendJSON(res, 404, { error: 'Attendance record not found.' });
    }

    const deleted = await db.deleteAttendanceRecord(recordId);
    if (!deleted) {
      return sendJSON(res, 404, { error: 'Attendance record not found.' });
    }

    const delNow = new Date().toISOString();
    await db.archiveDeletedRecord({
      id: `DEL_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      originalRecordId: existing.id,
      classId: existing.classId,
      date: existing.date,
      time: existing.time || '',
      entries: existing.entries || {},
      deletedById,
      deletedByName,
      deletedAt: delNow
    });
    const delVals = Object.values(existing.entries || {});
    const delPresent = delVals.filter((v) => v.status !== 'absent').length;
    await db.createAuditLog({
      id: `LOG_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      action: 'deleted',
      recordId: existing.id,
      classId: existing.classId,
      date: existing.date,
      time: existing.time || '',
      actorId: deletedById,
      actorName: deletedByName,
      actorRole: deletedById === 'ADMIN' ? 'admin' : 'teacher',
      details: `Deleted session (${delPresent}/${delVals.length} attended)`,
      changes: [],
      createdAt: delNow
    });
    return sendJSON(res, 200, { ok: true });
  }

  const deletedRestoreMatch = /^\/api\/admin\/deleted-records\/([^/]+)\/restore$/.exec(pathname);
  if (req.method === 'POST' && deletedRestoreMatch) {
    const deletedId = decodeURIComponent(deletedRestoreMatch[1]).trim();
    const body = await parseBody(req);
    const actorName = String(body.actorName || 'Administrator').trim().slice(0, 80);
    const restored = await db.restoreDeletedRecord(deletedId);
    if (!restored) {
      return sendJSON(res, 404, { error: 'Deleted session record not found.' });
    }
    await db.createAuditLog({
      id: `LOG_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      action: 'restored',
      recordId: restored.id,
      classId: restored.classId,
      date: restored.date,
      time: restored.time || '',
      actorId: 'ADMIN',
      actorName,
      actorRole: 'admin',
      details: 'Restored previously deleted attendance session',
      changes: [],
      createdAt: new Date().toISOString()
    });
    return sendJSON(res, 200, { ok: true, record: restored });
  }

  const deletedLogMatch = /^\/api\/admin\/deleted-records\/([^/]+)$/.exec(pathname);
  if (req.method === 'DELETE' && deletedLogMatch) {
    const deletedId = decodeURIComponent(deletedLogMatch[1]).trim();
    const removed = await db.removeDeletedLog(deletedId);
    if (!removed) {
      return sendJSON(res, 404, { error: 'Deleted session log not found.' });
    }
    return sendJSON(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/students') {
    const body = await parseBody(req);
    const name = String(body.name || '').trim();
    let id = String(body.id || '').trim().toUpperCase();
    const pin = String(body.pin || '1234').trim() || '1234';
    const classGroupIds = Array.isArray(body.classGroupIds)
      ? [...new Set(body.classGroupIds.map((g) => String(g).trim()).filter(Boolean))]
      : (body.classGroupId ? [String(body.classGroupId).trim()] : []);
    const state = await db.getFullState();

    if (!name) {
      return sendJSON(res, 400, { error: 'Student name is required.' });
    }

    if (!id) {
      const maxNum = state.students.reduce((max, s) => {
        const m = /^STU(\d+)$/i.exec(s.id);
        return m ? Math.max(max, parseInt(m[1], 10)) : max;
      }, 0);
      id = `STU${String(maxNum + 1).padStart(3, '0')}`;
    }

    if (state.students.some((s) => s.id.toUpperCase() === id)) {
      return sendJSON(res, 409, { error: `Roll No. "${id}" already exists.` });
    }

    const classIds = Array.isArray(body.classIds) && body.classIds.length > 0
      ? body.classIds
      : subjectsForGroupIds(state, classGroupIds);

    const newStudent = await db.createStudent({
      id,
      name,
      pin,
      classGroupId: classGroupIds[0] || '',
      classGroupIds,
      classIds
    });
    return sendJSON(res, 201, {
      ok: true,
      student: {
        id: newStudent.id,
        name: newStudent.name,
        classGroupId: newStudent.classGroupId,
        classGroupIds: newStudent.classGroupIds,
        classIds: newStudent.classIds
      }
    });
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/students/')) {
    const id = decodeURIComponent(pathname.replace('/api/students/', '')).trim().toUpperCase();
    const deleted = await db.deleteStudent(id);
    if (!deleted) {
      return sendJSON(res, 404, { error: 'Student not found.' });
    }
    return sendJSON(res, 200, { ok: true });
  }

  // Create Subject
  if (req.method === 'POST' && pathname === '/api/classes') {
    const body = await parseBody(req);
    const name = String(body.name || '').trim();
    const code = String(body.code || '').trim().toUpperCase();
    const schedule = String(body.schedule || 'Mon - Fri').trim();
    const classGroupId = String(body.classGroupId || '').trim();
    if (!name || !code) {
      return sendJSON(res, 400, { error: 'Subject name and code are required.' });
    }
    const state = await db.getFullState();
    const rawId = classGroupId ? `${code}_${classGroupId}` : code;
    const id = rawId.replace(/[^A-Z0-9_]/g, '');
    if (!id || state.classes.some((c) => c.id === id)) {
      return sendJSON(res, 409, { error: `Subject "${code}" already exists for this class.` });
    }
    const newSubject = await db.createClass({ id, name, code, schedule, classGroupId });
    return sendJSON(res, 201, { ok: true, classItem: newSubject });
  }

  const studentMatch = /^\/api\/student\/([^/]+)\/attendance$/.exec(pathname);
  if (req.method === 'GET' && studentMatch) {
    const studentId = decodeURIComponent(studentMatch[1]);
    const state = await db.getFullState();
    const stats = computeStudentStats(state, studentId);
    if (!stats) {
      return sendJSON(res, 404, { error: 'Student not found.' });
    }
    return sendJSON(res, 200, stats);
  }

  // ==================== NOTICES & CORRECTION REQUESTS ====================
  if (req.method === 'POST' && pathname === '/api/notices') {
    const body = await parseBody(req);
    const title = String(body.title || '').trim().slice(0, 120);
    const message = String(body.message || '').trim().slice(0, 1000);
    const classId = String(body.classId || '').trim();
    const classGroupId = String(body.classGroupId || '').trim();
    const authorId = String(body.authorId || '').trim();
    const authorName = String(body.authorName || 'Faculty').trim().slice(0, 80);
    const authorRole = body.authorRole === 'admin' ? 'admin' : 'teacher';

    if (!title || !message) {
      return sendJSON(res, 400, { error: 'Notice title and message are required.' });
    }
    const notice = await db.createNotice({
      id: `NTC_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      title,
      message,
      classId,
      classGroupId,
      authorId,
      authorName,
      authorRole,
      createdAt: new Date().toISOString()
    });
    return sendJSON(res, 201, { ok: true, notice });
  }

  const noticeDeleteMatch = /^\/api\/notices\/([^/]+)$/.exec(pathname);
  if (req.method === 'DELETE' && noticeDeleteMatch) {
    const noticeId = decodeURIComponent(noticeDeleteMatch[1]).trim();
    const deleted = await db.deleteNotice(noticeId);
    if (!deleted) {
      return sendJSON(res, 404, { error: 'Notice not found.' });
    }
    return sendJSON(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/student/correction-request') {
    const body = await parseBody(req);
    const studentId = String(body.studentId || '').trim().toUpperCase();
    const recordId = String(body.recordId || '').trim();
    const reason = String(body.reason || '').trim().slice(0, 500);

    if (!studentId || !recordId || !reason) {
      return sendJSON(res, 400, { error: 'Student ID, attendance session, and reason are required.' });
    }
    const state = await db.getFullState();
    const student = state.students.find((s) => s.id.toUpperCase() === studentId);
    if (!student) {
      return sendJSON(res, 404, { error: 'Student not found.' });
    }
    const record = state.records.find((r) => r.id === recordId);
    if (!record) {
      return sendJSON(res, 404, { error: 'Attendance record not found.' });
    }
    const entry = record.entries[student.id];
    if (!entry || entry.status !== 'absent') {
      return sendJSON(res, 400, { error: 'Only absent sessions can be submitted for review.' });
    }
    const existingPending = (state.correctionRequests || []).find(
      (q) => q.recordId === recordId && q.studentId.toUpperCase() === student.id.toUpperCase() && q.status === 'pending'
    );
    if (existingPending) {
      return sendJSON(res, 409, { error: 'A review request for this lecture is already pending.' });
    }

    const reqItem = await db.createCorrectionRequest({
      id: `REQ_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      recordId: record.id,
      studentId: student.id,
      classId: record.classId,
      date: record.date,
      time: record.time || '',
      reason,
      status: 'pending',
      teacherNote: '',
      createdAt: new Date().toISOString(),
      resolvedAt: ''
    });
    return sendJSON(res, 201, { ok: true, request: reqItem });
  }

  const reqActionMatch = /^\/api\/teacher\/correction-requests\/([^/]+)$/.exec(pathname);
  if (req.method === 'PATCH' && reqActionMatch) {
    const reqId = decodeURIComponent(reqActionMatch[1]).trim();
    const body = await parseBody(req);
    const status = body.status === 'approved' ? 'approved' : (body.status === 'rejected' ? 'rejected' : '');
    const teacherNote = String(body.teacherNote || '').trim().slice(0, 300);

    if (!status) {
      return sendJSON(res, 400, { error: 'Status must be approved or rejected.' });
    }
    const state = await db.getFullState();
    const reqItem = (state.correctionRequests || []).find((q) => q.id === reqId);
    if (!reqItem) {
      return sendJSON(res, 404, { error: 'Correction request not found.' });
    }

    reqItem.status = status;
    reqItem.teacherNote = teacherNote;
    reqItem.resolvedAt = new Date().toISOString();
    await db.updateCorrectionRequest(reqItem);

    if (status === 'approved') {
      const record = state.records.find((r) => r.id === reqItem.recordId);
      if (record) {
        const oldEntry = record.entries && record.entries[reqItem.studentId];
        const prevStatus = oldEntry ? (oldEntry.status === 'absent' ? 'absent' : 'present') : 'absent';
        record.entries = { ...(record.entries || {}), [reqItem.studentId]: { status: 'present' } };
        record.updatedAt = new Date().toISOString();
        await db.upsertAttendanceRecord(record);

        const stu = state.students.find((s) => s.id === reqItem.studentId);
        const actorId = String(body.actorId || '').trim();
        const actorName = String(body.actorName || 'Teacher').trim().slice(0, 80);
        await db.createAuditLog({
          id: `LOG_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          action: 'approved_request',
          recordId: record.id,
          classId: record.classId,
          date: record.date,
          time: record.time || '',
          actorId,
          actorName,
          actorRole: 'teacher',
          details: `Approved student review request`,
          changes: [{
            studentId: reqItem.studentId,
            studentName: stu ? stu.name : reqItem.studentId,
            from: prevStatus,
            to: 'present'
          }],
          createdAt: new Date().toISOString()
        });
      }
    }
    return sendJSON(res, 200, { ok: true, request: reqItem });
  }

  return false;
}

function serveStatic(req, res, parsedUrl) {
  let reqPath = parsedUrl.pathname;
  if (reqPath === '/') reqPath = '/index.html';
  else if (reqPath === '/student' || reqPath === '/student/') reqPath = '/student.html';

  const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream'
    });
    res.end(content);
  });
}

async function startServer() {
  await db.initDB();

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (parsedUrl.pathname.startsWith('/api/')) {
      const apiCheck = apiLimiter.consume(getClientIp(req));
      if (!apiCheck.allowed) {
        return sendRateLimited(res, apiCheck.retryAfterSec, 'Too many requests. Please slow down.');
      }
      try {
        const handled = await handleApi(req, res, parsedUrl);
        if (!handled) {
          sendJSON(res, 404, { error: 'API endpoint not found' });
        }
      } catch (err) {
        console.error('API Error:', err);
        if (!res.headersSent) {
          sendJSON(res, 500, { error: err.message || 'Internal server error' });
        }
      }
      return;
    }
    serveStatic(req, res, parsedUrl);
  });

  server.listen(PORT, () => {
    console.log(`ClassPulse Attendance running at http://localhost:${PORT} [db: ${db.getStorageMode()}]`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
