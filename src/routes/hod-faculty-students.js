/**
 * ══════════════════════════════════════════════════════════════
 * HOD-FACULTY SHARED STUDENTS ROUTES (routes/hod-faculty-students.js)
 * Shared Express router for Department Student Roster, CRUD, Lifecycle,
 * Trash Bin, Roll Indexing, Pending Approvals, and Registration Gate.
 * Mounted under both `/api/v1/hod` (compatibility) and `/api/v1/hod-faculty-students`.
 * Access: HOD, Class Teacher, Department Faculty, SYSTEM_ADMIN
 * ══════════════════════════════════════════════════════════════
 */

const express = require('express');
const router = express.Router();
const { body, param } = require('express-validator');
const auth = require('../middleware/auth');
const requireRole = require('../middleware/requireRole');
const { requireHOD, requireHODOrClassTeacher } = require('../middleware/requireScope');
const validate = require('../middleware/validate');
const HodFacultyStudentsController = require('../controllers/hod-faculty-students');

router.use(auth, requireRole('TEACHER', 'SYSTEM_ADMIN', 'ADMIN', 'HOD', 'FACULTY'), requireHODOrClassTeacher());

router.get(['/students-roster', '/roster'], HodFacultyStudentsController.getStudentsRoster);
router.get('/students', HodFacultyStudentsController.getStudents);

router.post('/students', [
  body('official_enrollment_no').trim().notEmpty().withMessage('UBTER Roll Number is required')
    .isNumeric().withMessage('UBTER Roll Number must be numeric')
    .isLength({ min: 1, max: 11 }).withMessage('UBTER Roll Number must be maximum 11 digits'),
  body('full_name').trim().notEmpty().withMessage('Student full name required'),
  body('registration_no').optional({ checkFalsy: true }).trim()
    .isNumeric().withMessage('UBTER Registration Number must be numeric')
    .isLength({ min: 1, max: 8 }).withMessage('UBTER Registration Number must be maximum 8 digits'),
  body('email').optional({ checkFalsy: true }).trim().isEmail().withMessage('Valid email required'),
  body('phone').optional({ checkFalsy: true }).trim()
    .matches(/^\d{10}$/).withMessage('Phone Number must be a 10-digit mobile number'),
  body('initial_password').optional().trim(),
  body('academic_year_id').optional().isInt(),
  body('year').isInt({ min: 1, max: 6 }).withMessage('Year required'),
  body('semester').isInt({ min: 1, max: 12 }).withMessage('Semester required'),
  body('is_lateral_entry').optional().isBoolean(),
  validate
], HodFacultyStudentsController.createStudent);

router.post('/students/bulk', [
  body('academic_year_id').optional().isInt(),
  body('year').optional().isInt({ min: 1, max: 6 }).withMessage('Year must be between 1 and 6'),
  body('semester').optional().isInt({ min: 1, max: 12 }).withMessage('Semester must be between 1 and 12'),
  body('students').isArray({ min: 1 }).withMessage('Students list required'),
  validate
], HodFacultyStudentsController.bulkCreateStudents);

router.post('/students/reindex-roll', requireHOD(), [
  body('academic_year_id').optional().isInt(),
  body('year').isInt({ min: 1, max: 6 }).withMessage('Year required'),
  body('semester').isInt({ min: 1, max: 12 }).withMessage('Semester required'),
  validate
], HodFacultyStudentsController.reindexRoll);

router.put('/students/:id', [param('id').isInt(), validate], HodFacultyStudentsController.updateStudent);
router.delete('/students/:id', [param('id').isInt(), validate], HodFacultyStudentsController.deleteStudent);

router.post('/students/:id/transfer', [param('id').isInt(), validate], HodFacultyStudentsController.transferStudent);
router.post('/students/:id/withdraw', [param('id').isInt(), validate], HodFacultyStudentsController.withdrawStudent);
router.post('/students/:id/reactivate', [param('id').isInt(), validate], HodFacultyStudentsController.reactivateStudent);

router.post('/students/:id/reset-password', requireHOD(), [
  param('id').isInt(),
  body('new_password').trim().notEmpty().withMessage('New password is required'),
  validate
], HodFacultyStudentsController.resetStudentPassword);

router.get('/trash/students', HodFacultyStudentsController.getTrashStudents);
router.post('/trash/students/:id/restore', [param('id').isInt(), validate], HodFacultyStudentsController.restoreStudent);
router.post('/trash/students/bulk-restore', HodFacultyStudentsController.bulkRestoreStudents);
router.post('/trash/students/bulk-delete', HodFacultyStudentsController.bulkDeleteStudents);
router.delete('/trash/students/:id/permanent', [param('id').isInt(), validate], HodFacultyStudentsController.permanentDeleteStudent);

router.get(['/registrations/pending-students', '/pending-students'], HodFacultyStudentsController.listPendingRegistrations);
router.post([
  '/registrations/student/:id/approve',
  '/registrations/student/:id/reject',
  '/registrations/student/:id/adjudicate'
], HodFacultyStudentsController.adjudicateRegistration);

router.get('/student-registration-status', HodFacultyStudentsController.getStudentRegistrationStatus);
router.post('/student-registration-toggle', [
  body('is_open').optional().isBoolean(),
  body('open').optional().isBoolean(),
  body('registration_open').optional().isBoolean(),
  body('department_id').optional().isInt(),
  validate
], HodFacultyStudentsController.toggleStudentRegistration);

module.exports = router;
