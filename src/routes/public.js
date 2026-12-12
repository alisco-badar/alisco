const express = require('express');
const bcrypt = require('bcryptjs');
const { db, getSettings } = require('../db');
const h = require('../helpers');

const router = express.Router();

const COURSE_CARD_SQL = `
  SELECT c.*, s.name AS subject_name, s.icon AS subject_icon, u.name AS teacher_name,
    (SELECT COUNT(*) FROM lessons l WHERE l.course_id = c.id) AS lesson_count,
    (SELECT COUNT(*) FROM enrollments e WHERE e.course_id = c.id) AS student_count
  FROM courses c
  LEFT JOIN subjects s ON s.id = c.subject_id
  LEFT JOIN users u ON u.id = c.teacher_id`;

router.get('/', (req, res) => {
  const courses = db.prepare(`${COURSE_CARD_SQL} WHERE c.published = 1 ORDER BY c.created_at DESC LIMIT 6`).all();
  const subjects = db
    .prepare('SELECT s.*, (SELECT COUNT(*) FROM courses c WHERE c.subject_id = s.id AND c.published = 1) AS n FROM subjects s ORDER BY s.name')
    .all();
  const teachers = db
    .prepare(
      "SELECT u.id, u.name, u.bio, (SELECT COUNT(*) FROM courses c WHERE c.teacher_id = u.id AND c.published = 1) AS n FROM users u WHERE u.role = 'teacher' AND u.active = 1 ORDER BY n DESC LIMIT 4"
    )
    .all();
  const stats = {
    courses: db.prepare('SELECT COUNT(*) AS n FROM courses WHERE published = 1').get().n,
    students: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'student'").get().n,
    lessons: db.prepare('SELECT COUNT(*) AS n FROM lessons l JOIN courses c ON c.id = l.course_id WHERE c.published = 1').get().n,
    teachers: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'teacher' AND active = 1").get().n,
  };
  res.render('public/home', { courses, subjects, teachers, stats });
});

router.get('/courses', (req, res) => {
  const { q = '', subject = '', grade = '' } = req.query;
  const where = ['c.published = 1'];
  const params = [];
  if (q) {
    where.push('(c.title LIKE ? OR c.description LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }
  if (subject) {
    where.push('c.subject_id = ?');
    params.push(h.toInt(subject));
  }
  if (grade) {
    where.push('c.grade = ?');
    params.push(grade);
  }
  const courses = db.prepare(`${COURSE_CARD_SQL} WHERE ${where.join(' AND ')} ORDER BY c.created_at DESC`).all(...params);
  const subjects = db.prepare('SELECT * FROM subjects ORDER BY name').all();
  res.render('public/courses', { title: 'الدورات', courses, subjects, q, subject, grade });
});

router.get('/courses/:id', (req, res) => {
  const id = h.toInt(req.params.id);
  const course = db.prepare(`${COURSE_CARD_SQL} WHERE c.id = ?`).get(id);
  if (!course || (!course.published && !h.canManageCourse(req.user, id))) {
    return res.status(404).render('public/error', { title: 'غير موجود', message: 'هذه الدورة غير متاحة.' });
  }
  const sections = db.prepare('SELECT * FROM sections WHERE course_id = ? ORDER BY position, id').all(id);
  const lessons = db.prepare('SELECT id, section_id, title, type, duration, free_preview, live_at FROM lessons WHERE course_id = ? ORDER BY position, id').all(id);
  for (const s of sections) s.lessons = lessons.filter((l) => l.section_id === s.id);
  const teacher = course.teacher_id ? db.prepare('SELECT id, name, bio FROM users WHERE id = ?').get(course.teacher_id) : null;
  const quizCount = db.prepare('SELECT COUNT(*) AS n FROM quizzes WHERE course_id = ? AND published = 1').get(id).n;
  const assignmentCount = db.prepare('SELECT COUNT(*) AS n FROM assignments WHERE course_id = ?').get(id).n;
  const enrolled = req.user ? h.canAccessCourse(req.user, id) : false;
  res.render('public/course', { title: course.title, course, sections, teacher, quizCount, assignmentCount, enrolled });
});

router.get('/teachers', (req, res) => {
  const teachers = db
    .prepare(
      "SELECT u.id, u.name, u.bio, (SELECT COUNT(*) FROM courses c WHERE c.teacher_id = u.id AND c.published = 1) AS n FROM users u WHERE u.role = 'teacher' AND u.active = 1 ORDER BY u.name"
    )
    .all();
  res.render('public/teachers', { title: 'المعلمون', teachers });
});

router.get('/teachers/:id', (req, res) => {
  const teacher = db.prepare("SELECT id, name, bio FROM users WHERE id = ? AND role = 'teacher' AND active = 1").get(h.toInt(req.params.id));
  if (!teacher) return res.status(404).render('public/error', { title: 'غير موجود', message: 'المعلم غير موجود.' });
  const courses = db.prepare(`${COURSE_CARD_SQL} WHERE c.published = 1 AND c.teacher_id = ? ORDER BY c.created_at DESC`).all(teacher.id);
  res.render('public/teacher', { title: teacher.name, teacher, courses });
});

// ---------- Auth ----------
// Simple in-memory throttle for login attempts.
const attempts = new Map();
function throttled(key) {
  const now = Date.now();
  const a = attempts.get(key) || { n: 0, t: now };
  if (now - a.t > 15 * 60 * 1000) {
    a.n = 0;
    a.t = now;
  }
  return a;
}

router.get('/login', (req, res) => {
  if (req.user) return res.redirect(req.user.role === 'student' ? '/dashboard' : '/admin');
  res.render('public/login', { title: 'تسجيل الدخول', email: '' });
});

router.post('/login', (req, res) => {
  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '');
  const key = `${req.ip}|${email.toLowerCase()}`;
  const a = throttled(key);
  if (a.n >= 10) {
    h.flash(req, 'error', 'محاولات كثيرة. حاول بعد ربع ساعة.');
    return res.redirect('/login');
  }
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!u || !bcrypt.compareSync(password, u.password_hash)) {
    a.n++;
    attempts.set(key, a);
    res.locals.flash = [{ type: 'error', msg: 'البريد أو كلمة المرور غير صحيحة.' }];
    return res.status(401).render('public/login', { title: 'تسجيل الدخول', email });
  }
  if (!u.active) {
    res.locals.flash = [{ type: 'error', msg: 'هذا الحساب موقوف. تواصل مع الإدارة.' }];
    return res.status(403).render('public/login', { title: 'تسجيل الدخول', email });
  }
  attempts.delete(key);
  const returnTo = req.session.returnTo;
  req.session.regenerate((err) => {
    if (err) throw err;
    req.session.userId = u.id;
    const dest = returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : u.role === 'student' ? '/dashboard' : '/admin';
    res.redirect(dest);
  });
});

router.get('/register', (req, res) => {
  if (getSettings().allow_registration !== '1') return res.render('public/error', { title: 'التسجيل مغلق', message: 'التسجيل مغلق حالياً. تواصل مع الإدارة.' });
  res.render('public/register', { title: 'حساب جديد', form: {} });
});

router.post('/register', (req, res) => {
  const settings = getSettings();
  if (settings.allow_registration !== '1') return res.redirect('/register');
  const form = {
    name: String(req.body.name || '').trim(),
    email: String(req.body.email || '').trim().toLowerCase(),
    phone: String(req.body.phone || '').trim(),
    grade: String(req.body.grade || '').trim(),
  };
  const password = String(req.body.password || '');
  const errors = [];
  if (form.name.length < 3) errors.push('اكتب اسمك الكامل.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) errors.push('البريد الإلكتروني غير صحيح.');
  if (password.length < 8) errors.push('كلمة المرور 8 أحرف على الأقل.');
  if (password !== req.body.password2) errors.push('كلمتا المرور غير متطابقتين.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(form.email)) errors.push('هذا البريد مسجّل مسبقاً.');
  if (errors.length) {
    res.locals.flash = errors.map((msg) => ({ type: 'error', msg }));
    return res.status(400).render('public/register', { title: 'حساب جديد', form });
  }
  const info = db
    .prepare("INSERT INTO users (name, email, phone, grade, password_hash, role) VALUES (?, ?, ?, ?, ?, 'student')")
    .run(form.name, form.email, form.phone, form.grade, bcrypt.hashSync(password, 10));
  req.session.regenerate((err) => {
    if (err) throw err;
    req.session.userId = info.lastInsertRowid;
    h.flash(req, 'success', `أهلاً ${form.name}! تم إنشاء حسابك.`);
    res.redirect('/dashboard');
  });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

module.exports = router;
