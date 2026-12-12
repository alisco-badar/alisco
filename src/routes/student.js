const express = require('express');
const bcrypt = require('bcryptjs');
const { db } = require('../db');
const h = require('../helpers');

const router = express.Router();

function courseOutline(courseId, userId) {
  const sections = db.prepare('SELECT * FROM sections WHERE course_id = ? ORDER BY position, id').all(courseId);
  const lessons = db.prepare('SELECT id, section_id, title, type, duration, free_preview, live_at FROM lessons WHERE course_id = ? ORDER BY position, id').all(courseId);
  const done = new Set(
    userId
      ? db
          .prepare('SELECT lp.lesson_id FROM lesson_progress lp JOIN lessons l ON l.id = lp.lesson_id WHERE lp.user_id = ? AND l.course_id = ?')
          .all(userId, courseId)
          .map((r) => r.lesson_id)
      : []
  );
  for (const l of lessons) l.done = done.has(l.id);
  for (const s of sections) s.lessons = lessons.filter((l) => l.section_id === s.id);
  const ordered = sections.flatMap((s) => s.lessons);
  return { sections, lessons: ordered, doneCount: done.size, total: lessons.length };
}

function courseProgress(courseId, userId) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM lessons WHERE course_id = ?').get(courseId).n;
  const done = db
    .prepare('SELECT COUNT(*) AS n FROM lesson_progress lp JOIN lessons l ON l.id = lp.lesson_id WHERE lp.user_id = ? AND l.course_id = ?')
    .get(userId, courseId).n;
  return total ? Math.round((done / total) * 100) : 0;
}

// Loads the course and checks access; renders a helpful page if not enrolled.
function loadCourse(req, res) {
  const courseId = h.toInt(req.params.courseId);
  const course = db
    .prepare('SELECT c.*, u.name AS teacher_name FROM courses c LEFT JOIN users u ON u.id = c.teacher_id WHERE c.id = ?')
    .get(courseId);
  if (!course) {
    res.status(404).render('public/error', { title: 'غير موجود', message: 'الدورة غير موجودة.' });
    return null;
  }
  if (!h.canAccessCourse(req.user, courseId)) {
    h.flash(req, 'error', 'اشترك في الدورة أولاً للوصول إلى محتواها.');
    res.redirect(`/courses/${courseId}`);
    return null;
  }
  return course;
}

// ---------- Dashboard ----------
router.get('/dashboard', h.requireLogin, (req, res) => {
  const uid = req.user.id;
  const courses = db
    .prepare(
      `SELECT c.*, u.name AS teacher_name, s.icon AS subject_icon, s.name AS subject_name FROM enrollments e
       JOIN courses c ON c.id = e.course_id
       LEFT JOIN users u ON u.id = c.teacher_id
       LEFT JOIN subjects s ON s.id = c.subject_id
       WHERE e.user_id = ? ORDER BY e.created_at DESC`
    )
    .all(uid);
  for (const c of courses) c.progress = courseProgress(c.id, uid);
  const courseIds = courses.map((c) => c.id);
  const inList = courseIds.length ? courseIds.join(',') : '0';
  const nowIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const live = db
    .prepare(
      `SELECT l.id, l.title, l.live_at, l.course_id, c.title AS course_title FROM lessons l JOIN courses c ON c.id = l.course_id
       WHERE l.type = 'live' AND l.course_id IN (${inList}) AND l.live_at >= ? ORDER BY l.live_at LIMIT 5`
    )
    .all(nowIso);
  const assignments = db
    .prepare(
      `SELECT a.*, c.title AS course_title, sub.id AS sub_id, sub.score FROM assignments a JOIN courses c ON c.id = a.course_id
       LEFT JOIN submissions sub ON sub.assignment_id = a.id AND sub.user_id = ?
       WHERE a.course_id IN (${inList}) AND sub.id IS NULL ORDER BY (a.due_at IS NULL), a.due_at LIMIT 5`
    )
    .all(uid);
  const announcements = db
    .prepare(
      `SELECT a.*, c.title AS course_title FROM announcements a LEFT JOIN courses c ON c.id = a.course_id
       WHERE a.course_id IS NULL OR a.course_id IN (${inList}) ORDER BY a.created_at DESC LIMIT 5`
    )
    .all();
  const tasks = db.prepare('SELECT * FROM planner_tasks WHERE user_id = ? AND done = 0 ORDER BY (due_date IS NULL), due_date LIMIT 5').all(uid);
  const quizStats = db.prepare('SELECT COUNT(*) AS n, AVG(score * 100.0 / total) AS avg FROM quiz_attempts WHERE user_id = ? AND total > 0').get(uid);
  res.render('student/dashboard', { title: 'لوحتي', courses, live, assignments, announcements, tasks, quizStats });
});

// ---------- Enrolment ----------
router.post('/redeem', h.requireLogin, (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase().replace(/\s+/g, '');
  const row = db.prepare('SELECT * FROM codes WHERE code = ?').get(code);
  const back = req.get('referer') || '/dashboard';
  if (!row) {
    h.flash(req, 'error', 'الكود غير صحيح.');
    return res.redirect(back);
  }
  if (row.used_by) {
    h.flash(req, 'error', row.used_by === req.user.id ? 'استخدمت هذا الكود من قبل.' : 'هذا الكود مستخدَم مسبقاً.');
    return res.redirect(back);
  }
  if (h.isEnrolled(req.user.id, row.course_id)) {
    h.flash(req, 'info', 'أنت مشترك في هذه الدورة بالفعل، ولم يُستخدم الكود.');
    return res.redirect(`/learn/${row.course_id}`);
  }
  const tx = db.transaction(() => {
    const r = db.prepare("UPDATE codes SET used_by = ?, used_at = datetime('now') WHERE id = ? AND used_by IS NULL").run(req.user.id, row.id);
    if (!r.changes) return false;
    db.prepare("INSERT OR IGNORE INTO enrollments (user_id, course_id, source) VALUES (?, ?, 'code')").run(req.user.id, row.course_id);
    return true;
  });
  if (!tx()) {
    h.flash(req, 'error', 'هذا الكود مستخدَم مسبقاً.');
    return res.redirect(back);
  }
  h.flash(req, 'success', 'تم تفعيل الدورة بنجاح! بالتوفيق 🎉');
  res.redirect(`/learn/${row.course_id}`);
});

router.post('/courses/:id/enroll', h.requireLogin, (req, res) => {
  const id = h.toInt(req.params.id);
  const course = db.prepare('SELECT * FROM courses WHERE id = ? AND published = 1').get(id);
  if (!course) return res.redirect('/courses');
  if (course.price > 0) {
    h.flash(req, 'error', 'هذه الدورة مدفوعة. استخدم كود التفعيل.');
    return res.redirect(`/courses/${id}`);
  }
  db.prepare("INSERT OR IGNORE INTO enrollments (user_id, course_id, source) VALUES (?, ?, 'free')").run(req.user.id, id);
  h.flash(req, 'success', 'تم الاشتراك في الدورة.');
  res.redirect(`/learn/${id}`);
});

// ---------- Learning ----------
router.get('/learn/:courseId', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const outline = courseOutline(course.id, req.user.id);
  const next = outline.lessons.find((l) => !l.done) || outline.lessons[0];
  const announcements = db.prepare('SELECT * FROM announcements WHERE course_id = ? ORDER BY created_at DESC LIMIT 5').all(course.id);
  res.render('student/course_home', { title: course.title, course, outline, next, announcements, tab: 'home' });
});

router.get('/learn/:courseId/lessons/:lessonId', (req, res) => {
  const courseId = h.toInt(req.params.courseId);
  const lesson = db.prepare('SELECT * FROM lessons WHERE id = ? AND course_id = ?').get(h.toInt(req.params.lessonId), courseId);
  if (!lesson) return res.status(404).render('public/error', { title: 'غير موجود', message: 'الدرس غير موجود.' });
  let course;
  if (lesson.free_preview) {
    course = db.prepare('SELECT c.*, u.name AS teacher_name FROM courses c LEFT JOIN users u ON u.id = c.teacher_id WHERE c.id = ?').get(courseId);
    if (!course || (!course.published && !h.canManageCourse(req.user, courseId))) return res.redirect('/courses');
  } else {
    if (!req.user) {
      req.session.returnTo = req.originalUrl;
      return res.redirect('/login');
    }
    course = loadCourse(req, res);
    if (!course) return;
  }
  const hasAccess = h.canAccessCourse(req.user, courseId);
  const outline = courseOutline(courseId, req.user && req.user.id);
  const idx = outline.lessons.findIndex((l) => l.id === lesson.id);
  const prev = outline.lessons[idx - 1];
  const next = outline.lessons[idx + 1];
  const video = h.videoEmbed(lesson.file_path && lesson.type === 'video' ? h.fileUrl(lesson.file_path) : lesson.video_url);
  const done = req.user && !!db.prepare('SELECT 1 FROM lesson_progress WHERE user_id = ? AND lesson_id = ?').get(req.user.id, lesson.id);
  res.render('student/lesson', { title: lesson.title, course, lesson, outline, prev, next, video, done, hasAccess, tab: 'lessons' });
});

router.post('/learn/:courseId/lessons/:lessonId/complete', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const lesson = db.prepare('SELECT id FROM lessons WHERE id = ? AND course_id = ?').get(h.toInt(req.params.lessonId), course.id);
  if (!lesson) return res.redirect(`/learn/${course.id}`);
  const exists = db.prepare('SELECT 1 FROM lesson_progress WHERE user_id = ? AND lesson_id = ?').get(req.user.id, lesson.id);
  if (exists) db.prepare('DELETE FROM lesson_progress WHERE user_id = ? AND lesson_id = ?').run(req.user.id, lesson.id);
  else db.prepare('INSERT INTO lesson_progress (user_id, lesson_id) VALUES (?, ?)').run(req.user.id, lesson.id);
  if (!exists && req.body.next) return res.redirect(`/learn/${course.id}/lessons/${h.toInt(req.body.next)}`);
  res.redirect(`/learn/${course.id}/lessons/${lesson.id}`);
});

// ---------- Quizzes ----------
router.get('/learn/:courseId/quizzes', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const quizzes = db
    .prepare(
      `SELECT q.*, (SELECT COUNT(*) FROM questions WHERE quiz_id = q.id) AS qcount,
        (SELECT MAX(score * 100.0 / total) FROM quiz_attempts WHERE quiz_id = q.id AND user_id = ? AND total > 0) AS best,
        (SELECT COUNT(*) FROM quiz_attempts WHERE quiz_id = q.id AND user_id = ?) AS tries
       FROM quizzes q WHERE q.course_id = ? AND q.published = 1 ORDER BY q.created_at`
    )
    .all(req.user.id, req.user.id, course.id);
  res.render('student/quizzes', { title: 'الاختبارات', course, quizzes, tab: 'quizzes' });
});

function loadQuiz(req, res, course) {
  const quiz = db.prepare('SELECT * FROM quizzes WHERE id = ? AND course_id = ?').get(h.toInt(req.params.quizId), course.id);
  if (!quiz || (!quiz.published && !h.canManageCourse(req.user, course.id))) {
    res.status(404).render('public/error', { title: 'غير موجود', message: 'الاختبار غير متاح.' });
    return null;
  }
  quiz.questions = db.prepare('SELECT * FROM questions WHERE quiz_id = ? ORDER BY position, id').all(quiz.id);
  for (const q of quiz.questions) q.options = JSON.parse(q.options);
  quiz.tries = db.prepare('SELECT COUNT(*) AS n FROM quiz_attempts WHERE quiz_id = ? AND user_id = ?').get(quiz.id, req.user.id).n;
  return quiz;
}

router.get('/learn/:courseId/quizzes/:quizId', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const quiz = loadQuiz(req, res, course);
  if (!quiz) return;
  const attempts = db.prepare('SELECT * FROM quiz_attempts WHERE quiz_id = ? AND user_id = ? ORDER BY created_at DESC').all(quiz.id, req.user.id);
  const blocked = quiz.max_attempts > 0 && quiz.tries >= quiz.max_attempts;
  if (!req.query.start || blocked) return res.render('student/quiz_intro', { title: quiz.title, course, quiz, attempts, blocked, tab: 'quizzes' });
  res.render('student/quiz_take', { title: quiz.title, course, quiz, tab: 'quizzes' });
});

router.post('/learn/:courseId/quizzes/:quizId', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const quiz = loadQuiz(req, res, course);
  if (!quiz) return;
  if (quiz.max_attempts > 0 && quiz.tries >= quiz.max_attempts) {
    h.flash(req, 'error', 'استنفدت عدد المحاولات المسموح.');
    return res.redirect(`/learn/${course.id}/quizzes/${quiz.id}`);
  }
  let score = 0;
  const answers = {};
  for (const q of quiz.questions) {
    const a = h.toInt(req.body[`q${q.id}`]);
    answers[q.id] = a;
    if (a === q.correct_index) score++;
  }
  const info = db
    .prepare('INSERT INTO quiz_attempts (quiz_id, user_id, score, total, answers) VALUES (?, ?, ?, ?, ?)')
    .run(quiz.id, req.user.id, score, quiz.questions.length, JSON.stringify(answers));
  res.redirect(`/learn/${course.id}/attempts/${info.lastInsertRowid}`);
});

router.get('/learn/:courseId/attempts/:attemptId', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(h.toInt(req.params.attemptId));
  if (!attempt || (attempt.user_id !== req.user.id && !h.canManageCourse(req.user, course.id))) return res.redirect(`/learn/${course.id}/quizzes`);
  req.params.quizId = attempt.quiz_id;
  const quiz = loadQuiz(req, res, course);
  if (!quiz) return;
  const answers = JSON.parse(attempt.answers);
  res.render('student/quiz_result', { title: 'نتيجة: ' + quiz.title, course, quiz, attempt, answers, tab: 'quizzes' });
});

// ---------- Assignments ----------
router.get('/learn/:courseId/assignments', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const assignments = db
    .prepare(
      `SELECT a.*, s.id AS sub_id, s.score, s.submitted_at, s.graded_at FROM assignments a
       LEFT JOIN submissions s ON s.assignment_id = a.id AND s.user_id = ?
       WHERE a.course_id = ? ORDER BY (a.due_at IS NULL), a.due_at`
    )
    .all(req.user.id, course.id);
  res.render('student/assignments', { title: 'الواجبات', course, assignments, tab: 'assignments' });
});

router.get('/learn/:courseId/assignments/:aid', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const a = db.prepare('SELECT * FROM assignments WHERE id = ? AND course_id = ?').get(h.toInt(req.params.aid), course.id);
  if (!a) return res.redirect(`/learn/${course.id}/assignments`);
  const sub = db.prepare('SELECT * FROM submissions WHERE assignment_id = ? AND user_id = ?').get(a.id, req.user.id);
  res.render('student/assignment', { title: a.title, course, a, sub, tab: 'assignments' });
});

router.post('/learn/:courseId/assignments/:aid', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const a = db.prepare('SELECT * FROM assignments WHERE id = ? AND course_id = ?').get(h.toInt(req.params.aid), course.id);
  if (!a) return res.redirect(`/learn/${course.id}/assignments`);
  const old = db.prepare('SELECT * FROM submissions WHERE assignment_id = ? AND user_id = ?').get(a.id, req.user.id);
  const file = h.pickFile(req, 'file');
  if (old && old.graded_at) {
    if (file) h.removeUpload(file.filename);
    h.flash(req, 'error', 'تم تصحيح هذا الواجب ولا يمكن تعديله.');
    return res.redirect(req.originalUrl);
  }
  const text = String(req.body.text || '').trim();
  if (!text && !file && !(old && old.file_path)) {
    h.flash(req, 'error', 'اكتب إجابتك أو ارفع ملفاً.');
    return res.redirect(req.originalUrl);
  }
  if (old) {
    if (file && old.file_path) h.removeUpload(old.file_path);
    db.prepare("UPDATE submissions SET text = ?, file_path = ?, submitted_at = datetime('now') WHERE id = ?").run(
      text,
      file ? file.filename : old.file_path,
      old.id
    );
  } else {
    db.prepare('INSERT INTO submissions (assignment_id, user_id, text, file_path) VALUES (?, ?, ?, ?)').run(a.id, req.user.id, text, file ? file.filename : null);
  }
  h.flash(req, 'success', 'تم تسليم الواجب.');
  res.redirect(req.originalUrl);
});

// ---------- Community ----------
router.get('/learn/:courseId/community', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const posts = db
    .prepare(
      `SELECT p.*, u.name AS user_name, u.role AS user_role FROM posts p JOIN users u ON u.id = p.user_id
       WHERE p.course_id = ? ORDER BY p.created_at DESC LIMIT 200`
    )
    .all(course.id);
  const roots = posts.filter((p) => !p.parent_id);
  for (const r of roots) r.replies = posts.filter((p) => p.parent_id === r.id).reverse();
  res.render('student/community', { title: 'النقاش', course, posts: roots, tab: 'community' });
});

router.post('/learn/:courseId/community', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const body = String(req.body.body || '').trim().slice(0, 4000);
  let parent = h.toInt(req.body.parent_id);
  if (parent && !db.prepare('SELECT 1 FROM posts WHERE id = ? AND course_id = ? AND parent_id IS NULL').get(parent, course.id)) parent = null;
  if (body) db.prepare('INSERT INTO posts (course_id, user_id, parent_id, body) VALUES (?, ?, ?, ?)').run(course.id, req.user.id, parent, body);
  res.redirect(`/learn/${course.id}/community`);
});

router.post('/learn/:courseId/community/:postId/delete', h.requireLogin, (req, res) => {
  const course = loadCourse(req, res);
  if (!course) return;
  const p = db.prepare('SELECT * FROM posts WHERE id = ? AND course_id = ?').get(h.toInt(req.params.postId), course.id);
  if (p && (p.user_id === req.user.id || h.canManageCourse(req.user, course.id))) db.prepare('DELETE FROM posts WHERE id = ?').run(p.id);
  res.redirect(`/learn/${course.id}/community`);
});

// ---------- Planner ----------
router.get('/planner', h.requireLogin, (req, res) => {
  const tasks = db.prepare('SELECT * FROM planner_tasks WHERE user_id = ? ORDER BY done, (due_date IS NULL), due_date, id DESC').all(req.user.id);
  res.render('student/planner', { title: 'خطة المذاكرة', tasks });
});

router.post('/planner', h.requireLogin, (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 300);
  const due = /^\d{4}-\d{2}-\d{2}$/.test(req.body.due_date || '') ? req.body.due_date : null;
  if (title) db.prepare('INSERT INTO planner_tasks (user_id, title, due_date) VALUES (?, ?, ?)').run(req.user.id, title, due);
  res.redirect('/planner');
});

router.post('/planner/:id/toggle', h.requireLogin, (req, res) => {
  db.prepare('UPDATE planner_tasks SET done = 1 - done WHERE id = ? AND user_id = ?').run(h.toInt(req.params.id), req.user.id);
  res.redirect(req.get('referer') || '/planner');
});

router.post('/planner/:id/delete', h.requireLogin, (req, res) => {
  db.prepare('DELETE FROM planner_tasks WHERE id = ? AND user_id = ?').run(h.toInt(req.params.id), req.user.id);
  res.redirect('/planner');
});

// ---------- Account ----------
router.get('/account', h.requireLogin, (req, res) => {
  res.render('student/account', { title: 'حسابي' });
});

router.post('/account', h.requireLogin, (req, res) => {
  const name = String(req.body.name || '').trim();
  const phone = String(req.body.phone || '').trim();
  if (name.length >= 3) db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(name, phone, req.user.id);
  if (req.body.new_password) {
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!bcrypt.compareSync(String(req.body.current_password || ''), u.password_hash)) {
      h.flash(req, 'error', 'كلمة المرور الحالية غير صحيحة.');
      return res.redirect('/account');
    }
    if (String(req.body.new_password).length < 8) {
      h.flash(req, 'error', 'كلمة المرور الجديدة 8 أحرف على الأقل.');
      return res.redirect('/account');
    }
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(String(req.body.new_password), 10), req.user.id);
    db.prepare('DELETE FROM sessions WHERE sid != ? AND (sess LIKE ? OR sess LIKE ?)').run(
      req.sessionID,
      `%"userId":${req.user.id},%`,
      `%"userId":${req.user.id}}%`
    );
  }
  h.flash(req, 'success', 'تم حفظ التغييرات.');
  res.redirect('/account');
});

module.exports = router;
