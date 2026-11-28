/**
 * ══════════════════════════════════════════════════════════════
 * HOD-FACULTY SHARED STUDENTS MODEL (hod-faculty-studentsModel.js)
 * Unified Data Access Layer shared by both Faculty & HOD roles for:
 *   - Active Department Student Roster & Paginated Directory (excludes Passouts/Alumni)
 *   - Single & Bulk Student Provisioning / Enrollment
 *   - Student Profile Updates, Roll Re-indexing & Password Reset
 *   - Lifecycle Transitions (Transfer, Withdraw, Re-activate, Department Transfer)
 *   - 30-Day Trash Bin Soft Delete, Auto-Purge & Restore
 *   - Pending Student Self-Registration Review & Cohort/Dept Gate Toggles
 * ══════════════════════════════════════════════════════════════
 */

const bcrypt = require('bcrypt');
const { query, withTransaction } = require('../config/db');

const PASSOUT_EXCLUSION_SQL = `COALESCE(u.status, 'ACTIVE') != 'ALUMNI' AND COALESCE(e.status, 'ENROLLED') NOT IN ('GRADUATED', 'COMPLETED')`;

class HodFacultyStudentsModel {
  /**
   * Look up a teacher's department ID.
   * @param {number} teacherId Teacher primary key
   * @returns {Promise<number|null>} Department ID
   */
  static async getTeacherDepartment(teacherId) {
    if (!teacherId) return null;
    const rows = await query('SELECT department_id FROM teachers WHERE id = ? LIMIT 1', [teacherId]);
    return rows[0]?.department_id || null;
  }

  /**
   * Look up the currently active academic year ID.
   * @returns {Promise<number|null>} Academic Year ID
   */
  static async getCurrentAcademicYearId() {
    const rows = await query('SELECT id FROM academic_years WHERE is_current = 1 LIMIT 1');
    return rows[0]?.id || null;
  }

  /**
   * Check whether an enrollment/roll number or username already exists.
   * @param {string} cleanEnroll Trimmed enrollment/UBTER roll number
   * @param {number|null} excludeStudentId Optional student ID to exclude on update
   * @returns {Promise<boolean>} True if conflict exists
   */
  static async checkEnrollmentConflict(cleanEnroll, excludeStudentId = null) {
    if (excludeStudentId) {
      const rows = await query(
        `SELECT id FROM students WHERE (LOWER(TRIM(official_enrollment_no)) = LOWER(?) OR LOWER(TRIM(ubter_roll_no)) = LOWER(?)) AND id != ? LIMIT 1`,
        [cleanEnroll, cleanEnroll, excludeStudentId]
      );
      return rows.length > 0;
    }
    const rows = await query(
      `SELECT id FROM users WHERE LOWER(TRIM(username)) = LOWER(?)
       UNION
       SELECT id FROM students WHERE LOWER(TRIM(official_enrollment_no)) = LOWER(?) OR LOWER(TRIM(ubter_roll_no)) = LOWER(?)
       LIMIT 1`,
      [cleanEnroll, cleanEnroll, cleanEnroll]
    );
    return rows.length > 0;
  }

  /**
   * Check whether a UBTER registration number already exists on an active student.
   * @param {string} cleanReg Trimmed registration number
   * @param {number|null} excludeStudentId Optional student ID to exclude
   * @returns {Promise<boolean>} True if conflict exists
   */
  static async checkRegistrationConflict(cleanReg, excludeStudentId = null) {
    const rows = await query(
      `SELECT id FROM students WHERE LOWER(TRIM(registration_no)) = LOWER(?) AND deleted_at IS NULL${excludeStudentId ? ' AND id != ?' : ''} LIMIT 1`,
      excludeStudentId ? [cleanReg, excludeStudentId] : [cleanReg]
    );
    return rows.length > 0;
  }

  /**
   * Check whether an email/username already exists in users.
   * @param {string} cleanEmail Trimmed email address
   * @returns {Promise<boolean>} True if conflict exists
   */
  static async checkEmailConflict(cleanEmail) {
    const rows = await query(
      `SELECT id FROM users WHERE LOWER(TRIM(email)) = LOWER(?) OR LOWER(TRIM(username)) = LOWER(?) LIMIT 1`,
      [cleanEmail, cleanEmail]
    );
    return rows.length > 0;
  }

  /**
   * Check whether a phone number is already registered on an active user/student.
   * @param {string} cleanPhone 10-digit phone string
   * @returns {Promise<boolean>} True if conflict exists
   */
  static async checkPhoneConflict(cleanPhone) {
    const rows = await query(
      `SELECT id FROM users WHERE TRIM(phone) = ?
       UNION
       SELECT id FROM students WHERE TRIM(phone) = ? AND deleted_at IS NULL
       LIMIT 1`,
      [cleanPhone, cleanPhone]
    );
    return rows.length > 0;
  }

  /**
   * Calculate next sequential class roll number for a cohort.
   */
  static async getNextClassRollNo(departmentId, year, semester, ayId) {
    const rows = await query(
      `SELECT COALESCE(MAX(class_roll_no), 0) + 1 AS next_roll
       FROM enrollments
       WHERE department_id = ? AND year = ? AND semester = ? AND academic_year_id = ?`,
      [departmentId, year, semester, ayId]
    );
    return rows[0]?.next_roll || 1;
  }

  /**
   * Check whether a class roll number is already assigned in a cohort.
   */
  static async checkClassRollConflict(departmentId, year, semester, ayId, rollNo) {
    const rows = await query(
      `SELECT id FROM enrollments
       WHERE department_id = ? AND year = ? AND semester = ? AND academic_year_id = ? AND class_roll_no = ? LIMIT 1`,
      [departmentId, year, semester, ayId, rollNo]
    );
    return rows.length > 0;
  }

  /**
   * Alphabetically re-index sequential 1..N class roll numbers for an active cohort.
   */
  static async reindexCohortRollNumbers(deptId, year, semester, academicYearId, conn = null) {
    const q = conn ? (sql, params) => conn.execute(sql, params) : query;

    const rows = await q(
      `SELECT e.id, s.id as student_id, s.full_name
       FROM enrollments e
       JOIN students s ON e.student_id = s.id
       WHERE e.department_id = ? AND e.year = ? AND e.semester = ? AND e.academic_year_id = ? AND e.status = 'ENROLLED' AND s.deleted_at IS NULL
       ORDER BY LOWER(s.full_name) ASC, s.official_enrollment_no ASC`,
      [deptId, year, semester, academicYearId]
    );

    const enrollments = Array.isArray(rows[0]) && Array.isArray(rows) && rows[0].id === undefined ? rows[0] : rows;
    if (!enrollments || !enrollments.length) return 0;

    for (let i = 0; i < enrollments.length; i++) {
      const tempNeg = -((enrollments[i].id * 1000) + i + 1);
      await q(`UPDATE enrollments SET class_roll_no = ? WHERE id = ?`, [tempNeg, enrollments[i].id]);
    }

    for (let i = 0; i < enrollments.length; i++) {
      const newRoll = i + 1;
      await q(`UPDATE enrollments SET class_roll_no = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [newRoll, enrollments[i].id]);
      await q(`UPDATE students SET class_roll_no = ? WHERE id = ?`, [newRoll, enrollments[i].student_id]);
      await q(
        `UPDATE student_department_enrollments SET class_roll_no = ?, updated_at = CURRENT_TIMESTAMP WHERE student_id = ? AND department_id = ? AND status = 'ACTIVE'`,
        [newRoll, enrollments[i].student_id, deptId]
      );
    }
    return enrollments.length;
  }

  /**
   * Shared transactional core for inserting user + role + student + enrollment + dept history.
   */
  static async _insertStudentCore(conn, {
    cleanEnroll,
    email,
    phone = null,
    tempPasswordHash,
    registrationNo,
    classRollNo,
    fullName,
    deptId,
    year,
    semester,
    ayId,
    entryMode = 'hod_provisioned',
    isLateralEntry = false
  }) {
    const [uRes] = await conn.execute(
      `INSERT INTO users (username, email, phone, temp_password_hash, must_change_password, status)
       VALUES (?, ?, ?, ?, 1, 'PROVISIONED')`,
      [cleanEnroll, email?.trim() || null, phone || null, tempPasswordHash]
    );
    const userId = uRes.insertId ?? uRes.lastInsertRowid;

    await conn.execute(`INSERT INTO user_roles (user_id, role) VALUES (?, 'STUDENT')`, [userId]);

    const cleanReg = (registrationNo || '').trim() || null;
    const [sRes] = await conn.execute(
      `INSERT INTO students (user_id, ubter_roll_no, official_enrollment_no, registration_no, class_roll_no, full_name, phone, entry_mode, is_lateral_entry, admission_year)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, cleanEnroll, cleanEnroll, cleanReg, classRollNo > 0 ? classRollNo : null, fullName, phone || null, entryMode, isLateralEntry ? 1 : 0, new Date().getFullYear()]
    );
    const studentId = sRes.insertId ?? sRes.lastInsertRowid;

    const enrollRoll = classRollNo !== undefined && classRollNo !== null ? classRollNo : -((userId * 1000) + 1);
    const [eRes] = await conn.execute(
      `INSERT INTO enrollments (student_id, department_id, year, semester, academic_year_id, class_roll_no, status)
       VALUES (?, ?, ?, ?, ?, ?, 'ENROLLED')`,
      [studentId, deptId, year, semester, ayId, enrollRoll]
    );

    try {
      await conn.execute(
        `INSERT INTO student_department_enrollments (student_id, department_id, academic_year_id, year, semester, class_roll_no, start_date, status)
         VALUES (?, ?, ?, ?, ?, ?, CURDATE(), 'ACTIVE')`,
        [studentId, deptId, ayId, year, semester, enrollRoll > 0 ? enrollRoll : null]
      );
    } catch (_) { }

    return {
      userId,
      studentId,
      enrollmentId: eRes.insertId ?? eRes.lastInsertRowid,
      cleanReg
    };
  }

  /**
   * Retrieve current/inactive department student roster with cumulative attendance % (excludes Passout/Alumni).
   */
  static async getStudentsRoster(deptId) {
    const hasDept = deptId !== undefined && deptId !== null && deptId !== '' && deptId !== 'ALL';
    const whereDept = hasDept ? 'AND e.department_id = ?' : '';
    const params = hasDept ? [deptId] : [];

    const students = await query(
      `SELECT st.id as student_id, st.full_name, u.email, st.phone, st.official_enrollment_no,
              COALESCE(st.ubter_roll_no, st.official_enrollment_no) as ubter_roll_no,
              st.enrollment_no_status, st.registration_no,
              COALESCE(st.class_roll_no, e.class_roll_no) as class_roll_no,
              e.year, e.semester, COALESCE(e.status, 'ENROLLED') as enrollment_status,
              d.id as department_id, d.name as department_name, d.code as department_code
       FROM students st
       JOIN users u ON st.user_id = u.id
       LEFT JOIN enrollments e ON e.student_id = st.id
       LEFT JOIN departments d ON e.department_id = d.id
       WHERE st.deleted_at IS NULL AND ${PASSOUT_EXCLUSION_SQL} ${whereDept}
       ORDER BY e.year, e.semester, COALESCE(st.class_roll_no, e.class_roll_no) ASC`,
      params
    );

    if (students.length) {
      const studentIds = students.map(s => s.student_id);
      const whereAttDept = hasDept ? 'AND ar.department_id = ?' : '';
      const attParams = hasDept ? [deptId, ...studentIds] : [...studentIds];

      const attStats = await query(
        `SELECT ra.student_id,
                COUNT(ra.id) as total_sessions,
                SUM(CASE WHEN ra.attendance_status IN ('PRESENT', 'LATE') THEN 1 ELSE 0 END) as attended_sessions
         FROM register_attendance ra
         JOIN attendance_sessions asess ON asess.id = ra.session_id AND asess.state = 'FINALIZED'
         JOIN attendance_registers ar ON ar.id = asess.register_id
         WHERE 1=1 ${whereAttDept} AND ra.student_id IN (${studentIds.map(() => '?').join(',')})
         GROUP BY ra.student_id`,
        attParams
      );
      const statMap = new Map(attStats.map(s => [s.student_id, s]));

      for (const st of students) {
        const stat = statMap.get(st.student_id) || { total_sessions: 0, attended_sessions: 0 };
        st.total_sessions = stat.total_sessions || 0;
        st.attended_sessions = stat.attended_sessions || 0;
        st.attendance_pct = st.total_sessions > 0
          ? Math.round((st.attended_sessions / st.total_sessions) * 100)
          : 100;
        st.is_defaulter = st.attendance_pct < 75 && st.total_sessions > 0;
        st.below_threshold = st.is_defaulter;
      }
    }

    return students;
  }

  /**
   * Unified paginated student directory (shared by /api/v1/hod/students & /api/v1/students, excludes Passouts/Alumni).
   */
  static async getStudents(deptId, { year, semester, search, status, academic_year_id, branch_id, limit = 500, offset = 0 } = {}) {
    let whereClause = `WHERE st.deleted_at IS NULL AND ${PASSOUT_EXCLUSION_SQL}`;
    const params = [];

    const effectiveDeptId = deptId || branch_id;
    if (effectiveDeptId) {
      whereClause += ` AND e.department_id = ?`;
      params.push(effectiveDeptId);
    }

    if (academic_year_id) { whereClause += ` AND e.academic_year_id = ?`; params.push(academic_year_id); }
    if (year) { whereClause += ` AND e.year = ?`; params.push(parseInt(year, 10)); }
    if (semester) { whereClause += ` AND e.semester = ?`; params.push(parseInt(semester, 10)); }
    if (status) {
      whereClause += ` AND e.status = ?`;
      params.push(status);
    } else {
      whereClause += ` AND e.status != 'WITHDRAWN'`;
    }

    if (search) {
      whereClause += ` AND (st.full_name LIKE ? OR st.official_enrollment_no LIKE ? OR st.registration_no LIKE ?)`;
      const term = `%${search.trim()}%`;
      params.push(term, term, term);
    }

    const countRow = await query(
      `SELECT COUNT(DISTINCT st.id) as total
       FROM enrollments e
       JOIN students st ON e.student_id = st.id
       JOIN users u ON st.user_id = u.id
       ${whereClause}`,
      params
    );

    const students = await query(
      `SELECT st.id, st.user_id, st.official_enrollment_no, st.enrollment_no_status, st.official_enrollment_no as enrollment_no,
              st.registration_no, st.registration_no as ubter_reg_no, st.full_name,
              COALESCE(st.class_roll_no, e.class_roll_no) as class_roll_no,
              st.admission_year, st.is_lateral_entry,
              e.year, e.semester,
              e.status,
              e.status as enrollment_status,
              d.id as department_id, d.name as department_name, d.code as department_code,
              u.email as gmail, u.email, COALESCE(st.phone, u.phone) as phone, u.status as user_status,
              CASE WHEN u.google_sub IS NOT NULL THEN 1 ELSE 0 END as google_linked,
              fs.slot_id as biometric_slot,
              fs.slot_id as biometric_slot_id,
              dev.name as device_name
       FROM enrollments e
       JOIN students st ON e.student_id = st.id
       JOIN users u ON st.user_id = u.id
       JOIN departments d ON e.department_id = d.id
       LEFT JOIN fingerprint_slots fs ON fs.student_id = st.id AND fs.is_active = 1
       LEFT JOIN devices dev ON fs.device_id = dev.id
       ${whereClause}
       ORDER BY e.year, e.semester, COALESCE(st.class_roll_no, e.class_roll_no) ASC
       LIMIT ? OFFSET ?`,
      [...params, parseInt(limit, 10), parseInt(offset, 10)]
    );

    return { total: countRow[0]?.total || 0, students };
  }

  /**
   * Enroll a single student with Password@123 default (or custom password) and alphabetical roll indexing.
   */
  static async createStudent({ deptId, ayId, officialEnrollmentNo, registrationNo, fullName, email, phone, year, semester, isLateralEntry, initialPassword }) {
    const cleanEnroll = officialEnrollmentNo.trim();
    const cleanName = fullName.trim();
    const cleanPhone = phone ? String(phone).trim() : null;
    const tempPassword = (initialPassword && initialPassword.trim()) ? initialPassword.trim() : 'Password@123';
    const tempPasswordHash = await bcrypt.hash(tempPassword, 12);

    return await withTransaction(async (conn) => {
      const inserted = await HodFacultyStudentsModel._insertStudentCore(conn, {
        cleanEnroll,
        email,
        phone: cleanPhone,
        tempPasswordHash,
        registrationNo,
        classRollNo: null,
        fullName: cleanName,
        deptId,
        year,
        semester,
        ayId,
        entryMode: 'hod_provisioned',
        isLateralEntry
      });

      await HodFacultyStudentsModel.reindexCohortRollNumbers(deptId, year, semester, ayId, conn);

      const [assignedRow] = await conn.execute('SELECT class_roll_no FROM enrollments WHERE id = ?', [inserted.enrollmentId]);
      const classRollNo = (Array.isArray(assignedRow) ? assignedRow[0] : assignedRow)?.class_roll_no;

      return {
        student_id: inserted.studentId,
        ubter_roll_no: cleanEnroll,
        official_enrollment_no: cleanEnroll,
        enrollment_no: cleanEnroll,
        registration_no: inserted.cleanReg,
        full_name: cleanName,
        class_roll_no: classRollNo,
        temp_password: tempPassword,
        year,
        semester
      };
    });
  }

  /**
   * Bulk import and enroll students for a cohort in a single transaction with automatic roll indexing.
   */
  static async bulkCreateStudents({ deptId, year, semester, students, ayId }) {
    const createdList = [];
    const errors = [];

    await withTransaction(async (conn) => {
      const cohortsToReindex = new Set();

      for (const st of students) {
        const enrollNo = (st.official_enrollment_no || '').trim();
        const name = (st.full_name || '').trim();
        if (!enrollNo || !name) {
          errors.push('Skipped record: missing enrollment number or name');
          continue;
        }

        const [existing] = await conn.execute(
          `SELECT id FROM users WHERE LOWER(TRIM(username)) = LOWER(?)
           UNION
           SELECT id FROM students WHERE LOWER(TRIM(official_enrollment_no)) = LOWER(?) OR LOWER(TRIM(ubter_roll_no)) = LOWER(?)`,
          [enrollNo, enrollNo, enrollNo]
        );
        if (existing && existing.length > 0) {
          errors.push(`Enrollment "${enrollNo}" already exists in the system`);
          continue;
        }

        if (st.email && st.email.trim()) {
          const cleanEmail = st.email.trim();
          const [existingEmail] = await conn.execute(
            `SELECT id FROM users WHERE LOWER(TRIM(email)) = LOWER(?) OR LOWER(TRIM(username)) = LOWER(?)`,
            [cleanEmail, cleanEmail]
          );
          if (existingEmail && existingEmail.length > 0) {
            errors.push(`Email "${cleanEmail}" already exists`);
            continue;
          }
        }

        const tempPass = (st.initial_password && st.initial_password.trim()) ? st.initial_password.trim() : 'Password@123';
        const passHash = await bcrypt.hash(tempPass, 12);
        const stSem = st.semester ? parseInt(st.semester, 10) : (semester ? parseInt(semester, 10) : 1);
        const stYear = st.year ? parseInt(st.year, 10) : (year ? parseInt(year, 10) : Math.ceil(stSem / 2));
        const explicitRoll = (st.class_roll_no !== undefined && st.class_roll_no !== null && !isNaN(st.class_roll_no))
          ? parseInt(st.class_roll_no, 10)
          : null;

        const inserted = await HodFacultyStudentsModel._insertStudentCore(conn, {
          cleanEnroll: enrollNo,
          email: st.email,
          phone: st.phone ? String(st.phone).trim() : null,
          tempPasswordHash: passHash,
          registrationNo: st.registration_no,
          classRollNo: explicitRoll,
          fullName: name,
          deptId,
          year: stYear,
          semester: stSem,
          ayId,
          entryMode: 'hod_provisioned',
          isLateralEntry: Boolean(st.is_lateral_entry)
        });

        createdList.push({ student_id: inserted.studentId, official_enrollment_no: enrollNo, full_name: name });
        cohortsToReindex.add(`${stYear}:${stSem}`);
      }

      if (cohortsToReindex.size > 0) {
        for (const cohortStr of cohortsToReindex) {
          const [cY, cS] = cohortStr.split(':').map(Number);
          await HodFacultyStudentsModel.reindexCohortRollNumbers(deptId, cY, cS, ayId, conn);
        }
      } else if (year && semester) {
        await HodFacultyStudentsModel.reindexCohortRollNumbers(deptId, year, semester, ayId, conn);
      }
    });

    return { created_count: createdList.length, created: createdList, errors };
  }

  /**
   * Atomic teacher-provisioning transaction (/api/v1/students/provision* endpoints).
   */
  static async provisionStudentTransaction({
    cleanEnroll,
    email,
    tempPasswordHash,
    tempPassword,
    registrationNo,
    finalRoll,
    fullName,
    departmentId,
    year,
    semester,
    ayId
  }) {
    return await withTransaction(async (conn) => {
      const inserted = await HodFacultyStudentsModel._insertStudentCore(conn, {
        cleanEnroll,
        email,
        phone: null,
        tempPasswordHash,
        registrationNo,
        classRollNo: finalRoll,
        fullName,
        deptId: departmentId,
        year,
        semester,
        ayId,
        entryMode: 'teacher_provisioned',
        isLateralEntry: false
      });

      return {
        student_id: inserted.studentId,
        full_name: fullName,
        official_enrollment_no: cleanEnroll,
        enrollment_no: cleanEnroll,
        registration_no: inserted.cleanReg,
        class_roll_no: finalRoll,
        temporary_password: tempPassword,
        status: 'PROVISIONED'
      };
    });
  }

  /**
   * Single shared helper to permanently purge specified student records (or expired >30 day trash items).
   */
  static async _purgeStudentIds(studentIds, userIdsMap = new Map()) {
    for (const sid of studentIds) {
      await query(`DELETE FROM register_attendance WHERE student_id = ?`, [sid]).catch(() => { });
      await query(`DELETE FROM attendance_session_students WHERE student_id = ?`, [sid]).catch(() => { });
      await query(`DELETE FROM student_self_attendance WHERE student_id = ?`, [sid]).catch(() => { });
      await query(`DELETE FROM assessment_submissions WHERE student_id = ?`, [sid]).catch(() => { });
      await query(`DELETE FROM enrollments WHERE student_id = ?`, [sid]).catch(() => { });
      await query(`DELETE FROM student_department_enrollments WHERE student_id = ?`, [sid]).catch(() => { });
      await query(`DELETE FROM student_documents WHERE student_id = ?`, [sid]).catch(() => { });
      await query(`DELETE FROM students WHERE id = ?`, [sid]).catch(() => { });
      const uid = userIdsMap.get(sid);
      if (uid) {
        await query(`DELETE FROM user_roles WHERE user_id = ?`, [uid]).catch(() => { });
        await query(`DELETE FROM user_sessions WHERE user_id = ?`, [uid]).catch(() => { });
        await query(`DELETE FROM users WHERE id = ?`, [uid]).catch(() => { });
      }
    }
  }

  /**
   * Single canonical 30-day expired trash auto-purge helper (replaces duplicate loops).
   */
  static async autoPurgeExpiredTrashStudents() {
    try {
      const expired = await query(
        `SELECT id, user_id FROM students WHERE deleted_at IS NOT NULL AND deleted_at < DATE_SUB(NOW(), INTERVAL 30 DAY)`
      );
      if (!expired.length) return;
      const userIdsMap = new Map(expired.map(e => [e.id, e.user_id]));
      await HodFacultyStudentsModel._purgeStudentIds(expired.map(e => e.id), userIdsMap);
    } catch (e) {
      console.warn('Student auto-purge check error:', e.message);
    }
  }

  /**
   * Soft-delete student record with 30-day Trash Bin retention.
   */
  static async deleteStudent(id, deptId, userId = 1) {
    const sRows = await query(
      `SELECT s.id, s.user_id, s.full_name, e.department_id FROM students s
       LEFT JOIN enrollments e ON e.student_id = s.id
       WHERE s.id = ? ${deptId ? 'AND e.department_id = ?' : ''} AND s.deleted_at IS NULL`,
      deptId ? [id, deptId] : [id]
    );
    if (!sRows.length) return false;
    const uid = sRows[0].user_id;

    await query(`UPDATE students SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [id]);
    if (uid) {
      await query(`UPDATE users SET deleted_at = CURRENT_TIMESTAMP, status = 'SUSPENDED', updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [uid]);
      await query(`DELETE FROM user_sessions WHERE user_id = ?`, [uid]).catch(() => { });
    }

    await HodFacultyStudentsModel.autoPurgeExpiredTrashStudents();

    try {
      await query(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json, created_at)
         VALUES (?, 'STUDENT_MOVED_TO_TRASH', 'students', ?, ?, CURRENT_TIMESTAMP)`,
        [userId || 1, String(id), JSON.stringify({ name: sRows[0].full_name, purge_in_days: 30 })]
      );
    } catch (_) { }

    return true;
  }

  /**
   * Retrieve soft-deleted students currently in the 30-day Trash Bin.
   */
  static async getTrashStudents(deptId) {
    await HodFacultyStudentsModel.autoPurgeExpiredTrashStudents();

    return await query(
      `SELECT st.id, st.id as student_id, st.full_name, st.official_enrollment_no,
              COALESCE(st.ubter_roll_no, st.official_enrollment_no) as ubter_roll_no,
              st.registration_no,
              COALESCE(st.class_roll_no, e.class_roll_no) as class_roll_no,
              e.year, e.semester,
              u.id as user_id, u.email,
              st.deleted_at,
              GREATEST(0, 30 - DATEDIFF(NOW(), st.deleted_at)) as days_left
       FROM students st
       JOIN users u ON st.user_id = u.id
       LEFT JOIN enrollments e ON e.student_id = st.id
       WHERE ${deptId ? 'e.department_id = ? AND ' : ''}st.deleted_at IS NOT NULL
       ORDER BY st.deleted_at DESC`,
      deptId ? [deptId] : []
    );
  }

  /**
   * Restore a soft-deleted student from Trash.
   */
  static async restoreStudent(studentId, deptId, userId = 1) {
    const sRows = await query(
      `SELECT s.id, s.user_id, s.full_name FROM students s
       LEFT JOIN enrollments e ON e.student_id = s.id
       WHERE s.id = ? ${deptId ? 'AND e.department_id = ?' : ''} AND s.deleted_at IS NOT NULL`,
      deptId ? [studentId, deptId] : [studentId]
    );
    if (!sRows.length) return null;
    const uid = sRows[0].user_id;

    await query(`UPDATE students SET deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [studentId]);
    if (uid) {
      await query(`UPDATE users SET deleted_at = NULL, status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [uid]);
    }

    try {
      await query(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json, created_at)
         VALUES (?, 'STUDENT_RESTORED', 'students', ?, ?, CURRENT_TIMESTAMP)`,
        [userId || 1, String(studentId), JSON.stringify({ name: sRows[0].full_name })]
      );
    } catch (_) { }

    return {
      success: true,
      message: `${sRows[0].full_name} has been restored successfully!`
    };
  }

  /**
   * Bulk restore soft-deleted students from Trash.
   */
  static async bulkRestoreStudents(studentIds, deptId, userId = 1) {
    if (!Array.isArray(studentIds) || studentIds.length === 0) return { restored_count: 0 };
    let count = 0;
    for (const sid of studentIds) {
      const res = await HodFacultyStudentsModel.restoreStudent(sid, deptId, userId);
      if (res && res.success) count++;
    }
    return { restored_count: count };
  }

  /**
   * Permanently purge students from Trash Bin (irreversible).
   */
  static async permanentDeleteStudents(studentIds, deptId, userId = 1) {
    if (!Array.isArray(studentIds) || studentIds.length === 0) return { deleted_count: 0 };
    let count = 0;
    for (const sid of studentIds) {
      const sRows = await query(
        `SELECT s.id, s.user_id, s.full_name FROM students s
         LEFT JOIN enrollments e ON e.student_id = s.id
         WHERE s.id = ? ${deptId ? 'AND e.department_id = ?' : ''} AND s.deleted_at IS NOT NULL`,
        deptId ? [sid, deptId] : [sid]
      );
      if (!sRows.length) continue;

      const userIdsMap = new Map([[sid, sRows[0].user_id]]);
      await HodFacultyStudentsModel._purgeStudentIds([sid], userIdsMap);

      try {
        await query(
          `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json, created_at)
           VALUES (?, 'STUDENT_PERMANENTLY_PURGED', 'students', ?, ?, CURRENT_TIMESTAMP)`,
          [userId || 1, String(sid), JSON.stringify({ name: sRows[0].full_name })]
        );
      } catch (_) { }
      count++;
    }
    return { deleted_count: count };
  }

  /**
   * Update student details (Name, UBTER Roll No, Reg No, Class Roll No, Email, Phone, Status, Year/Semester).
   */
  static async updateStudent(studentId, { fullName, officialEnrollmentNo, enrollmentNotAvailable, registrationNo, classRollNo, year, semester, email, phone, enrollmentStatus: targetEnrollmentStatus }, userId = 1, deptId = null) {
    const sRows = await query(
      `SELECT s.*, e.id as enrollment_id, e.department_id, e.academic_year_id, e.year, e.semester
       FROM students s
       JOIN enrollments e ON e.student_id = s.id
       WHERE s.id = ? ${deptId ? 'AND e.department_id = ?' : ''} AND s.deleted_at IS NULL ORDER BY e.id DESC LIMIT 1`,
      deptId ? [studentId, deptId] : [studentId]
    );
    if (!sRows.length) {
      throw { status: 404, code: 'NOT_FOUND', message: 'Student record not found in your department or has been moved to Trash' };
    }
    const st = sRows[0];

    const isNotAvailable = Boolean(enrollmentNotAvailable);
    let cleanEnroll = (officialEnrollmentNo || '').trim();
    let enrollmentNoState = 'ASSIGNED';

    if (isNotAvailable || cleanEnroll.toLowerCase() === 'not assigned' || cleanEnroll === '') {
      cleanEnroll = null;
      enrollmentNoState = 'Not Assigned';
    } else {
      if (!/^\d{11}$/.test(cleanEnroll)) {
        throw { status: 400, code: 'VALIDATION_ERROR', message: 'UBTER Roll Number must contain exactly 11 numeric digits (0-9)' };
      }
      if (await HodFacultyStudentsModel.checkEnrollmentConflict(cleanEnroll, studentId)) {
        throw { status: 409, code: 'CONFLICT', message: `UBTER Roll Number "${cleanEnroll}" is already assigned to another student.` };
      }
    }

    let parsedRollNo = null;
    if (classRollNo !== undefined && classRollNo !== null && String(classRollNo).trim() !== '') {
      const rollStr = String(classRollNo).trim();
      if (!/^\d{1,2}$/.test(rollStr)) {
        throw { status: 400, code: 'VALIDATION_ERROR', message: 'Class Roll Number must be a maximum of 2 numeric digits' };
      }
      parsedRollNo = parseInt(rollStr, 10);
    }

    const sem = semester ? parseInt(semester, 10) : (st.semester || 1);
    const yr = year ? parseInt(year, 10) : (Math.ceil(sem / 2) || st.year || 1);
    const cleanName = fullName ? fullName.trim() : st.full_name;
    const cleanReg = registrationNo !== undefined ? (registrationNo ? String(registrationNo).trim() : null) : st.registration_no;
    const cleanEmail = email !== undefined ? (email ? String(email).trim() : null) : undefined;
    const cleanPhone = phone !== undefined ? (phone ? String(phone).trim() : null) : undefined;

    return await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE students SET full_name = ?, official_enrollment_no = ?, ubter_roll_no = ?, enrollment_no_status = ?, registration_no = ?, class_roll_no = ?${cleanPhone !== undefined ? ', phone = ?' : ''}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        cleanPhone !== undefined
          ? [cleanName, cleanEnroll, cleanEnroll, enrollmentNoState, cleanReg, parsedRollNo, cleanPhone, studentId]
          : [cleanName, cleanEnroll, cleanEnroll, enrollmentNoState, cleanReg, parsedRollNo, studentId]
      );

      if (st.enrollment_id) {
        const validStatuses = ['ENROLLED', 'TRANSFERRED', 'WITHDRAWN', 'DETAINED'];
        const nextStatus = targetEnrollmentStatus && validStatuses.includes(String(targetEnrollmentStatus).toUpperCase())
          ? String(targetEnrollmentStatus).toUpperCase()
          : null;
        await conn.execute(
          `UPDATE enrollments SET year = ?, semester = ?, class_roll_no = ?${nextStatus ? ', status = ?' : ''}, updated_at = CURRENT_TIMESTAMP WHERE student_id = ?`,
          nextStatus ? [yr, sem, parsedRollNo, nextStatus, studentId] : [yr, sem, parsedRollNo, studentId]
        );
        if (nextStatus && st.user_id) {
          const userStatus = nextStatus === 'ENROLLED' ? 'ACTIVE' : 'SUSPENDED';
          await conn.execute(`UPDATE users SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [userStatus, st.user_id]);
        }
      }

      if (st.user_id && cleanEnroll) {
        const [userConflict] = await conn.execute(`SELECT id FROM users WHERE username = ? AND id != ? LIMIT 1`, [cleanEnroll, st.user_id]);
        if (!userConflict || userConflict.length === 0) {
          await conn.execute(`UPDATE users SET username = ? WHERE id = ?`, [cleanEnroll, st.user_id]);
        }
      }

      if (st.user_id && (cleanEmail !== undefined || cleanPhone !== undefined)) {
        const uSets = [];
        const uParams = [];
        if (cleanEmail !== undefined) {
          if (cleanEmail) {
            const [eConf] = await conn.execute(`SELECT id FROM users WHERE LOWER(TRIM(email)) = LOWER(?) AND id != ? LIMIT 1`, [cleanEmail, st.user_id]);
            if (eConf && eConf.length > 0) {
              throw { status: 409, code: 'CONFLICT', message: `Email address "${cleanEmail}" is already registered.` };
            }
          }
          uSets.push('email = ?');
          uParams.push(cleanEmail);
        }
        if (cleanPhone !== undefined) {
          uSets.push('phone = ?');
          uParams.push(cleanPhone);
        }
        if (uSets.length) {
          await conn.execute(`UPDATE users SET ${uSets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [...uParams, st.user_id]);
        }
      }

      try {
        await conn.execute(
          `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json, created_at)
           VALUES (?, 'STUDENT_UPDATED', 'students', ?, ?, CURRENT_TIMESTAMP)`,
          [userId || 1, String(studentId), JSON.stringify({ name: cleanName, enroll: cleanEnroll, roll: parsedRollNo, sem })]
        );
      } catch (_) { }

      return {
        id: studentId,
        full_name: cleanName,
        official_enrollment_no: cleanEnroll,
        enrollment_no_status: enrollmentNoState,
        registration_no: cleanReg,
        class_roll_no: parsedRollNo,
        year: yr,
        semester: sem,
        ...(cleanEmail !== undefined ? { email: cleanEmail } : {}),
        ...(cleanPhone !== undefined ? { phone: cleanPhone } : {})
      };
    });
  }

  /**
   * Shared lifecycle status transition engine (Transfer / Withdraw / Re-activate).
   */
  static async updateStudentLifecycleStatus(studentId, deptId, {
    enrollmentStatus,
    userStatus,
    clearSessions = false,
    auditAction,
    reason = '',
    defaultReason = null,
    userId = 1,
    messageFn
  }) {
    const sRows = await query(
      `SELECT s.id, s.user_id, s.full_name, e.department_id, e.status as enrollment_status
       FROM students s
       LEFT JOIN enrollments e ON e.student_id = s.id
       WHERE s.id = ? ${deptId ? 'AND e.department_id = ?' : ''} AND s.deleted_at IS NULL`,
      deptId ? [studentId, deptId] : [studentId]
    );
    if (!sRows.length) return null;

    const student = sRows[0];
    const uid = student.user_id;

    await query(
      `UPDATE enrollments SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE student_id = ? ${deptId ? 'AND department_id = ?' : ''}`,
      deptId ? [enrollmentStatus, studentId, deptId] : [enrollmentStatus, studentId]
    );

    if (uid) {
      await query(`UPDATE users SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [userStatus, uid]);
      if (clearSessions) {
        await query(`DELETE FROM user_sessions WHERE user_id = ?`, [uid]).catch(() => { });
      }
    }

    try {
      const details = { name: student.full_name };
      if (defaultReason) details.reason = reason || defaultReason;
      await query(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json, created_at)
         VALUES (?, ?, 'students', ?, ?, CURRENT_TIMESTAMP)`,
        [userId || 1, auditAction, String(studentId), JSON.stringify(details)]
      );
    } catch (_) { }

    return {
      success: true,
      message: messageFn(student.full_name)
    };
  }

  static async transferStudent(studentId, deptId, reason = '', userId = 1) {
    return HodFacultyStudentsModel.updateStudentLifecycleStatus(studentId, deptId, {
      enrollmentStatus: 'TRANSFERRED',
      userStatus: 'SUSPENDED',
      clearSessions: true,
      auditAction: 'STUDENT_TRANSFERRED',
      defaultReason: 'Institutional Transfer',
      reason,
      userId,
      messageFn: (name) => `${name} has been transferred. Academic records and documents remain permanently accessible.`
    });
  }

  static async withdrawStudent(studentId, deptId, reason = '', userId = 1) {
    return HodFacultyStudentsModel.updateStudentLifecycleStatus(studentId, deptId, {
      enrollmentStatus: 'WITHDRAWN',
      userStatus: 'SUSPENDED',
      clearSessions: true,
      auditAction: 'STUDENT_WITHDRAWN',
      defaultReason: 'Formal Withdrawal',
      reason,
      userId,
      messageFn: (name) => `${name} has been marked as withdrawn. Academic records and documents remain permanently accessible.`
    });
  }

  static async reactivateStudent(studentId, deptId, userId = 1) {
    return HodFacultyStudentsModel.updateStudentLifecycleStatus(studentId, deptId, {
      enrollmentStatus: 'ENROLLED',
      userStatus: 'ACTIVE',
      clearSessions: false,
      auditAction: 'STUDENT_REACTIVATED',
      userId,
      messageFn: (name) => `${name} has been re-activated into active enrollment.`
    });
  }

  /**
   * Reset student account password.
   */
  static async resetStudentPassword(userId, passwordHash) {
    await query(`UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [passwordHash, userId]);
    return true;
  }

  /**
   * Shared WHERE filter builder for pending student self-registration queries.
   */
  static _buildPendingFilter({ deptId, year, semester, ayId }) {
    const clauses = [`u.status = 'PENDING'`];
    const params = [];
    if (deptId) { clauses.push('e.department_id = ?'); params.push(Number(deptId)); }
    if (year) { clauses.push('e.year = ?'); params.push(Number(year)); }
    if (semester) { clauses.push('e.semester = ?'); params.push(Number(semester)); }
    if (ayId) { clauses.push('e.academic_year_id = ?'); params.push(Number(ayId)); }
    return { whereSql: clauses.join(' AND '), params };
  }

  static async listPendingRegistrations(filters) {
    const { whereSql, params } = HodFacultyStudentsModel._buildPendingFilter(filters);
    return await query(
      `SELECT s.id, s.id as student_id, s.official_enrollment_no, COALESCE(s.ubter_roll_no, s.official_enrollment_no) as ubter_roll_no,
              s.official_enrollment_no as enrollment_no, s.registration_no,
              s.full_name, s.entry_mode,
              u.email, u.created_at as registered_at,
              e.id as enrollment_id, e.status as enrollment_status,
              e.department_id, e.year, e.semester,
              d.name as department_name, d.code as department_code
       FROM students s
       JOIN users u ON s.user_id = u.id
       JOIN enrollments e ON e.student_id = s.id
       LEFT JOIN departments d ON e.department_id = d.id
       WHERE ${whereSql}
       ORDER BY u.created_at ASC`,
      params
    );
  }

  static async countPendingRegistrations(filters) {
    const { whereSql, params } = HodFacultyStudentsModel._buildPendingFilter(filters);
    const rows = await query(
      `SELECT COUNT(*) as count
       FROM students s
       JOIN users u ON s.user_id = u.id
       JOIN enrollments e ON e.student_id = s.id
       WHERE ${whereSql}`,
      params
    );
    return rows[0]?.count || 0;
  }

  static async lookupPendingStudentId(lookupVal) {
    const rows = await query(
      `SELECT s.id FROM students s JOIN users u ON s.user_id = u.id
       WHERE (s.ubter_roll_no = ? OR s.official_enrollment_no = ? OR s.registration_no = ? OR u.email = ?) AND u.status = 'PENDING' LIMIT 1`,
      [lookupVal, lookupVal, lookupVal, lookupVal]
    );
    return rows[0]?.id || null;
  }

  static async getStudentDepartmentId(studentId) {
    const rows = await query(
      `SELECT department_id FROM enrollments WHERE student_id = ? ORDER BY id DESC LIMIT 1`,
      [studentId]
    );
    return rows[0]?.department_id || null;
  }

  static async isHodOfDepartment(deptId, userId) {
    const rows = await query(`SELECT id FROM departments WHERE id = ? AND hod_user_id = ?`, [deptId, userId]);
    return rows.length > 0;
  }

  static async adjudicateRegistrationTransaction({
    resolvedStudentId,
    lookupVal,
    action,
    officialEnrollmentNo,
    enrollmentNo,
    classRollNo,
    rejectionReason
  }) {
    return await withTransaction(async (conn) => {
      let students = [];
      if (resolvedStudentId) {
        const [rows] = await conn.execute(
          `SELECT s.id as student_id, s.user_id, s.official_enrollment_no, s.ubter_roll_no, s.full_name,
                  e.department_id, e.academic_year_id, e.year, e.semester, e.class_roll_no
           FROM students s
           LEFT JOIN enrollments e ON s.id = e.student_id
           WHERE s.id = ? ORDER BY e.id DESC LIMIT 1`,
          [resolvedStudentId]
        );
        students = rows;
      }

      if (students.length === 0 && lookupVal) {
        const [rows] = await conn.execute(
          `SELECT s.id as student_id, s.user_id, s.official_enrollment_no, s.ubter_roll_no, s.full_name,
                  e.department_id, e.academic_year_id, e.year, e.semester, e.class_roll_no
           FROM students s
           LEFT JOIN enrollments e ON s.id = e.student_id
           LEFT JOIN users u ON s.user_id = u.id
           WHERE (s.ubter_roll_no = ? OR s.official_enrollment_no = ? OR s.registration_no = ? OR u.email = ?)
           ORDER BY e.id DESC LIMIT 1`,
          [lookupVal, lookupVal, lookupVal, lookupVal]
        );
        students = rows;
      }

      if (students.length === 0) {
        throw { status: 404, code: 'NOT_FOUND', message: 'Student enrollment record not found' };
      }

      const student = students[0];
      const actualStudentId = student.student_id;
      const userId = student.user_id;
      const studentName = student.full_name;
      let resolvedEnrollNo = null;
      let finalRollNo = null;

      if (action === 'APPROVE') {
        resolvedEnrollNo = (officialEnrollmentNo || enrollmentNo || student.ubter_roll_no || student.official_enrollment_no || '').trim();
        if (!resolvedEnrollNo || resolvedEnrollNo.toLowerCase() === 'not assigned') {
          resolvedEnrollNo = null;
        } else {
          const [conflict] = await conn.execute(
            `SELECT id FROM students WHERE (official_enrollment_no = ? OR ubter_roll_no = ?) AND id != ? LIMIT 1`,
            [resolvedEnrollNo, resolvedEnrollNo, actualStudentId]
          );
          if (conflict && conflict.length > 0) {
            throw { status: 409, code: 'CONFLICT', message: `UBTER Roll Number "${resolvedEnrollNo}" is already assigned to another student.` };
          }
        }

        const resolvedAyId = student.academic_year_id || (await HodFacultyStudentsModel.getCurrentAcademicYearId()) || 1;
        const studentDeptId = student.department_id || 4;
        const studentYear = student.year || 1;
        const studentSem = student.semester || 1;

        finalRollNo = classRollNo ? Number(classRollNo) : null;
        if (!finalRollNo || isNaN(finalRollNo) || finalRollNo <= 0) {
          const [maxRollRow] = await conn.execute(
            `SELECT COALESCE(MAX(class_roll_no), 0) + 1 AS next_roll
             FROM enrollments
             WHERE department_id = ? AND year = ? AND semester = ? AND (academic_year_id = ? OR academic_year_id IS NULL)`,
            [studentDeptId, studentYear, studentSem, resolvedAyId]
          );
          finalRollNo = maxRollRow[0]?.next_roll || 1;
        }

        if (resolvedEnrollNo) {
          const [userConflict] = await conn.execute(
            `SELECT id FROM users WHERE username = ? AND id != ? LIMIT 1`,
            [resolvedEnrollNo, userId]
          );
          if (userConflict && userConflict.length > 0) {
            await conn.execute(`UPDATE users SET status = 'ACTIVE' WHERE id = ?`, [userId]);
          } else {
            await conn.execute(`UPDATE users SET status = 'ACTIVE', username = ? WHERE id = ?`, [resolvedEnrollNo, userId]);
          }
        } else {
          await conn.execute(`UPDATE users SET status = 'ACTIVE' WHERE id = ?`, [userId]);
        }

        const [enrollRows] = await conn.execute(`SELECT id FROM enrollments WHERE student_id = ? LIMIT 1`, [actualStudentId]);
        if (enrollRows && enrollRows.length > 0) {
          await conn.execute(
            `UPDATE enrollments SET class_roll_no = ?, status = 'ENROLLED', academic_year_id = COALESCE(academic_year_id, ?) WHERE student_id = ?`,
            [finalRollNo, resolvedAyId, actualStudentId]
          );
        } else {
          await conn.execute(
            `INSERT INTO enrollments (student_id, department_id, year, semester, academic_year_id, class_roll_no, status)
             VALUES (?, ?, ?, ?, ?, ?, 'ENROLLED')`,
            [actualStudentId, studentDeptId, studentYear, studentSem, resolvedAyId, finalRollNo]
          );
        }

        const enrollNoStatus = resolvedEnrollNo ? 'ASSIGNED' : 'Not Assigned';
        await conn.execute(
          `UPDATE students SET ubter_roll_no = ?, official_enrollment_no = ?, enrollment_no_status = ?, class_roll_no = ? WHERE id = ?`,
          [resolvedEnrollNo, resolvedEnrollNo, enrollNoStatus, finalRollNo, actualStudentId]
        );

        try {
          await conn.execute(
            `INSERT INTO student_department_enrollments (student_id, department_id, academic_year_id, year, semester, class_roll_no, start_date, status)
             VALUES (?, ?, ?, ?, ?, ?, CURDATE(), 'ACTIVE')
             ON DUPLICATE KEY UPDATE class_roll_no = VALUES(class_roll_no), status = 'ACTIVE'`,
            [actualStudentId, studentDeptId, resolvedAyId, studentYear, studentSem, finalRollNo]
          );
        } catch (_) { }
      } else {
        await conn.execute(
          `UPDATE users SET status = 'REJECTED', rejection_reason = ? WHERE id = ?`,
          [rejectionReason || 'Registration rejected by faculty', userId]
        );
        await conn.execute(`UPDATE enrollments SET status = 'REJECTED' WHERE student_id = ?`, [actualStudentId]);
      }

      return { actualStudentId, userId, studentName, resolvedEnrollNo, finalRollNo };
    });
  }

  static async getStudentForTransfer(studentId) {
    const rows = await query(
      `SELECT s.id, s.full_name, e.department_id as current_dept_id, e.academic_year_id, e.year, e.semester, e.class_roll_no
       FROM students s
       JOIN enrollments e ON e.student_id = s.id AND e.status = 'ENROLLED'
       WHERE s.id = ?`,
      [studentId]
    );
    return rows[0] || null;
  }

  static async isHodOfAnyDepartment(deptIds, userId) {
    const rows = await query(
      `SELECT id FROM departments WHERE id IN (${deptIds.map(() => '?').join(',')}) AND hod_user_id = ?`,
      [...deptIds, userId]
    );
    return rows.length > 0;
  }

  static async transferDepartmentTransaction({ studentId, student, newDepartmentId, reason, actorId }) {
    return await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE student_department_enrollments
         SET end_date = CURDATE(), status = 'TRANSFERRED', updated_at = CURRENT_TIMESTAMP
         WHERE student_id = ? AND status = 'ACTIVE'`,
        [studentId]
      );

      await conn.execute(
        `INSERT INTO student_department_enrollments
         (student_id, department_id, academic_year_id, year, semester, class_roll_no, start_date, status)
         VALUES (?, ?, ?, ?, ?, ?, CURDATE(), 'ACTIVE')`,
        [studentId, newDepartmentId, student.academic_year_id, student.year, student.semester, student.class_roll_no]
      );

      await conn.execute(
        `UPDATE enrollments SET department_id = ?, updated_at = CURRENT_TIMESTAMP WHERE student_id = ? AND status = 'ENROLLED'`,
        [newDepartmentId, studentId]
      );

      try {
        await conn.execute(
          `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json)
           VALUES (?, 'STUDENT_DEPARTMENT_TRANSFERRED', 'students', ?, ?)`,
          [actorId, String(studentId), JSON.stringify({ from_dept: student.current_dept_id, to_dept: newDepartmentId, reason: reason || null })]
        );
      } catch (_) { }

      return {
        student_id: Number(studentId),
        from_department_id: student.current_dept_id,
        to_department_id: Number(newDepartmentId),
        transferred_at: new Date().toISOString()
      };
    });
  }

  static async getDepartmentHistory(studentId) {
    return await query(
      `SELECT sde.*, d.name as department_name, d.code as department_code, ay.label as academic_year_label
       FROM student_department_enrollments sde
       JOIN departments d ON sde.department_id = d.id
       LEFT JOIN academic_years ay ON sde.academic_year_id = ay.id
       WHERE sde.student_id = ?
       ORDER BY sde.start_date DESC, sde.id DESC`,
      [studentId]
    );
  }

  /**
   * Shared student self-registration gate reader (used by both HOD toggle and Faculty cohort endpoints).
   */
  static async getStudentRegistrationStatus(deptId, { year = null, semester = null } = {}) {
    const settings = await query(
      `SELECT setting_key, setting_value FROM system_settings WHERE setting_key = ? OR setting_key LIKE ?`,
      [`cohort_reg_dept_${deptId}`, `cohort_reg_${deptId}_%`]
    );

    const isBranchOpen = settings.some(
      s => s.setting_key === `cohort_reg_dept_${deptId}` && (s.setting_value === '1' || s.setting_value === 'true')
    );

    if (year && semester) {
      const cohortKey = `cohort_reg_${deptId}_${deptId}_${year}_${semester}_1`;
      const isCohortOpen = settings.some(
        s => s.setting_key === cohortKey && (s.setting_value === '1' || s.setting_value === 'true')
      );
      return {
        is_open: isBranchOpen || isCohortOpen,
        branch_wide_open: isBranchOpen,
        cohort_specific_open: isCohortOpen
      };
    }

    const isAnyCohortOpen = settings.some(
      s => s.setting_key.startsWith(`cohort_reg_${deptId}_`) && (s.setting_value === '1' || s.setting_value === 'true')
    );

    return {
      is_open: isBranchOpen || isAnyCohortOpen,
      branch_wide_open: isBranchOpen,
      cohort_specific_open: isAnyCohortOpen
    };
  }

  /**
   * Shared student self-registration gate writer with audit trail.
   */
  static async toggleStudentRegistration(deptId, isOpen, userId, { year = null, semester = null, departmentWide = true } = {}) {
    const settingKey = (!departmentWide && year && semester)
      ? `cohort_reg_${deptId}_${deptId}_${year}_${semester}_1`
      : `cohort_reg_dept_${deptId}`;

    await query(
      `INSERT INTO system_settings (setting_key, setting_value, description, updated_by, updated_at)
       VALUES (?, ?, 'Department Student Self-Registration Open/Closed', ?, CURRENT_TIMESTAMP)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by), updated_at = CURRENT_TIMESTAMP`,
      [settingKey, isOpen ? '1' : '0', userId || null]
    );

    if (departmentWide && !isOpen) {
      await query(
        `UPDATE system_settings SET setting_value = '0', updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE setting_key LIKE ?`,
        [userId || null, `cohort_reg_${deptId}_%`]
      );
    }

    try {
      await query(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json, created_at)
         VALUES (?, 'STUDENT_REGISTRATION_TOGGLED', 'departments', ?, ?, CURRENT_TIMESTAMP)`,
        [userId || 1, String(deptId), JSON.stringify({ is_open: isOpen, department_id: deptId, year, semester, department_wide: Boolean(departmentWide) })]
      );
    } catch (_) { }
  }
}

module.exports = HodFacultyStudentsModel;
