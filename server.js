/**
 * College Biometric Attendance System - Main Express Server Entry Point
 * Base API URL: /api/v1
 */

const express = require('express');
const compression = require('compression');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const os = require('os');
const fs = require('fs');
require('dotenv').config();

const { testConnection } = require('./src/config/db');
const logger = require('./src/utils/logger');
const attendanceService = require('./src/services/attendanceService');
const sessionService = require('./src/services/sessionService');
const departmentService = require('./src/services/departmentService');
const curriculumService = require('./src/services/curriculumService');
const studentMigrationService = require('./src/services/studentMigrationService');
const iotMigrationService = require('./src/services/iotMigrationService');
const promotionEngineService = require('./src/services/promotionEngineService');
const adminBootstrapService = require('./src/services/adminBootstrapService');
const { generalLimiter } = require('./src/middleware/rateLimiter');

// Import Route Handlers & Controllers
const authController = require('./src/controllers/authController');
const authRoutes = require('./src/routes/auth');
const studentRoutes = require('./src/routes/students');
const facultyRoutes = require('./src/routes/faculty');
const hodRoutes = require('./src/routes/hod');
const attendanceRoutes = require('./src/routes/attendance');
const deviceRoutes = require('./src/routes/devices');
const reportRoutes = require('./src/routes/reports');
const adminRoutes = require('./src/routes/admin');
const leaveRoutes = require('./src/routes/leave');
const timetableRoutes = require('./src/routes/timetable');
const assignmentRoutes = require('./src/routes/assignments');
const examRoutes = require('./src/routes/exams');
const curriculumRoutes = require('./src/routes/curriculum');
const teachingGroupRoutes = require('./src/routes/teachingGroups');
const notificationRoutes = require('./src/routes/notifications');
const courseFileRoutes = require('./src/routes/courseFile');
const theoryClassRoutes = require('./src/routes/theoryClass');
const labClassRoutes = require('./src/routes/labClass');
const studentPerformanceRoutes = require('./src/routes/studentPerformance');
const directAssessmentRoutes = require('./src/routes/directAssessment');
const indirectAssessmentRoutes = require('./src/routes/indirectAssessment');
const assessmentProcessRoutes = require('./src/routes/assessmentProcess');
const mediaRoutes = require('./src/routes/media');
const ocrRoutes = require('./src/routes/ocr');
const studentRecordRoutes = require('./src/routes/studentRecords');
const hodFacultyStudentsRoutes = require('./src/routes/hod-faculty-students');
const hodFacultyArchiveRoutes = require('./src/routes/hod-faculty-archive');
const bugReportRoutes = require('./src/routes/bugReports');

const app = express();
const PORT = process.env.PORT || 3000;

// Security & Parsing Middleware
app.use(helmet({
  contentSecurityPolicy: false // Allows local dashboard scripts and styles
}));
app.use(compression({
  threshold: 1024,
  filter: (req, res) => {
    if (req.headers['x-no-compression']) return false;
    return compression.filter(req, res);
  }
}));
app.use(cors({
  origin: true,
  credentials: true
}));

// Cookie Parser Middleware for HttpOnly token extraction
app.use((req, res, next) => {
  req.cookies = req.cookies || {};
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    cookieHeader.split(';').forEach(c => {
      const [k, ...v] = c.trim().split('=');
      if (k) req.cookies[k] = decodeURIComponent(v.join('='));
    });
  }
  next();
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(generalLimiter);

// Cache-Control Header Middleware:
// - Dynamic API routes and HTML pages: no-cache to guarantee fresh institutional state
// - Static assets (CSS, JS, fonts, images): cacheable with ETag validation & 1-day TTL
app.use((req, res, next) => {
  const isApi = req.originalUrl.startsWith('/api/');
  const isHtml = req.path.endsWith('.html') || req.path === '/' || (req.headers.accept && req.headers.accept.includes('text/html'));
  if (isApi || isHtml || process.env.NODE_ENV !== 'production') {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  }
  const start = Date.now();
  res.on('finish', () => {
    if (isApi) {
      console.log(`[API ${req.method}] ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms) [Auth: ${req.headers.authorization ? 'YES' : 'NO'}]`);
    }
  });
  next();
});

// Clean Entry Point & Canonical Tab Redirection (Core Architectural Invariants)
app.get(['/login', '/login.html'], (req, res) => res.redirect(301, '/login/index.html'));
app.get(['/register', '/register.html'], (req, res) => res.redirect(301, '/login/register.html'));
app.get(['/login/student-register.html', '/login/student-register', '/register/student', '/register/student.html'], (req, res) => {
  const query = req.url.includes('?') ? '&' + req.url.split('?')[1] : '';
  res.redirect(301, `/login/register.html?role=student${query}`);
});
app.get(['/login/faculty-register.html', '/login/faculty-register', '/register/faculty', '/register/faculty.html'], (req, res) => {
  const query = req.url.includes('?') ? '&' + req.url.split('?')[1] : '';
  res.redirect(301, `/login/register.html?role=faculty${query}`);
});
app.get(['/admin/academic_structure.html', '/admin/academic_structure'], (req, res) => res.redirect(301, '/admin/academic-structure.html'));
app.get(['/admin/audit_logs.html', '/admin/audit_logs'], (req, res) => res.redirect(301, '/admin/audit-logs.html'));
app.get('/admin/departments.html', (req, res) => res.redirect(301, '/admin/academic-structure.html?tab=departments'));
app.get(['/admin/reports.html', '/admin/reports', '/admin/reports/', '/admin/reports/index.html'], (req, res) => res.redirect(301, '/admin/dashboard/index.html'));
app.get('/faculty/analytics.html', (req, res) => res.redirect(301, '/faculty/reports.html?tab=analytics'));

// Consolidated Register Tabs 301 Redirects (Rule 4 & Milestone Consolidation)
app.get(['/faculty/assignments.html', '/faculty/assignments', '/faculty/assignments/'], (req, res) => {
  const regId = req.query.id || req.query.register_id || req.query.subject_id;
  res.redirect(301, `/faculty/registers.html?tab=assignments${regId ? `&register_id=${regId}` : ''}`);
});
app.get(['/faculty/tests.html', '/faculty/tests', '/faculty/tests/', '/faculty/marks.html', '/faculty/marks', '/faculty/marks/'], (req, res) => {
  const regId = req.query.id || req.query.register_id || req.query.subject_id;
  res.redirect(301, `/faculty/registers.html?tab=marks${regId ? `&register_id=${regId}` : ''}`);
});
app.get(['/faculty/hod-teachers.html', '/faculty/hod-teachers', '/faculty/hod-teachers/'], (req, res) => {
  res.redirect(301, '/faculty/students.html');
});
app.get(['/faculty/student-records', '/faculty/student-records/', '/faculty/student-records.html', '/faculty/student-records/index.html'], (req, res) => {
  const q = new URLSearchParams(req.query);
  if (!q.has('tab')) q.set('tab', 'records');
  res.redirect(301, `/faculty/students/index.html?${q.toString()}`);
});
app.get(['/faculty/hod-settings.html', '/faculty/hod-settings', '/faculty/hod-settings/'], (req, res) => {
  res.redirect(301, '/faculty/dashboard.html');
});
app.get(['/faculty/common-teachers.html', '/faculty/common-teachers', '/faculty/common-teachers/'], (req, res) => {
  res.redirect(301, '/faculty/dashboard.html');
});
app.get(['/faculty/evaluation.html', '/faculty/evaluation', '/faculty/evaluation/'], (req, res) => {
  const regId = req.query.id || req.query.register_id || req.query.subject_id;
  res.redirect(301, `/faculty/sheets.html${regId ? `?register_id=${regId}` : ''}`);
});
app.get(['/faculty/attendance/quick.html', '/faculty/attendance/quick'], (req, res) => res.redirect(301, '/faculty/registers.html'));
app.get('/student/attendance/subjects.html', (req, res) => res.redirect(301, '/student/attendance.html'));
app.get(['/student/todo.html', '/student/todo'], (req, res) => res.redirect(301, '/student/assignments.html'));

// Classroom Academic Dossier Sub-Module Permanent 301 Redirects -> Consolidated Dynamic Engine (/faculty/course-file/index.html?type=...)
function redirectCourseFileModule(type) {
  return (req, res) => {
    const q = new URLSearchParams(req.query);
    if (!q.has('type')) q.set('type', type);
    res.redirect(301, `/faculty/course-file/index.html?${q.toString()}`);
  };
}
app.get(['/faculty/theory-classes', '/faculty/theory-classes/', '/faculty/theory-classes/index.html', '/faculty/theory-classes.html'], redirectCourseFileModule('theory'));
app.get(['/faculty/lab-classes', '/faculty/lab-classes/', '/faculty/lab-classes/index.html', '/faculty/lab-classes.html'], redirectCourseFileModule('lab'));
app.get(['/faculty/student-performance', '/faculty/student-performance/', '/faculty/student-performance/index.html', '/faculty/student-performance.html'], redirectCourseFileModule('performance'));
app.get(['/faculty/assessment-process', '/faculty/assessment-process/', '/faculty/assessment-process/index.html', '/faculty/assessment-process.html'], redirectCourseFileModule('nba'));
app.get(['/faculty/direct-assessment', '/faculty/direct-assessment/', '/faculty/direct-assessment/index.html', '/faculty/direct-assessment.html'], redirectCourseFileModule('direct'));
app.get(['/faculty/indirect-assessment', '/faculty/indirect-assessment/', '/faculty/indirect-assessment/index.html', '/faculty/indirect-assessment.html'], redirectCourseFileModule('indirect'));


// Static file serving options with production caching
const staticOptions = {
  maxAge: process.env.NODE_ENV === 'production' ? '1d' : 0,
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.js')) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    } else if (filePath.endsWith('.css')) {
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
    } else if (filePath.endsWith('.html')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
    }
  }
};

// Resolve Frontend directory (Default: ../frontend, Configurable for Collab Preview: process.env.FRONTEND_DIR)
const frontendBase = process.env.FRONTEND_DIR
  ? (path.isAbsolute(process.env.FRONTEND_DIR) ? process.env.FRONTEND_DIR : path.resolve(__dirname, process.env.FRONTEND_DIR))
  : [
      path.join(__dirname, '../frontend'),
      path.resolve(__dirname, '../../../Attendance-System-Simplified/frontend'),
      path.resolve(__dirname, '../../VidyaOS-Frontend-patched/VidyaOS-main')
    ].find(p => fs.existsSync(p)) || path.join(__dirname, '../frontend');

// Serve Shared Assets (Single Source of Truth with backward compatibility)
const sharedDir = path.join(frontendBase, 'shared');
if (fs.existsSync(sharedDir)) {
  app.use('/shared', express.static(sharedDir, staticOptions));
  app.use('/js', express.static(path.join(sharedDir, 'js'), staticOptions));
  app.use('/css', express.static(path.join(sharedDir, 'css'), staticOptions));
}

// Serve Components Library (/components)
const componentsDir = path.join(frontendBase, 'components');
if (fs.existsSync(componentsDir)) {
  app.use('/components', express.static(componentsDir, staticOptions));
}

// Serve ExcelJS standalone browser bundle for client-side genuine .xlsx generation
app.get(['/js/exceljs.min.js', '/shared/js/exceljs.min.js'], (req, res, next) => {
  const p1 = path.join(frontendBase, 'shared/js/exceljs.min.js');
  const p2 = path.join(__dirname, 'node_modules/exceljs/dist/exceljs.min.js');
  if (fs.existsSync(p1)) {
    res.setHeader('Content-Type', 'application/javascript');
    return res.sendFile(p1);
  }
  if (fs.existsSync(p2)) {
    res.setHeader('Content-Type', 'application/javascript');
    return res.sendFile(p2);
  }
  next();
});


// Strict Role Isolation: /student/group-detail serves student/group-detail/index.html via standard section route

// Safe path join that prevents directory traversal outside baseDir
function safeJoin(baseDir, ...segments) {
  const root = path.resolve(baseDir);
  const resolved = path.resolve(root, ...segments);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return null;
  }
  return resolved;
}

// Universal rewrite for legacy and clean .html requests to modular folder named html or index.html
app.get('/:section/:page.html', (req, res, next) => {
  const { section, page } = req.params;
  const namedPath = safeJoin(frontendBase, section, page, `${page}.html`);
  if (namedPath && fs.existsSync(namedPath)) {
    return res.sendFile(namedPath);
  }
  const modularPath = safeJoin(frontendBase, section, page, 'index.html');
  if (modularPath && fs.existsSync(modularPath)) {
    return res.sendFile(modularPath);
  }
  next();
});

// Canonical folder redirect & modular loader: /faculty/assignments -> 301 -> /faculty/assignments/ -> assignments.html
app.get('/:section/:page', (req, res, next) => {
  const { section, page } = req.params;
  if (page.includes('.')) return next();
  const folderPath = safeJoin(frontendBase, section, page);
  if (folderPath && fs.existsSync(folderPath) && fs.statSync(folderPath).isDirectory()) {
    if (!req.path.endsWith('/')) {
      const q = req.url.includes('?') ? '?' + req.url.split('?')[1] : '';
      return res.redirect(301, `${req.path}/${q}`);
    }
    const namedPath = safeJoin(folderPath, `${page}.html`);
    if (namedPath && fs.existsSync(namedPath)) {
      return res.sendFile(namedPath);
    }
    const modularPath = safeJoin(folderPath, 'index.html');
    if (modularPath && fs.existsSync(modularPath)) {
      return res.sendFile(modularPath);
    }
  }
  next();
});

// Fallback handlers for direct asset requests: /:section/:page.css & /:section/:page.js
app.get('/:section/:page.css', (req, res, next) => {
  const { section, page } = req.params;
  const candidates = [
    safeJoin(frontendBase, section, page, `${page}.css`),
    safeJoin(frontendBase, section, page, 'student-group.css'),
    safeJoin(frontendBase, section, page, 'core.css')
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      return res.sendFile(c);
    }
  }
  next();
});

app.get('/:section/:page.js', (req, res, next) => {
  const { section, page } = req.params;
  const candidates = [
    safeJoin(frontendBase, section, page, `${page}.js`),
    safeJoin(frontendBase, section, page, 'student-group.js')
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      return res.sendFile(c);
    }
  }
  next();
});

// Serve Frontend Static Web Client (when co-located or in Docker)
const frontendDir = frontendBase;
if (fs.existsSync(frontendDir)) {
  app.use(express.static(frontendDir, staticOptions));
}

// Serve Uploaded Files (assignment attachments & student submissions)
const uploadsDir = process.env.UPLOADS_DIR
  ? (path.isAbsolute(process.env.UPLOADS_DIR) ? process.env.UPLOADS_DIR : path.resolve(__dirname, process.env.UPLOADS_DIR))
  : path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
app.use('/uploads', (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox");
  next();
});
// Robust fallback for ephemeral branding assets (Render container restart safety)
app.get(['/uploads/branding/:filename', '/uploads/branding/*'], (req, res, next) => {
  const filename = path.basename(req.params.filename || req.path);
  const filePath = safeJoin(uploadsDir, 'branding', filename);
  if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return res.sendFile(filePath);
  }
  const fallbackLogo = path.join(frontendBase, 'images/collegelogo.jpeg');
  if (fs.existsSync(fallbackLogo)) {
    res.setHeader('Content-Type', 'image/jpeg');
    return res.sendFile(fallbackLogo);
  }
  const fallbackSvg = path.join(frontendBase, 'images/college-logo.svg');
  if (fs.existsSync(fallbackSvg)) {
    res.setHeader('Content-Type', 'image/svg+xml');
    return res.sendFile(fallbackSvg);
  }
  res.redirect('/images/collegelogo.jpeg');
});

app.use('/uploads', (req, res, next) => {
  const ext = path.extname(req.path).toLowerCase();
  const inlineSafe = ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg', '.mp4', '.webm'];
  if (!inlineSafe.includes(ext)) {
    res.setHeader('Content-Disposition', 'attachment');
  }
  next();
}, express.static(uploadsDir, staticOptions));

// Health Check & Cloud Wake-Up Ping
app.get(['/health', '/ping', '/api/v1/health', '/api/v1/ping'], (req, res) => {
  res.status(200).json({
    success: true,
    data: {
      status: 'ONLINE',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      service: 'VidyaOS Institutional REST API'
    }
  });
});

// Normalize duplicated /api/v1/api/v1/ prefixes if any client script prepends baseUrl twice
app.use((req, res, next) => {
  if (req.url.startsWith('/api/v1/api/v1/')) {
    req.url = req.url.replace('/api/v1/api/v1/', '/api/v1/');
  }
  next();
});

// Public Departments Route for Student & Faculty Registration
app.get(['/api/v1/departments', '/api/v1/auth/departments'], (req, res) => authController.getDepartments(req, res));

// Public & Authenticated Institutional Branding / Settings Endpoint
app.get(['/api/v1/settings', '/api/v1/settings/institution', '/api/v1/auth/institution-profile', '/api/v1/admin/settings/public'], async (req, res) => {
  try {
    const { query } = require('./src/config/db');
    const rows = await query(`
      SELECT setting_key, setting_value 
      FROM system_settings 
      WHERE setting_key IN ('institution_name', 'institution_code', 'institution_tagline', 'institution_logo_url', 'institution_banner_url', 'institution_affiliation', 'campus_location')
    `);
    const map = {};
    (rows || []).forEach(r => { map[r.setting_key] = r.setting_value; });

    let logoUrl = map.institution_logo_url || '/images/collegelogo.jpeg';
    if (logoUrl.startsWith('/uploads/')) {
      const cleanRel = logoUrl.replace(/^\/+/, '');
      const localPath = path.resolve(__dirname, cleanRel);
      if (!fs.existsSync(localPath)) {
        logoUrl = '/images/collegelogo.jpeg';
      }
    }

    let bannerUrl = map.institution_banner_url || '/images/campus-nainital.jpg';
    if (bannerUrl.startsWith('/uploads/')) {
      const cleanRel = bannerUrl.replace(/^\/+/, '');
      const localPath = path.resolve(__dirname, cleanRel);
      if (!fs.existsSync(localPath)) {
        bannerUrl = '/images/campus-nainital.jpg';
      }
    }

    res.json({
      success: true,
      data: {
        institution_name: map.institution_name || 'Government Polytechnic Nainital',
        institution_code: map.institution_code || 'GP-UBTER-101',
        institution_tagline: map.institution_tagline || 'Uttarakhand | Completely Adhered to NBA Guidelines',
        institution_logo_url: logoUrl,
        institution_banner_url: bannerUrl,
        institution_affiliation: map.institution_affiliation || 'Uttarakhand Board of Technical Education, Roorkee (UBTER)',
        campus_location: map.campus_location || 'Uttarakhand, India'
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

// Mount /api/v1 REST API Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/students', studentRoutes);
app.use('/api/v1/student', studentRoutes); // Backward-compatible singular alias
app.use('/api/v1/faculty', facultyRoutes);
app.use('/api/v1/hod', hodRoutes);          // HOD department administration
app.use('/api/v1/attendance', attendanceRoutes);
app.use('/api/v1/devices', deviceRoutes);
app.use('/api/v1/reports', reportRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/leave', leaveRoutes);
app.use('/api/v1/timetable', timetableRoutes);
app.use('/api/v1/assignments', assignmentRoutes);
app.use('/api/v1/exams', examRoutes);
app.use('/api/v1/curriculum', curriculumRoutes);
app.use('/api/v1/teaching-groups', teachingGroupRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/course-files', courseFileRoutes);
app.use('/api/v1/theory-classes', theoryClassRoutes);
app.use('/api/v1/lab-classes', labClassRoutes);
app.use('/api/v1/student-performance', studentPerformanceRoutes);
app.use('/api/v1/direct-assessment', directAssessmentRoutes);
app.use('/api/v1/indirect-assessment', indirectAssessmentRoutes);
app.use('/api/v1/assessment-process', assessmentProcessRoutes);
app.use('/api/v1/media', mediaRoutes);
app.use('/api/v1/search', mediaRoutes);
app.use('/api/v1/ocr', ocrRoutes);
app.use('/api/v1/student-records', studentRecordRoutes);
app.use('/api/v1/hod-faculty-students', hodFacultyStudentsRoutes);
app.use('/api/v1/hod-faculty-archive', hodFacultyArchiveRoutes);
app.use('/api/v1/bug-reports', bugReportRoutes);

// Ensure all unhandled /api/* requests across all HTTP verbs return JSON, never HTML
app.all('/api/*', (req, res) => {
  return res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: `API endpoint '${req.path}' does not exist` }
  });
});

// Fallback Route for SPA/Frontend
app.get('*', (req, res, next) => {
  const frontendIndex = path.join(__dirname, '../frontend/index.html');
  if (fs.existsSync(frontendIndex)) {
    return res.sendFile(frontendIndex);
  }
  // When running as standalone API server (e.g. Render), redirect root visits to Vercel frontend
  if (req.path === '/' || req.path === '') {
    return res.redirect(302, process.env.FRONTEND_URL || 'https://vidyaos-pink.vercel.app');
  }
  return res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: `Route '${req.path}' not found on backend API service` }
  });
});

// Global Error Handler
app.use((err, req, res, next) => {
  logger.error('Unhandled server error', { error: err.message, stack: err.stack, path: req.path });
  res.status(err.status || 500).json({
    success: false,
    error: {
      code: err.code || 'INTERNAL_SERVER_ERROR',
      message: err.message || 'An unexpected server error occurred'
    }
  });
});

// Start Background Interval: Auto-Close Open Sessions
const autoCloseIntervalSeconds = parseInt(process.env.AUTO_CLOSE_CHECK_INTERVAL_SECONDS, 10) || 60;
setInterval(() => {
  attendanceService.autoCloseOpenSessions();
}, autoCloseIntervalSeconds * 1000);

// Initialize Server & Database Test
async function startServer() {
  await testConnection();

  // Ensure compatibility views (exams, exam_scores, assignments, etc.) exist across MySQL 8.x
  try {
    const { ensureCompatibilityViews } = require('./src/config/db');
    if (typeof ensureCompatibilityViews === 'function') {
      await ensureCompatibilityViews();
    }
  } catch (err) {
    logger.warn(`Failed to auto-create compatibility views: ${err.message}`);
  }

  // Automatically synchronize active academic session & run semester promotion on startup
  try {
    const syncRes = await sessionService.syncAcademicSession();
    logger.info(`Academic Session automated & active: [${syncRes.active_session}]`);
    const promoRes = await promotionEngineService.checkAndRunAutomatedSemesterPromotion();
    if (promoRes.executed) {
      logger.info(`Autonomous Semester Promotion executed for ${promoRes.active_term}: ${promoRes.promoted_count} promoted, ${promoRes.graduated_count} graduated.`);
    }
  } catch (err) {
    logger.warn(`Failed to auto-sync academic session or run promotion: ${err.message}`);
  }

  // Periodic hourly check to auto-roll semester at midnight on boundary dates (July 1 & Jan 1)
  setInterval(async () => {
    try {
      await sessionService.syncAcademicSession();
      await promotionEngineService.checkAndRunAutomatedSemesterPromotion();
    } catch (e) {
      // background silent catch
    }
  }, 3600000);

  // Automatically ensure standard institutional departments exist
  try {
    await departmentService.ensureHardcodedDepartments();
  } catch (err) {
    logger.warn(`Failed to auto-seed departments: ${err.message}`);
  }

  // Ensure syllabus_scheme column exists (safe migration)
  try {
    await curriculumService.ensureSyllabusSchemeColumn();
  } catch (err) {
    logger.warn(`Failed to migrate syllabus_scheme column: ${err.message}`);
  }

  // Ensure UBTER student identifiers columns exist (registration_no, class_roll_no)
  try {
    await studentMigrationService.ensureStudentColumns();
    await studentMigrationService.ensureOtpAndPhoneColumns();
  } catch (err) {
    logger.warn(`Failed to migrate student columns: ${err.message}`);
  }

  // Ensure IoT presence, department enrollments & attendance corrections schema exists
  try {
    await iotMigrationService.ensureIotAndCorrectionTables();
  } catch (err) {
    logger.warn(`Failed to migrate IoT and correction tables: ${err.message}`);
  }

  // Ensure teaching_groups columns (subject_short_name, deleted_at) exist and TRASH status supported
  try {
    const teachingGroupModel = require('./src/models/teachingGroupModel');
    await teachingGroupModel.ensureColumns();
  } catch (err) {
    logger.warn(`Failed to auto-migrate teaching_groups columns: ${err.message}`);
  }

  // Auto-generate Google Classroom style banners for any teaching groups missing them
  try {
    const { backfillClassroomThemes } = require('./src/utils/classroomThemeGenerator');
    const { query } = require('./src/config/db');
    await backfillClassroomThemes(query);
  } catch (err) {
    logger.warn(`Failed to backfill classroom themes: ${err.message}`);
  }

  // Bootstrap or synchronize administrator from environment (Render/Cloud initial setup)
  try {
    await adminBootstrapService.bootstrap();
  } catch (err) {
    logger.warn(`Failed to bootstrap administrator from environment: ${err.message}`);
  }

  const serverInstance = app.listen(PORT, '0.0.0.0', () => {
    logger.info(`College Attendance System Backend running:`);
    logger.info(`  ➜ Local:   http://localhost:${PORT}`);
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const net of ifaces[name] || []) {
        if (net.family === 'IPv4' && !net.internal) {
          logger.info(`  ➜ Network: http://${net.address}:${PORT} (${name})`);
        }
      }
    }
    logger.info(`REST API Base URL: http://localhost:${PORT}/api/v1`);
  });

  // Cloud Keep-Alive Self-Ping (Prevents Render.com free-tier 15min idle shutdown during activity)
  if (process.env.RENDER || process.env.NODE_ENV === 'production' || process.env.ENABLE_KEEPALIVE === 'true') {
    const KEEPALIVE_INTERVAL = 10 * 60 * 1000; // 10 minutes
    const httpsMod = require('https');
    setInterval(() => {
      try {
        const pingUrl = process.env.RENDER_EXTERNAL_URL
          ? `${process.env.RENDER_EXTERNAL_URL}/api/v1/health`
          : 'https://vidyaos-backend.onrender.com/api/v1/health';
        httpsMod.get(pingUrl, (res) => {
          logger.info(`[KEEPALIVE] Autonomous health self-ping status: ${res.statusCode}`);
        }).on('error', (e) => {
          logger.debug(`[KEEPALIVE] Self-ping notice: ${e.message}`);
        });
      } catch (_) {}
    }, KEEPALIVE_INTERVAL);
    logger.info('[KEEPALIVE] Autonomous self-ping keep-alive initialized (10m interval)');
  }

  // Graceful shutdown handling for Docker / Kubernetes / systemd / PM2 / Render
  const gracefulShutdown = async (signal) => {
    logger.info(`Received ${signal}. Closing MySQL pool and HTTP server gracefully...`);
    serverInstance.close(() => {
      logger.info('HTTP server closed. Exiting process.');
      process.exit(0);
    });
    setTimeout(() => {
      logger.error('Forcefully terminating server after timeout.');
      process.exit(1);
    }, 15000);
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

// Handle Uncaught Exceptions & Rejections gracefully
process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception:', { message: err.message, stack: err.stack });
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Promise Rejection:', { reason });
});

startServer();

module.exports = app;
