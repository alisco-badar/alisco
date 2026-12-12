const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const { db, getSettings, ensureAdmin } = require('./db');
const h = require('./helpers');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  next();
});

app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '7d' }));
app.use(
  '/uploads',
  express.static(h.uploadDir, {
    maxAge: '7d',
    setHeaders: (res, filePath) => {
      // Never let an uploaded file run as a page on this site.
      if (/\.(svg|html?)$/i.test(filePath)) res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    },
  })
);
app.use(express.urlencoded({ extended: false, limit: '2mb' }));
app.use(express.json({ limit: '1mb' }));

const secret = process.env.SESSION_SECRET || (() => {
  // Shared by every process: create once, then always read the stored one.
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('_session_secret', ?)").run(crypto.randomBytes(32).toString('hex'));
  return db.prepare("SELECT value FROM settings WHERE key = '_session_secret'").get().value;
})();

app.use(
  session({
    store: new h.SqliteStore(),
    secret,
    resave: false,
    saveUninitialized: false,
    name: 'sid',
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.COOKIE_SECURE === '1',
      maxAge: 30 * 24 * 3600 * 1000,
    },
  })
);

// Current user + shared view data
app.use((req, res, next) => {
  req.user = null;
  if (req.session.userId) {
    const u = db.prepare('SELECT id, name, email, phone, role, grade, active FROM users WHERE id = ?').get(req.session.userId);
    if (u && u.active) req.user = u;
    else delete req.session.userId;
  }
  res.locals.user = req.user;
  res.locals.settings = getSettings();
  res.locals.flash = req.session.flash || [];
  req.session.flash = [];
  res.locals.path = req.path;
  res.locals.fmtDate = h.fmtDate;
  res.locals.fileUrl = h.fileUrl;
  res.locals.title = '';
  next();
});

app.use(h.csrf);

// Multipart bodies: only for signed-in users, then CSRF check for every POST.
app.use((req, res, next) => {
  if (req.method === 'POST' && req.is('multipart/form-data')) {
    if (!req.user) return res.status(401).render('public/error', { title: 'سجّل الدخول', message: 'يجب تسجيل الدخول لرفع الملفات.' });
    return h.upload.any()(req, res, (err) => {
      if (err) {
        h.flash(req, 'error', err.code === 'LIMIT_FILE_SIZE' ? 'حجم الملف أكبر من المسموح.' : err.message);
        return res.redirect(req.get('referer') || '/');
      }
      next();
    });
  }
  next();
});
app.use(h.checkCsrf);

app.use('/', require('./routes/public'));
app.use('/', require('./routes/student'));
app.use('/admin', require('./routes/admin'));

app.use((req, res) => res.status(404).render('public/error', { title: 'الصفحة غير موجودة', message: 'لم نجد الصفحة التي تبحث عنها.' }));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('public/error', { title: 'حدث خطأ', message: 'حدث خطأ غير متوقع. حاول مرة أخرى.' });
});

const created = ensureAdmin();
if (created) {
  console.log('\n=== تم إنشاء حساب المدير ===');
  console.log('البريد:', created.email);
  if (!created.fromEnv) console.log('كلمة المرور:', created.password, '  ← غيّرها فوراً من صفحة حسابي');
  console.log('============================\n');
}

if (require.main === module) {
  app.listen(PORT, () => console.log(`المنصة تعمل على http://localhost:${PORT}`));
}

module.exports = app;
