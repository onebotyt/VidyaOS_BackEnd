/**
 * Student Self-Service Model
 * Encapsulates MySQL 8.x queries for a student's own portal (/me/*).
 * Shared Faculty+HOD student queries live in models/hod-faculty-studentsModel.js.
 */

const { query } = require('../config/db');

class StudentModel {
  /**
   * Fetches full profile details for an enrolled student.
   * @calledBy StudentController.getProfile() (controllers/studentController.js)
   * @route GET /api/v1/students/me (routes/students.js)
   * @param {number} studentId - Student primary key
   * @returns {Promise<Object|null>} Student record or null
   */
  static async getProfile(studentId) {
    const rows = await query(
      `SELECT s.id, s.official_enrollment_no, s.official_enrollment_no as enrollment_no, s.registration_no,
              s.full_name, s.entry_mode, s.admission_year, s.graduation_year, s.is_lateral_entry,
              COALESCE(s.class_roll_no, e.class_roll_no) as class_roll_no, e.year, e.semester, e.status as enrollment_status,
              e.department_id as department_id,
              d.name as department_name, d.code as department_code,
              d.name as branch_name, d.code as branch_code,
              ay.label as academic_year_label,
              u.username, u.email, u.status as account_status, u.created_at as account_created_at,
              u.google_sub, CASE WHEN u.google_sub IS NOT NULL THEN 1 ELSE 0 END as google_linked,
              s.phone as student_phone, s.parent_phone, s.parent_name,
              s.address, s.aadhar_number, s.father_name, s.mother_name, s.dob, s.gender, s.category,
              COALESCE(s.profile_completed, 0) as profile_completed
       FROM students s
       JOIN users u ON s.user_id = u.id
       JOIN enrollments e ON e.student_id = s.id AND e.status = 'ENROLLED'
       JOIN departments d ON e.department_id = d.id
       JOIN academic_years ay ON e.academic_year_id = ay.id
       WHERE s.id = ?`,
      [studentId]
    );
    return rows[0] || null;
  }

  /**
   * Fetches active hardware biometric slot assignment for a student.
   * @calledBy StudentController.getProfile() (controllers/studentController.js)
   * @route GET /api/v1/students/me (routes/students.js)
   * @param {number} studentId - Student primary key
   * @returns {Promise<Object|null>} Biometric slot info or null
   */
  static async getBiometricSlot(studentId) {
    const rows = await query(
      `SELECT fs.slot_number as slot_id, fs.enrolled_at, d.device_uuid as device_uid, d.device_name
       FROM fingerprint_slots fs
       JOIN devices d ON fs.device_id = d.id
       WHERE fs.student_id = ? AND fs.is_active = 1`,
      [studentId]
    );
    return rows[0] || null;
  }

  static async updateUserEmail(userId, email) {
    await query(
      `UPDATE users SET email = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [email.toLowerCase(), userId]
    );
  }

  static async getUserPasswordHash(userId) {
    const rows = await query(`SELECT password_hash FROM users WHERE id = ?`, [userId]);
    return rows[0]?.password_hash || null;
  }

  static async updateUserPassword(userId, passwordHash) {
    await query(
      `UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [passwordHash, userId]
    );
  }

  static async updateStudentDetails(studentId, details = {}) {
    const allowed = [
      'address',
      'aadhar_number',
      'father_name',
      'mother_name',
      'dob',
      'gender',
      'category',
      'phone',
      'profile_completed'
    ];
    const setClauses = [];
    const params = [];

    for (const [k, v] of Object.entries(details)) {
      if (allowed.includes(k) && v !== undefined) {
        setClauses.push(`${k} = ?`);
        params.push(v === '' ? null : v);
      }
    }

    if (!setClauses.length) return;
    setClauses.push('updated_at = CURRENT_TIMESTAMP');
    params.push(studentId);

    await query(`UPDATE students SET ${setClauses.join(', ')} WHERE id = ?`, params);
  }

  static async getStudentIdByUserId(userId) {
    const rows = await query(`SELECT id FROM students WHERE user_id = ?`, [userId]);
    return rows[0]?.id || null;
  }
}

module.exports = StudentModel;
