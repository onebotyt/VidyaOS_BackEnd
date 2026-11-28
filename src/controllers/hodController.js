/**
 * HOD Controller
 * Handles request validation, status codes, service delegation, and HTTP responses
 * for Department Administration (/api/v1/hod/*).
 * Provides bidirectional code traceability across routes/hod.js and models/hodModel.js.
 */

const HodModel = require('../models/hodModel');
const notificationService = require('../services/notificationService');
const { logAudit } = require('../services/auditService');
const { query } = require('../config/db');

function resolveHodDeptId(req) {
  let deptId = req.hod_department_id || req.user?.department_id || req.user?.hod_department_id || req.query?.department_id;
  if (!deptId && req.user?.roles?.includes('SYSTEM_ADMIN')) {
    return req.query?.department_id || null;
  }
  return deptId || null;
}

class HodController {
  /**
   * Retrieve high-level departmental dashboard KPIs, active registers, attendance rates, and today's sessions
   * @route GET /api/v1/hod/dashboard (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.getDashboard() (models/hodModel.js)
   */
  static async getDashboard(req, res) {
    try {
      const deptId = req.hod_department_id;
      const data = await HodModel.getDashboard(deptId);
      res.json({ success: true, data });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * List all attendance classes/registers in department with teacher and session stats
   * @route GET /api/v1/hod/department-classes (routes/hod.js)
   * @access Protected (HOD, Class Teacher, SYSTEM_ADMIN)
   * @usesModel HodModel.getDepartmentClasses() (models/hodModel.js)
   */
  static async getDepartmentClasses(req, res) {
    try {
      const deptId = req.hod_department_id;
      const classes = await HodModel.getDepartmentClasses(deptId);
      res.json({ success: true, data: classes });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Retrieve detailed attendance matrix or summary ledger for a department class register
   * @route GET /api/v1/hod/department-classes/:registerId/attendance (routes/hod.js)
   * @access Protected (HOD, Class Teacher, SYSTEM_ADMIN)
   * @usesModel HodModel.getDepartmentClassAttendance() (models/hodModel.js)
   */
  static async getDepartmentClassAttendance(req, res) {
    try {
      const registerId = req.params.registerId;
      const deptId = req.hod_department_id;
      const targetMonth = req.query.month || null;

      const result = await HodModel.getDepartmentClassAttendance(deptId, registerId, targetMonth);
      if (!result) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Subject class not found in your department' } });
      }

      res.json({ success: true, data: result });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * List all curriculum subjects configured in the department
   * @route GET /api/v1/hod/subjects (routes/hod.js)
   * @access Protected (HOD, Class Teacher, SYSTEM_ADMIN)
   * @usesModel HodModel.getSubjects() (models/hodModel.js)
   */
  static async getSubjects(req, res) {
    try {
      const subjects = await HodModel.getSubjects(req.hod_department_id);
      res.json({ success: true, data: subjects });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Create a new curriculum subject in the department
   * @route POST /api/v1/hod/subjects (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.createSubject() (models/hodModel.js)
   */
  static async createSubject(req, res) {
    const { name, code, year, semester, has_practical, syllabus_scheme } = req.body;
    const deptId = req.hod_department_id;

    try {
      const subjectId = await HodModel.createSubject({
        departmentId: deptId,
        year,
        semester,
        name,
        code,
        hasPractical: has_practical,
        syllabusScheme: syllabus_scheme
      });

      res.status(201).json({
        success: true,
        data: {
          subject_id: subjectId,
          code: code.toUpperCase().trim(),
          name: name.trim(),
          year,
          semester,
          has_practical: has_practical ? 1 : 0
        },
        message: `Subject ${name} (${code}) added to department curriculum`
      });
    } catch (err) {
      if (err.message?.includes('UNIQUE')) {
        return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `Subject code ${code.toUpperCase()} already exists in this department` } });
      }
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Update curriculum subject details, year, semester, scheme, or active status
   * @route PUT /api/v1/hod/subjects/:id (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.updateSubject() (models/hodModel.js)
   */
  static async updateSubject(req, res) {
    const { name, code, year, semester, has_practical, syllabus_scheme, is_active } = req.body;
    try {
      const subjectCheck = await query(`SELECT id FROM subjects WHERE id = ? AND department_id = ?`, [req.params.id, req.hod_department_id]);
      if (!subjectCheck.length) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Subject not found in your department' } });
      }

      await HodModel.updateSubject(req.params.id, req.hod_department_id, {
        name,
        code,
        year,
        semester,
        hasPractical: has_practical,
        syllabusScheme: syllabus_scheme,
        isActive: is_active
      });

      res.json({ success: true, message: 'Subject details updated' });
    } catch (err) {
      if (err.message?.includes('UNIQUE')) {
        return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: 'Subject code already in use' } });
      }
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Deactivate a curriculum subject in the department
   * @route DELETE /api/v1/hod/subjects/:id (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.deleteSubject() (models/hodModel.js)
   */
  static async deleteSubject(req, res) {
    try {
      const subjectCheck = await query(`SELECT id, name FROM subjects WHERE id = ? AND department_id = ?`, [req.params.id, req.hod_department_id]);
      if (!subjectCheck.length) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Subject not found in your department' } });
      }

      await HodModel.deleteSubject(req.params.id, req.hod_department_id);
      res.json({ success: true, message: `Subject ${subjectCheck[0].name} deactivated` });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Retrieve active teacher course and class teacher assignments in the department
   * @route GET /api/v1/hod/assignments (routes/hod.js)
   * @access Protected (HOD, Class Teacher, SYSTEM_ADMIN)
   * @usesModel HodModel.getTeacherAssignments() (models/hodModel.js)
   */
  static async getAssignments(req, res) {
    try {
      const assignments = await HodModel.getTeacherAssignments(req.hod_department_id);
      res.json({ success: true, data: assignments });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Assign a teacher to a subject and auto-generate the official attendance register
   * @route POST /api/v1/hod/assignments/subject-teacher (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.createSubjectTeacherAssignment() (models/hodModel.js)
   */
  static async createSubjectTeacherAssignment(req, res) {
    const { teacher_id, subject_id, session_type_scope, year, semester } = req.body;
    const deptId = req.hod_department_id;

    try {
      const teacherCheck = await query(
        `SELECT id, full_name FROM teachers WHERE id = ? AND department_id = ?`,
        [teacher_id, deptId]
      );
      if (!teacherCheck.length) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Teacher does not belong to your department' } });
      }

      const subjectCheck = await query(
        `SELECT s.id, s.name, s.code, s.department_id, s.year, s.semester 
         FROM subjects s 
         WHERE s.id = ? AND s.is_active = 1`,
        [subject_id]
      );
      if (!subjectCheck.length) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Subject not found or is inactive' } });
      }

      const targetSubject = subjectCheck[0];
      const targetDeptId = targetSubject.department_id;
      const targetYear = year || targetSubject.year;
      const targetSem = semester || targetSubject.semester;

      const ayRow = (await query(`SELECT id, label FROM academic_years WHERE is_current = 1 LIMIT 1`))[0];
      if (!ayRow) {
        return res.status(400).json({ success: false, error: { code: 'CONFLICT', message: 'No current academic year configured' } });
      }

      const result = await HodModel.createSubjectTeacherAssignment({
        teacherId: teacher_id,
        subjectId: subject_id,
        departmentId: targetDeptId,
        year: targetYear,
        semester: targetSem,
        ayId: ayRow.id,
        sessionTypeScope: session_type_scope,
        assignedBy: req.user.id
      });

      const registerName = `${targetSubject.name} — ${session_type_scope} — ${ayRow.label || 'Academic Year'}`;
      result.register_name = registerName;

      res.status(201).json({
        success: true,
        data: result,
        message: `${teacherCheck[0].full_name} assigned as ${session_type_scope} teacher for ${targetSubject.name}. Official register "${registerName}" auto-created.`
      });
    } catch (err) {
      if (err.message?.includes('UNIQUE')) {
        return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: 'This teacher already has an assignment for this subject and scope in this academic year' } });
      }
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Appoint a Class Teacher for a cohort, deactivating prior assignments
   * @route POST /api/v1/hod/assignments/class-teacher (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.createClassTeacherAssignment() (models/hodModel.js)
   */
  static async createClassTeacherAssignment(req, res) {
    const { teacher_id, year, semester } = req.body;
    const deptId = req.hod_department_id;

    try {
      const teacherCheck = await query(
        `SELECT id, full_name FROM teachers WHERE id = ? AND department_id = ?`,
        [teacher_id, deptId]
      );
      if (!teacherCheck.length) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Teacher does not belong to your department' } });
      }

      const branchName = req.hod_department_name;
      const ayId = (await query(`SELECT id FROM academic_years WHERE is_current = 1 LIMIT 1`))[0]?.id;
      if (!ayId) {
        return res.status(400).json({ success: false, error: { code: 'CONFLICT', message: 'No current academic year configured' } });
      }

      const assignmentId = await HodModel.createClassTeacherAssignment({
        teacherId: teacher_id,
        departmentId: deptId,
        year,
        semester,
        ayId,
        assignedBy: req.user.id
      });

      res.status(201).json({
        success: true,
        data: { assignment_id: assignmentId },
        message: `${teacherCheck[0].full_name} assigned as Class Teacher for ${branchName} Year ${year} Sem ${semester}. Previous Class Teacher role reassigned successfully.`
      });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Deactivate a teacher assignment and archive the linked official attendance register
   * @route DELETE /api/v1/hod/assignments/:id (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.deleteAssignment() (models/hodModel.js)
   */
  static async deleteAssignment(req, res) {
    try {
      const assignment = await query(
        `SELECT ta.id 
         FROM teacher_assignments ta
         JOIN teachers t ON ta.teacher_id = t.id
         WHERE ta.id = ? AND (ta.department_id = ? OR t.department_id = ?)`,
        [req.params.id, req.hod_department_id, req.hod_department_id]
      );
      if (!assignment.length) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Assignment not found in your department' } });
      }

      await HodModel.deleteAssignment(req.params.id, req.hod_department_id);
      res.json({ success: true, message: 'Assignment and linked official register archived' });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Compile and return department analytics report data: KPIs, trends, cohort summaries, and scan logs
   * @route GET /api/v1/hod/reports (routes/hod.js)
   * @access Protected (HOD, Class Teacher, SYSTEM_ADMIN)
   * @usesModel HodModel.getReports() (models/hodModel.js)
   */
  static async getReports(req, res) {
    try {
      const deptId = req.hod_department_id;
      const reports = await HodModel.getReports(deptId, req.query);

      res.json({
        success: true,
        data: {
          department_id: deptId,
          department_name: req.hod_department_name,
          is_class_teacher: !!req.is_class_teacher,
          is_hod: !!req.is_hod,
          ...reports
        }
      });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * List all IoT hardware devices registered to the department
   * @route GET /api/v1/hod/devices (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.getDevices() (models/hodModel.js)
   */
  static async getDevices(req, res) {
    try {
      const devices = await HodModel.getDevices(req.hod_department_id);
      res.json({ success: true, data: devices });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Register a new IoT terminal device assigned to the department
   * @route POST /api/v1/hod/devices (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.createDevice() (models/hodModel.js)
   */
  static async createDevice(req, res) {
    const { device_uid, name, secret, academic_year_id, year, semester } = req.body;
    const deptId = req.hod_department_id;

    try {
      const existing = await query(`SELECT id FROM devices WHERE device_uid = ?`, [device_uid]);
      if (existing.length) {
        return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `Device UID ${device_uid} already registered` } });
      }

      let ayId = academic_year_id;
      if (!ayId) {
        const ayRow = (await query('SELECT id FROM academic_years WHERE is_current = 1 LIMIT 1'))[0];
        if (!ayRow) return res.status(400).json({ success: false, error: { code: 'CONFLICT', message: 'No active academic year found' } });
        ayId = ayRow.id;
      }

      const rawSecret = secret && String(secret).trim().length >= 8 ? String(secret).trim() : require('../utils/esp32Crypto').generateDeviceSecretKey();
      const secretHash = await bcrypt.hash(rawSecret, 10);
      const devId = await HodModel.createDevice({
        deviceUid: device_uid,
        name: name || `ESP32-${device_uid.slice(-4)}`,
        departmentId: deptId,
        year: year || 1,
        semester: semester || 1,
        ayId,
        secretHash,
        secretKey: rawSecret
      });

      res.status(201).json({
        success: true,
        data: { id: devId, device_uid, name: name || `ESP32-${device_uid.slice(-4)}` },
        message: 'Device successfully registered to department'
      });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Toggle device active/inactive state
   * @route PATCH /api/v1/hod/devices/:id/toggle (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.toggleDevice() (models/hodModel.js)
   */
  static async toggleDevice(req, res) {
    try {
      const nextState = await HodModel.toggleDevice(req.params.id, req.hod_department_id);
      if (nextState === null) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Device not found in your department' } });
      }
      res.json({ success: true, message: `Device ${nextState ? 'activated' : 'deactivated'} successfully` });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Delete an IoT device from the department
   * @route DELETE /api/v1/hod/devices/:id (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.deleteDevice() (models/hodModel.js)
   */
  static async deleteDevice(req, res) {
    try {
      const ok = await HodModel.deleteDevice(req.params.id, req.hod_department_id);
      if (!ok) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Device not found in your department' } });
      }
      res.json({ success: true, message: 'Device deleted successfully' });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Calculate preview of students eligible for semester promotion or demotion reversal
   * @route GET /api/v1/hod/promotion/preview (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.getPromotionPreview() (models/hodModel.js)
   */
  static async getPromotionPreview(req, res) {
    const deptId = req.hod_department_id;
    const action = req.query.action === 'demote' ? 'demote' : 'promote';

    try {
      const preview = await HodModel.getPromotionPreview(deptId, action);
      if (preview.error) {
        return res.status(400).json({ success: false, error: { code: 'CONFLICT', message: preview.error } });
      }
      res.json({ success: true, data: preview });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Execute atomic batch semester promotion or demotion reversal with automatic roll reindexing
   * @route POST /api/v1/hod/promotion/execute (routes/hod.js)
   * @access Protected (HOD, SYSTEM_ADMIN)
   * @usesModel HodModel.executePromotion() (models/hodModel.js)
   * @usesService auditService.logAudit() (services/auditService.js)
   * @usesService notificationService.sendNotification() (services/notificationService.js)
   */
  static async executePromotion(req, res) {
    const deptId = req.hod_department_id;
    const { action = 'promote', exceptions = [], promoted_student_ids, selected_student_ids, confirm_code } = req.body;

    try {
      const deptRow = (await query('SELECT code FROM departments WHERE id = ?', [deptId]))[0];
      const expectedCode = (deptRow?.code || '').trim().toUpperCase();
      const providedCode = (confirm_code || '').trim().toUpperCase();

      if (!providedCode || providedCode !== expectedCode) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Safety confirmation failed: Please enter your Department Code ("${expectedCode}") to confirm cohort changes.`
          }
        });
      }

      const result = await HodModel.executePromotion(deptId, {
        action,
        exceptions,
        promoted_student_ids,
        selected_student_ids
      });

      if (action === 'demote') {
        await logAudit({
          actorId: req.user.id,
          actorRole: 'HOD',
          eventType: 'STUDENT_DEMOTION_EXECUTED',
          action: 'STUDENT_DEMOTION_EXECUTED',
          targetType: 'departments',
          targetId: String(deptId),
          details: {
            department_code: expectedCode,
            demoted_count: result.demoted_count
          },
          ipAddress: req.ip,
          userAgent: req.get('User-Agent')
        });

        return res.json({
          success: true,
          message: `Demotion / Reversal successfully executed! Reverted ${result.demoted_count} students to their previous semester.`,
          data: {
            demoted_count: result.demoted_count,
            action: 'demote'
          }
        });
      }

      await logAudit({
        actorId: req.user.id,
        actorRole: 'HOD',
        eventType: 'STUDENT_PROMOTION_EXECUTED',
        action: 'STUDENT_PROMOTION_EXECUTED',
        targetType: 'departments',
        targetId: String(deptId),
        details: {
          department_code: expectedCode,
          promoted_count: result.promoted_count,
          graduated_count: result.graduated_count,
          detained_count: result.detained_count
        },
        ipAddress: req.ip,
        userAgent: req.get('User-Agent')
      });

      for (const ps of result.promotedStudents || []) {
        notificationService.sendNotification({
          userId: ps.user_id,
          type: 'ENROLLMENT_CHANGE',
          title: '🎓 Semester Promoted',
          message: `Congratulations! You have been promoted to Year ${ps.nextYr}, Semester ${ps.nextSem}.`,
          link: '/student/dashboard.html'
        }).catch(() => { });
      }

      for (const gs of result.graduatedStudents || []) {
        notificationService.sendNotification({
          userId: gs.user_id,
          type: 'ENROLLMENT_CHANGE',
          title: '🎉 Curriculum Completed',
          message: 'Congratulations! You have successfully completed your academic program and graduated as Alumni.',
          link: '/student/profile.html'
        }).catch(() => { });
      }

      for (const ds of result.detainedStudents || []) {
        notificationService.sendNotification({
          userId: ds.user_id,
          type: 'ENROLLMENT_CHANGE',
          title: '⚠️ Semester Detention Notice',
          message: `You have been detained in Semester ${ds.sem}. Please consult your Department HOD for guidance.`,
          link: '/student/dashboard.html'
        }).catch(() => { });
      }

      res.json({
        success: true,
        message: `Promotion successfully executed! Promoted: ${result.promoted_count}, Graduated: ${result.graduated_count}${result.detained_count > 0 ? `, Detained: ${result.detained_count}` : ''}.`,
        data: {
          promoted_count: result.promoted_count,
          graduated_count: result.graduated_count,
          detained_count: result.detained_count,
          action: 'promote'
        }
      });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  /**
   * Retrieve department hierarchy tree for UI dropdown menus (branches, subjects, teachers, academic years)
   * @route GET /api/v1/hod/hierarchy (routes/hod.js)
   * @access Protected (HOD, Class Teacher, SYSTEM_ADMIN)
   * @usesModel HodModel.getHierarchy() (models/hodModel.js)
   */
  static async getHierarchy(req, res) {
    try {
      const deptId = resolveHodDeptId(req);
      const data = await HodModel.getHierarchy(deptId, req.hod_department_name || req.user?.department_name || '');
      res.json({ success: true, data });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }
}

module.exports = HodController;
