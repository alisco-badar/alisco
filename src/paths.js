const os = require('os');
const path = require('path');

// "~/x" -> "/home/user/x", so hosting panels can use a path without knowing the home folder.
function expand(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

// STORAGE_DIR keeps the database and uploads outside the app folder,
// so redeploying the code never deletes them.
const storage = expand(process.env.STORAGE_DIR);
const appRoot = path.join(__dirname, '..');

module.exports = {
  dataDir: expand(process.env.DATA_DIR) || (storage ? path.join(storage, 'data') : path.join(appRoot, 'data')),
  uploadDir: expand(process.env.UPLOAD_DIR) || (storage ? path.join(storage, 'uploads') : path.join(appRoot, 'uploads')),
};
