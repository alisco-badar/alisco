// Adds demo content so the platform isn't empty on first look. Safe to run once.
const bcrypt = require('bcryptjs');
const { db, ensureAdmin } = require('./db');

ensureAdmin();
if (db.prepare('SELECT COUNT(*) AS n FROM courses').get().n > 0) {
  console.log('توجد دورات بالفعل؛ لم تتم إضافة بيانات تجريبية.');
  process.exit(0);
}
const pw = bcrypt.hashSync('demo12345', 10);
const addUser = db.prepare('INSERT INTO users (name, email, password_hash, role, grade, bio) VALUES (?, ?, ?, ?, ?, ?)');
const t1 = addUser.run('أ. سالم الحارثي', 'teacher@example.com', pw, 'teacher', null, 'معلم رياضيات بخبرة 12 سنة في تدريس الصفوف العليا.').lastInsertRowid;
const t2 = addUser.run('أ. مريم البلوشية', 'teacher2@example.com', pw, 'teacher', null, 'معلمة فيزياء، متخصصة في تبسيط المفاهيم بالتجارب.').lastInsertRowid;
const st = addUser.run('طالب تجريبي', 'student@example.com', pw, 'student', 'الصف الثاني عشر', null).lastInsertRowid;

const sub = db.prepare('INSERT INTO subjects (name, icon) VALUES (?, ?)');
const math = sub.run('الرياضيات', '📐').lastInsertRowid;
const phys = sub.run('الفيزياء', '⚛️').lastInsertRowid;
sub.run('الكيمياء', '🧪');
sub.run('اللغة الإنجليزية', '🔤');

const addCourse = db.prepare('INSERT INTO courses (title, description, subject_id, teacher_id, grade, price, published) VALUES (?, ?, ?, ?, ?, ?, 1)');
const c1 = addCourse.run('التفاضل والتكامل — الصف الثاني عشر', 'شرح كامل لوحدة التفاضل والتكامل مع حل أسئلة الاختبارات السابقة.', math, t1, 'الصف الثاني عشر', 15).lastInsertRowid;
const c2 = addCourse.run('أساسيات الفيزياء — مجانية', 'مقدمة مجانية في الحركة والقوى.', phys, t2, 'الصف العاشر', 0).lastInsertRowid;

const addSec = db.prepare('INSERT INTO sections (course_id, title, position) VALUES (?, ?, ?)');
const addLesson = db.prepare('INSERT INTO lessons (course_id, section_id, title, type, video_url, content, live_at, live_url, duration, free_preview, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
const s1 = addSec.run(c1, 'الوحدة الأولى: النهايات', 0).lastInsertRowid;
addLesson.run(c1, s1, 'مقدمة في النهايات', 'video', 'https://www.youtube.com/watch?v=riXcZT2ICjA', 'في هذا الدرس نتعرف على مفهوم النهاية.', null, null, 18, 1, 0);
addLesson.run(c1, s1, 'خصائص النهايات', 'video', 'https://www.youtube.com/watch?v=riXcZT2ICjA', null, null, null, 22, 0, 1);
addLesson.run(c1, s1, 'ملخص الوحدة', 'text', null, 'أهم القوانين:\n• نهاية المجموع = مجموع النهايات\n• نهاية الضرب = ضرب النهايات', null, null, null, 0, 2);
const s2 = addSec.run(c1, 'الوحدة الثانية: الاشتقاق', 1).lastInsertRowid;
addLesson.run(c1, s2, 'محاضرة مباشرة: مراجعة الاشتقاق', 'live', null, 'أحضر أسئلتك!', new Date(Date.now() + 3 * 86400000).toISOString(), 'https://meet.google.com/', 60, 0, 0);
const s3 = addSec.run(c2, 'الحركة', 0).lastInsertRowid;
addLesson.run(c2, s3, 'السرعة والتسارع', 'video', 'https://www.youtube.com/watch?v=riXcZT2ICjA', null, null, null, 15, 0, 0);

const qz = db.prepare('INSERT INTO quizzes (course_id, title, description, time_limit, published) VALUES (?, ?, ?, ?, 1)').run(c1, 'اختبار قصير: النهايات', 'اختر الإجابة الصحيحة.', 10).lastInsertRowid;
const addQ = db.prepare('INSERT INTO questions (quiz_id, text, options, correct_index, explanation, position) VALUES (?, ?, ?, ?, ?, ?)');
addQ.run(qz, 'نهاية الدالة f(x) = 2x + 1 عندما x → 3 تساوي:', JSON.stringify(['5', '6', '7', '8']), 2, 'نعوّض مباشرة: 2(3) + 1 = 7', 0);
addQ.run(qz, 'نهاية الدالة الثابتة f(x) = 4 عندما x → 10 تساوي:', JSON.stringify(['0', '4', '10', '40']), 1, 'نهاية الثابت هي الثابت نفسه.', 1);

db.prepare('INSERT INTO assignments (course_id, title, description, due_at, max_score) VALUES (?, ?, ?, ?, ?)').run(c1, 'واجب 1: تمارين النهايات', 'حل التمارين من 1 إلى 10 صفحة 24، وارفع صورة الحل.', new Date(Date.now() + 5 * 86400000).toISOString(), 10);
db.prepare('INSERT INTO announcements (course_id, title, body) VALUES (NULL, ?, ?)').run('أهلاً بكم في المنصة 🎉', 'نتمنى لكم عاماً دراسياً موفقاً.');
db.prepare("INSERT INTO enrollments (user_id, course_id, source) VALUES (?, ?, 'free')").run(st, c2);
db.prepare('INSERT INTO codes (code, course_id, batch) VALUES (?, ?, ?)').run('DEMO-CODE-0001', c1, 'تجريبي');

console.log('تمت إضافة البيانات التجريبية.');
console.log('معلم: teacher@example.com / demo12345');
console.log('طالب: student@example.com / demo12345   (كود تجريبي: DEMO-CODE-0001)');
