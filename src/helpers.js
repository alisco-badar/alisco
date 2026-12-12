const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const session = require('express-session');
const { db } = require('./db');

// ---------- Session store on SQLite ----------
class SqliteStore extends session.Store {
  constructor() {
    super();
    this.getStmt = db.prepare('SELECT sess, expires FROM sessions WHERE sid = ?');
    this.setStmt = db.prepare(
      'INSERT INTO sessions (sid, sess, expires) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires = excluded.expires'
    );
    this.delStmt = db.prepare('DELETE FROM sessions WHERE sid = ?');
    setInterval(() => db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now()), 3600 * 1000).unref();
  }
  get(sid, cb) {
    const row = this.getStmt.get(sid);
    if (!row || row.expires < Date.now()) return cb(null, null);
    cb(null, JSON.parse(row.sess));
  }
  set(sid, sess, cb) {
    const maxAge = (sess.cookie && sess.cookie.maxAge) || 86400000;
    this.setStmt.run(sid, JSON.stringify(sess), Date.now() + maxAge);
    cb && cb(null);
  }
  destroy(sid, cb) {
    this.delStmt.run(sid);
    cb && cb(null);
  }
  touch(sid, sess, cb) {
    this.set(sid, sess, cb);
  }
}

// ---------- Uploads ----------
const uploadDir = process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const ALLOWED = {
  image: ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'],
  file: ['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.zip', '.txt'],
  video: ['.mp4', '.webm', '.m4v'],
};
const allAllowed = new Set([...ALLOWED.image, ...ALLOWED.file, ...ALLOWED.video]);

const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: (Number(process.env.MAX_UPLOAD_MB) || 500) * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allAllowed.has(ext)) return cb(new Error('نوع الملف غير مسموح: ' + ext));
    cb(null, true);
  },
});

function pickFile(req, field) {
  return (req.files || []).find((f) => f.fieldname === field) || null;
}

function fileUrl(name) {
  return name ? '/uploads/' + name : '';
}

function removeUpload(name) {
  if (!name) return;
  const p = path.join(uploadDir, path.basename(name));
  fs.promises.unlink(p).catch(() => {});
}

// ---------- Auth ----------
function requireLogin(req, res, next) {
  if (!req.user) {
    req.session.returnTo = req.originalUrl;
    return res.redirect('/login');
  }
  next();
}

function requireStaff(req, res, next) {
  if (!req.user) {
    req.session.returnTo = req.originalUrl;
    return res.redirect('/login');
  }
  if (req.user.role !== 'admin' && req.user.role !== 'teacher') return res.status(403).render('public/error', { title: 'غير مسموح', message: 'هذه الصفحة للإدارة فقط.' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).render('public/error', { title: 'غير مسموح', message: 'هذه الصفحة لمدير المنصة فقط.' });
  next();
}

function isEnrolled(userId, courseId) {
  return !!db.prepare('SELECT 1 FROM enrollments WHERE user_id = ? AND course_id = ?').get(userId, courseId);
}

// Admin sees everything; teacher only their own courses.
function canManageCourse(user, courseId) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'teacher') return false;
  return !!db.prepare('SELECT 1 FROM courses WHERE id = ? AND teacher_id = ?').get(courseId, user.id);
}

function canAccessCourse(user, courseId) {
  if (!user) return false;
  return isEnrolled(user.id, courseId) || canManageCourse(user, courseId);
}

// ---------- CSRF ----------
function csrf(req, res, next) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrf = req.session.csrf;
  next();
}

// Checked after multer so multipart bodies are parsed.
function checkCsrf(req, res, next) {
  if (req.method === 'POST') {
    const token = (req.body && req.body._csrf) || req.get('x-csrf-token');
    if (!token || token !== req.session.csrf) {
      for (const f of req.files || []) removeUpload(f.filename);
      return res.status(403).render('public/error', { title: 'انتهت صلاحية الصفحة', message: 'أعد تحميل الصفحة وحاول مرة أخرى.' });
    }
  }
  next();
}

function flash(req, type, msg) {
  req.session.flash = req.session.flash || [];
  req.session.flash.push({ type, msg });
}

// ---------- Video embeds ----------
function videoEmbed(url) {
  if (!url) return null;
  let m = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|live\/|shorts\/)|youtu\.be\/)([\w-]{11})/);
  if (m) return { kind: 'iframe', src: `https://www.youtube-nocookie.com/embed/${m[1]}?rel=0&modestbranding=1` };
  m = url.match(/vimeo\.com\/(?:video\/)?(\d+)/);
  if (m) return { kind: 'iframe', src: `https://player.vimeo.com/video/${m[1]}` };
  m = url.match(/drive\.google\.com\/file\/d\/([\w-]+)/);
  if (m) return { kind: 'iframe', src: `https://drive.google.com/file/d/${m[1]}/preview` };
  if (/^\/uploads\//.test(url) || /\.(mp4|webm|m4v)(\?|$)/i.test(url)) return { kind: 'video', src: url };
  return { kind: 'link', src: url };
}

function genCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += alphabet[bytes[i] % alphabet.length];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

function toInt(v, def = null) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

function fmtDate(s, withTime = false) {
  if (!s) return '';
  const d = new Date(s.includes('T') || s.includes('Z') ? s : s.replace(' ', 'T') + 'Z');
  if (isNaN(d)) return s;
  const opts = { year: 'numeric', month: 'short', day: 'numeric' };
  if (withTime) Object.assign(opts, { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleString('ar-OM', { ...opts, timeZone: process.env.TZ_DISPLAY || 'Asia/Muscat' });
}

// datetime-local input value (local Muscat time) <-> stored ISO UTC
function localInputToIso(v) {
  if (!v) return null;
  const offset = process.env.TZ_OFFSET || '+04:00';
  const d = new Date(v + ':00' + offset);
  return isNaN(d) ? null : d.toISOString();
}
function isoToLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const m = (process.env.TZ_OFFSET || '+04:00').match(/^([+-])(\d{2}):(\d{2})$/);
  const offsetMin = m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 240;
  return new Date(d.getTime() + offsetMin * 60000).toISOString().slice(0, 16);
}

module.exports = {
  SqliteStore,
  upload,
  uploadDir,
  fileUrl,
  pickFile,
  removeUpload,
  requireLogin,
  requireStaff,
  requireAdmin,
  isEnrolled,
  canManageCourse,
  canAccessCourse,
  csrf,
  checkCsrf,
  flash,
  videoEmbed,
  genCode,
  toInt,
  fmtDate,
  localInputToIso,
  isoToLocalInput,
};
