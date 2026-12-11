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

function sendJSON(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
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

function computeStudentStats(state, studentId) {
  const student = state.students.find((s) => s.id.toUpperCase() === studentId.toUpperCase());
  if (!student) return null;

  const enrolledSubjects = state.classes.filter((c) => student.classIds.includes(c.id));
  const group = state.classGroups.find((g) => g.id === student.classGroupId);
  const history = [];
  const byClassMap = {};

  enrolledSubjects.forEach((subj) => {
    byClassMap[subj.id] = {
      classId: subj.id,
      className: subj.name,
      classCode: subj.code,
      schedule: subj.schedule,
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
    b.percentage = b.total > 0 ? Math.round((attended / b.total) * 100) : 100;
    totalPresent += b.present;
    totalLate += b.late;
    totalAbsent += b.absent;
    totalSessions += b.total;
    return b;
  });

  const overallAttended = totalPresent + totalLate;
  const overallPercentage = totalSessions > 0 ? Math.round((overallAttended / totalSessions) * 100) : 100;

  return {
    student: {
      id: student.id,
      name: student.name,
      classGroupId: student.classGroupId || '',
      classGroupName: group ? group.name : '',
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
    history
  };
}

function computeSubjectStats(state, subj) {
  const subjRecords = state.records.filter((r) => r.classId === subj.id);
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
    attendanceRate: totalEntries > 0 ? Math.round((attendedEntries / totalEntries) * 100) : 100,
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
      }
    }
    if (id && name) {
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
    const body = await parseBody(req);
    const state = await db.getFullState();
    const role = body.role;

    if (role === 'admin') {
      const username = String(body.username || '').trim().toLowerCase();
      const code = String(body.passcode || '').trim();
      const expectedUser = String(state.admin.username || 'admin').toLowerCase();
      if (!username || username !== expectedUser || code !== state.admin.passcode) {
        return sendJSON(res, 401, { error: 'Invalid admin username or passcode.' });
      }
      return sendJSON(res, 200, {
        role: 'admin',
        user: { username: state.admin.username || 'admin', name: state.admin.name, title: 'Administrator' }
      });
    }

    if (role === 'teacher') {
      const username = String(body.username || '').trim().toLowerCase();
      const code = String(body.passcode || '').trim();
      const teacher = state.teachers.find((t) => {
        const matchUser = (t.username && t.username.toLowerCase() === username) || t.id.toLowerCase() === username;
        return matchUser && t.passcode === code;
      });
      if (!teacher) {
        return sendJSON(res, 401, { error: 'Invalid teacher username or passcode.' });
      }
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
      const student = state.students.find((s) => s.id.toUpperCase() === studentId);
      if (!student) {
        return sendJSON(res, 404, { error: `Roll No. "${studentId}" not found.` });
      }
      if (student.pin !== pin) {
        return sendJSON(res, 401, { error: 'Incorrect PIN.' });
      }
      return sendJSON(res, 200, {
        role: 'student',
        user: { id: student.id, name: student.name }
      });
    }

    return sendJSON(res, 400, { error: 'Invalid role specified.' });
  }

  if (req.method === 'POST' && pathname === '/api/teacher/change-password') {
    const body = await parseBody(req);
    const teacherId = String(body.teacherId || '').trim().toUpperCase();
    const currentPasscode = String(body.currentPasscode || '').trim();
    const newPasscode = String(body.newPasscode || '').trim();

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
      return sendJSON(res, 401, { error: 'Current password is incorrect.' });
    }

    teacher.passcode = newPasscode;
    await db.updateTeacher(teacher);
    return sendJSON(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/student/change-password') {
    const body = await parseBody(req);
    const studentId = String(body.studentId || '').trim().toUpperCase();
    const currentPin = String(body.currentPin || '').trim();
    const newPin = String(body.newPin || '').trim();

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
      return sendJSON(res, 401, { error: 'Current password/PIN is incorrect.' });
    }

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
      const grp = state.classGroups.find((g) => g.id === s.classGroupId);
      return {
        id: s.id,
        name: s.name,
        classGroupId: s.classGroupId || '',
        classGroupName: grp ? grp.name : '',
        classIds: s.classIds,
        overallPercentage: stats.summary.percentage,
        totalSessions: stats.summary.totalSessions
      };
    });

    return sendJSON(res, 200, {
      teacher: teacher
        ? { id: teacher.id, name: teacher.name, department: teacher.department }
        : { name: 'Faculty', department: 'General' },
      classes: subjects,
      students: studentsWithStats,
      records: state.records
    });
  }

  // ==================== ADMIN ENDPOINTS ====================
  if (req.method === 'GET' && pathname === '/api/admin/state') {
    const state = await db.getFullState();
    const classGroups = state.classGroups.map((g) => ({
      ...g,
      studentCount: state.students.filter((s) => s.classGroupId === g.id).length,
      subjectCount: state.classes.filter((c) => c.classGroupId === g.id).length
    }));

    const students = state.students.map((s) => {
      const stats = computeStudentStats(state, s.id);
      const grp = state.classGroups.find((g) => g.id === s.classGroupId);
      return {
        id: s.id,
        name: s.name,
        pin: s.pin,
        classGroupId: s.classGroupId || '',
        classGroupName: grp ? grp.name : 'Unassigned',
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

    const schoolRate = totalEntries > 0 ? Math.round((totalAttended / totalEntries) * 100) : 100;
    const atRiskStudents = students.filter((s) => s.totalSessions > 0 && s.overallPercentage < 75);

    return sendJSON(res, 200, {
      admin: { name: state.admin.name },
      summary: {
        totalStudents: students.length,
        totalTeachers: state.teachers.length,
        totalClassGroups: classGroups.length,
        totalClasses: classes.length,
        totalSessions: state.records.length,
        schoolRate,
        atRiskCount: atRiskStudents.length
      },
      classGroups,
      teachers: state.teachers,
      classes,
      students,
      atRiskStudents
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

  // Bulk Import Students
  if (req.method === 'POST' && pathname === '/api/admin/students/bulk') {
    const body = await parseBody(req);
    const classGroupId = String(body.classGroupId || '').trim();
    const pinMode = body.pinMode === 'rollno' ? 'rollno' : 'fixed';
    const fixedPin = String(body.pin || '1234').trim() || '1234';
    const parsedRows = Array.isArray(body.students)
      ? body.students
      : parseBulkStudentsText(body.text);

    if (parsedRows.length === 0) {
      return sendJSON(res, 400, { error: 'No valid student rows found. Paste lines with Roll No. and Name.' });
    }

    const state = await db.getFullState();
    const existingIds = new Set(state.students.map((s) => s.id.toUpperCase()));

    // Enroll in all subjects belonging to the chosen classGroupId (or all ungrouped/all subjects if none chosen)
    const targetSubjectIds = classGroupId
      ? state.classes.filter((c) => !c.classGroupId || c.classGroupId === classGroupId).map((c) => c.id)
      : state.classes.map((c) => c.id);

    const toInsert = [];
    const skippedIds = [];

    for (const row of parsedRows) {
      const id = String(row.id || '').trim().toUpperCase();
      const name = String(row.name || '').trim().replace(/\s+/g, ' ');
      if (!id || !name) continue;
      if (existingIds.has(id)) {
        skippedIds.push(id);
        continue;
      }
      existingIds.add(id);
      toInsert.push({
        id,
        name,
        pin: pinMode === 'rollno' ? id : fixedPin,
        classGroupId,
        classIds: [...targetSubjectIds]
      });
    }

    if (toInsert.length > 0) {
      await db.createStudentsBulk(toInsert);
    }

    return sendJSON(res, 201, {
      ok: true,
      addedCount: toInsert.length,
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
    if (body.classGroupId !== undefined) student.classGroupId = String(body.classGroupId).trim();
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

    const recordId = body.recordId
      ? String(body.recordId).trim()
      : (time ? `${classId}_${date}_${time}` : `${classId}_${date}`);

    const newRecord = await db.upsertAttendanceRecord({
      id: recordId,
      classId,
      date,
      time,
      updatedAt: new Date().toISOString(),
      entries: sanitizedEntries
    });
    return sendJSON(res, 200, { ok: true, record: newRecord });
  }

  if (req.method === 'POST' && pathname === '/api/students') {
    const body = await parseBody(req);
    const name = String(body.name || '').trim();
    let id = String(body.id || '').trim().toUpperCase();
    const pin = String(body.pin || '1234').trim() || '1234';
    const classGroupId = String(body.classGroupId || '').trim();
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
      : (classGroupId
        ? state.classes.filter((c) => !c.classGroupId || c.classGroupId === classGroupId).map((c) => c.id)
        : state.classes.map((c) => c.id));

    const newStudent = await db.createStudent({ id, name, pin, classGroupId, classIds });
    return sendJSON(res, 201, {
      ok: true,
      student: { id: newStudent.id, name: newStudent.name, classGroupId: newStudent.classGroupId, classIds: newStudent.classIds }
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
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

async function startServer() {
  await db.initDB();

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (parsedUrl.pathname.startsWith('/api/')) {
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
