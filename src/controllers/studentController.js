/**
 * Student Self-Service Controller
 * Coordinates HTTP request processing for the authenticated student's own portal (/me/*).
 * Shared Faculty+HOD student management routes live in controllers/hod-faculty-students.js.
 */

const bcrypt = require('bcrypt');
const StudentModel = require('../models/studentModel');
const StudentRecordModel = require('../models/studentRecordModel');
const { query } = require('../config/db');
const reportService = require('../services/reportService');

class StudentController {

  /**
   * Retrieves self student profile including biometric enrollment status and attendance overview.
   * @route GET /api/v1/students/me (routes/students.js)
   * @access STUDENT
   * @usesModel StudentModel.getProfile() (models/studentModel.js)
   * @usesModel StudentModel.getBiometricSlot() (models/studentModel.js)
   * @usesService reportService.getStudentAttendanceStats() (services/reportService.js)
   */
  static async getProfile(req, res) {
    try {
      const studentData = await StudentModel.getProfile(req.user.student_id);
      if (!studentData) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student record not found' } });
      }

      const fp = await StudentModel.getBiometricSlot(req.user.student_id);
      studentData.fingerprint_enrolled = Boolean(fp);
      studentData.fingerprint_slot = fp ? fp.slot_id : null;
      studentData.fingerprint_device = fp ? fp.device_name : null;

      try {
        studentData.attendance_stats = await reportService.getStudentAttendanceStats(req.user.student_id);
      } catch (_) {
        studentData.attendance_stats = null;
      }

      res.status(200).json({ success: true, data: studentData });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Retrieves self student full academic dossier (Profile, Demographics, Tests, Attendance Matrix, Documents)
   * @route GET /api/v1/students/me/dossier
   * @access STUDENT
   */
  static async getMyDossier(req, res) {
    try {
      const studentId = req.user.student_id;
      if (!studentId) {
        return res.status(403).json({ success: false, error: { message: 'Student ID not resolved' } });
      }
      const studentProfile = await StudentModel.getProfile(studentId);
      const deptId = studentProfile?.department_id || req.user.department_id || 2;
      const dossier = await StudentRecordModel.getStudentFullDossier(studentId, deptId);
      if (!dossier) {
        return res.status(404).json({ success: false, error: { message: 'Academic dossier not found' } });
      }
      res.json({ success: true, data: dossier });
    } catch (err) {
      console.error('Error in getMyDossier:', err);
      res.status(500).json({ success: false, error: { message: err.message } });
    }
  }

  /**
   * Retrieves self official documents uploaded for this student
   * @route GET /api/v1/students/me/documents
   * @access STUDENT
   */
  static async getMyDocuments(req, res) {
    try {
      const studentId = req.user.student_id;
      if (!studentId) {
        return res.status(403).json({ success: false, error: { message: 'Student ID not resolved' } });
      }
      const docs = await query(
        `SELECT id, title, document_type, file_path, file_name, file_size, mime_type, uploader_name, created_at
         FROM student_documents
         WHERE student_id = ?
         ORDER BY created_at DESC`,
        [studentId]
      );
      res.json({ success: true, data: docs });
    } catch (err) {
      console.error('Error in getMyDocuments:', err);
      res.status(500).json({ success: false, error: { message: err.message } });
    }
  }

  /**
   * Updates student self profile email and/or password.
   * @route PUT /api/v1/students/me (routes/students.js)
   * @access STUDENT
   * @usesModel StudentModel.updateUserEmail() (models/studentModel.js)
   * @usesModel StudentModel.getUserPasswordHash() (models/studentModel.js)
   * @usesModel StudentModel.updateUserPassword() (models/studentModel.js)
   */
  static async updateProfile(req, res) {
    const {
      email,
      current_password,
      new_password,
      address,
      aadhar_number,
      father_name,
      mother_name,
      dob,
      gender,
      category,
      phone
    } = req.body;

    try {
      if (email !== undefined) {
        await StudentModel.updateUserEmail(req.user.id, email);
      }

      if (new_password) {
        if (!current_password) {
          return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Current password required to set new password' } });
        }
        const currentHash = await StudentModel.getUserPasswordHash(req.user.id);
        const match = await bcrypt.compare(current_password, currentHash || '');
        if (!match) {
          return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Current password is incorrect' } });
        }
        const newHash = await bcrypt.hash(new_password, 12);
        await StudentModel.updateUserPassword(req.user.id, newHash);
      }

      // Demographic & KYC updates
      const studentId = req.user.student_id || (await StudentModel.getStudentIdByUserId(req.user.id));
      if (studentId) {
        const details = {};
        if (address !== undefined) details.address = (address || '').trim();
        if (aadhar_number !== undefined) details.aadhar_number = (aadhar_number || '').trim();
        if (father_name !== undefined) details.father_name = (father_name || '').trim();
        if (mother_name !== undefined) details.mother_name = (mother_name || '').trim();
        if (dob !== undefined) details.dob = (dob || '').trim();
        if (gender !== undefined) details.gender = (gender || '').trim();
        if (category !== undefined) details.category = (category || '').trim();
        if (phone !== undefined) details.phone = (phone || '').trim();

        if (Object.keys(details).length > 0) {
          const existing = await StudentModel.getProfile(studentId);
          const merged = { ...existing, ...details };
          const isComplete = Boolean(
            merged.address &&
            merged.aadhar_number &&
            merged.father_name &&
            merged.mother_name &&
            merged.dob &&
            merged.gender &&
            merged.category
          );
          details.profile_completed = isComplete ? 1 : 0;
          await StudentModel.updateStudentDetails(studentId, details);
        }
      }

      res.json({ success: true, message: 'Profile updated successfully' });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Retrieves overall attendance stats for authenticated student.
   * @route GET /api/v1/students/me/attendance/stats (routes/students.js)
   * @access STUDENT
   * @usesService reportService.getStudentAttendanceStats() (services/reportService.js)
   */
  static async getAttendanceStats(req, res) {
    try {
      const stats = await reportService.getStudentAttendanceStats(req.user.student_id);
      res.status(200).json({ success: true, data: stats });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Retrieves per-subject attendance percentages for authenticated student.
   * @route GET /api/v1/students/me/attendance/subjects (routes/students.js)
   * @access STUDENT
   * @usesService reportService.getStudentSubjectBreakdown() (services/reportService.js)
   */
  static async getAttendanceSubjects(req, res) {
    try {
      const subjects = await reportService.getStudentSubjectBreakdown(req.user.student_id);
      res.status(200).json({ success: true, data: subjects });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Retrieves paginated attendance session logs for authenticated student.
   * @route GET /api/v1/students/me/attendance (routes/students.js)
   * @access STUDENT
   * @usesService reportService.getStudentAttendanceHistory() (services/reportService.js)
   */
  static async getAttendanceHistory(req, res) {
    try {
      const history = await reportService.getStudentAttendanceHistory(req.user.student_id, {
        subjectId: req.query.subject_id,
        fromDate: req.query.from_date,
        toDate: req.query.to_date,
        limit: parseInt(req.query.limit, 10) || 50
      });
      res.status(200).json({ success: true, data: history });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }
}

module.exports = StudentController;
