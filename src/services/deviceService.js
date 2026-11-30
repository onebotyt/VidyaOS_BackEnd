/**
 * Hardware Device & Encrypted ESP32 Biometric Service (MySQL 8.x)
 *
 * Implements the 5 Core VidyaOS ESP32 Hardware Requirements:
 * 1. End-to-End AES-256-GCM Encrypted Communication between Server & ESP32.
 * 2. 100% Slot-Agnostic Server Architecture: Server never needs to know which
 *    AS608 fingerprint slot a student occupies on the ESP32; the ESP32 manages
 *    its own slot-to-student table locally in W25Q32 SPI Flash and communicates
 *    using student_id.
 * 3. Portable Cloud Biometric Templates: When an ESP32 registers a student's
 *    fingerprint, it uploads the 512-byte AS608 template to MySQL
 *    (student_biometric_templates). Replacing a device requires zero student
 *    re-registration — the new ESP32 simply downloads the department's templates!
 * 4. Student Name, Roll Number & "ATTENDANCE MARKED" Display Confirmation:
 *    Returns full student identity (full_name, class_roll_no, official_enrollment_no)
 *    for immediate rendering on the 0.96" OLED screen and W25Q32 local cache.
 * 5. Remote HOD Command Queue: Supports remote fingerprint enrollment, template
 *    restoration sync, and live 2S 3.7V battery + W25Q32 offline queue telemetry.
 */

const { query } = require('../config/db');
const logger = require('../utils/logger');
const {
  encryptEsp32Payload,
  decryptEsp32Payload,
  computeTemplateSha256
} = require('../utils/esp32Crypto');

class DeviceService {
  /**
   * Resolves and authenticates an ESP32 device by UID, returning the device row and its AES-256 secret key.
   */
  async resolveAuthenticatedDevice(deviceUid, reqHeaders = {}, rawBody = {}) {
    if (!deviceUid) {
      throw { status: 400, code: 'VALIDATION_ERROR', message: 'device_uid is required' };
    }

    let rows;
    try {
      rows = await query(
        `SELECT * FROM devices WHERE device_uid = ? OR device_uuid = ? LIMIT 1`,
        [deviceUid, deviceUid]
      );
    } catch (_) {
      rows = await query(
        `SELECT * FROM devices WHERE device_uid = ? LIMIT 1`,
        [deviceUid]
      );
    }

    if (!rows || rows.length === 0) {
      throw { status: 404, code: 'NOT_FOUND', message: `ESP32 terminal '${deviceUid}' is not registered` };
    }

    const device = rows[0];
    device.device_uid = device.device_uid || device.device_uuid;
    device.name = device.name || device.device_name;
    if (!device.is_active) {
      throw { status: 403, code: 'FORBIDDEN', message: `ESP32 terminal '${deviceUid}' is currently deactivated` };
    }

    const effectiveSecret = device.secret_key || device.secret_hash || 'default_secret';

    // Decrypt body if wrapped in AES-256-GCM envelope
    let decryptedPayload = rawBody;
    if (rawBody && rawBody.encrypted) {
      try {
        decryptedPayload = decryptEsp32Payload(rawBody, effectiveSecret);
      } catch (err) {
        throw {
          status: 401,
          code: 'ENCRYPTION_AUTH_FAILED',
          message: `AES-256-GCM authentication failed for device '${deviceUid}': ${err.message}`
        };
      }
    } else {
      // If unencrypted (e.g. simulator or legacy webhook), require valid X-Device-Secret header
      const headerSecret = reqHeaders && (reqHeaders['x-device-secret'] || reqHeaders['X-Device-Secret']);
      if (!headerSecret || (headerSecret !== device.secret_key && headerSecret !== device.secret_hash)) {
        throw { status: 401, code: 'UNAUTHORIZED_DEVICE', message: 'Valid X-Device-Secret header or AES-256-GCM encryption is required' };
      }
    }

    return { device, effectiveSecret, decryptedPayload };
  }

  /**
   * 1. Encrypted ESP32 Heartbeat + Battery/W25Q32 Telemetry + Pending Command Dispatch
   */
  async processEncryptedHeartbeat(deviceUid, reqHeaders, rawBody, clientIp = null) {
    const { device, effectiveSecret, decryptedPayload } = await this.resolveAuthenticatedDevice(
      deviceUid,
      reqHeaders,
      rawBody
    );

    const {
      battery_voltage = null,
      battery_pct = null,
      is_charging = 0,
      offline_queue_count = 0,
      w25q32_used_kb = 0,
      as608_enrolled_count = 0,
      wifi_rssi = null,
      firmware_version = 'v3.0-AES256-GCM'
    } = decryptedPayload;

    await query(
      `UPDATE devices
       SET last_heartbeat = CURRENT_TIMESTAMP,
           battery_voltage = COALESCE(?, battery_voltage),
           battery_pct = COALESCE(?, battery_pct),
           is_charging = COALESCE(?, is_charging),
           offline_queue_count = COALESCE(?, offline_queue_count),
           w25q32_used_kb = COALESCE(?, w25q32_used_kb),
           as608_enrolled_count = COALESCE(?, as608_enrolled_count),
           wifi_rssi = COALESCE(?, wifi_rssi),
           ip_address = COALESCE(?, ip_address),
           firmware_version = COALESCE(?, firmware_version)
       WHERE id = ?`,
      [
        battery_voltage,
        battery_pct,
        is_charging ? 1 : 0,
        offline_queue_count || 0,
        w25q32_used_kb || 0,
        as608_enrolled_count || 0,
        wifi_rssi,
        clientIp,
        firmware_version,
        device.id
      ]
    );

    // Auto-expire stale commands (> 2 minutes old) so old queued actions never fire unexpectedly
    try {
      await query(
        `UPDATE esp32_command_queue
         SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP
         WHERE device_id = ? AND status = 'PENDING' AND created_at < DATE_SUB(NOW(), INTERVAL 2 MINUTE)`,
        [device.id]
      );
    } catch (_) { }

    // Fetch oldest fresh PENDING command for this ESP32 device
    const pendingCmds = await query(
      `SELECT id, command_type, student_id, payload_json, created_at
       FROM esp32_command_queue
       WHERE device_id = ? AND status = 'PENDING'
       ORDER BY id ASC
       LIMIT 1`,
      [device.id]
    );

    let activeCommand = null;
    if (pendingCmds && pendingCmds.length > 0) {
      const cmd = pendingCmds[0];
      const autoCompleteTypes = new Set([
        'PING', 'PING_ALERT', 'CHECK_CONNECTION', 'BUZZER_CHIME',
        'ADD_WIFI', 'SWITCH_WIFI', 'FALLBACK_WIFI', 'RESET_WIFI',
        'SYNC_TEMPLATES', 'SET_DEFAULT_WIFI'
      ]);
      const nextStatus = autoCompleteTypes.has(String(cmd.command_type || '').toUpperCase())
        ? 'COMPLETED'
        : 'DELIVERED';
      await query(
        `UPDATE esp32_command_queue
         SET status = ?,
             completed_at = IF(? = 'COMPLETED', CURRENT_TIMESTAMP, completed_at),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [nextStatus, nextStatus, cmd.id]
      );
      let parsedPayload = {};
      try {
        parsedPayload = cmd.payload_json ? JSON.parse(cmd.payload_json) : {};
      } catch (_) { }

      activeCommand = {
        command_id: cmd.id,
        command_type: cmd.command_type,
        student_id: cmd.student_id,
        ...parsedPayload
      };
    }

    // Count total templates in department so ESP32 knows if its local W25Q32 roster is out of sync
    const [tplCountRow] = await query(
      `SELECT COUNT(DISTINCT sbt.student_id) as total_templates
       FROM student_biometric_templates sbt
       JOIN enrollments e ON e.student_id = sbt.student_id AND e.status = 'ENROLLED'
       WHERE e.department_id = ? AND sbt.is_active = 1`,
      [device.department_id]
    );

    // Save any remote logs delivered along with heartbeat
    if (Array.isArray(decryptedPayload.logs) && decryptedPayload.logs.length > 0) {
      for (const logItem of decryptedPayload.logs) {
        const level = String(logItem.level || 'INFO').toUpperCase().slice(0, 16);
        const tag = String(logItem.tag || 'SYSTEM').toUpperCase().slice(0, 32);
        const msg = String(logItem.message || logItem.msg || '').slice(0, 2048);
        if (msg) {
          try {
            await query(
              `INSERT INTO device_logs (device_id, device_uid, log_level, tag, message, created_at)
               VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
              [device.id, device.device_uid, level, tag, msg]
            );
          } catch (_) { }
        }
      }
    }

    // Auto-sync ESP32's stored Primary & Fallback Wi-Fi credentials into device_wifi_networks
    try {
      const primarySsid = String(decryptedPayload.primary_wifi_ssid || decryptedPayload.connected_ssid || '').trim();
      const fallbackSsid = String(decryptedPayload.fallback_wifi_ssid || '').trim();
      const connectedSsid = String(decryptedPayload.connected_ssid || '').trim();
      const fbTimeout = Math.max(5, Math.min(120, parseInt(decryptedPayload.fallback_timeout_sec, 10) || 10));

      if (primarySsid && primarySsid !== 'YOUR_CAMPUS_OR_LAB_WIFI') {
        const rssiVal = connectedSsid === primarySsid ? wifi_rssi : null;
        await query(
          `INSERT INTO device_wifi_networks (device_id, ssid, password, is_default, is_fallback, fallback_timeout_sec, is_active, priority, last_rssi, last_connected_at)
           VALUES (?, ?, '', 1, 0, ?, 1, 100, ?, IF(? = 1, CURRENT_TIMESTAMP, NULL))
           ON DUPLICATE KEY UPDATE
             last_rssi = COALESCE(VALUES(last_rssi), last_rssi),
             last_connected_at = IF(? = 1, CURRENT_TIMESTAMP, last_connected_at),
             is_active = 1`,
          [device.id, primarySsid, fbTimeout, rssiVal, connectedSsid === primarySsid ? 1 : 0, connectedSsid === primarySsid ? 1 : 0]
        );
      }

      if (fallbackSsid && fallbackSsid !== primarySsid && fallbackSsid !== 'YOUR_CAMPUS_OR_LAB_WIFI') {
        const rssiVal = connectedSsid === fallbackSsid ? wifi_rssi : null;
        await query(
          `INSERT INTO device_wifi_networks (device_id, ssid, password, is_default, is_fallback, fallback_timeout_sec, is_active, priority, last_rssi, last_connected_at)
           VALUES (?, ?, '', 0, 1, ?, 1, 50, ?, IF(? = 1, CURRENT_TIMESTAMP, NULL))
           ON DUPLICATE KEY UPDATE
             is_fallback = 1,
             fallback_timeout_sec = VALUES(fallback_timeout_sec),
             last_rssi = COALESCE(VALUES(last_rssi), last_rssi),
             last_connected_at = IF(? = 1, CURRENT_TIMESTAMP, last_connected_at),
             is_active = 1`,
          [device.id, fallbackSsid, fbTimeout, rssiVal, connectedSsid === fallbackSsid ? 1 : 0, connectedSsid === fallbackSsid ? 1 : 0]
        );
      }
    } catch (_) { }

    const responseObj = {
      status: 'OK',
      device_uid: device.device_uid,
      department_id: device.department_id,
      server_time: new Date().toISOString(),
      cloud_template_count: tplCountRow?.total_templates || 0,
      command: activeCommand
    };

    return {
      plain: responseObj,
      encrypted: encryptEsp32Payload(responseObj, effectiveSecret)
    };
  }

  /**
   * 2. Portable Fingerprint Template Upload from ESP32 -> MySQL (With Slot Mapping & Cloud Vault)
   * Stores the 512-byte AS608 template and slot_id in both fingerprint_slots and
   * student_biometric_templates.
   */
  async processTemplateUpload(deviceUid, reqHeaders, rawBody) {
    const { device, effectiveSecret, decryptedPayload } = await this.resolveAuthenticatedDevice(
      deviceUid,
      reqHeaders,
      rawBody
    );

    const {
      command_id = null,
      student_id,
      slot_id = null,
      finger_index = 1,
      template_base64,
      quality_score = 96
    } = decryptedPayload;

    if (!student_id || !template_base64) {
      throw { status: 400, code: 'VALIDATION_ERROR', message: 'student_id and template_base64 are required' };
    }

    // Verify student exists and fetch their Name + Roll No for OLED display
    const studentRows = await query(
      `SELECT s.id, s.full_name, s.official_enrollment_no,
              COALESCE(s.ubter_roll_no, s.official_enrollment_no) as ubter_roll_no,
              s.registration_no,
              COALESCE(e.class_roll_no, s.class_roll_no) as class_roll_no,
              COALESCE(e.department_id, ?) as department_id,
              e.year, e.semester
       FROM students s
       LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'ENROLLED'
       WHERE s.id = ?
       LIMIT 1`,
      [device.department_id, student_id]
    );

    if (!studentRows || studentRows.length === 0) {
      throw { status: 404, code: 'NOT_FOUND', message: `Student ID ${student_id} not found` };
    }

    const student = studentRows[0];
    const templateSha256 = computeTemplateSha256(template_base64);
    const resolvedSlotId = slot_id ? Number(slot_id) : null;

    // Record slot mapping in fingerprint_slots for this device
    if (resolvedSlotId) {
      await query(
        `INSERT INTO fingerprint_slots (device_id, slot_number, student_id, is_active, enrolled_at)
         VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP)
         ON DUPLICATE KEY UPDATE
           student_id = VALUES(student_id),
           is_active = 1,
           enrolled_at = CURRENT_TIMESTAMP`,
        [device.id, resolvedSlotId, student.id]
      );
    }

    // Upsert portable template under student_id with slot_id
    await query(
      `INSERT INTO student_biometric_templates
        (student_id, department_id, finger_index, slot_id, template_base64, template_sha256, quality_score, captured_by_device_uid, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE
         department_id = VALUES(department_id),
         slot_id = VALUES(slot_id),
         template_base64 = VALUES(template_base64),
         template_sha256 = VALUES(template_sha256),
         quality_score = VALUES(quality_score),
         captured_by_device_uid = VALUES(captured_by_device_uid),
         is_active = 1,
         updated_at = CURRENT_TIMESTAMP`,
      [
        student.id,
        student.department_id || device.department_id,
        Number(finger_index) || 1,
        resolvedSlotId,
        template_base64,
        templateSha256,
        Number(quality_score) || 95,
        device.device_uid
      ]
    );

    // Mark remote enrollment command COMPLETED if triggered via command queue
    if (command_id) {
      await query(
        `UPDATE esp32_command_queue
         SET status = 'COMPLETED',
             result_message = ?,
             completed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [`Enrolled ${student.full_name} (Roll #${student.class_roll_no || '—'})`, command_id]
      );
    } else {
      await query(
        `UPDATE esp32_command_queue
         SET status = 'COMPLETED',
             result_message = ?,
             completed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE device_id = ? AND student_id = ? AND command_type = 'ENROLL_STUDENT' AND status IN ('PENDING', 'DELIVERED')`,
        [`Enrolled ${student.full_name} (Roll #${student.class_roll_no || '—'})`, device.id, student.id]
      );
    }

    const responseObj = {
      status: 'TEMPLATE_STORED',
      student_id: student.id,
      slot_id: resolvedSlotId,
      full_name: student.full_name,
      class_roll_no: student.class_roll_no || 0,
      official_enrollment_no: student.official_enrollment_no || '',
      template_sha256: templateSha256,
      oled_title: 'ENROLLED SUCCESS',
      oled_line1: student.full_name,
      oled_line2: `Roll No: #${student.class_roll_no || '—'}`,
      oled_line3: student.official_enrollment_no || 'Saved to Cloud'
    };

    return {
      plain: responseObj,
      encrypted: encryptEsp32Payload(responseObj, effectiveSecret)
    };
  }

  /**
   * 3. Department Biometric Template Bundle Sync (Server -> ESP32)
   * Allows any new or replacement ESP32 connected to the department to download all
   * student templates + student names & roll numbers into its local AS608 & W25Q32 flash.
   */
  async getEncryptedDepartmentTemplates(deviceUid, reqHeaders, rawBody = {}) {
    const { device, effectiveSecret } = await this.resolveAuthenticatedDevice(
      deviceUid,
      reqHeaders,
      rawBody
    );

    const templates = await query(
      `SELECT sbt.student_id, sbt.finger_index, sbt.template_base64, sbt.template_sha256, sbt.quality_score,
              s.full_name, s.official_enrollment_no,
              COALESCE(s.ubter_roll_no, s.official_enrollment_no) as ubter_roll_no,
              s.registration_no,
              COALESCE(e.class_roll_no, s.class_roll_no, 0) as class_roll_no,
              e.year, e.semester
       FROM student_biometric_templates sbt
       JOIN students s ON sbt.student_id = s.id
       JOIN enrollments e ON e.student_id = s.id AND e.status = 'ENROLLED'
       WHERE e.department_id = ? AND sbt.is_active = 1
       ORDER BY COALESCE(e.class_roll_no, s.class_roll_no, 9999) ASC, s.full_name ASC`,
      [device.department_id]
    );

    // Mark any pending SYNC_TEMPLATES command as COMPLETED
    await query(
      `UPDATE esp32_command_queue
       SET status = 'COMPLETED',
           result_message = ?,
           completed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE device_id = ? AND command_type = 'SYNC_TEMPLATES' AND status IN ('PENDING', 'DELIVERED')`,
      [`Synced ${templates.length} student template(s) to ESP32`, device.id]
    );

    const responseObj = {
      status: 'SYNC_READY',
      device_uid: device.device_uid,
      department_id: device.department_id,
      count: templates.length,
      templates: templates.map((t) => ({
        student_id: t.student_id,
        full_name: t.full_name,
        class_roll_no: t.class_roll_no,
        official_enrollment_no: t.official_enrollment_no,
        year: t.year,
        semester: t.semester,
        finger_index: t.finger_index,
        template_base64: t.template_base64,
        template_sha256: t.template_sha256
      }))
    };

    return {
      plain: responseObj,
      encrypted: encryptEsp32Payload(responseObj, effectiveSecret)
    };
  }

  /**
   * 4. Process Slot-Agnostic Online & W25Q32 Offline Attendance Scans
   * Accepts scans identified directly by `student_id` (or legacy `slot_id`),
   * records presence in esp32_presence & iot_attendance_events, auto-marks
   * active class attendance registers, and returns Student Name + Roll Number
   * + "Attendance Marked" for the 0.96" OLED screen!
   */
  async processScanWebhook(deviceUid, scansInput, secretKeyOrHeaders = {}, rawBody = null) {
    let device = null;
    let effectiveSecret = 'default_secret';
    let scans = scansInput;

    const resolved = await this.resolveAuthenticatedDevice(deviceUid, secretKeyOrHeaders, rawBody);
    device = resolved.device;
    effectiveSecret = resolved.effectiveSecret;
    scans = (resolved.decryptedPayload && resolved.decryptedPayload.scans) || [];

    await query(`UPDATE devices SET last_heartbeat = CURRENT_TIMESTAMP WHERE id = ?`, [device.id]);

    let inserted = 0;
    let duplicates = 0;
    let unmapped = 0;
    const confirmations = [];

    for (const scan of (scans || [])) {
      const { event_id, scanned_at, is_offline_sync = false, confidence = 100 } = scan;
      let studentId = scan.student_id ? Number(scan.student_id) : null;
      const slotId = scan.slot_id ? Number(scan.slot_id) : null;

      // Legacy fallback: only if an older payload sent slot_id without student_id
      if (!studentId && slotId) {
        const slots = await query(
          `SELECT student_id FROM fingerprint_slots WHERE device_id = ? AND (slot_number = ? OR slot_id = ?) AND is_active = 1 LIMIT 1`,
          [device.id, slotId, slotId]
        );
        if (slots && slots.length > 0) {
          studentId = slots[0].student_id;
        }
      }

      if (!event_id || !studentId) {
        unmapped++;
        continue;
      }

      // Cross-verify slot_id against fingerprint_slots for this device
      if (slotId) {
        const existingSlots = await query(
          `SELECT student_id FROM fingerprint_slots
           WHERE device_id = ? AND (slot_number = ? OR slot_id = ?) AND is_active = 1
           LIMIT 1`,
          [device.id, slotId, slotId]
        );
        if (existingSlots && existingSlots.length > 0) {
          if (existingSlots[0].student_id !== studentId) {
            throw {
              status: 403,
              code: 'SLOT_SECURITY_MISMATCH',
              message: `Security validation failed: slot_id ${slotId} is assigned to student ID ${existingSlots[0].student_id}, not student ID ${studentId}`
            };
          }
        }

        // Also cross-verify against student_biometric_templates if slot_id is recorded for this student
        const tmplRows = await query(
          `SELECT slot_id FROM student_biometric_templates
           WHERE student_id = ? AND is_active = 1 AND slot_id IS NOT NULL
           LIMIT 1`,
          [studentId]
        );
        if (tmplRows && tmplRows.length > 0 && tmplRows[0].slot_id) {
          if (tmplRows[0].slot_id !== slotId) {
            // Auto-heal / synchronize: update student_biometric_templates to match active hardware slot
            logger.info(`[Attendance] Auto-syncing slot drift for Student ${studentId}: updating template slot from #${tmplRows[0].slot_id} to active slot #${slotId}`);
            await query(
              `UPDATE student_biometric_templates SET slot_id = ?, updated_at = CURRENT_TIMESTAMP WHERE student_id = ? AND is_active = 1`,
              [slotId, studentId]
            );
          }
        }
      }

      // Fetch Student Full Name, Roll Number & Cohort for OLED Display + Auto Session Marking
      const stRows = await query(
        `SELECT s.id, s.full_name, s.official_enrollment_no,
              COALESCE(s.ubter_roll_no, s.official_enrollment_no) as ubter_roll_no,
              s.registration_no,
                COALESCE(e.class_roll_no, s.class_roll_no, 0) as class_roll_no,
                COALESCE(e.department_id, ?) as department_id,
                e.year, e.semester
         FROM students s
         LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'ENROLLED'
         WHERE s.id = ?
         LIMIT 1`,
        [device.department_id, studentId]
      );

      if (!stRows || stRows.length === 0) {
        unmapped++;
        continue;
      }

      const student = stRows[0];
      const scanDateObj = scanned_at
        ? (typeof scanned_at === 'number' ? new Date(scanned_at * 1000) : new Date(scanned_at))
        : new Date();
      const validDate = isNaN(scanDateObj.getTime()) ? new Date() : scanDateObj;
      const scanTimeStr = validDate.toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' });
      const scanDateStr = scanTimeStr.slice(0, 10);
      const formattedTime12h = validDate.toLocaleTimeString('en-US', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
      });

      // Prevent duplicate attendance marking if student already has a VERIFIED scan today
      const existingToday = await query(
        `SELECT id FROM iot_attendance_events
         WHERE student_id = ? AND scan_date = ? AND verification_status = 'VERIFIED'
         LIMIT 1`,
        [student.id, scanDateStr]
      );
      if (existingToday && existingToday.length > 0) {
        duplicates++;
        confirmations.push({
          event_id,
          student_id: student.id,
          slot_id: slotId,
          full_name: student.full_name,
          class_roll_no: student.class_roll_no,
          official_enrollment_no: student.official_enrollment_no,
          time: formattedTime12h,
          status: 'ALREADY_MARKED',
          oled_title: 'ALREADY MARKED',
          oled_line1: student.full_name,
          oled_line2: 'Already Marked Today',
          oled_line3: `Time: ${formattedTime12h}`
        });
        continue;
      }

      let scanInserted = false;
      try {
        await query(
          `INSERT INTO esp32_presence (event_id, device_id, student_id, scan_time, payload_json)
           VALUES (?, ?, ?, ?, ?)`,
          [event_id, device.id, student.id, scanTimeStr, JSON.stringify({ ...scan, student_id: student.id })]
        );
        scanInserted = true;
      } catch (presErr) {
        if (presErr.code === 'ER_DUP_ENTRY' || /Duplicate entry/i.test(presErr.message)) {
          duplicates++;
          scanInserted = false;
        } else {
          logger.warn('Non-fatal error inserting esp32_presence record', { error: presErr.message, event_id });
          scanInserted = true; // Continue recording iot_attendance_events & register_attendance
        }
      }

      if (scanInserted) {
        try {
          await query(
            `INSERT INTO iot_attendance_events
              (student_id, device_id, department_id, scan_time, scan_date, verification_status, event_type, payload_json)
             VALUES (?, ?, ?, ?, ?, 'VERIFIED', ?, ?)`,
            [
              student.id,
              device.id,
              student.department_id || device.department_id,
              scanTimeStr,
              scanDateStr,
              is_offline_sync ? 'W25Q32_OFFLINE_SYNC' : 'FINGERPRINT_LIVE',
              JSON.stringify({ ...scan, full_name: student.full_name, class_roll_no: student.class_roll_no, confidence })
            ]
          );
        } catch (iotErr) {
          logger.warn('Non-fatal error inserting iot_attendance_events', { error: iotErr.message });
        }

        // Auto-mark PRESENT in any active attendance session for this student on that date
        try {
          const activeSessions = await query(
            `SELECT ass.session_id
             FROM attendance_session_students ass
             JOIN attendance_sessions s ON s.id = ass.session_id
             WHERE ass.student_id = ?
               AND (s.session_date = ? OR s.state IN ('OPEN', 'ACTIVE', 'DRAFT'))`,
            [student.id, scanDateStr]
          );
          for (const sess of (activeSessions || [])) {
            await query(
              `INSERT INTO register_attendance (session_id, student_id, attendance_status, source, teacher_notes)
               VALUES (?, ?, 'PRESENT', 'ESP32_SYNC', ?)
               ON DUPLICATE KEY UPDATE
                 attendance_status = 'PRESENT',
                 source = 'ESP32_SYNC',
                 teacher_notes = VALUES(teacher_notes),
                 updated_at = CURRENT_TIMESTAMP`,
              [
                sess.session_id,
                student.id,
                is_offline_sync ? 'ESP32 Offline Flash Synced' : 'ESP32 AS608 Biometric Verified'
              ]
            );
          }
        } catch (regErr) {
          logger.warn('Non-fatal error auto-marking register_attendance from ESP32 scan', { error: regErr.message });
        }

        inserted++;
      }

      confirmations.push({
        event_id,
        student_id: student.id,
        slot_id: slotId,
        full_name: student.full_name,
        class_roll_no: student.class_roll_no,
        official_enrollment_no: student.official_enrollment_no,
        time: formattedTime12h,
        status: 'ATTENDANCE_MARKED',
        oled_title: 'SUCCESSFULLY MARKED',
        oled_line1: `Enroll: ${student.official_enrollment_no || ''}`,
        oled_line2: student.full_name,
        oled_line3: `Time: ${formattedTime12h}`
      });
    }

    const firstConf = confirmations[0] || {};
    const defaultTimeStr = (new Date()).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
    const resultPayload = {
      success: true,
      status: 'ATTENDANCE_MARKED',
      device_uid: deviceUid,
      student_id: firstConf.student_id || null,
      full_name: firstConf.full_name || null,
      enrollment_no: firstConf.official_enrollment_no || '',
      time: firstConf.time || defaultTimeStr,
      processed: (scans || []).length,
      inserted,
      duplicates,
      unmapped,
      confirmations
    };

    return {
      ...resultPayload,
      encrypted_envelope: encryptEsp32Payload(resultPayload, effectiveSecret)
    };
  }

  /**
   * Get Cohort Biometric Status & Assigned Terminals (Updated to check student_biometric_templates!)
   */
  async getCohortBiometrics(deptId, branchId, year, semester, academicYearId) {
    const devices = await query(
      `SELECT d.id, d.device_uid, d.name, d.is_active, d.last_heartbeat_at,
              d.battery_voltage, d.battery_pct, d.offline_queue_count, d.as608_enrolled_count
       FROM devices d
       WHERE d.department_id = ?`,
      [deptId]
    );

    const formattedDevices = devices.map((d) => {
      let isOnline = false;
      if (d.last_heartbeat_at) {
        const hbTime = new Date(d.last_heartbeat_at).getTime();
        isOnline = Boolean(d.is_active && Math.abs(Date.now() - hbTime) < 5 * 60 * 1000);
      }
      return {
        id: d.id,
        device_uid: d.device_uid,
        name: d.name,
        is_online: isOnline,
        battery_voltage: d.battery_voltage,
        battery_pct: d.battery_pct,
        offline_queue_count: d.offline_queue_count || 0,
        occupied_slots: d.as608_enrolled_count || 0
      };
    });

    const students = await query(
      `SELECT s.id as student_id, s.full_name, s.official_enrollment_no,
              COALESCE(s.ubter_roll_no, s.official_enrollment_no) as ubter_roll_no,
              s.registration_no,
              COALESCE(e.class_roll_no, s.class_roll_no) as class_roll_no,
              e.year, e.semester,
              sbt.finger_index, sbt.template_sha256, sbt.quality_score,
              sbt.captured_by_device_uid, sbt.updated_at as enrolled_at,
              CASE WHEN sbt.id IS NOT NULL AND sbt.is_active = 1 THEN 'ENROLLED' ELSE 'NOT_ENROLLED' END as biometric_status
       FROM enrollments e
       JOIN students s ON e.student_id = s.id
       LEFT JOIN student_biometric_templates sbt ON sbt.student_id = s.id AND sbt.is_active = 1 AND sbt.finger_index = 1
       WHERE e.department_id = ?
         AND (? IS NULL OR e.year = ?)
         AND (? IS NULL OR e.semester = ?)
         AND e.status = 'ENROLLED'
       ORDER BY e.year ASC, COALESCE(e.class_roll_no, s.class_roll_no, 9999) ASC, s.full_name ASC`,
      [deptId, year || null, year || null, semester || null, semester || null]
    );

    return {
      devices: formattedDevices,
      students
    };
  }

  /**
   * Legacy slot correlation helper preserved for backward compatibility
   */
  async assignSlot(deviceId, slotId, studentId) {
    await query(
      `DELETE FROM fingerprint_slots WHERE device_id = ? AND student_id = ? AND slot_id != ?`,
      [deviceId, studentId, slotId]
    );

    await query(
      `INSERT INTO fingerprint_slots (device_id, slot_id, student_id)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         student_id = VALUES(student_id),
         is_active = 1,
         enrolled_at = CURRENT_TIMESTAMP`,
      [deviceId, slotId, studentId]
    );

    return {
      device_id: deviceId,
      slot_id: slotId,
      student_id: studentId,
      message: 'Fingerprint correlation saved.'
    };
  }

  // ─── 5. Dynamic Device Wi-Fi Connectivity & Multi-Network Management ─────

  async getDeviceWifiNetworks(deviceId) {
    return await query(
      `SELECT id, device_id, ssid, is_default, is_fallback, fallback_timeout_sec, last_rssi, is_active, priority, last_connected_at, created_at, updated_at
       FROM device_wifi_networks
       WHERE device_id = ?
       ORDER BY is_default DESC, is_fallback DESC, priority DESC, id ASC`,
      [deviceId]
    );
  }

  async addDeviceWifiNetwork(deviceId, { edit_id = null, ssid, password = '', is_default = 0, is_fallback = 0, fallback_timeout_sec = 10, switch_now = false }, userId = null) {
    if (!ssid || !ssid.trim()) {
      throw { status: 400, code: 'VALIDATION_ERROR', message: 'Wi-Fi SSID is required' };
    }
    const trimmedSsid = ssid.trim();
    const cleanPassword = password ? String(password) : '';
    const isDef = is_default ? 1 : 0;
    const isFb = (!isDef && is_fallback) ? 1 : 0;
    const fbTimeout = Math.max(5, Math.min(120, parseInt(fallback_timeout_sec, 10) || 10));

    if (isDef) {
      await query(`UPDATE device_wifi_networks SET is_default = 0 WHERE device_id = ?`, [deviceId]);
    }
    if (isFb) {
      await query(`UPDATE device_wifi_networks SET is_fallback = 0 WHERE device_id = ?`, [deviceId]);
    }

    if (edit_id) {
      const existing = await query(`SELECT id, password FROM device_wifi_networks WHERE id = ? AND device_id = ? LIMIT 1`, [edit_id, deviceId]);
      if (existing && existing.length > 0) {
        const finalPass = cleanPassword || existing[0].password || '';
        await query(
          `UPDATE device_wifi_networks
           SET ssid = ?, password = ?, is_default = ?, is_fallback = ?, fallback_timeout_sec = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND device_id = ?`,
          [trimmedSsid, finalPass, isDef, isFb, fbTimeout, edit_id, deviceId]
        );
      } else {
        await query(
          `INSERT INTO device_wifi_networks (device_id, ssid, password, is_default, is_fallback, fallback_timeout_sec, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)
           ON DUPLICATE KEY UPDATE
             password = IF(VALUES(password) != '', VALUES(password), password),
             is_default = VALUES(is_default),
             is_fallback = VALUES(is_fallback),
             fallback_timeout_sec = VALUES(fallback_timeout_sec),
             is_active = 1,
             updated_at = CURRENT_TIMESTAMP`,
          [deviceId, trimmedSsid, cleanPassword, isDef, isFb, fbTimeout]
        );
      }
    } else {
      await query(
        `INSERT INTO device_wifi_networks (device_id, ssid, password, is_default, is_fallback, fallback_timeout_sec, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE
           password = IF(VALUES(password) != '', VALUES(password), password),
           is_default = VALUES(is_default),
           is_fallback = VALUES(is_fallback),
           fallback_timeout_sec = VALUES(fallback_timeout_sec),
           is_active = 1,
           updated_at = CURRENT_TIMESTAMP`,
        [deviceId, trimmedSsid, cleanPassword, isDef, isFb, fbTimeout]
      );
    }

    const devices = await query(`SELECT id, device_uid, department_id FROM devices WHERE id = ? LIMIT 1`, [deviceId]);
    if (devices && devices.length > 0) {
      const dev = devices[0];
      await query(
        `INSERT INTO esp32_command_queue (device_id, department_id, command_type, payload_json, status, created_by)
         VALUES (?, ?, 'ADD_WIFI', ?, 'PENDING', ?)`,
        [
          dev.id,
          dev.department_id,
          JSON.stringify({ ssid: trimmedSsid, password: cleanPassword, is_default: Boolean(isDef), is_fallback: Boolean(isFb), fallback_timeout_sec: fbTimeout, switch_now: Boolean(switch_now) }),
          userId
        ]
      );
      if (switch_now) {
        await query(
          `INSERT INTO esp32_command_queue (device_id, department_id, command_type, payload_json, status, created_by)
           VALUES (?, ?, 'SWITCH_WIFI', ?, 'PENDING', ?)`,
          [dev.id, dev.department_id, JSON.stringify({ ssid: trimmedSsid, password: cleanPassword, is_default: Boolean(isDef) }), userId]
        );
      }
    }

    const netRows = await query(`SELECT id, ssid, is_default FROM device_wifi_networks WHERE device_id = ? AND ssid = ? LIMIT 1`, [deviceId, trimmedSsid]);
    const wifiId = netRows && netRows.length > 0 ? netRows[0].id : null;

    return {
      success: true,
      id: wifiId,
      wifi_id: wifiId,
      ssid: trimmedSsid,
      is_default: isDef,
      switch_now: Boolean(switch_now),
      message: `Wi-Fi network '${trimmedSsid}' saved and queued to ESP32.`
    };
  }

  async setDefaultWifiNetwork(deviceId, wifiId, userId = null) {
    await query(`UPDATE device_wifi_networks SET is_default = 0 WHERE device_id = ?`, [deviceId]);
    await query(`UPDATE device_wifi_networks SET is_default = 1 WHERE device_id = ? AND id = ?`, [deviceId, wifiId]);
    const rows = await query(`SELECT ssid FROM device_wifi_networks WHERE id = ? LIMIT 1`, [wifiId]);
    const targetSsid = rows[0]?.ssid || '';

    const devices = await query(`SELECT id, department_id FROM devices WHERE id = ? LIMIT 1`, [deviceId]);
    if (devices && devices.length > 0) {
      await query(
        `INSERT INTO esp32_command_queue (device_id, department_id, command_type, payload_json, status, created_by)
         VALUES (?, ?, 'SET_DEFAULT_WIFI', ?, 'PENDING', ?)`,
        [deviceId, devices[0].department_id, JSON.stringify({ wifi_id: wifiId, ssid: targetSsid }), userId]
      );
    }
    return { success: true, ssid: targetSsid, message: `Wi-Fi '${targetSsid}' set as default.` };
  }

  async deleteDeviceWifiNetwork(deviceId, wifiId) {
    const rows = await query(`SELECT ssid FROM device_wifi_networks WHERE id = ? AND device_id = ? LIMIT 1`, [wifiId, deviceId]);
    const targetSsid = rows[0]?.ssid || '';
    await query(`DELETE FROM device_wifi_networks WHERE id = ? AND device_id = ?`, [wifiId, deviceId]);
    return { success: true, ssid: targetSsid, message: `Wi-Fi '${targetSsid}' removed.` };
  }

  async triggerWifiScan(deviceId, userId = null) {
    const devices = await query(`SELECT id, device_uid, department_id FROM devices WHERE id = ? LIMIT 1`, [deviceId]);
    if (!devices || devices.length === 0) {
      throw { status: 404, code: 'NOT_FOUND', message: 'ESP32 device not found' };
    }
    const dev = devices[0];

    // Clear stale scans from previous sessions so frontend only receives fresh live airwaves
    await query(`DELETE FROM device_wifi_scans WHERE device_id = ?`, [dev.id]);

    const qRes = await query(
      `INSERT INTO esp32_command_queue (device_id, department_id, command_type, payload_json, status, created_by)
       VALUES (?, ?, 'SCAN_WIFI', '{}', 'PENDING', ?)`,
      [dev.id, dev.department_id, userId]
    );
    return {
      success: true,
      command_id: qRes.insertId,
      command_type: 'SCAN_WIFI',
      message: `Wi-Fi scan command queued to ESP32 '${dev.device_uid}'.`
    };
  }

  async getLatestWifiScans(deviceId) {
    return await query(
      `SELECT id, device_id, ssid, rssi, auth_mode, channel, scanned_at
       FROM device_wifi_scans
       WHERE device_id = ? AND scanned_at >= DATE_SUB(NOW(), INTERVAL 15 MINUTE)
       ORDER BY rssi DESC, id DESC
       LIMIT 25`,
      [deviceId]
    );
  }

  async recordWifiScanReport(deviceUid, reqHeadersOrPayload = {}, rawBody = null) {
    const body = rawBody || reqHeadersOrPayload;
    const headers = rawBody ? reqHeadersOrPayload : {};
    const resolved = await this.resolveAuthenticatedDevice(deviceUid, headers, body);
    const device = resolved.device;
    const payload = resolved.decryptedPayload;

    const networks = payload?.networks || payload?.scanned_networks || [];
    if (Array.isArray(networks) && networks.length > 0) {
      await query(`DELETE FROM device_wifi_scans WHERE device_id = ?`, [device.id]);
      for (const net of networks) {
        if (net.ssid) {
          await query(
            `INSERT INTO device_wifi_scans (device_id, ssid, rssi, auth_mode, channel, scanned_at)
             VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
            [device.id, String(net.ssid), Number(net.rssi) || -70, net.auth_mode || net.encryption_type || 'WPA2_PSK', Number(net.channel) || 1]
          );
        }
      }
      await query(
        `UPDATE esp32_command_queue
         SET status = 'COMPLETED',
             result_message = ?,
             completed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE device_id = ? AND command_type = 'SCAN_WIFI' AND status IN ('PENDING', 'DELIVERED')`,
        [`Discovered ${networks.length} Wi-Fi networks`, device.id]
      );
    }
    return { success: true, networks_recorded: networks.length, count: networks.length };
  }

  async switchDeviceWifi(deviceId, options, userId = null) {
    const ssid = typeof options === 'string' ? options : (options?.ssid || '');
    const password = typeof options === 'object' ? (options?.password || '') : '';
    const isDef = typeof options === 'object' ? Boolean(options?.is_default) : false;

    const devices = await query(`SELECT id, department_id FROM devices WHERE id = ? LIMIT 1`, [deviceId]);
    if (!devices.length) throw { status: 404, code: 'NOT_FOUND', message: 'Device not found' };
    const qRes = await query(
      `INSERT INTO esp32_command_queue (device_id, department_id, command_type, payload_json, status, created_by)
       VALUES (?, ?, 'SWITCH_WIFI', ?, 'PENDING', ?)`,
      [deviceId, devices[0].department_id, JSON.stringify({ ssid, password, is_default: isDef }), userId]
    );
    return {
      success: true,
      command_id: qRes.insertId,
      command_type: 'SWITCH_WIFI',
      payload: { ssid, password, is_default: isDef },
      message: `Command to switch to '${ssid}' queued.`
    };
  }

  async triggerWifiFallback(deviceId, userId = null, options = {}) {
    const devices = await query(`SELECT id, department_id FROM devices WHERE id = ? LIMIT 1`, [deviceId]);
    if (!devices.length) throw { status: 404, code: 'NOT_FOUND', message: 'Device not found' };
    const customSsid = typeof options?.ssid === 'string' ? options.ssid.trim() : '';
    const customPass = typeof options?.password === 'string' ? options.password : '';
    const fallbackTimeoutSec = Math.max(5, Math.min(120, parseInt(options?.fallback_timeout_sec, 10) || 10));

    if (customSsid) {
      const qRes = await query(
        `INSERT INTO esp32_command_queue (device_id, department_id, command_type, payload_json, status, created_by)
         VALUES (?, ?, 'FALLBACK_WIFI', ?, 'PENDING', ?)`,
        [deviceId, devices[0].department_id, JSON.stringify({ ssid: customSsid, password: customPass, fallback_timeout_sec: fallbackTimeoutSec }), userId]
      );
      return {
        success: true,
        command_id: qRes.insertId,
        command_type: 'FALLBACK_WIFI',
        fallback_ssid: customSsid,
        fallback_timeout_sec: fallbackTimeoutSec,
        message: `Fallback Wi-Fi '${customSsid}' (${fallbackTimeoutSec}s timeout) queued to ESP32.`
      };
    }

    const defNet = await query(`SELECT ssid FROM device_wifi_networks WHERE device_id = ? AND is_default = 1 LIMIT 1`, [deviceId]);
    const fallbackSsid = defNet[0]?.ssid || 'DEFAULT_CAMPUS_WIFI';
    const qRes = await query(
      `INSERT INTO esp32_command_queue (device_id, department_id, command_type, payload_json, status, created_by)
       VALUES (?, ?, 'FALLBACK_WIFI', ?, 'PENDING', ?)`,
      [deviceId, devices[0].department_id, JSON.stringify({ fallback_ssid: fallbackSsid }), userId]
    );
    return {
      success: true,
      command_id: qRes.insertId,
      command_type: 'FALLBACK_WIFI',
      fallback_ssid: fallbackSsid,
      message: `Command to fallback to default Wi-Fi '${fallbackSsid}' queued.`
    };
  }

  async triggerWifiReset(deviceId, userId = null) {
    const devices = await query(`SELECT id, department_id FROM devices WHERE id = ? LIMIT 1`, [deviceId]);
    if (!devices.length) throw { status: 404, code: 'NOT_FOUND', message: 'Device not found' };
    const qRes = await query(
      `INSERT INTO esp32_command_queue (device_id, department_id, command_type, payload_json, status, created_by)
       VALUES (?, ?, 'RESET_WIFI', '{}', 'PENDING', ?)`,
      [deviceId, devices[0].department_id, userId]
    );
    return {
      success: true,
      command_id: qRes.insertId,
      command_type: 'RESET_WIFI',
      message: 'Wi-Fi reset command queued. ESP32 will clear secondary credentials and reconnect to default Wi-Fi.'
    };
  }

  async recordDeviceLogs(deviceUid, rawBody = null, reqHeaders = {}) {
    const resolved = await this.resolveAuthenticatedDevice(deviceUid, reqHeaders, rawBody);
    const device = resolved.device;
    const payload = resolved.decryptedPayload;

    const deviceId = device.id;
    const logs = Array.isArray(payload) ? payload : (payload?.logs || []);

    if (Array.isArray(logs) && logs.length > 0) {
      for (const item of logs) {
        const level = String(item.level || 'INFO').toUpperCase().slice(0, 16);
        const tag = String(item.tag || 'SYSTEM').toUpperCase().slice(0, 32);
        const msg = String(item.message || item.msg || '').slice(0, 2048);
        if (msg) {
          try {
            await query(
              `INSERT INTO device_logs (device_id, device_uid, log_level, tag, message, created_at)
               VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
              [deviceId, deviceUid || device?.device_uid || 'ESP32', level, tag, msg]
            );
          } catch (_) { }
        }
      }
    }
    return { success: true, count: logs.length };
  }

  async getDeviceLogs(deviceId, { limit = 80, level = null, tag = null } = {}) {
    let sql = `SELECT id, device_id, device_uid, log_level, tag, message, created_at FROM device_logs WHERE device_id = ?`;
    const params = [deviceId];

    if (level && level !== 'ALL') {
      sql += ` AND log_level = ?`;
      params.push(level);
    }
    if (tag && tag !== 'ALL') {
      sql += ` AND tag = ?`;
      params.push(tag);
    }

    sql += ` ORDER BY id DESC LIMIT ?`;
    params.push(Math.min(parseInt(limit, 10) || 80, 200));

    const rows = await query(sql, params);
    return rows.reverse();
  }

  async clearDeviceLogs(deviceId) {
    await query(`DELETE FROM device_logs WHERE device_id = ?`, [deviceId]);
    return { success: true, message: 'Remote device logs cleared.' };
  }

  async clearDeviceCommandQueue(deviceId) {
    await query(`DELETE FROM esp32_command_queue WHERE device_id = ?`, [deviceId]);
    return { success: true, message: 'Command queue cleared.' };
  }
}

module.exports = new DeviceService();
