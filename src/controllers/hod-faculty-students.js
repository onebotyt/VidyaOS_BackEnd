/**
 * ══════════════════════════════════════════════════════════════
 * HOD-FACULTY SHARED STUDENTS CONTROLLER (hod-faculty-students.js)
 * Unified HTTP Coordination Layer shared by both Faculty & HOD roles.
 * Serves:
 *   - /api/v1/hod-faculty-students/* (canonical)
 *   - /api/v1/hod/students*, /api/v1/hod/trash/students*, /api/v1/hod/student-registration-*
 *   - /api/v1/students/, /provision*, /registrations/*, /:id/transfer-department, /:id/department-history
 * ══════════════════════════════════════════════════════════════
 */

const bcrypt = require('bcrypt');
const crypto = require('crypto');
const HodFacultyStudentsModel = require('../models/hod-faculty-studentsModel');
const { query } = require('../config/db');
const auditService = require('../services/auditService');
const notificationService = require('../services/notificationService');

async function resolveStudentDeptId(req, { queryFallback = true, bodyFallback = false, allowDefaultForAdmin = false } = {}) {
  const isPrivileged = req.user?.roles?.includes('SYSTEM_ADMIN') || req.user?.roles?.includes('ADMIN');
  let deptId;

  if (isPrivileged) {
    deptId = (bodyFallback && req.body?.department_id)
      || (queryFallback && (req.query?.department_id || req.query?.branch_id))
      || req.hod_department_id
      || req.teacher_department_id
      || req.user?.department_id
      || req.user?.hod_department_id
      || null;
  } else {
    deptId = (queryFallback && (req.query?.department_id || req.query?.branch_id))
      || req.hod_department_id
      || req.teacher_department_id
      || req.user?.department_id
      || req.user?.hod_department_id
      || null;
    if (!deptId && req.user?.teacher_id) {
      deptId = await HodFacultyStudentsModel.getTeacherDepartment(req.user.teacher_id);
    }
  }

  if (!deptId && isPrivileged && allowDefaultForAdmin) {
    deptId = (await query('SELECT id FROM departments WHERE is_active = 1 LIMIT 1'))[0]?.id || null;
  }
  return deptId || null;
}

async function resolveAcademicYearId(requestedAyId) {
  let ayId = requestedAyId;
  if (ayId) {
    const rows = await query('SELECT id FROM academic_years WHERE id = ?', [ayId]);
    if (!rows.length) ayId = null;
  }
  if (!ayId) {
    ayId = await HodFacultyStudentsModel.getCurrentAcademicYearId();
  }
  return ayId;
}

class HodFacultyStudentsController {
  static async getStudentsRoster(req, res) {
    try {
      const isPrivileged = req.user?.roles?.includes('SYSTEM_ADMIN') || req.user?.roles?.includes('ADMIN');
      const deptId = isPrivileged
        ? (req.query?.department_id || req.hod_department_id || req.teacher_department_id)
        : (req.hod_department_id || req.teacher_department_id || req.user?.department_id);
      const students = await HodFacultyStudentsModel.getStudentsRoster(deptId);
      res.json({ success: true, data: students, total: students.length });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async getStudents(req, res) {
    try {
      const deptId = await resolveStudentDeptId(req, { queryFallback: true });
      const { year, semester, search, status, academic_year_id, branch_id, limit = 500, offset = 0 } = req.query;
      const result = await HodFacultyStudentsModel.getStudents(deptId, {
        year,
        semester,
        search,
        status,
        academic_year_id,
        branch_id,
        limit,
        offset
      });
      res.json({
        success: true,
        data: result.students,
        students: result.students,
        total: result.total,
        pagination: { total: result.total, limit: parseInt(limit, 10), offset: parseInt(offset, 10) }
      });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async createStudent(req, res) {
    const { official_enrollment_no, registration_no, full_name, email, phone, year, semester, is_lateral_entry, academic_year_id, initial_password } = req.body;
    try {
      const deptId = await resolveStudentDeptId(req, { queryFallback: false, bodyFallback: true, allowDefaultForAdmin: true });
      const deptRows = await query('SELECT degree_duration_years FROM departments WHERE id = ?', [deptId]);
      const maxYears = deptRows[0]?.degree_duration_years || 3;
      if (year > maxYears || semester > maxYears * 2) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: `Year ${year} or Semester ${semester} exceeds department degree duration of ${maxYears} Years (Max Semester ${maxYears * 2})` }
        });
      }

      const ayId = await resolveAcademicYearId(academic_year_id);
      if (!ayId) {
        return res.status(400).json({ success: false, error: { code: 'CONFLICT', message: 'No active academic year found' } });
      }

      const cleanEnroll = (official_enrollment_no || '').trim();
      if (!cleanEnroll) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'UBTER Roll Number is required' } });
      }
      if (!/^\d{1,11}$/.test(cleanEnroll)) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'UBTER Roll Number must be numeric and maximum 11 digits.' } });
      }
      if (await HodFacultyStudentsModel.checkEnrollmentConflict(cleanEnroll)) {
        return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `UBTER Roll Number "${cleanEnroll}" already exists in the system.` } });
      }

      const cleanReg = (registration_no || '').trim();
      if (cleanReg) {
        if (!/^\d{1,8}$/.test(cleanReg)) {
          return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'UBTER Registration Number must be numeric and maximum 8 digits.' } });
        }
        if (await HodFacultyStudentsModel.checkRegistrationConflict(cleanReg)) {
          return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `UBTER Registration Number "${cleanReg}" already exists in the system.` } });
        }
      }

      const cleanEmail = (email || '').trim();
      if (cleanEmail && await HodFacultyStudentsModel.checkEmailConflict(cleanEmail)) {
        return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `Email address "${cleanEmail}" is already registered in the system.` } });
      }

      const cleanPhone = (phone || '').trim();
      if (cleanPhone) {
        if (!/^\d{10}$/.test(cleanPhone)) {
          return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Phone Number must be a valid 10-digit mobile number.' } });
        }
        if (await HodFacultyStudentsModel.checkPhoneConflict(cleanPhone)) {
          return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `Phone number "${cleanPhone}" is already registered in the system.` } });
        }
      }

      const newStudent = await HodFacultyStudentsModel.createStudent({
        deptId,
        ayId,
        officialEnrollmentNo: cleanEnroll,
        registrationNo: cleanReg || null,
        fullName: full_name,
        email: cleanEmail || null,
        phone: cleanPhone || null,
        year,
        semester,
        isLateralEntry: is_lateral_entry,
        initialPassword: initial_password
      });

      res.status(201).json({
        success: true,
        data: newStudent,
        message: `Student ${full_name} enrolled successfully with class roll number ${newStudent.class_roll_no}`
      });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async bulkCreateStudents(req, res) {
    let { year, semester, students, academic_year_id } = req.body;
    try {
      const deptId = await resolveStudentDeptId(req, { queryFallback: false, bodyFallback: true, allowDefaultForAdmin: true });
      if (!deptId) {
        return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'Department ID required' } });
      }
      if (!Array.isArray(students) || students.length === 0) {
        return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'Students list required' } });
      }

      if (!semester && students[0]?.semester) semester = parseInt(students[0].semester, 10);
      if (!semester) semester = 1;
      if (!year && students[0]?.year) year = parseInt(students[0].year, 10);
      if (!year) year = Math.ceil(semester / 2);

      const ayId = await resolveAcademicYearId(academic_year_id);
      if (!ayId) {
        return res.status(400).json({ success: false, error: { code: 'CONFLICT', message: 'No active academic year found' } });
      }

      const result = await HodFacultyStudentsModel.bulkCreateStudents({ deptId, year, semester, students, ayId });
      res.status(201).json({
        success: true,
        data: result,
        message: `Bulk import processed. ${result.created_count} students enrolled successfully.`
      });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async updateStudent(req, res) {
    try {
      const studentId = parseInt(req.params.id, 10);
      const isPrivileged = req.user?.roles?.includes('SYSTEM_ADMIN') || req.user?.roles?.includes('ADMIN');
      const deptId = isPrivileged ? null : (req.hod_department_id || req.teacher_department_id || req.user?.department_id);
      const { full_name, official_enrollment_no, ubter_roll_no, enrollment_not_available, registration_no, class_roll_no, year, semester, email, phone, status, enrollment_status } = req.body;

      if (!full_name || !full_name.trim()) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Student Full Name is required' } });
      }

      const isNotAvailable = Boolean(enrollment_not_available);
      const enrollNo = (ubter_roll_no || official_enrollment_no || '').trim();
      if (!isNotAvailable && enrollNo && !/^\d{11}$/.test(enrollNo)) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'UBTER Roll Number must contain exactly 11 numeric digits (0-9)' } });
      }
      if (!isNotAvailable && !enrollNo) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'UBTER Roll Number is required (or check "UBTER Roll Number Not Available")' } });
      }

      if (class_roll_no !== undefined && class_roll_no !== null && String(class_roll_no).trim() !== '') {
        if (!/^\d{1,2}$/.test(String(class_roll_no).trim())) {
          return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Class Roll Number must be a maximum of 2 numeric digits' } });
        }
      }

      const result = await HodFacultyStudentsModel.updateStudent(studentId, {
        fullName: full_name,
        officialEnrollmentNo: enrollNo,
        enrollmentNotAvailable: isNotAvailable,
        registrationNo: registration_no,
        classRollNo: class_roll_no,
        year,
        semester,
        email,
        phone,
        enrollmentStatus: enrollment_status || status
      }, req.user?.id, deptId);

      res.json({ success: true, message: 'Student details updated successfully', data: result });
    } catch (err) {
      res.status(err.status || 500).json({ success: false, error: { code: err.code || 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async deleteStudent(req, res) {
    try {
      const deptId = req.user?.roles?.includes('SYSTEM_ADMIN') ? null : (req.hod_department_id || req.teacher_department_id || req.user?.department_id);
      const ok = await HodFacultyStudentsModel.deleteStudent(req.params.id, deptId, req.user?.id);
      if (!ok) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student not found in your department' } });
      }
      res.json({ success: true, message: 'Student moved to Trash Bin (30-day retention)' });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async getTrashStudents(req, res) {
    try {
      const deptId = await resolveStudentDeptId(req, { queryFallback: false });
      const data = await HodFacultyStudentsModel.getTrashStudents(deptId);
      res.json({ success: true, data });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async restoreStudent(req, res) {
    try {
      const isPrivileged = req.user?.roles?.includes('SYSTEM_ADMIN') || req.user?.roles?.includes('ADMIN');
      const deptId = isPrivileged ? null : (req.hod_department_id || req.user?.department_id || req.teacher_department_id);
      const result = await HodFacultyStudentsModel.restoreStudent(req.params.id, deptId, req.user?.id);
      if (!result) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student not found in Trash or unauthorized' } });
      }
      res.json({ success: true, message: result.message });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async bulkRestoreStudents(req, res) {
    try {
      const isPrivileged = req.user?.roles?.includes('SYSTEM_ADMIN') || req.user?.roles?.includes('ADMIN');
      const deptId = isPrivileged ? null : (req.hod_department_id || req.user?.department_id || req.teacher_department_id);
      const ids = req.body.ids || req.body.student_ids || [];
      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'Array of student IDs required' } });
      }
      const result = await HodFacultyStudentsModel.bulkRestoreStudents(ids, deptId, req.user?.id);
      res.json({ success: true, message: `Successfully restored ${result.restored_count} student(s)!`, restored_count: result.restored_count });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async bulkDeleteStudents(req, res) {
    try {
      const isPrivileged = req.user?.roles?.includes('SYSTEM_ADMIN') || req.user?.roles?.includes('ADMIN');
      const deptId = isPrivileged ? null : (req.hod_department_id || req.user?.department_id || req.teacher_department_id);
      const ids = req.body.ids || req.body.student_ids || [];
      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'Array of student IDs required' } });
      }
      const result = await HodFacultyStudentsModel.permanentDeleteStudents(ids, deptId, req.user?.id);
      res.json({ success: true, message: `Permanently deleted ${result.deleted_count} student(s) from Trash.`, deleted_count: result.deleted_count });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async permanentDeleteStudent(req, res) {
    try {
      const isPrivileged = req.user?.roles?.includes('SYSTEM_ADMIN') || req.user?.roles?.includes('ADMIN');
      const deptId = isPrivileged ? null : (req.hod_department_id || req.user?.department_id || req.teacher_department_id);
      const result = await HodFacultyStudentsModel.permanentDeleteStudents([req.params.id], deptId, req.user?.id);
      if (!result.deleted_count) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student not found in Trash or unauthorized' } });
      }
      res.json({ success: true, message: 'Student permanently deleted from Trash.' });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async resetStudentPassword(req, res) {
    try {
      const sRows = await query(
        `SELECT s.id, s.user_id, s.full_name FROM students s
         JOIN enrollments e ON e.student_id = s.id
         WHERE s.id = ? AND e.department_id = ?`,
        [req.params.id, req.hod_department_id]
      );
      if (!sRows.length) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student not found in your department' } });
      }
      const newPassHash = await bcrypt.hash(req.body.new_password, 12);
      await HodFacultyStudentsModel.resetStudentPassword(sRows[0].user_id, newPassHash);
      res.json({ success: true, message: `Password for student ${sRows[0].full_name} updated successfully` });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async transferStudent(req, res) {
    try {
      const deptId = req.hod_department_id || req.teacher_department_id || req.user?.department_id;
      const result = await HodFacultyStudentsModel.transferStudent(req.params.id, deptId, req.body?.reason, req.user?.id);
      if (!result) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student not found in your department' } });
      }
      res.json({ success: true, message: result.message });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async withdrawStudent(req, res) {
    try {
      const deptId = req.hod_department_id || req.teacher_department_id || req.user?.department_id;
      const result = await HodFacultyStudentsModel.withdrawStudent(req.params.id, deptId, req.body?.reason, req.user?.id);
      if (!result) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student not found in your department' } });
      }
      res.json({ success: true, message: result.message });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async reactivateStudent(req, res) {
    try {
      const deptId = req.hod_department_id || req.teacher_department_id || req.user?.department_id;
      const result = await HodFacultyStudentsModel.reactivateStudent(req.params.id, deptId, req.user?.id);
      if (!result) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student not found in your department' } });
      }
      res.json({ success: true, message: result.message });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async reindexRoll(req, res) {
    const { year, semester, academic_year_id } = req.body;
    const deptId = req.hod_department_id;
    try {
      const ayId = await resolveAcademicYearId(academic_year_id);
      if (!ayId) {
        return res.status(400).json({ success: false, error: { code: 'CONFLICT', message: 'No active academic year found' } });
      }
      const count = await HodFacultyStudentsModel.reindexCohortRollNumbers(deptId, year, semester, ayId);
      res.json({
        success: true,
        message: `Successfully re-indexed roll numbers for ${count} students in Year ${year} Sem ${semester}`,
        data: { reindexed_count: count }
      });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async provisionStudent(req, res) {
    const { full_name, official_enrollment_no, registration_no, class_roll_no, email, department_id, year, semester, academic_year_id } = req.body;
    try {
      if (!req.user.roles.includes('SYSTEM_ADMIN')) {
        const teacherDept = await HodFacultyStudentsModel.getTeacherDepartment(req.user.teacher_id);
        if (teacherDept !== Number(department_id)) {
          return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You can only provision students in your own department.' } });
        }
      }

      const ayId = academic_year_id || (await HodFacultyStudentsModel.getCurrentAcademicYearId());
      if (!ayId) return res.status(400).json({ success: false, error: { code: 'CONFLICT', message: 'Academic year not found' } });

      const cleanEnroll = official_enrollment_no.trim();
      if (await HodFacultyStudentsModel.checkEnrollmentConflict(cleanEnroll)) {
        return res.status(409).json({
          success: false,
          error: { code: 'CONFLICT', message: `UBTER Roll Number "${cleanEnroll}" already exists in the system. UBTER Roll Numbers are uniquely assigned once upon admission.` }
        });
      }

      if (email && email.trim() && await HodFacultyStudentsModel.checkEmailConflict(email.trim())) {
        return res.status(409).json({
          success: false,
          error: { code: 'CONFLICT', message: `Email "${email.trim()}" is already registered to an account.` }
        });
      }

      let finalRoll = class_roll_no ? Number(class_roll_no) : null;
      if (!finalRoll || isNaN(finalRoll) || finalRoll <= 0) {
        finalRoll = await HodFacultyStudentsModel.getNextClassRollNo(department_id, year, semester, ayId);
      } else if (await HodFacultyStudentsModel.checkClassRollConflict(department_id, year, semester, ayId, finalRoll)) {
        return res.status(409).json({
          success: false,
          error: { code: 'CONFLICT', message: `Class roll number ${finalRoll} is already assigned in this cohort` }
        });
      }

      const tempPassword = crypto.randomBytes(4).toString('hex').toUpperCase();
      const tempPasswordHash = await bcrypt.hash(tempPassword, 12);

      const provisioned = await HodFacultyStudentsModel.provisionStudentTransaction({
        cleanEnroll,
        email,
        tempPasswordHash,
        tempPassword,
        registrationNo: registration_no,
        finalRoll,
        fullName: full_name,
        departmentId: department_id,
        year,
        semester,
        ayId
      });

      res.status(201).json({ success: true, data: provisioned });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: 'Enrollment number already exists' } });
      }
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async bulkProvision(req, res) {
    const { department_id, year, semester, academic_year_id, students } = req.body;
    try {
      if (!req.user.roles.includes('SYSTEM_ADMIN')) {
        const teacherDept = await HodFacultyStudentsModel.getTeacherDepartment(req.user.teacher_id);
        if (teacherDept !== Number(department_id)) {
          return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You can only provision students in your own department.' } });
        }
      }

      const ayId = academic_year_id || (await HodFacultyStudentsModel.getCurrentAcademicYearId());
      if (!ayId) return res.status(400).json({ success: false, error: { code: 'CONFLICT', message: 'Active academic year not found' } });

      const results = { total: students.length, provisioned: [], errors: [] };

      for (const item of students) {
        const { full_name, official_enrollment_no, registration_no, class_roll_no, email } = item;
        if (!full_name || !official_enrollment_no) {
          results.errors.push({ enrollment_no: official_enrollment_no || 'UNKNOWN', reason: 'Missing full_name or official_enrollment_no' });
          continue;
        }

        const cleanEnroll = official_enrollment_no.trim();
        if (await HodFacultyStudentsModel.checkEnrollmentConflict(cleanEnroll)) {
          results.errors.push({ enrollment_no: cleanEnroll, reason: `UBTER Roll Number "${cleanEnroll}" already exists in the institution.` });
          continue;
        }
        if (email && email.trim() && await HodFacultyStudentsModel.checkEmailConflict(email.trim())) {
          results.errors.push({ enrollment_no: cleanEnroll, reason: `Email "${email.trim()}" is already registered.` });
          continue;
        }

        let finalRoll = class_roll_no ? Number(class_roll_no) : null;
        if (!finalRoll || isNaN(finalRoll) || finalRoll <= 0) {
          finalRoll = await HodFacultyStudentsModel.getNextClassRollNo(department_id, year, semester, ayId);
        } else if (await HodFacultyStudentsModel.checkClassRollConflict(department_id, year, semester, ayId, finalRoll)) {
          results.errors.push({ enrollment_no: cleanEnroll, reason: `Roll number ${finalRoll} already exists in this cohort` });
          continue;
        }

        try {
          const tempPassword = crypto.randomBytes(4).toString('hex').toUpperCase();
          const tempPasswordHash = await bcrypt.hash(tempPassword, 12);
          const studentRecord = await HodFacultyStudentsModel.provisionStudentTransaction({
            cleanEnroll, email, tempPasswordHash, tempPassword, registrationNo: registration_no, finalRoll, fullName: full_name, departmentId: department_id, year, semester, ayId
          });
          results.provisioned.push(studentRecord);
        } catch (subErr) {
          results.errors.push({ enrollment_no: cleanEnroll, reason: subErr.code === 'ER_DUP_ENTRY' ? 'Enrollment number already exists' : subErr.message });
        }
      }

      res.status(200).json({ success: true, data: results });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async listPendingRegistrations(req, res) {
    try {
      const deptId = req.user.roles.includes('SYSTEM_ADMIN') || req.user.roles.includes('ADMIN')
        ? (req.query.department_id || req.query.branch_id || null)
        : await resolveStudentDeptId(req, { queryFallback: true });
      const ayId = req.query.academic_year_id || (await HodFacultyStudentsModel.getCurrentAcademicYearId());
      const pending = await HodFacultyStudentsModel.listPendingRegistrations({ deptId, year: req.query.year, semester: req.query.semester, ayId });
      res.status(200).json({ success: true, data: pending });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async countPendingRegistrations(req, res) {
    try {
      const deptId = req.user.roles.includes('SYSTEM_ADMIN') || req.user.roles.includes('ADMIN')
        ? (req.query.department_id || req.query.branch_id || null)
        : await resolveStudentDeptId(req, { queryFallback: true });
      const ayId = req.query.academic_year_id || (await HodFacultyStudentsModel.getCurrentAcademicYearId());
      const count = await HodFacultyStudentsModel.countPendingRegistrations({ deptId, year: req.query.year, semester: req.query.semester, ayId });
      res.status(200).json({ success: true, data: { count } });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async adjudicateRegistration(req, res) {
    const studentId = req.params.id;
    const action = req.body.action || (req.path.includes('reject') ? 'REJECT' : 'APPROVE');
    const { class_roll_no, enrollment_no, official_enrollment_no, rejection_reason } = req.body;

    try {
      let resolvedStudentId = (!isNaN(Number(studentId)) && Number(studentId) > 0) ? Number(studentId) : null;
      const lookupVal = (official_enrollment_no || enrollment_no || (studentId !== 'undefined' && studentId !== 'null' ? studentId : '')).trim();
      if (!resolvedStudentId && lookupVal) {
        resolvedStudentId = await HodFacultyStudentsModel.lookupPendingStudentId(lookupVal);
      }

      const isPrivileged = req.user.roles.includes('SYSTEM_ADMIN') || req.user.roles.includes('ADMIN') || req.is_hod || req.user.is_hod || req.user.roles.includes('HOD');
      if (!isPrivileged && resolvedStudentId) {
        const studentDeptId = await HodFacultyStudentsModel.getStudentDepartmentId(resolvedStudentId);
        const userDeptId = await resolveStudentDeptId(req, { queryFallback: false });
        if (studentDeptId && userDeptId && Number(studentDeptId) !== Number(userDeptId)) {
          if (!await HodFacultyStudentsModel.isHodOfDepartment(studentDeptId, req.user.id)) {
            return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You can only adjudicate registrations for students in your department.' } });
          }
        }
      }

      const outcome = await HodFacultyStudentsModel.adjudicateRegistrationTransaction({
        resolvedStudentId,
        lookupVal,
        action,
        officialEnrollmentNo: official_enrollment_no,
        enrollmentNo: enrollment_no,
        classRollNo: class_roll_no,
        rejectionReason: rejection_reason
      });

      try {
        const isApprove = action === 'APPROVE';
        await auditService.logAudit({
          eventType: isApprove ? auditService.AUDIT_EVENTS.STUDENT_APPROVED : auditService.AUDIT_EVENTS.STUDENT_REJECTED,
          actorId: req.user.id,
          actorRole: req.user.roles?.[0] || 'TEACHER',
          targetType: 'students',
          targetId: outcome.actualStudentId,
          details: { action, official_enrollment_no: outcome.resolvedEnrollNo, class_roll_no: outcome.finalRollNo, reason: rejection_reason || null },
          ipAddress: req.ip
        });

        await notificationService.sendNotification({
          userId: outcome.userId,
          type: notificationService.NOTIFICATION_TYPES.STUDENT_APPROVAL,
          title: isApprove ? 'Enrollment Approved' : 'Enrollment Application Update',
          message: isApprove
            ? `Your student registration has been approved. Enrollment Number: ${outcome.resolvedEnrollNo} (Class Roll: ${outcome.finalRollNo}).`
            : `Your registration request was not approved: ${rejection_reason || 'Criteria not met'}.`,
          linkUrl: isApprove ? '/student/attendance.html' : null
        });
      } catch (_) { }

      res.status(200).json({
        success: true,
        message: `Registration ${action === 'APPROVE' ? 'approved' : 'rejected'} successfully.`,
        data: action === 'APPROVE' ? {
          student_id: Number(outcome.actualStudentId),
          name: outcome.studentName,
          official_enrollment_no: outcome.resolvedEnrollNo,
          enrollment_no: outcome.resolvedEnrollNo,
          class_roll_no: outcome.finalRollNo,
          roll_no: String(outcome.finalRollNo),
          status: 'ACTIVE'
        } : null
      });
    } catch (err) {
      res.status(err.status || 500).json({ success: false, error: { code: err.code || 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async transferDepartment(req, res) {
    const studentId = req.params.id;
    const { new_department_id, reason } = req.body;
    try {
      const student = await HodFacultyStudentsModel.getStudentForTransfer(studentId);
      if (!student) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Student or active enrollment not found' } });
      if (Number(student.current_dept_id) === Number(new_department_id)) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Student is already enrolled in this department' } });
      }
      if (!req.user.roles.includes('SYSTEM_ADMIN') && !await HodFacultyStudentsModel.isHodOfAnyDepartment([student.current_dept_id, new_department_id], req.user.id)) {
        return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Only Department HOD or Admin can transfer students between departments.' } });
      }
      const result = await HodFacultyStudentsModel.transferDepartmentTransaction({ studentId, student, newDepartmentId: new_department_id, reason, actorId: req.user.id });
      res.status(200).json({ success: true, data: result, message: 'Student successfully transferred to new department with historical records preserved.' });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async getDepartmentHistory(req, res) {
    try {
      const studentId = req.params.id;
      if (req.user.roles.includes('STUDENT') && Number(req.user.student_id) !== Number(studentId)) {
        return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Unauthorized' } });
      }
      const history = await HodFacultyStudentsModel.getDepartmentHistory(studentId);
      res.status(200).json({ success: true, data: history });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async getStudentRegistrationStatus(req, res) {
    try {
      const deptId = await resolveStudentDeptId(req, { queryFallback: true, allowDefaultForAdmin: true });
      if (!deptId) {
        return res.status(400).json({ success: false, error: { code: 'NO_DEPARTMENT', message: 'No assigned department found' } });
      }
      const status = await HodFacultyStudentsModel.getStudentRegistrationStatus(deptId);
      res.json({ success: true, data: { is_open: status.is_open, department_id: deptId } });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }

  static async toggleStudentRegistration(req, res) {
    try {
      const deptId = await resolveStudentDeptId(req, { queryFallback: false, bodyFallback: true, allowDefaultForAdmin: true });
      if (!deptId) {
        return res.status(400).json({ success: false, error: { code: 'NO_DEPARTMENT', message: 'No assigned department found' } });
      }
      const isOpen = req.body.is_open !== undefined
        ? Boolean(req.body.is_open)
        : (req.body.open !== undefined ? Boolean(req.body.open) : (req.body.registration_open !== undefined ? Boolean(req.body.registration_open) : true));
      await HodFacultyStudentsModel.toggleStudentRegistration(deptId, isOpen, req.user.id);
      res.json({
        success: true,
        message: `Student self-registration for this department is now ${isOpen ? 'OPEN' : 'CLOSED'}`,
        data: { is_open: isOpen, department_id: deptId }
      });
    } catch (err) {
      res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: err.message } });
    }
  }
}

module.exports = HodFacultyStudentsController;
