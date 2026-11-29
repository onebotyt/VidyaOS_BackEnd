/**
 * Device Model — MySQL 8.x data access layer for ESP32 biometric terminals,
 * portable student fingerprint templates, remote command queue, and IoT events.
 */

const crypto = require('crypto');
const { query } = require('../config/db');
const { generateDeviceSecretKey } = require('../utils/esp32Crypto');

class DeviceModel {
  /**
   * Lists all registered hardware devices with online status, 2S battery telemetry,
   * W25Q32 offline flash queue depth, and department biometric template counts.
   */
  async listDevices(departmentId = null) {
    const params = [];
    let whereSql = '';
    if (departmentId) {
      whereSql = 'WHERE d.department_id = ?';
      params.push(departmentId);
    }

    const devices = await query(
      `SELECT d.*,
              d.department_id as branch_id,
              dept.name as department_name, dept.code as department_code, dept.code as branch_code,
              (SELECT COUNT(DISTINCT sbt.student_id)
               FROM student_biometric_templates sbt
               JOIN enrollments e ON e.student_id = sbt.student_id AND e.status = 'ENROLLED'
               WHERE e.department_id = d.department_id AND sbt.is_active = 1) as enrolled_count
       FROM devices d
       LEFT JOIN departments dept ON d.department_id = dept.id
       ${whereSql}
       ORDER BY d.id ASC`,
      params
    );

    const now = Date.now();
    return devices.map((d) => {
      let isOnline = false;
      let minutesSinceHeartbeat = null;
      if (d.last_heartbeat_at) {
        const hbTime = new Date(d.last_heartbeat_at).getTime();
        minutesSinceHeartbeat = Math.max(0, Math.round((now - hbTime) / 60000));
        isOnline = Boolean(d.is_active && minutesSinceHeartbeat <= 5);
      }
      return {
        ...d,
        name: d.name || d.device_name || 'ESP32 Biometric Terminal',
        device_uid: d.device_uid || d.device_uuid || '',
        is_online: isOnline,
        minutes_since_heartbeat: minutesSinceHeartbeat,
        encryption_mode: 'AES-256-GCM',
        total_slots: 300
      };
    });
  }

  async getById(id) {
    const rows = await query('SELECT * FROM devices WHERE id = ?', [id]);
    return rows[0] || null;
  }

  async getByUid(deviceUid) {
    try {
      const rows = await query('SELECT * FROM devices WHERE device_uid = ? OR device_uuid = ? LIMIT 1', [deviceUid, deviceUid]);
      return rows[0] || null;
    } catch (_) {
      const rows = await query('SELECT * FROM devices WHERE device_uid = ? LIMIT 1', [deviceUid]);
      return rows[0] || null;
    }
  }

  async createDevice({
    deviceUid,
    name,
    departmentId,
    year = 1,
    semester = 1,
    assignedYearsStr = '1,2,3',
    assignedSemestersStr = '1,2,3,4,5,6',
    academicYearId = 1,
    secretKey
  }) {
    const rawSecret = secretKey && String(secretKey).trim().length >= 8
      ? String(secretKey).trim()
      : generateDeviceSecretKey();
    const apiKeyHash = crypto.createHash('sha256').update(rawSecret).digest('hex');

    let hasApiKeyHash = false;
    let hasDeviceUidCol = false;
    try {
      const colCheck = await query(`SHOW COLUMNS FROM devices LIKE 'api_key_hash'`);
      hasApiKeyHash = Array.isArray(colCheck) && colCheck.length > 0;
      const uidCheck = await query(`SHOW COLUMNS FROM devices LIKE 'device_uid'`);
      hasDeviceUidCol = Array.isArray(uidCheck) && uidCheck.length > 0;
    } catch (_) {}

    const cols = ['device_uuid', 'device_name', 'department_id', 'year', 'semester', 'assigned_years', 'assigned_semesters', 'secret_key', 'secret_hash', 'firmware_version', 'is_active'];
    const vals = [deviceUid, name, departmentId, year || 1, semester || 1, assignedYearsStr, assignedSemestersStr, rawSecret, rawSecret];
    if (hasDeviceUidCol) {
      cols.push('device_uid', 'name');
      vals.push(deviceUid, name);
    }
    if (hasApiKeyHash) {
      cols.push('api_key_hash');
      vals.push(apiKeyHash);
    }
    const placeholders = vals.map(() => '?').join(', ') + ", 'v3.0-AES256-GCM', 1";
    const res = await query(
      `INSERT INTO devices (${cols.join(', ')}) VALUES (${placeholders})`,
      vals
    );
    const insertId = res.insertId || res[0]?.insertId || res.lastID;
    return { id: insertId, secret_key: rawSecret };
  }

  async getSlot(deviceId, slotId) {
    const rows = await query(
      'SELECT student_id FROM fingerprint_slots WHERE device_id = ? AND slot_id = ?',
      [deviceId, slotId]
    );
    return rows[0] || null;
  }

  async deleteSlot(deviceId, slotId) {
    const res = await query(
      'DELETE FROM fingerprint_slots WHERE device_id = ? AND slot_id = ?',
      [deviceId, slotId]
    );
    return (res.affectedRows ?? res.changes) > 0;
  }

  async updateStatus(id, isActive) {
    const res = await query(
      'UPDATE devices SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [isActive ? 1 : 0, id]
    );
    return (res.affectedRows ?? res.changes) > 0;
  }

  async deleteDevice(deviceId) {
    try { await query('DELETE FROM device_wifi_networks WHERE device_id = ?', [deviceId]); } catch (_) {}
    try { await query('DELETE FROM fingerprint_slots WHERE device_id = ?', [deviceId]); } catch (_) {}
    try { await query('DELETE FROM esp32_command_queue WHERE device_id = ?', [deviceId]); } catch (_) {}
    const res = await query('DELETE FROM devices WHERE id = ?', [deviceId]);
    return (res.affectedRows ?? res.changes ?? 0) > 0;
  }

  async getRawIotEvents({ deptId, deviceId, studentId, date, fromDate, toDate, limit = 100 }) {
    const where = ['1=1'];
    const params = [];

    if (deptId) {
      where.push('ie.department_id = ?');
      params.push(deptId);
    }
    if (deviceId) {
      where.push('ie.device_id = ?');
      params.push(deviceId);
    }
    if (studentId) {
      where.push('ie.student_id = ?');
      params.push(studentId);
    }
    if (date) {
      where.push('ie.scan_date = ?');
      params.push(date);
    } else {
      if (fromDate) {
        where.push('ie.scan_date >= ?');
        params.push(fromDate);
      }
      if (toDate) {
        where.push('ie.scan_date <= ?');
        params.push(toDate);
      }
    }

    const lim = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
    const rows = await query(
      `SELECT ie.id, ie.student_id, ie.device_id, ie.department_id,
              ie.scan_time, ie.scan_date, ie.verification_status, ie.event_type,
              ie.payload_json,
              s.full_name as student_name, s.official_enrollment_no, s.registration_no,
              COALESCE(s.class_roll_no, e.class_roll_no) as class_roll_no,
              e.year, e.semester,
              COALESCE(d.device_uid, d.device_uuid) as device_uid,
              COALESCE(d.name, d.device_name) as device_name,
              dept.code as department_code, dept.name as department_name
       FROM iot_attendance_events ie
       JOIN students s ON ie.student_id = s.id
       JOIN devices d ON ie.device_id = d.id
       LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'ENROLLED'
       LEFT JOIN departments dept ON ie.department_id = dept.id
       WHERE ${where.join(' AND ')}
       ORDER BY ie.scan_time DESC
       LIMIT ${lim}`,
      params
    );
    return (rows || []).map(r => {
      let p = {};
      try {
        p = typeof r.payload_json === 'string' ? JSON.parse(r.payload_json) : (r.payload_json || {});
      } catch (_) {}
      const slot = Number(p.slot_id || p.finger_id || 0);
      return {
        ...r,
        full_name: r.student_name || 'Student',
        scanned_at: r.scan_time,
        slot_id: slot,
        finger_id: slot
      };
    });
  }
}

module.exports = new DeviceModel();
