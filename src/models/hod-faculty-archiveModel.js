/**
 * ══════════════════════════════════════════════════════════════
 * HOD-FACULTY ARCHIVE MODEL (hod-faculty-archiveModel.js)
 * Shared Data Access Layer for Graduated / Passout Alumni Archive
 * Accessed by both Faculty & HOD via /faculty/hod-archive/index.html.
 * ══════════════════════════════════════════════════════════════
 */

const { query } = require('../config/db');

class HodFacultyArchiveModel {
  /**
   * List distinct graduation years for graduated / alumni students in department.
   * @param {number} deptId Department ID
   * @returns {Promise<Array<number>>} Graduation batch years
   */
  static async getArchiveBatches(deptId) {
    const rows = await query(
      `SELECT DISTINCT COALESCE(s.graduation_year, YEAR(e.updated_at)) as grad_year
       FROM students s
       JOIN users u ON s.user_id = u.id
       JOIN enrollments e ON s.id = e.student_id
       WHERE e.department_id = ? AND s.deleted_at IS NULL
         AND (e.status IN ('COMPLETED', 'GRADUATED') OR u.status = 'ALUMNI' OR s.graduation_year IS NOT NULL)
       ORDER BY grad_year DESC`,
      [deptId]
    );
    return rows.map(r => r.grad_year).filter(Boolean);
  }

  /**
   * Retrieve archived alumni / passout students with lifetime attendance stats and KPI metrics.
   * @param {number} deptId Department ID
   * @param {Object} filters Query filter options
   * @returns {Promise<{students: Array, kpis: Object}>}
   */
  static async getArchive(deptId, { batch_year, search } = {}) {
    let filter = `e.department_id = ? AND s.deleted_at IS NULL AND (e.status IN ('COMPLETED', 'GRADUATED') OR u.status = 'ALUMNI' OR s.graduation_year IS NOT NULL)`;
    const params = [deptId];

    if (batch_year) {
      filter += ` AND (s.graduation_year = ? OR YEAR(e.updated_at) = ?)`;
      params.push(parseInt(batch_year, 10), parseInt(batch_year, 10));
    }

    if (search) {
      filter += ` AND (s.full_name LIKE ? OR s.official_enrollment_no LIKE ? OR s.registration_no LIKE ?)`;
      const term = `%${search.trim()}%`;
      params.push(term, term, term);
    }

    const students = await query(
      `SELECT s.id as id, s.id as student_id, s.user_id,
              s.official_enrollment_no, COALESCE(s.ubter_roll_no, s.official_enrollment_no) as ubter_roll_no,
              s.registration_no, s.full_name, s.phone,
              s.admission_year, COALESCE(s.graduation_year, YEAR(e.updated_at)) as graduation_year,
              s.entry_mode, s.is_lateral_entry,
              e.id as enrollment_id, e.year as final_year, e.semester as final_semester, e.class_roll_no as final_class_roll_no,
              e.status as enrollment_status, u.email, u.status as user_status,
              d.id as department_id, d.name as department_name, d.code as department_code,
              (CASE WHEN s.fingerprint_template IS NOT NULL THEN 1 ELSE 0 END) as has_fingerprint,
              COALESCE(att.total_sessions, 0) as total_sessions,
              COALESCE(att.attended_sessions, 0) as attended_sessions,
              COALESCE(att.attendance_percentage, 0) as attendance_percentage
       FROM students s
       JOIN users u ON s.user_id = u.id
       JOIN enrollments e ON s.id = e.student_id
       JOIN departments d ON e.department_id = d.id
       LEFT JOIN (
         SELECT ra.student_id,
                COUNT(ra.id) as total_sessions,
                SUM(CASE WHEN ra.attendance_status IN ('PRESENT', 'LATE') THEN 1 ELSE 0 END) as attended_sessions,
                ROUND(SUM(CASE WHEN ra.attendance_status IN ('PRESENT', 'LATE') THEN 1.0 ELSE 0.0 END) * 100.0 / GREATEST(COUNT(ra.id), 1), 1) as attendance_percentage
         FROM register_attendance ra
         GROUP BY ra.student_id
       ) att ON att.student_id = s.id
       WHERE ${filter}
       ORDER BY graduation_year DESC, s.full_name ASC`,
      params
    );

    const totalGraduated = students.length;
    const batches = [...new Set(students.map(s => s.graduation_year).filter(Boolean))];
    const avgAttendance = totalGraduated > 0
      ? Math.round((students.reduce((sum, s) => sum + Number(s.attendance_percentage || 0), 0) / totalGraduated) * 10) / 10
      : 0;

    return {
      students,
      kpis: {
        total_graduated: totalGraduated,
        batches_count: batches.length,
        batches,
        avg_attendance: avgAttendance
      }
    };
  }
}

module.exports = HodFacultyArchiveModel;
