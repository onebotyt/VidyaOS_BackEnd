/**
 * ══════════════════════════════════════════════════════════════
 * HOD-FACULTY ARCHIVE ROUTES (routes/hod-faculty-archive.js)
 * Shared Express router for Graduated / Passout Alumni Archive.
 * Mounted at `/api/v1/hod/archive` and `/api/v1/hod-faculty-archive`.
 * Access: TEACHER, HOD, DEPT_HEAD, FACULTY, SYSTEM_ADMIN, ADMIN
 * ══════════════════════════════════════════════════════════════
 */

const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const requireRole = require('../middleware/requireRole');
const HodFacultyArchiveController = require('../controllers/hod-faculty-archive');

router.use(auth, requireRole('TEACHER', 'HOD', 'DEPT_HEAD', 'FACULTY', 'SYSTEM_ADMIN', 'ADMIN'));

router.get('/batches', HodFacultyArchiveController.getArchiveBatches);
router.get('/', HodFacultyArchiveController.getArchive);

module.exports = router;
