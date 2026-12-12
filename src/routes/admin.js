const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { db, getSettings, setSetting } = require('../db');
const h = require('../helpers');

const router = express.Router();
router.use(h.requireStaff);
router.use((req, res, next) => {
  res.locals.isAdmin = req.user.role === 'admin';
  res.locals.isoToLocalInput = h.isoToLocalInput;
  next();
});

const str = (v, max = 10000) => String(v == null ? '' : v).trim().slice(0, max);
const back = (req, fallback) => req.get('referer') || fallback;
// Only http(s) links may be stored, so a link can never run script.
const safeUrl = (v) => {
  const u = str(v, 1000);
  return /^https?:\/\//i.test(u) ? u : null;
};

function forbid(res) {
  return res.status(403).render('public/error', { title: 'غير مسموح', message: 'لا تملك صلاحية إدارة هذه الدورة.' });
}

function getCourse(req, res, id) {
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(h.toInt(id));
  if (!course) {
    res.status(404).render('public/error', { title: 'غير موجود', message: 'الدورة غير موجودة.' });
    return null;
  }
  if (!h.canManageCourse(req.user, course.id)) {
    forbid(res);
    return null;
  }
  return course;
}

// Loads a row that belongs to a course and checks the user may manage it.
function getOwned(req, res, table, id) {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(h.toInt(id));
  if (!row) {
    res.status(404).render('public/error', { title: 'غير موجود', message: 'العنصر غير موجود.' });
    return null;
  }
  if (!h.canManageCourse(req.user, row.course_id)) {
    forbid(res);
    return null;
  }
  return row;
}

function myCourses(user) {
  return user.role === 'admin'
    ? db.prepare('SELECT id, title FROM courses ORDER BY title').all()
    : db.prepare('SELECT id, title FROM courses WHERE teacher_id = ? ORDER BY title').all(user.id);
}

// ---------- Dashboard ----------
router.get('/', (req, res) => {
  const admin = req.user.role === 'admin';
  const scope = admin ? '' : `WHERE c.teacher_id = ${Number(req.user.id)}`;
  const stats = {
    students: admin
      ? db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'student'").get().n
      : db.prepare(`SELECT COUNT(DISTINCT e.user_id) AS n FROM enrollments e JOIN courses c ON c.id = e.course_id ${scope}`).get().n,
    courses: db.prepare(`SELECT COUNT(*) AS n FROM courses c ${scope}`).get().n,
    enrollments: db.prepare(`SELECT COUNT(*) AS n FROM enrollments e JOIN courses c ON c.id = e.course_id ${scope}`).get().n,
    lessons: db.prepare(`SELECT COUNT(*) AS n FROM lessons l JOIN courses c ON c.id = l.course_id ${scope}`).get().n,
    pendingSubs: db
      .prepare(`SELECT COUNT(*) AS n FROM submissions s JOIN assignments a ON a.id = s.assignment_id JOIN courses c ON c.id = a.course_id ${scope ? scope + ' AND' : 'WHERE'} s.graded_at IS NULL`)
      .get().n,
    codesUnused: admin ? db.prepare('SELECT COUNT(*) AS n FROM codes WHERE used_by IS NULL').get().n : null,
    revenue: admin
      ? db.prepare("SELECT COALESCE(SUM(c.price), 0) AS n FROM enrollments e JOIN courses c ON c.id = e.course_id WHERE e.source = 'code'").get().n
      : null,
  };
  const recentStudents = admin ? db.prepare("SELECT id, name, email, grade, created_at FROM users WHERE role = 'student' ORDER BY created_at DESC LIMIT 6").all() : [];
  const recentEnrollments = db
    .prepare(
      `SELECT e.created_at, e.source, u.name AS user_name, u.id AS user_id, c.title AS course_title, c.id AS course_id FROM enrollments e
       JOIN users u ON u.id = e.user_id JOIN courses c ON c.id = e.course_id ${scope} ORDER BY e.created_at DESC LIMIT 8`
    )
    .all();
  const topCourses = db
    .prepare(`SELECT c.id, c.title, (SELECT COUNT(*) FROM enrollments e WHERE e.course_id = c.id) AS n FROM courses c ${scope} ORDER BY n DESC LIMIT 5`)
    .all();
  const upcomingLive = db
    .prepare(
      `SELECT l.id, l.title, l.live_at, l.course_id, c.title AS course_title FROM lessons l JOIN courses c ON c.id = l.course_id
       ${scope ? scope + ' AND' : 'WHERE'} l.type = 'live' AND l.live_at >= ? ORDER BY l.live_at LIMIT 5`
    )
    .all(new Date().toISOString());
  // Enrolments over the last 14 days for the chart
  const daily = db
    .prepare(
      `SELECT date(e.created_at) AS d, COUNT(*) AS n FROM enrollments e JOIN courses c ON c.id = e.course_id
       ${scope ? scope + ' AND' : 'WHERE'} e.created_at >= date('now', '-13 days') GROUP BY d`
    )
    .all();
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const row = daily.find((r) => r.d === d);
    days.push({ d, n: row ? row.n : 0 });
  }
  res.render('admin/dashboard', { title: 'لوحة التحكم', stats, recentStudents, recentEnrollments, topCourses, upcomingLive, days });
});

// ---------- Courses ----------
router.get('/courses', (req, res) => {
  const admin = req.user.role === 'admin';
  const courses = db
    .prepare(
      `SELECT c.*, u.name AS teacher_name, s.name AS subject_name,
        (SELECT COUNT(*) FROM lessons WHERE course_id = c.id) AS lesson_count,
        (SELECT COUNT(*) FROM enrollments WHERE course_id = c.id) AS student_count
       FROM courses c LEFT JOIN users u ON u.id = c.teacher_id LEFT JOIN subjects s ON s.id = c.subject_id
       ${admin ? '' : 'WHERE c.teacher_id = ?'} ORDER BY c.created_at DESC`
    )
    .all(...(admin ? [] : [req.user.id]));
  res.render('admin/courses', { title: 'الدورات', courses });
});

function courseFormData(req) {
  return {
    subjects: db.prepare('SELECT * FROM subjects ORDER BY name').all(),
    teachers: db.prepare("SELECT id, name FROM users WHERE role IN ('teacher','admin') AND active = 1 ORDER BY name").all(),
  };
}

router.get('/courses/new', (req, res) => {
  res.render('admin/course_form', { title: 'دورة جديدة', course: { published: 0, price: 0 }, ...courseFormData(req) });
});

function readCourse(req, existing) {
  const cover = h.pickFile(req, 'cover');
  const data = {
    title: str(req.body.title, 200),
    description: str(req.body.description),
    subject_id: h.toInt(req.body.subject_id),
    grade: str(req.body.grade, 100),
    price: Math.max(0, parseFloat(req.body.price) || 0),
    published: req.body.published ? 1 : 0,
    teacher_id: req.user.role === 'admin' ? h.toInt(req.body.teacher_id) : req.user.id,
    cover: existing ? existing.cover : null,
  };
  if (cover) {
    if (!/\.(png|jpe?g|webp|gif)$/i.test(cover.filename)) h.removeUpload(cover.filename);
    else {
      if (existing && existing.cover) h.removeUpload(existing.cover);
      data.cover = cover.filename;
    }
  }
  if (req.body.remove_cover && existing && existing.cover) {
    h.removeUpload(existing.cover);
    data.cover = null;
  }
  return data;
}

router.post('/courses', (req, res) => {
  const d = readCourse(req, null);
  if (!d.title) {
    h.flash(req, 'error', 'عنوان الدورة مطلوب.');
    return res.redirect('/admin/courses/new');
  }
  const info = db
    .prepare('INSERT INTO courses (title, description, subject_id, grade, price, published, teacher_id, cover) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(d.title, d.description, d.subject_id, d.grade, d.price, d.published, d.teacher_id, d.cover);
  db.prepare('INSERT INTO sections (course_id, title, position) VALUES (?, ?, 0)').run(info.lastInsertRowid, 'الوحدة الأولى');
  h.flash(req, 'success', 'تم إنشاء الدورة. أضف الدروس الآن.');
  res.redirect(`/admin/courses/${info.lastInsertRowid}`);
});

router.get('/courses/:id', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const sections = db.prepare('SELECT * FROM sections WHERE course_id = ? ORDER BY position, id').all(course.id);
  const lessons = db.prepare('SELECT * FROM lessons WHERE course_id = ? ORDER BY position, id').all(course.id);
  for (const s of sections) s.lessons = lessons.filter((l) => l.section_id === s.id);
  const counts = {
    quizzes: db.prepare('SELECT COUNT(*) AS n FROM quizzes WHERE course_id = ?').get(course.id).n,
    assignments: db.prepare('SELECT COUNT(*) AS n FROM assignments WHERE course_id = ?').get(course.id).n,
    students: db.prepare('SELECT COUNT(*) AS n FROM enrollments WHERE course_id = ?').get(course.id).n,
  };
  res.render('admin/course_edit', { title: course.title, course, sections, counts, tab: 'content', ...courseFormData(req) });
});

router.get('/courses/:id/settings', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  res.render('admin/course_form', { title: 'إعدادات: ' + course.title, course, tab: 'settings', ...courseFormData(req) });
});

router.post('/courses/:id', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const d = readCourse(req, course);
  if (!d.title) {
    h.flash(req, 'error', 'عنوان الدورة مطلوب.');
    return res.redirect(`/admin/courses/${course.id}/settings`);
  }
  db.prepare('UPDATE courses SET title = ?, description = ?, subject_id = ?, grade = ?, price = ?, published = ?, teacher_id = ?, cover = ? WHERE id = ?').run(
    d.title,
    d.description,
    d.subject_id,
    d.grade,
    d.price,
    d.published,
    d.teacher_id,
    d.cover,
    course.id
  );
  h.flash(req, 'success', 'تم حفظ الدورة.');
  res.redirect(`/admin/courses/${course.id}/settings`);
});

router.post('/courses/:id/publish', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  db.prepare('UPDATE courses SET published = 1 - published WHERE id = ?').run(course.id);
  h.flash(req, 'success', course.published ? 'تم إخفاء الدورة.' : 'تم نشر الدورة.');
  res.redirect(back(req, '/admin/courses'));
});

router.post('/courses/:id/delete', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const files = db.prepare('SELECT file_path FROM lessons WHERE course_id = ? AND file_path IS NOT NULL').all(course.id);
  db.prepare('DELETE FROM courses WHERE id = ?').run(course.id);
  for (const f of files) h.removeUpload(f.file_path);
  if (course.cover) h.removeUpload(course.cover);
  h.flash(req, 'success', 'تم حذف الدورة.');
  res.redirect('/admin/courses');
});

// ---------- Sections ----------
router.post('/courses/:id/sections', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const title = str(req.body.title, 200);
  if (title) {
    const pos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM sections WHERE course_id = ?').get(course.id).p;
    db.prepare('INSERT INTO sections (course_id, title, position) VALUES (?, ?, ?)').run(course.id, title, pos);
  }
  res.redirect(`/admin/courses/${course.id}`);
});

router.post('/sections/:sid', (req, res) => {
  const s = getOwned(req, res, 'sections', req.params.sid);
  if (!s) return;
  const title = str(req.body.title, 200);
  if (title) db.prepare('UPDATE sections SET title = ? WHERE id = ?').run(title, s.id);
  res.redirect(`/admin/courses/${s.course_id}`);
});

router.post('/sections/:sid/move', (req, res) => {
  const s = getOwned(req, res, 'sections', req.params.sid);
  if (!s) return;
  moveRow('sections', 'course_id', s, req.body.dir);
  res.redirect(`/admin/courses/${s.course_id}`);
});

router.post('/sections/:sid/delete', (req, res) => {
  const s = getOwned(req, res, 'sections', req.params.sid);
  if (!s) return;
  const files = db.prepare('SELECT file_path FROM lessons WHERE section_id = ? AND file_path IS NOT NULL').all(s.id);
  db.prepare('DELETE FROM sections WHERE id = ?').run(s.id);
  for (const f of files) h.removeUpload(f.file_path);
  h.flash(req, 'success', 'تم حذف الوحدة ودروسها.');
  res.redirect(`/admin/courses/${s.course_id}`);
});

// Swap position with the neighbour in the same group, normalising positions first.
function moveRow(table, groupCol, row, dir) {
  const rows = db.prepare(`SELECT id FROM ${table} WHERE ${groupCol} = ? ORDER BY position, id`).all(row[groupCol]);
  const idx = rows.findIndex((r) => r.id === row.id);
  const j = dir === 'up' ? idx - 1 : idx + 1;
  if (idx < 0 || j < 0 || j >= rows.length) return;
  [rows[idx], rows[j]] = [rows[j], rows[idx]];
  const upd = db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`);
  db.transaction(() => rows.forEach((r, i) => upd.run(i, r.id)))();
}

// ---------- Lessons ----------
router.get('/courses/:id/lessons/new', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const sections = db.prepare('SELECT * FROM sections WHERE course_id = ? ORDER BY position, id').all(course.id);
  if (!sections.length) {
    h.flash(req, 'error', 'أضف وحدة أولاً.');
    return res.redirect(`/admin/courses/${course.id}`);
  }
  const lesson = { type: req.query.type || 'video', section_id: h.toInt(req.query.section) || sections[0].id };
  res.render('admin/lesson_form', { title: 'درس جديد', course, sections, lesson });
});

function readLesson(req, course, existing) {
  const file = h.pickFile(req, 'file');
  const type = ['video', 'pdf', 'text', 'live'].includes(req.body.type) ? req.body.type : 'video';
  let sectionId = h.toInt(req.body.section_id);
  if (!db.prepare('SELECT 1 FROM sections WHERE id = ? AND course_id = ?').get(sectionId, course.id)) {
    sectionId = existing ? existing.section_id : db.prepare('SELECT id FROM sections WHERE course_id = ? ORDER BY position LIMIT 1').get(course.id).id;
  }
  const d = {
    title: str(req.body.title, 300),
    type,
    section_id: sectionId,
    video_url: safeUrl(req.body.video_url),
    content: str(req.body.content, 200000) || null,
    live_at: h.localInputToIso(req.body.live_at),
    live_url: safeUrl(req.body.live_url),
    duration: h.toInt(req.body.duration),
    free_preview: req.body.free_preview ? 1 : 0,
    file_path: existing ? existing.file_path : null,
  };
  if (file) {
    if (existing && existing.file_path) h.removeUpload(existing.file_path);
    d.file_path = file.filename;
  } else if (req.body.remove_file && existing && existing.file_path) {
    h.removeUpload(existing.file_path);
    d.file_path = null;
  }
  return d;
}

router.post('/courses/:id/lessons', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const d = readLesson(req, course, null);
  if (!d.title) {
    if (d.file_path) h.removeUpload(d.file_path);
    h.flash(req, 'error', 'عنوان الدرس مطلوب.');
    return res.redirect(`/admin/courses/${course.id}/lessons/new?section=${d.section_id}&type=${d.type}`);
  }
  const pos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM lessons WHERE section_id = ?').get(d.section_id).p;
  db.prepare(
    'INSERT INTO lessons (course_id, section_id, title, type, video_url, file_path, content, live_at, live_url, duration, free_preview, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(course.id, d.section_id, d.title, d.type, d.video_url, d.file_path, d.content, d.live_at, d.live_url, d.duration, d.free_preview, pos);
  h.flash(req, 'success', 'تمت إضافة الدرس.');
  res.redirect(req.body.another ? `/admin/courses/${course.id}/lessons/new?section=${d.section_id}&type=${d.type}` : `/admin/courses/${course.id}`);
});

router.get('/lessons/:lid', (req, res) => {
  const lesson = getOwned(req, res, 'lessons', req.params.lid);
  if (!lesson) return;
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(lesson.course_id);
  const sections = db.prepare('SELECT * FROM sections WHERE course_id = ? ORDER BY position, id').all(course.id);
  res.render('admin/lesson_form', { title: 'تعديل: ' + lesson.title, course, sections, lesson });
});

router.post('/lessons/:lid', (req, res) => {
  const lesson = getOwned(req, res, 'lessons', req.params.lid);
  if (!lesson) return;
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(lesson.course_id);
  const d = readLesson(req, course, lesson);
  if (!d.title) d.title = lesson.title;
  db.prepare(
    'UPDATE lessons SET section_id = ?, title = ?, type = ?, video_url = ?, file_path = ?, content = ?, live_at = ?, live_url = ?, duration = ?, free_preview = ? WHERE id = ?'
  ).run(d.section_id, d.title, d.type, d.video_url, d.file_path, d.content, d.live_at, d.live_url, d.duration, d.free_preview, lesson.id);
  h.flash(req, 'success', 'تم حفظ الدرس.');
  res.redirect(`/admin/courses/${course.id}`);
});

router.post('/lessons/:lid/move', (req, res) => {
  const lesson = getOwned(req, res, 'lessons', req.params.lid);
  if (!lesson) return;
  moveRow('lessons', 'section_id', lesson, req.body.dir);
  res.redirect(`/admin/courses/${lesson.course_id}`);
});

router.post('/lessons/:lid/delete', (req, res) => {
  const lesson = getOwned(req, res, 'lessons', req.params.lid);
  if (!lesson) return;
  db.prepare('DELETE FROM lessons WHERE id = ?').run(lesson.id);
  h.removeUpload(lesson.file_path);
  h.flash(req, 'success', 'تم حذف الدرس.');
  res.redirect(`/admin/courses/${lesson.course_id}`);
});

// ---------- Quizzes ----------
router.get('/courses/:id/quizzes', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const quizzes = db
    .prepare(
      `SELECT q.*, (SELECT COUNT(*) FROM questions WHERE quiz_id = q.id) AS qcount,
        (SELECT COUNT(*) FROM quiz_attempts WHERE quiz_id = q.id) AS attempts,
        (SELECT AVG(score * 100.0 / total) FROM quiz_attempts WHERE quiz_id = q.id AND total > 0) AS avg
       FROM quizzes q WHERE q.course_id = ? ORDER BY q.created_at`
    )
    .all(course.id);
  res.render('admin/quizzes', { title: 'اختبارات: ' + course.title, course, quizzes, tab: 'quizzes' });
});

router.post('/courses/:id/quizzes', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const title = str(req.body.title, 200);
  if (!title) return res.redirect(`/admin/courses/${course.id}/quizzes`);
  const info = db.prepare('INSERT INTO quizzes (course_id, title) VALUES (?, ?)').run(course.id, title);
  res.redirect(`/admin/quizzes/${info.lastInsertRowid}`);
});

router.get('/quizzes/:qid', (req, res) => {
  const quiz = getOwned(req, res, 'quizzes', req.params.qid);
  if (!quiz) return;
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(quiz.course_id);
  const questions = db.prepare('SELECT * FROM questions WHERE quiz_id = ? ORDER BY position, id').all(quiz.id);
  for (const q of questions) q.options = JSON.parse(q.options);
  res.render('admin/quiz_edit', { title: quiz.title, course, quiz, questions, tab: 'quizzes' });
});

router.post('/quizzes/:qid', (req, res) => {
  const quiz = getOwned(req, res, 'quizzes', req.params.qid);
  if (!quiz) return;
  db.prepare('UPDATE quizzes SET title = ?, description = ?, time_limit = ?, max_attempts = ?, published = ? WHERE id = ?').run(
    str(req.body.title, 200) || quiz.title,
    str(req.body.description, 5000),
    h.toInt(req.body.time_limit) || null,
    Math.max(0, h.toInt(req.body.max_attempts, 0)),
    req.body.published ? 1 : 0,
    quiz.id
  );
  h.flash(req, 'success', 'تم حفظ الاختبار.');
  res.redirect(`/admin/quizzes/${quiz.id}`);
});

router.post('/quizzes/:qid/delete', (req, res) => {
  const quiz = getOwned(req, res, 'quizzes', req.params.qid);
  if (!quiz) return;
  db.prepare('DELETE FROM quizzes WHERE id = ?').run(quiz.id);
  h.flash(req, 'success', 'تم حذف الاختبار.');
  res.redirect(`/admin/courses/${quiz.course_id}/quizzes`);
});

function readQuestion(req) {
  const raw = [].concat(req.body.options || []).map((o) => str(o, 1000));
  const chosen = h.toInt(req.body.correct, 0);
  const options = [];
  let correct = 0;
  raw.forEach((o, i) => {
    if (!o) return;
    if (i === chosen) correct = options.length;
    options.push(o);
  });
  return { text: str(req.body.text, 5000), options, correct, explanation: str(req.body.explanation, 5000) };
}

router.post('/quizzes/:qid/questions', (req, res) => {
  const quiz = getOwned(req, res, 'quizzes', req.params.qid);
  if (!quiz) return;
  const q = readQuestion(req);
  if (!q.text || q.options.length < 2) {
    h.flash(req, 'error', 'اكتب السؤال وخيارين على الأقل.');
    return res.redirect(`/admin/quizzes/${quiz.id}#new`);
  }
  const pos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM questions WHERE quiz_id = ?').get(quiz.id).p;
  db.prepare('INSERT INTO questions (quiz_id, text, options, correct_index, explanation, position) VALUES (?, ?, ?, ?, ?, ?)').run(
    quiz.id,
    q.text,
    JSON.stringify(q.options),
    q.correct,
    q.explanation,
    pos
  );
  h.flash(req, 'success', 'تمت إضافة السؤال.');
  res.redirect(`/admin/quizzes/${quiz.id}#new`);
});

function getQuestion(req, res) {
  const q = db.prepare('SELECT qs.*, qz.course_id FROM questions qs JOIN quizzes qz ON qz.id = qs.quiz_id WHERE qs.id = ?').get(h.toInt(req.params.id));
  if (!q || !h.canManageCourse(req.user, q.course_id)) {
    forbid(res);
    return null;
  }
  return q;
}

router.post('/questions/:id', (req, res) => {
  const old = getQuestion(req, res);
  if (!old) return;
  const q = readQuestion(req);
  if (q.text && q.options.length >= 2) {
    db.prepare('UPDATE questions SET text = ?, options = ?, correct_index = ?, explanation = ? WHERE id = ?').run(q.text, JSON.stringify(q.options), q.correct, q.explanation, old.id);
    h.flash(req, 'success', 'تم حفظ السؤال.');
  } else h.flash(req, 'error', 'اكتب السؤال وخيارين على الأقل.');
  res.redirect(`/admin/quizzes/${old.quiz_id}#q${old.id}`);
});

router.post('/questions/:id/move', (req, res) => {
  const q = getQuestion(req, res);
  if (!q) return;
  moveRow('questions', 'quiz_id', q, req.body.dir);
  res.redirect(`/admin/quizzes/${q.quiz_id}#q${q.id}`);
});

router.post('/questions/:id/delete', (req, res) => {
  const q = getQuestion(req, res);
  if (!q) return;
  db.prepare('DELETE FROM questions WHERE id = ?').run(q.id);
  res.redirect(`/admin/quizzes/${q.quiz_id}`);
});

router.get('/quizzes/:qid/results', (req, res) => {
  const quiz = getOwned(req, res, 'quizzes', req.params.qid);
  if (!quiz) return;
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(quiz.course_id);
  const attempts = db
    .prepare('SELECT a.*, u.name AS user_name, u.email FROM quiz_attempts a JOIN users u ON u.id = a.user_id WHERE a.quiz_id = ? ORDER BY a.created_at DESC')
    .all(quiz.id);
  res.render('admin/quiz_results', { title: 'نتائج: ' + quiz.title, course, quiz, attempts, tab: 'quizzes' });
});

// ---------- Assignments ----------
router.get('/courses/:id/assignments', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const assignments = db
    .prepare(
      `SELECT a.*, (SELECT COUNT(*) FROM submissions WHERE assignment_id = a.id) AS subs,
        (SELECT COUNT(*) FROM submissions WHERE assignment_id = a.id AND graded_at IS NULL) AS pending
       FROM assignments a WHERE a.course_id = ? ORDER BY a.created_at DESC`
    )
    .all(course.id);
  res.render('admin/assignments', { title: 'واجبات: ' + course.title, course, assignments, tab: 'assignments' });
});

function readAssignment(req, existing) {
  const file = h.pickFile(req, 'file');
  const d = {
    title: str(req.body.title, 300),
    description: str(req.body.description, 50000),
    due_at: h.localInputToIso(req.body.due_at),
    max_score: Math.max(1, h.toInt(req.body.max_score, 10)),
    file_path: existing ? existing.file_path : null,
  };
  if (file) {
    if (existing && existing.file_path) h.removeUpload(existing.file_path);
    d.file_path = file.filename;
  }
  return d;
}

router.post('/courses/:id/assignments', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const d = readAssignment(req, null);
  if (!d.title) {
    if (d.file_path) h.removeUpload(d.file_path);
    h.flash(req, 'error', 'عنوان الواجب مطلوب.');
    return res.redirect(`/admin/courses/${course.id}/assignments`);
  }
  db.prepare('INSERT INTO assignments (course_id, title, description, due_at, max_score, file_path) VALUES (?, ?, ?, ?, ?, ?)').run(
    course.id,
    d.title,
    d.description,
    d.due_at,
    d.max_score,
    d.file_path
  );
  h.flash(req, 'success', 'تمت إضافة الواجب.');
  res.redirect(`/admin/courses/${course.id}/assignments`);
});

router.get('/assignments/:aid', (req, res) => {
  const a = getOwned(req, res, 'assignments', req.params.aid);
  if (!a) return;
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(a.course_id);
  const subs = db
    .prepare('SELECT s.*, u.name AS user_name, u.email FROM submissions s JOIN users u ON u.id = s.user_id WHERE s.assignment_id = ? ORDER BY (s.graded_at IS NOT NULL), s.submitted_at DESC')
    .all(a.id);
  const missing = db
    .prepare(
      `SELECT u.id, u.name FROM enrollments e JOIN users u ON u.id = e.user_id
       WHERE e.course_id = ? AND u.id NOT IN (SELECT user_id FROM submissions WHERE assignment_id = ?) ORDER BY u.name`
    )
    .all(a.course_id, a.id);
  res.render('admin/assignment_edit', { title: a.title, course, a, subs, missing, tab: 'assignments' });
});

router.post('/assignments/:aid', (req, res) => {
  const a = getOwned(req, res, 'assignments', req.params.aid);
  if (!a) return;
  const d = readAssignment(req, a);
  db.prepare('UPDATE assignments SET title = ?, description = ?, due_at = ?, max_score = ?, file_path = ? WHERE id = ?').run(
    d.title || a.title,
    d.description,
    d.due_at,
    d.max_score,
    d.file_path,
    a.id
  );
  h.flash(req, 'success', 'تم حفظ الواجب.');
  res.redirect(`/admin/assignments/${a.id}`);
});

router.post('/assignments/:aid/delete', (req, res) => {
  const a = getOwned(req, res, 'assignments', req.params.aid);
  if (!a) return;
  const files = db.prepare('SELECT file_path FROM submissions WHERE assignment_id = ? AND file_path IS NOT NULL').all(a.id);
  db.prepare('DELETE FROM assignments WHERE id = ?').run(a.id);
  for (const f of files) h.removeUpload(f.file_path);
  h.removeUpload(a.file_path);
  h.flash(req, 'success', 'تم حذف الواجب.');
  res.redirect(`/admin/courses/${a.course_id}/assignments`);
});

router.post('/submissions/:sid/grade', (req, res) => {
  const s = db.prepare('SELECT s.*, a.course_id, a.max_score FROM submissions s JOIN assignments a ON a.id = s.assignment_id WHERE s.id = ?').get(h.toInt(req.params.sid));
  if (!s || !h.canManageCourse(req.user, s.course_id)) return forbid(res);
  if (req.body.reopen) {
    db.prepare('UPDATE submissions SET score = NULL, graded_at = NULL WHERE id = ?').run(s.id);
  } else {
    const score = Math.min(Math.max(h.toInt(req.body.score, 0), 0), s.max_score);
    db.prepare("UPDATE submissions SET score = ?, feedback = ?, graded_at = datetime('now') WHERE id = ?").run(score, str(req.body.feedback, 5000), s.id);
  }
  h.flash(req, 'success', 'تم حفظ التصحيح.');
  res.redirect(`/admin/assignments/${s.assignment_id}#s${s.id}`);
});

// ---------- Course students ----------
router.get('/courses/:id/students', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const total = db.prepare('SELECT COUNT(*) AS n FROM lessons WHERE course_id = ?').get(course.id).n;
  const students = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.phone, u.grade, e.created_at AS enrolled_at, e.source,
        (SELECT COUNT(*) FROM lesson_progress lp JOIN lessons l ON l.id = lp.lesson_id WHERE lp.user_id = u.id AND l.course_id = e.course_id) AS done,
        (SELECT AVG(qa.score * 100.0 / qa.total) FROM quiz_attempts qa JOIN quizzes q ON q.id = qa.quiz_id WHERE qa.user_id = u.id AND q.course_id = e.course_id AND qa.total > 0) AS quiz_avg
       FROM enrollments e JOIN users u ON u.id = e.user_id WHERE e.course_id = ? ORDER BY e.created_at DESC`
    )
    .all(course.id);
  res.render('admin/course_students', { title: 'طلاب: ' + course.title, course, students, total, tab: 'students' });
});

router.post('/courses/:id/students', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  const email = str(req.body.email, 200);
  const u = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (!u) h.flash(req, 'error', 'لا يوجد مستخدم بهذا البريد.');
  else {
    db.prepare("INSERT OR IGNORE INTO enrollments (user_id, course_id, source) VALUES (?, ?, 'admin')").run(u.id, course.id);
    h.flash(req, 'success', 'تمت إضافة الطالب إلى الدورة.');
  }
  res.redirect(`/admin/courses/${course.id}/students`);
});

router.post('/courses/:id/students/:uid/remove', (req, res) => {
  const course = getCourse(req, res, req.params.id);
  if (!course) return;
  db.prepare('DELETE FROM enrollments WHERE course_id = ? AND user_id = ?').run(course.id, h.toInt(req.params.uid));
  h.flash(req, 'success', 'تم إلغاء اشتراك الطالب.');
  res.redirect(back(req, `/admin/courses/${course.id}/students`));
});

// ---------- Announcements ----------
router.get('/announcements', (req, res) => {
  const admin = req.user.role === 'admin';
  const list = db
    .prepare(
      `SELECT a.*, c.title AS course_title FROM announcements a LEFT JOIN courses c ON c.id = a.course_id
       ${admin ? '' : 'WHERE c.teacher_id = ?'} ORDER BY a.created_at DESC`
    )
    .all(...(admin ? [] : [req.user.id]));
  res.render('admin/announcements', { title: 'الإعلانات', list, courses: myCourses(req.user) });
});

router.post('/announcements', (req, res) => {
  const courseId = h.toInt(req.body.course_id);
  if (!courseId && req.user.role !== 'admin') return forbid(res);
  if (courseId && !h.canManageCourse(req.user, courseId)) return forbid(res);
  const title = str(req.body.title, 300);
  if (title) db.prepare('INSERT INTO announcements (course_id, title, body) VALUES (?, ?, ?)').run(courseId || null, title, str(req.body.body, 20000));
  h.flash(req, 'success', 'تم نشر الإعلان.');
  res.redirect('/admin/announcements');
});

router.post('/announcements/:id/delete', (req, res) => {
  const a = db.prepare('SELECT * FROM announcements WHERE id = ?').get(h.toInt(req.params.id));
  if (!a) return res.redirect('/admin/announcements');
  if (a.course_id ? !h.canManageCourse(req.user, a.course_id) : req.user.role !== 'admin') return forbid(res);
  db.prepare('DELETE FROM announcements WHERE id = ?').run(a.id);
  res.redirect('/admin/announcements');
});

// ======================= Admin only below =======================
router.use(h.requireAdmin);

// ---------- Users ----------
router.get('/users', (req, res) => {
  const role = ['student', 'teacher', 'admin'].includes(req.query.role) ? req.query.role : 'student';
  const q = str(req.query.q, 200);
  const params = [role];
  let where = 'u.role = ?';
  if (q) {
    where += ' AND (u.name LIKE ? OR u.email LIKE ? OR u.phone LIKE ?)';
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const users = db
    .prepare(
      `SELECT u.*, (SELECT COUNT(*) FROM enrollments WHERE user_id = u.id) AS courses,
        (SELECT COUNT(*) FROM courses WHERE teacher_id = u.id) AS teaching
       FROM users u WHERE ${where} ORDER BY u.created_at DESC LIMIT 500`
    )
    .all(...params);
  res.render('admin/users', { title: 'المستخدمون', users, role, q });
});

router.get('/users/new', (req, res) => {
  res.render('admin/user_form', { title: 'مستخدم جديد', u: { role: req.query.role || 'student', active: 1 }, enrollments: [], courses: [] });
});

router.post('/users', (req, res) => {
  const email = str(req.body.email, 200).toLowerCase();
  const name = str(req.body.name, 200);
  const role = ['student', 'teacher', 'admin'].includes(req.body.role) ? req.body.role : 'student';
  let password = String(req.body.password || '');
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    h.flash(req, 'error', 'الاسم والبريد الصحيح مطلوبان.');
    return res.redirect(`/admin/users/new?role=${role}`);
  }
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
    h.flash(req, 'error', 'البريد مسجّل مسبقاً.');
    return res.redirect(`/admin/users/new?role=${role}`);
  }
  let generated = false;
  if (password.length < 8) {
    password = crypto.randomBytes(5).toString('hex');
    generated = true;
  }
  const info = db
    .prepare('INSERT INTO users (name, email, phone, grade, bio, role, password_hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(name, email, str(req.body.phone, 50), str(req.body.grade, 100), str(req.body.bio, 5000), role, bcrypt.hashSync(password, 10));
  h.flash(req, 'success', generated ? `تم إنشاء الحساب. كلمة المرور المؤقتة: ${password}` : 'تم إنشاء الحساب.');
  res.redirect(`/admin/users/${info.lastInsertRowid}`);
});

router.get('/users/:id', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(h.toInt(req.params.id));
  if (!u) return res.redirect('/admin/users');
  const enrollments = db
    .prepare('SELECT e.*, c.title FROM enrollments e JOIN courses c ON c.id = e.course_id WHERE e.user_id = ? ORDER BY e.created_at DESC')
    .all(u.id);
  const courses = db.prepare('SELECT id, title FROM courses WHERE id NOT IN (SELECT course_id FROM enrollments WHERE user_id = ?) ORDER BY title').all(u.id);
  const attempts = db
    .prepare('SELECT a.*, q.title FROM quiz_attempts a JOIN quizzes q ON q.id = a.quiz_id WHERE a.user_id = ? ORDER BY a.created_at DESC LIMIT 20')
    .all(u.id);
  res.render('admin/user_form', { title: u.name, u, enrollments, courses, attempts });
});

router.post('/users/:id', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(h.toInt(req.params.id));
  if (!u) return res.redirect('/admin/users');
  const email = str(req.body.email, 200).toLowerCase();
  let role = ['student', 'teacher', 'admin'].includes(req.body.role) ? req.body.role : u.role;
  if (u.id === req.user.id) role = 'admin'; // can't demote yourself
  if (email !== u.email && db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(email, u.id)) {
    h.flash(req, 'error', 'البريد مستخدم لحساب آخر.');
    return res.redirect(`/admin/users/${u.id}`);
  }
  db.prepare('UPDATE users SET name = ?, email = ?, phone = ?, grade = ?, bio = ?, role = ? WHERE id = ?').run(
    str(req.body.name, 200) || u.name,
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : u.email,
    str(req.body.phone, 50),
    str(req.body.grade, 100),
    str(req.body.bio, 5000),
    role,
    u.id
  );
  if (req.body.password) {
    if (String(req.body.password).length < 8) h.flash(req, 'error', 'كلمة المرور 8 أحرف على الأقل، لم تتغير.');
    else db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(String(req.body.password), 10), u.id);
  }
  h.flash(req, 'success', 'تم الحفظ.');
  res.redirect(`/admin/users/${u.id}`);
});

router.post('/users/:id/toggle', (req, res) => {
  const id = h.toInt(req.params.id);
  if (id === req.user.id) {
    h.flash(req, 'error', 'لا يمكنك إيقاف حسابك.');
    return res.redirect(back(req, '/admin/users'));
  }
  db.prepare('UPDATE users SET active = 1 - active WHERE id = ?').run(id);
  res.redirect(back(req, '/admin/users'));
});

router.post('/users/:id/delete', (req, res) => {
  const id = h.toInt(req.params.id);
  if (id === req.user.id) {
    h.flash(req, 'error', 'لا يمكنك حذف حسابك.');
    return res.redirect(back(req, '/admin/users'));
  }
  const u = db.prepare('SELECT role FROM users WHERE id = ?').get(id);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  h.flash(req, 'success', 'تم حذف المستخدم.');
  res.redirect(`/admin/users?role=${u ? u.role : 'student'}`);
});

router.post('/users/:id/enroll', (req, res) => {
  const id = h.toInt(req.params.id);
  const courseId = h.toInt(req.body.course_id);
  if (courseId) db.prepare("INSERT OR IGNORE INTO enrollments (user_id, course_id, source) VALUES (?, ?, 'admin')").run(id, courseId);
  h.flash(req, 'success', 'تم تسجيل الطالب في الدورة.');
  res.redirect(`/admin/users/${id}`);
});

// ---------- Subjects ----------
router.get('/subjects', (req, res) => {
  const subjects = db.prepare('SELECT s.*, (SELECT COUNT(*) FROM courses WHERE subject_id = s.id) AS n FROM subjects s ORDER BY s.name').all();
  res.render('admin/subjects', { title: 'المواد', subjects });
});

router.post('/subjects', (req, res) => {
  const name = str(req.body.name, 100);
  if (name) {
    try {
      db.prepare('INSERT INTO subjects (name, icon) VALUES (?, ?)').run(name, str(req.body.icon, 8) || '📘');
    } catch {
      h.flash(req, 'error', 'المادة موجودة.');
    }
  }
  res.redirect('/admin/subjects');
});

router.post('/subjects/:id', (req, res) => {
  const name = str(req.body.name, 100);
  if (name) {
    try {
      db.prepare('UPDATE subjects SET name = ?, icon = ? WHERE id = ?').run(name, str(req.body.icon, 8) || '📘', h.toInt(req.params.id));
    } catch {
      h.flash(req, 'error', 'يوجد مادة بنفس الاسم.');
    }
  }
  res.redirect('/admin/subjects');
});

router.post('/subjects/:id/delete', (req, res) => {
  db.prepare('DELETE FROM subjects WHERE id = ?').run(h.toInt(req.params.id));
  res.redirect('/admin/subjects');
});

// ---------- Activation codes ----------
function codesQuery(req) {
  const course = h.toInt(req.query.course);
  const status = req.query.status;
  const batch = str(req.query.batch, 100);
  const where = [];
  const params = [];
  if (course) {
    where.push('k.course_id = ?');
    params.push(course);
  }
  if (status === 'used') where.push('k.used_by IS NOT NULL');
  if (status === 'unused') where.push('k.used_by IS NULL');
  if (batch) {
    where.push('k.batch = ?');
    params.push(batch);
  }
  const sql = `SELECT k.*, c.title AS course_title, u.name AS user_name, u.email AS user_email FROM codes k
    JOIN courses c ON c.id = k.course_id LEFT JOIN users u ON u.id = k.used_by
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY k.created_at DESC, k.id DESC`;
  return { sql, params, course, status, batch };
}

router.get('/codes', (req, res) => {
  const { sql, params, course, status, batch } = codesQuery(req);
  const codes = db.prepare(sql + ' LIMIT 1000').all(...params);
  const courses = db.prepare('SELECT id, title, price FROM courses ORDER BY title').all();
  const batches = db.prepare('SELECT batch, COUNT(*) AS n, SUM(used_by IS NOT NULL) AS used FROM codes WHERE batch IS NOT NULL GROUP BY batch ORDER BY MAX(created_at) DESC LIMIT 30').all();
  res.render('admin/codes', { title: 'أكواد التفعيل', codes, courses, batches, filter: { course, status, batch } });
});

router.post('/codes', (req, res) => {
  const courseId = h.toInt(req.body.course_id);
  const count = Math.min(Math.max(h.toInt(req.body.count, 1), 1), 1000);
  if (!db.prepare('SELECT 1 FROM courses WHERE id = ?').get(courseId)) {
    h.flash(req, 'error', 'اختر الدورة.');
    return res.redirect('/admin/codes');
  }
  const batch = str(req.body.batch, 100) || `دفعة ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
  const ins = db.prepare('INSERT OR IGNORE INTO codes (code, course_id, batch) VALUES (?, ?, ?)');
  let made = 0;
  db.transaction(() => {
    while (made < count) made += ins.run(h.genCode(), courseId, batch).changes;
  })();
  h.flash(req, 'success', `تم توليد ${made} كود.`);
  res.redirect(`/admin/codes?batch=${encodeURIComponent(batch)}`);
});

router.get('/codes/export.csv', (req, res) => {
  const { sql, params } = codesQuery(req);
  const rows = db.prepare(sql).all(...params);
  const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const lines = [['الكود', 'الدورة', 'الدفعة', 'الحالة', 'استخدمه', 'تاريخ الاستخدام'].map(esc).join(',')];
  for (const r of rows) lines.push([r.code, r.course_title, r.batch, r.used_by ? 'مستخدم' : 'متاح', r.user_email || '', r.used_at || ''].map(esc).join(','));
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="codes.csv"');
  res.send('﻿' + lines.join('\r\n'));
});

router.get('/codes/print', (req, res) => {
  const { sql, params } = codesQuery(req);
  const codes = db.prepare(sql).all(...params).filter((c) => !c.used_by);
  res.render('admin/codes_print', { title: 'طباعة الأكواد', codes });
});

router.post('/codes/:id/delete', (req, res) => {
  db.prepare('DELETE FROM codes WHERE id = ? AND used_by IS NULL').run(h.toInt(req.params.id));
  res.redirect(back(req, '/admin/codes'));
});

// ---------- Settings ----------
const SETTING_KEYS = [
  'site_name',
  'tagline',
  'primary_color',
  'accent_color',
  'contact_phone',
  'contact_whatsapp',
  'contact_email',
  'payment_instructions',
  'grades',
  'currency',
  'footer_text',
];

router.get('/settings', (req, res) => {
  res.render('admin/settings', { title: 'إعدادات المنصة' });
});

router.post('/settings', (req, res) => {
  for (const k of SETTING_KEYS) {
    let v = str(req.body[k], 5000);
    if ((k === 'primary_color' || k === 'accent_color') && !/^#[0-9a-f]{6}$/i.test(v)) continue;
    if (k === 'site_name' && !v) continue;
    setSetting(k, v);
  }
  setSetting('allow_registration', req.body.allow_registration ? '1' : '0');
  const logo = h.pickFile(req, 'logo');
  const s = getSettings();
  if (logo) {
    if (/\.(png|jpe?g|webp|svg)$/i.test(logo.filename)) {
      h.removeUpload(s.logo);
      setSetting('logo', logo.filename);
    } else h.removeUpload(logo.filename);
  } else if (req.body.remove_logo) {
    h.removeUpload(s.logo);
    setSetting('logo', '');
  }
  h.flash(req, 'success', 'تم حفظ الإعدادات.');
  res.redirect('/admin/settings');
});

module.exports = router;
