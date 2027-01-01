const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');

function createSeedData() {
  return {
    admin: {
      username: process.env.ADMIN_USERNAME || 'admin',
      name: 'Administrator',
      passcode: process.env.ADMIN_PASSCODE || 'ADMIN123'
    },
    classGroups: [],
    teachers: [],
    classes: [],
    students: [],
    records: [],
    notices: [],
    correctionRequests: [],
    deletedRecords: [],
    auditLogs: []
  };
}

let pool = null;

function isPostgresEnabled() {
  return Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
}

function getStorageMode() {
  return isPostgresEnabled() ? 'postgres' : 'json';
}

function getPool() {
  if (pool) return pool;
  const { Pool } = require('pg');
  const connectionString = process.env.DATABASE_URL.trim();
  const isLocalPg = /localhost|127\.0\.0\.1/i.test(connectionString);
  const ssl = process.env.DATABASE_SSL === 'false'
    ? false
    : (isLocalPg && process.env.DATABASE_SSL !== 'true' ? false : { rejectUnauthorized: false });

  pool = new Pool({ connectionString, ssl });
  return pool;
}

// ==================== JSON FILE HELPERS ====================
function ensureJsonDB() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DB_PATH)) {
    fs.writeFileSync(DB_PATH, JSON.stringify(createSeedData(), null, 2), 'utf-8');
  }
}

function readJsonDB() {
  ensureJsonDB();
  const db = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
  let changed = false;
  if (!db.admin) {
    db.admin = {
      username: process.env.ADMIN_USERNAME || 'admin',
      name: 'Administrator',
      passcode: process.env.ADMIN_PASSCODE || 'ADMIN123'
    };
    changed = true;
  } else if (!db.admin.username) {
    db.admin.username = process.env.ADMIN_USERNAME || 'admin';
    changed = true;
  }
  if (!Array.isArray(db.classGroups)) {
    db.classGroups = [];
    changed = true;
  }
  if (!Array.isArray(db.teachers)) {
    db.teachers = [];
    delete db.teacher;
    changed = true;
  } else {
    db.teachers.forEach((t) => {
      if (!t.username) {
        t.username = String(t.id || 'teacher').toLowerCase();
        changed = true;
      }
    });
  }
  if (Array.isArray(db.students)) {
    db.students.forEach((s) => {
      if (!Array.isArray(s.classGroupIds)) {
        s.classGroupIds = s.classGroupId ? [s.classGroupId] : [];
        changed = true;
      }
    });
  } else {
    db.students = [];
    changed = true;
  }
  if (!Array.isArray(db.notices)) {
    db.notices = [];
    changed = true;
  }
  if (!Array.isArray(db.correctionRequests)) {
    db.correctionRequests = [];
    changed = true;
  }
  if (!Array.isArray(db.deletedRecords)) {
    db.deletedRecords = [];
    changed = true;
  }
  if (!Array.isArray(db.auditLogs)) {
    db.auditLogs = [];
    changed = true;
  }
  if (changed) writeJsonDB(db);
  return db;
}

function writeJsonDB(data) {
  ensureJsonDB();
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

// ==================== POSTGRES INITIALIZATION ====================
async function initPostgresDB() {
  const client = await getPool().connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS class_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS classes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        code TEXT NOT NULL,
        schedule TEXT NOT NULL DEFAULT 'Mon - Fri',
        class_group_id TEXT DEFAULT ''
      );

      ALTER TABLE classes ADD COLUMN IF NOT EXISTS class_group_id TEXT DEFAULT '';

      CREATE TABLE IF NOT EXISTS teachers (
        id TEXT PRIMARY KEY,
        username TEXT DEFAULT '',
        name TEXT NOT NULL,
        department TEXT NOT NULL DEFAULT 'General',
        passcode TEXT NOT NULL,
        class_ids JSONB NOT NULL DEFAULT '[]'::jsonb
      );

      ALTER TABLE teachers ADD COLUMN IF NOT EXISTS username TEXT DEFAULT '';
      ALTER TABLE teachers DROP CONSTRAINT IF EXISTS teachers_passcode_key;

      CREATE TABLE IF NOT EXISTS students (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        pin TEXT NOT NULL DEFAULT '1234',
        class_group_id TEXT DEFAULT '',
        class_group_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        class_ids JSONB NOT NULL DEFAULT '[]'::jsonb
      );

      ALTER TABLE students ADD COLUMN IF NOT EXISTS class_group_id TEXT DEFAULT '';
      ALTER TABLE students ADD COLUMN IF NOT EXISTS class_group_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

      CREATE TABLE IF NOT EXISTS attendance_records (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        date TEXT NOT NULL,
        time TEXT DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        entries JSONB NOT NULL DEFAULT '{}'::jsonb
      );

      ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS time TEXT DEFAULT '';

      CREATE TABLE IF NOT EXISTS notices (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        class_group_id TEXT DEFAULT '',
        class_id TEXT DEFAULT '',
        author_id TEXT DEFAULT '',
        author_name TEXT NOT NULL,
        author_role TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS correction_requests (
        id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        student_id TEXT NOT NULL,
        class_id TEXT NOT NULL,
        date TEXT NOT NULL,
        time TEXT DEFAULT '',
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        teacher_note TEXT DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        resolved_at TEXT DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS deleted_records (
        id TEXT PRIMARY KEY,
        original_record_id TEXT NOT NULL,
        class_id TEXT NOT NULL,
        date TEXT NOT NULL,
        time TEXT DEFAULT '',
        entries JSONB NOT NULL DEFAULT '{}'::jsonb,
        deleted_by_id TEXT DEFAULT '',
        deleted_by_name TEXT DEFAULT '',
        deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS attendance_audit_logs (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        record_id TEXT DEFAULT '',
        class_id TEXT NOT NULL,
        date TEXT NOT NULL,
        time TEXT DEFAULT '',
        actor_id TEXT DEFAULT '',
        actor_name TEXT NOT NULL,
        actor_role TEXT DEFAULT 'teacher',
        details TEXT NOT NULL DEFAULT '',
        changes JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const { rows: adminRows } = await client.query("SELECT COUNT(*)::int AS cnt FROM app_settings WHERE key = 'admin'");
    if (adminRows[0].cnt === 0) {
      const seed = createSeedData();
      await client.query(
        'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING',
        ['admin', JSON.stringify(seed.admin)]
      );
    }
  } finally {
    client.release();
  }
}

async function initDB() {
  if (isPostgresEnabled()) {
    await initPostgresDB();
  } else {
    readJsonDB();
  }
}

// ==================== REPOSITORY API ====================
async function getFullState() {
  if (!isPostgresEnabled()) {
    return readJsonDB();
  }

  const p = getPool();
  const [adminRes, groupsRes, teachersRes, classesRes, studentsRes, recordsRes, noticesRes, requestsRes, deletedRes, auditRes] = await Promise.all([
    p.query("SELECT value FROM app_settings WHERE key = 'admin'"),
    p.query('SELECT id, name FROM class_groups ORDER BY name ASC'),
    p.query('SELECT id, username, name, department, passcode, class_ids FROM teachers ORDER BY id ASC'),
    p.query('SELECT id, name, code, schedule, class_group_id FROM classes ORDER BY code ASC'),
    p.query('SELECT id, name, pin, class_group_id, class_group_ids, class_ids FROM students ORDER BY id ASC'),
    p.query('SELECT id, class_id, date, time, updated_at, entries FROM attendance_records ORDER BY date DESC'),
    p.query('SELECT id, title, message, class_group_id, class_id, author_id, author_name, author_role, created_at FROM notices ORDER BY created_at DESC'),
    p.query('SELECT id, record_id, student_id, class_id, date, time, reason, status, teacher_note, created_at, resolved_at FROM correction_requests ORDER BY created_at DESC'),
    p.query('SELECT id, original_record_id, class_id, date, time, entries, deleted_by_id, deleted_by_name, deleted_at FROM deleted_records ORDER BY deleted_at DESC'),
    p.query('SELECT id, action, record_id, class_id, date, time, actor_id, actor_name, actor_role, details, changes, created_at FROM attendance_audit_logs ORDER BY created_at DESC LIMIT 500')
  ]);

  const admin = adminRes.rows[0]
    ? { username: process.env.ADMIN_USERNAME || 'admin', ...adminRes.rows[0].value }
    : { username: process.env.ADMIN_USERNAME || 'admin', name: 'Administrator', passcode: process.env.ADMIN_PASSCODE || 'ADMIN123' };

  return {
    admin,
    classGroups: groupsRes.rows,
    teachers: teachersRes.rows.map((r) => ({
      id: r.id,
      username: r.username || r.id.toLowerCase(),
      name: r.name,
      department: r.department,
      passcode: r.passcode,
      classIds: Array.isArray(r.class_ids) ? r.class_ids : []
    })),
    classes: classesRes.rows.map((c) => ({
      id: c.id,
      name: c.name,
      code: c.code,
      schedule: c.schedule,
      classGroupId: c.class_group_id || ''
    })),
    students: studentsRes.rows.map((r) => {
      const groupIds = Array.isArray(r.class_group_ids) && r.class_group_ids.length > 0
        ? r.class_group_ids
        : (r.class_group_id ? [r.class_group_id] : []);
      return {
        id: r.id,
        name: r.name,
        pin: r.pin,
        classGroupId: groupIds[0] || '',
        classGroupIds: groupIds,
        classIds: Array.isArray(r.class_ids) ? r.class_ids : []
      };
    }),
    records: recordsRes.rows.map((r) => ({
      id: r.id,
      classId: r.class_id,
      date: r.date,
      time: r.time || '',
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
      entries: r.entries || {}
    })),
    notices: noticesRes.rows.map((n) => ({
      id: n.id,
      title: n.title,
      message: n.message,
      classGroupId: n.class_group_id || '',
      classId: n.class_id || '',
      authorId: n.author_id || '',
      authorName: n.author_name,
      authorRole: n.author_role,
      createdAt: n.created_at instanceof Date ? n.created_at.toISOString() : String(n.created_at)
    })),
    correctionRequests: requestsRes.rows.map((q) => ({
      id: q.id,
      recordId: q.record_id,
      studentId: q.student_id,
      classId: q.class_id,
      date: q.date,
      time: q.time || '',
      reason: q.reason,
      status: q.status || 'pending',
      teacherNote: q.teacher_note || '',
      createdAt: q.created_at instanceof Date ? q.created_at.toISOString() : String(q.created_at),
      resolvedAt: q.resolved_at || ''
    })),
    deletedRecords: deletedRes.rows.map((d) => ({
      id: d.id,
      originalRecordId: d.original_record_id,
      classId: d.class_id,
      date: d.date,
      time: d.time || '',
      entries: d.entries || {},
      deletedById: d.deleted_by_id || '',
      deletedByName: d.deleted_by_name || '',
      deletedAt: d.deleted_at instanceof Date ? d.deleted_at.toISOString() : String(d.deleted_at)
    })),
    auditLogs: auditRes.rows.map((a) => ({
      id: a.id,
      action: a.action,
      recordId: a.record_id || '',
      classId: a.class_id,
      date: a.date,
      time: a.time || '',
      actorId: a.actor_id || '',
      actorName: a.actor_name,
      actorRole: a.actor_role || 'teacher',
      details: a.details || '',
      changes: Array.isArray(a.changes) ? a.changes : [],
      createdAt: a.created_at instanceof Date ? a.created_at.toISOString() : String(a.created_at)
    }))
  };
}

async function createClassGroup(group) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    db.classGroups.push(group);
    writeJsonDB(db);
    return group;
  }

  await getPool().query('INSERT INTO class_groups (id, name) VALUES ($1, $2)', [group.id, group.name]);
  return group;
}

async function deleteClassGroup(groupId) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.classGroups.findIndex((g) => g.id.toUpperCase() === groupId.toUpperCase());
    if (idx < 0) return false;
    const removedId = db.classGroups[idx].id;
    db.classGroups.splice(idx, 1);
    db.classes.forEach((c) => {
      if (c.classGroupId === removedId) c.classGroupId = '';
    });
    db.students.forEach((s) => {
      if (Array.isArray(s.classGroupIds)) {
        s.classGroupIds = s.classGroupIds.filter((id) => id !== removedId);
      }
      if (s.classGroupId === removedId) {
        s.classGroupId = (s.classGroupIds && s.classGroupIds[0]) || '';
      }
    });
    writeJsonDB(db);
    return true;
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const delRes = await client.query('DELETE FROM class_groups WHERE UPPER(id) = UPPER($1) RETURNING id', [groupId]);
    if (delRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    const removedId = delRes.rows[0].id;
    await client.query("UPDATE classes SET class_group_id = '' WHERE class_group_id = $1", [removedId]);
    await client.query("UPDATE students SET class_group_id = '' WHERE class_group_id = $1", [removedId]);
    await client.query(
      `UPDATE students SET class_group_ids = COALESCE(
        (SELECT jsonb_agg(elem) FROM jsonb_array_elements_text(class_group_ids) elem WHERE elem <> $1),
        '[]'::jsonb
      )`,
      [removedId]
    );
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function upsertAttendanceRecord(record) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.records.findIndex((r) => r.id === record.id);
    if (idx >= 0) db.records[idx] = record;
    else db.records.push(record);
    writeJsonDB(db);
    return record;
  }

  await getPool().query(
    `INSERT INTO attendance_records (id, class_id, date, time, updated_at, entries)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       time = EXCLUDED.time,
       updated_at = EXCLUDED.updated_at,
       entries = EXCLUDED.entries`,
    [record.id, record.classId, record.date, record.time || '', record.updatedAt, JSON.stringify(record.entries)]
  );
  return record;
}

async function deleteAttendanceRecord(recordId) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const before = db.records.length;
    db.records = db.records.filter((r) => r.id !== recordId);
    if (db.records.length === before) return false;
    writeJsonDB(db);
    return true;
  }

  const res = await getPool().query('DELETE FROM attendance_records WHERE id = $1', [recordId]);
  return res.rowCount > 0;
}

async function createStudent(student) {
  const groupIds = Array.isArray(student.classGroupIds)
    ? student.classGroupIds
    : (student.classGroupId ? [student.classGroupId] : []);
  const primaryGroupId = groupIds[0] || '';

  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    db.students.push({ ...student, classGroupId: primaryGroupId, classGroupIds: groupIds });
    writeJsonDB(db);
    return { ...student, classGroupId: primaryGroupId, classGroupIds: groupIds };
  }

  await getPool().query(
    'INSERT INTO students (id, name, pin, class_group_id, class_group_ids, class_ids) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)',
    [student.id, student.name, student.pin, primaryGroupId, JSON.stringify(groupIds), JSON.stringify(student.classIds)]
  );
  return { ...student, classGroupId: primaryGroupId, classGroupIds: groupIds };
}

async function createStudentsBulk(studentsList) {
  const normalized = studentsList.map((s) => {
    const groupIds = Array.isArray(s.classGroupIds)
      ? s.classGroupIds
      : (s.classGroupId ? [s.classGroupId] : []);
    return { ...s, classGroupId: groupIds[0] || '', classGroupIds: groupIds };
  });

  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    db.students.push(...normalized);
    writeJsonDB(db);
    return normalized;
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    for (const s of normalized) {
      await client.query(
        'INSERT INTO students (id, name, pin, class_group_id, class_group_ids, class_ids) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)',
        [s.id, s.name, s.pin, s.classGroupId, JSON.stringify(s.classGroupIds), JSON.stringify(s.classIds)]
      );
    }
    await client.query('COMMIT');
    return normalized;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateStudentsBulk(studentsList) {
  if (!studentsList.length) return [];
  const normalized = studentsList.map((s) => {
    const groupIds = Array.isArray(s.classGroupIds)
      ? s.classGroupIds
      : (s.classGroupId ? [s.classGroupId] : []);
    return { ...s, classGroupId: groupIds[0] || '', classGroupIds: groupIds };
  });

  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const byId = new Map(normalized.map((s) => [s.id.toUpperCase(), s]));
    db.students = db.students.map((existing) => byId.get(existing.id.toUpperCase()) || existing);
    writeJsonDB(db);
    return normalized;
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    for (const s of normalized) {
      await client.query(
        'UPDATE students SET name = $2, pin = $3, class_group_id = $4, class_group_ids = $5::jsonb, class_ids = $6::jsonb WHERE id = $1',
        [s.id, s.name, s.pin, s.classGroupId, JSON.stringify(s.classGroupIds), JSON.stringify(s.classIds)]
      );
    }
    await client.query('COMMIT');
    return normalized;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateStudent(student) {
  const groupIds = Array.isArray(student.classGroupIds)
    ? student.classGroupIds
    : (student.classGroupId ? [student.classGroupId] : []);
  const primaryGroupId = groupIds[0] || '';
  const updated = { ...student, classGroupId: primaryGroupId, classGroupIds: groupIds };

  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.students.findIndex((s) => s.id === student.id);
    if (idx >= 0) db.students[idx] = updated;
    writeJsonDB(db);
    return updated;
  }

  await getPool().query(
    'UPDATE students SET name = $2, pin = $3, class_group_id = $4, class_group_ids = $5::jsonb, class_ids = $6::jsonb WHERE id = $1',
    [updated.id, updated.name, updated.pin, updated.classGroupId, JSON.stringify(updated.classGroupIds), JSON.stringify(updated.classIds)]
  );
  return updated;
}

async function deleteStudent(studentId) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.students.findIndex((s) => s.id.toUpperCase() === studentId.toUpperCase());
    if (idx < 0) return false;
    const removedId = db.students[idx].id;
    db.students.splice(idx, 1);
    db.records.forEach((rec) => {
      delete rec.entries[removedId];
    });
    writeJsonDB(db);
    return true;
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const delRes = await client.query('DELETE FROM students WHERE UPPER(id) = UPPER($1) RETURNING id', [studentId]);
    if (delRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    const removedId = delRes.rows[0].id;
    await client.query('UPDATE attendance_records SET entries = entries - $1', [removedId]);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function createTeacher(teacher) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    db.teachers.push(teacher);
    writeJsonDB(db);
    return teacher;
  }

  await getPool().query(
    'INSERT INTO teachers (id, username, name, department, passcode, class_ids) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
    [teacher.id, teacher.username, teacher.name, teacher.department, teacher.passcode, JSON.stringify(teacher.classIds)]
  );
  return teacher;
}

async function updateTeacher(teacher) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.teachers.findIndex((t) => t.id === teacher.id);
    if (idx >= 0) db.teachers[idx] = teacher;
    writeJsonDB(db);
    return teacher;
  }

  await getPool().query(
    'UPDATE teachers SET username = $2, name = $3, department = $4, passcode = $5, class_ids = $6::jsonb WHERE id = $1',
    [teacher.id, teacher.username, teacher.name, teacher.department, teacher.passcode, JSON.stringify(teacher.classIds)]
  );
  return teacher;
}

async function deleteTeacher(teacherId) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.teachers.findIndex((t) => t.id.toUpperCase() === teacherId.toUpperCase());
    if (idx < 0) return false;
    db.teachers.splice(idx, 1);
    writeJsonDB(db);
    return true;
  }

  const res = await getPool().query('DELETE FROM teachers WHERE UPPER(id) = UPPER($1)', [teacherId]);
  return res.rowCount > 0;
}

async function createClass(cls) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    db.classes.push(cls);
    db.students.forEach((s) => {
      const groupIds = Array.isArray(s.classGroupIds) ? s.classGroupIds : (s.classGroupId ? [s.classGroupId] : []);
      const matchesGroup = !cls.classGroupId || groupIds.length === 0 || groupIds.includes(cls.classGroupId);
      if (matchesGroup && !s.classIds.includes(cls.id)) {
        s.classIds.push(cls.id);
      }
    });
    writeJsonDB(db);
    return cls;
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO classes (id, name, code, schedule, class_group_id) VALUES ($1, $2, $3, $4, $5)',
      [cls.id, cls.name, cls.code, cls.schedule, cls.classGroupId || '']
    );
    if (cls.classGroupId) {
      await client.query(
        `UPDATE students SET class_ids = class_ids || to_jsonb($1::text)
         WHERE (class_group_ids @> to_jsonb($2::text) OR jsonb_array_length(class_group_ids) = 0)
           AND NOT (class_ids @> to_jsonb($1::text))`,
        [cls.id, cls.classGroupId]
      );
    } else {
      await client.query(
        `UPDATE students SET class_ids = class_ids || to_jsonb($1::text)
         WHERE NOT (class_ids @> to_jsonb($1::text))`,
        [cls.id]
      );
    }
    await client.query('COMMIT');
    return cls;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateClass(cls) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.classes.findIndex((c) => c.id === cls.id);
    if (idx >= 0) db.classes[idx] = cls;
    writeJsonDB(db);
    return cls;
  }

  await getPool().query(
    'UPDATE classes SET name = $2, code = $3, schedule = $4, class_group_id = $5 WHERE id = $1',
    [cls.id, cls.name, cls.code, cls.schedule, cls.classGroupId || '']
  );
  return cls;
}

async function deleteClass(classId) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.classes.findIndex((c) => c.id.toUpperCase() === classId.toUpperCase());
    if (idx < 0) return false;
    const removedId = db.classes[idx].id;
    db.classes.splice(idx, 1);
    db.students.forEach((s) => {
      s.classIds = s.classIds.filter((id) => id !== removedId);
    });
    db.teachers.forEach((t) => {
      t.classIds = t.classIds.filter((id) => id !== removedId);
    });
    db.records = db.records.filter((r) => r.classId !== removedId);
    writeJsonDB(db);
    return true;
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const delRes = await client.query('DELETE FROM classes WHERE UPPER(id) = UPPER($1) RETURNING id', [classId]);
    if (delRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    const removedId = delRes.rows[0].id;
    await client.query(
      `UPDATE students SET class_ids = COALESCE(
        (SELECT jsonb_agg(elem) FROM jsonb_array_elements_text(class_ids) elem WHERE elem <> $1),
        '[]'::jsonb
      )`,
      [removedId]
    );
    await client.query(
      `UPDATE teachers SET class_ids = COALESCE(
        (SELECT jsonb_agg(elem) FROM jsonb_array_elements_text(class_ids) elem WHERE elem <> $1),
        '[]'::jsonb
      )`,
      [removedId]
    );
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function createNotice(notice) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    db.notices.unshift(notice);
    writeJsonDB(db);
    return notice;
  }

  await getPool().query(
    `INSERT INTO notices (id, title, message, class_group_id, class_id, author_id, author_name, author_role, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      notice.id,
      notice.title,
      notice.message,
      notice.classGroupId || '',
      notice.classId || '',
      notice.authorId || '',
      notice.authorName,
      notice.authorRole,
      notice.createdAt
    ]
  );
  return notice;
}

async function deleteNotice(noticeId) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const before = db.notices.length;
    db.notices = db.notices.filter((n) => n.id !== noticeId);
    if (db.notices.length === before) return false;
    writeJsonDB(db);
    return true;
  }

  const res = await getPool().query('DELETE FROM notices WHERE id = $1', [noticeId]);
  return res.rowCount > 0;
}

async function createCorrectionRequest(reqItem) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    db.correctionRequests.unshift(reqItem);
    writeJsonDB(db);
    return reqItem;
  }

  await getPool().query(
    `INSERT INTO correction_requests (id, record_id, student_id, class_id, date, time, reason, status, teacher_note, created_at, resolved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      reqItem.id,
      reqItem.recordId,
      reqItem.studentId,
      reqItem.classId,
      reqItem.date,
      reqItem.time || '',
      reqItem.reason,
      reqItem.status || 'pending',
      reqItem.teacherNote || '',
      reqItem.createdAt,
      reqItem.resolvedAt || ''
    ]
  );
  return reqItem;
}

async function updateCorrectionRequest(reqItem) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.correctionRequests.findIndex((q) => q.id === reqItem.id);
    if (idx >= 0) db.correctionRequests[idx] = reqItem;
    writeJsonDB(db);
    return reqItem;
  }

  await getPool().query(
    `UPDATE correction_requests
     SET status = $2, teacher_note = $3, resolved_at = $4
     WHERE id = $1`,
    [reqItem.id, reqItem.status, reqItem.teacherNote || '', reqItem.resolvedAt || '']
  );
  return reqItem;
}

async function archiveDeletedRecord(item) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    db.deletedRecords.unshift(item);
    writeJsonDB(db);
    return item;
  }

  await getPool().query(
    `INSERT INTO deleted_records (id, original_record_id, class_id, date, time, entries, deleted_by_id, deleted_by_name, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
    [
      item.id,
      item.originalRecordId,
      item.classId,
      item.date,
      item.time || '',
      JSON.stringify(item.entries || {}),
      item.deletedById || '',
      item.deletedByName || '',
      item.deletedAt
    ]
  );
  return item;
}

async function restoreDeletedRecord(deletedId) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const idx = db.deletedRecords.findIndex((d) => d.id === deletedId);
    if (idx < 0) return null;
    const item = db.deletedRecords[idx];
    db.deletedRecords.splice(idx, 1);
    let recId = item.originalRecordId || `${item.classId}_${item.date}${item.time ? '_' + item.time : ''}`;
    if (db.records.some((r) => r.id === recId)) {
      recId = `${recId}_restored_${Date.now().toString(36)}`;
    }
    const restored = {
      id: recId,
      classId: item.classId,
      date: item.date,
      time: item.time || '',
      updatedAt: new Date().toISOString(),
      entries: item.entries || {}
    };
    db.records.push(restored);
    writeJsonDB(db);
    return restored;
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const findRes = await client.query(
      'SELECT id, original_record_id, class_id, date, time, entries FROM deleted_records WHERE id = $1',
      [deletedId]
    );
    if (findRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return null;
    }
    const row = findRes.rows[0];
    let recId = row.original_record_id || `${row.class_id}_${row.date}${row.time ? '_' + row.time : ''}`;
    const clashRes = await client.query('SELECT id FROM attendance_records WHERE id = $1', [recId]);
    if (clashRes.rowCount > 0) {
      recId = `${recId}_restored_${Date.now().toString(36)}`;
    }
    const nowIso = new Date().toISOString();
    await client.query(
      `INSERT INTO attendance_records (id, class_id, date, time, updated_at, entries)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [recId, row.class_id, row.date, row.time || '', nowIso, JSON.stringify(row.entries || {})]
    );
    await client.query('DELETE FROM deleted_records WHERE id = $1', [deletedId]);
    await client.query('COMMIT');
    return {
      id: recId,
      classId: row.class_id,
      date: row.date,
      time: row.time || '',
      updatedAt: nowIso,
      entries: row.entries || {}
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function removeDeletedLog(deletedId) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    const before = db.deletedRecords.length;
    db.deletedRecords = db.deletedRecords.filter((d) => d.id !== deletedId);
    if (db.deletedRecords.length === before) return false;
    writeJsonDB(db);
    return true;
  }

  const res = await getPool().query('DELETE FROM deleted_records WHERE id = $1', [deletedId]);
  return res.rowCount > 0;
}

async function createAuditLog(entry) {
  if (!isPostgresEnabled()) {
    const db = readJsonDB();
    db.auditLogs.unshift(entry);
    if (db.auditLogs.length > 500) db.auditLogs = db.auditLogs.slice(0, 500);
    writeJsonDB(db);
    return entry;
  }

  await getPool().query(
    `INSERT INTO attendance_audit_logs (id, action, record_id, class_id, date, time, actor_id, actor_name, actor_role, details, changes, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
    [
      entry.id,
      entry.action,
      entry.recordId || '',
      entry.classId,
      entry.date,
      entry.time || '',
      entry.actorId || '',
      entry.actorName || 'User',
      entry.actorRole || 'teacher',
      entry.details || '',
      JSON.stringify(entry.changes || []),
      entry.createdAt
    ]
  );
  return entry;
}

module.exports = {
  initDB,
  getStorageMode,
  getFullState,
  createClassGroup,
  deleteClassGroup,
  upsertAttendanceRecord,
  deleteAttendanceRecord,
  createStudent,
  createStudentsBulk,
  updateStudentsBulk,
  updateStudent,
  deleteStudent,
  createTeacher,
  updateTeacher,
  deleteTeacher,
  createClass,
  updateClass,
  deleteClass,
  createNotice,
  deleteNotice,
  createCorrectionRequest,
  updateCorrectionRequest,
  archiveDeletedRecord,
  restoreDeletedRecord,
  removeDeletedLog,
  createAuditLog
};
