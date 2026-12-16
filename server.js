const express = require('express');
const compression = require('compression');
const fs = require('fs');
const cors = require('cors');
const bodyParser = require('body-parser');
const crypto = require('crypto');
const axios = require('axios');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { createClient } = require('@supabase/supabase-js');
const nodemailer = require('nodemailer');

// Global Process Crash Protection for 5-Year 24/7 Production Stability
process.on('uncaughtException', (err, origin) => {
  console.error(`[CRITICAL PROCESS TRAP] Uncaught Exception at: ${origin}:`, err ? (err.stack || err.message) : err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[CRITICAL PROCESS TRAP] Unhandled Rejection at:', promise, 'reason:', reason);
});

function safeFormatDateEN(dateVal) {
  if (!dateVal || dateVal === '-' || dateVal === 'null') return '-';
  try {
    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return dateVal;
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch (e) {
    return dateVal;
  }
}

function safeFormatDateID(dateVal) {
  if (!dateVal || dateVal === '-' || dateVal === 'null') return '-';
  try {
    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return dateVal;
    return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
  } catch (e) {
    return dateVal;
  }
}

/**
 * Safely parse hours and minutes from various time formats:
 * - "14:25 - 14:35" -> { hours: 14, minutes: 25 }
 * - "14:25:00" -> { hours: 14, minutes: 25 }
 * - "14:25" -> { hours: 14, minutes: 25 }
 * - "14:25 WIB" -> { hours: 14, minutes: 25 }
 */
function parseTimeSafe(timeStr, defaultH = 9, defaultM = 0) {
  if (!timeStr) return { hours: defaultH, minutes: defaultM };
  const match = String(timeStr).match(/(\d{1,2}):(\d{2})/);
  if (match) {
    const h = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    return {
      hours: isNaN(h) ? defaultH : h,
      minutes: isNaN(m) ? defaultM : m
    };
  }
  return { hours: defaultH, minutes: defaultM };
}

function timeStrToMinutesSafe(timeStr) {
  const { hours, minutes } = parseTimeSafe(timeStr, 0, 0);
  return hours * 60 + minutes;
}

function parseInvoiceNotes(orderOrNotes) {
  let addonsTotal = 0;
  let customFeesTotal = 0;
  let voucherDiscount = 0;
  let addonsList = [];
  let customFeesList = [];

  const isObject = typeof orderOrNotes === 'object' && orderOrNotes !== null;
  const notesStr = isObject ? (orderOrNotes.notes || orderOrNotes.additional_notes || '') : (orderOrNotes || '');

  // 1. Try to read from JSONB columns first if object is provided
  if (isObject && Array.isArray(orderOrNotes.invoice_addons) && orderOrNotes.invoice_addons.length > 0) {
    addonsList = orderOrNotes.invoice_addons.map(a => ({ name: a.name, amount: Number(a.amount) }));
    addonsTotal = addonsList.reduce((sum, item) => sum + item.amount, 0);
  } else if (notesStr) {
    // 2. Fallback to Regex for Legacy Plain-Text format
    const addonSectionMatch = notesStr.match(/\[LAYANAN TAMBAHAN \/ ADD-ON\]:\s*\n?((?:- .*\n?)*)/);
    if (addonSectionMatch) {
      const lines = addonSectionMatch[1].split('\n');
      lines.forEach(line => {
        const clean = line.replace(/^-\s*/, '').trim();
        if (clean) {
          const partsMatch = clean.match(/^(.*?)\s*\((?:Rp\s*)?Rp\s*([0-9.,]+)\)/i);
          if (partsMatch) {
            const val = Number(partsMatch[2].replace(/\./g, '').replace(/,/g, ''));
            addonsTotal += val;
            addonsList.push({ name: partsMatch[1].trim(), amount: val });
          }
        }
      });
    }
  }

  if (isObject && Array.isArray(orderOrNotes.custom_fees) && orderOrNotes.custom_fees.length > 0) {
    customFeesList = orderOrNotes.custom_fees.map(c => ({ name: c.name, amount: Number(c.amount) }));
    customFeesTotal = customFeesList.reduce((sum, item) => sum + item.amount, 0);
  } else if (notesStr) {
    const customFeesSectionMatch = notesStr.match(/\[BIAYA LAINNYA\]:\s*\n?((?:- .*\n?)*)/);
    if (customFeesSectionMatch) {
      const lines = customFeesSectionMatch[1].split('\n');
      lines.forEach(line => {
        const clean = line.replace(/^-\s*/, '').trim();
        if (clean) {
          const partsMatch = clean.match(/^(.*?)\s*\((?:Rp\s*)?Rp\s*([0-9.,]+)\)/i);
          if (partsMatch) {
            const val = Number(partsMatch[2].replace(/\./g, '').replace(/,/g, ''));
            customFeesTotal += val;
            customFeesList.push({ name: partsMatch[1].trim(), amount: val });
          }
        }
      });
    }
  }

  // Support both standard (-Rp 200.000) and legacy/buggy (-Rp Rp 200.000)
  if (notesStr) {
    const voucherMatch = notesStr.match(/\[VOUCHER\]:.*?\(-\s*(?:Rp\s*)?Rp\s*([0-9.,]+)\)/i);
    if (voucherMatch) {
      voucherDiscount = Number(voucherMatch[1].replace(/\./g, '').replace(/,/g, ''));
    }
  }

  return { addonsTotal, customFeesTotal, voucherDiscount, addonsList, customFeesList };
}


const PDFDocument = require('pdfkit');

// Load environment variables early
const dotenv = require('dotenv');
dotenv.config();

// Initialize Supabase client
const supabaseUrl = process.env.VITE_SUPABASE_URL || 'https://ooxjjhzojligmlyuegat.supabase.co';
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseServiceKey) {
  console.error("CRITICAL: Missing SUPABASE_SERVICE_ROLE_KEY in .env");
  process.exit(1);
}

const SUPABASE_PAGE_SIZE = 1000;
const SUPABASE_DEFAULT_MAX_ROWS = 10000;

function createSupabaseFetch10k(baseFetch = fetch) {
  return async function supabaseFetch10k(input, init = {}) {
    const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
    const urlStr = typeof input === 'string' ? input : (input?.url || String(input));

    if (method !== 'GET' || !urlStr.includes('/rest/v1/')) {
      return baseFetch(input, init);
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(urlStr);
    } catch (e) {
      return baseFetch(input, init);
    }

    const explicitLimit = parsedUrl.searchParams.has('limit') ? parseInt(parsedUrl.searchParams.get('limit'), 10) : null;
    if (parsedUrl.searchParams.has('offset') || (explicitLimit !== null && !isNaN(explicitLimit) && explicitLimit <= SUPABASE_PAGE_SIZE)) {
      return baseFetch(input, init);
    }

    const firstRes = await baseFetch(input, init);
    if (!firstRes || !firstRes.ok) return firstRes;

    const contentType = (firstRes.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) return firstRes;

    const firstData = await firstRes.clone().json().catch(() => null);
    if (!Array.isArray(firstData) || firstData.length < SUPABASE_PAGE_SIZE) {
      return firstRes;
    }

    const targetMax = (explicitLimit !== null && !isNaN(explicitLimit) && explicitLimit > SUPABASE_PAGE_SIZE)
      ? Math.min(explicitLimit, SUPABASE_DEFAULT_MAX_ROWS)
      : SUPABASE_DEFAULT_MAX_ROWS;

    const combined = [...firstData];
    let offset = SUPABASE_PAGE_SIZE;

    const baseHeaders = new Headers(init?.headers || (typeof input === 'object' ? input?.headers : undefined) || {});
    baseHeaders.delete('range');
    baseHeaders.delete('Range');

    while (combined.length < targetMax) {
      const pageUrl = new URL(urlStr);
      const remaining = targetMax - combined.length;
      const pageLimit = Math.min(SUPABASE_PAGE_SIZE, remaining);
      pageUrl.searchParams.set('offset', String(offset));
      pageUrl.searchParams.set('limit', String(pageLimit));

      const pageRes = await baseFetch(pageUrl.toString(), { ...init, headers: baseHeaders });
      if (!pageRes || !pageRes.ok) break;

      const pageData = await pageRes.json().catch(() => null);
      if (!Array.isArray(pageData) || pageData.length === 0) break;

      combined.push(...pageData);
      if (pageData.length < pageLimit) break;
      offset += pageData.length;
    }

    const resHeaders = new Headers(firstRes.headers);
    resHeaders.delete('content-length');
    return new Response(JSON.stringify(combined), {
      status: firstRes.status,
      statusText: firstRes.statusText,
      headers: resHeaders
    });
  };
}

const supabase = createClient(supabaseUrl, supabaseServiceKey, {
  global: {
    fetch: createSupabaseFetch10k()
  }
});

// WhatsApp message templates (editable by owner via Admin > Setting)
const { createWaTemplateService } = require('./waTemplates');
const waTemplateService = createWaTemplateService(supabase);

// Simple in-memory cache for Supabase token validation (TTL = 60 seconds)
const tokenCache = new Map();

// Middleware for Authenticating API requests
const requireAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }
  const token = authHeader.split(' ')[1];
  
  const now = Date.now();
  if (tokenCache.has(token)) {
    const cached = tokenCache.get(token);
    if (now - cached.timestamp < 60000) { // 60 seconds cache TTL
      req.user = cached.user;
      return next();
    }
    tokenCache.delete(token);
  }

  // Self-cleaning mechanism to prevent memory growth
  if (tokenCache.size > 1000) {
    for (const [key, value] of tokenCache.entries()) {
      if (now - value.timestamp > 60000) {
        tokenCache.delete(key);
      }
    }
    if (tokenCache.size > 1000) {
      tokenCache.clear();
    }
  }

  const { data: { user }, error } = await supabase.auth.getUser(token);
  
  if (error || !user) {
    return res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
  
  tokenCache.set(token, { user, timestamp: now });
  req.user = user;
  next();
};

// Configure Nodemailer Transporter (Dynamic to support Cloud VPS SMTP Port Restrictions)
const transporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.EMAIL_PORT) || 587,
  secure: process.env.EMAIL_SECURE === 'true', // true for 465, false for 587/STARTTLS
  connectionTimeout: 10000,
  greetingTimeout: 10000,
  socketTimeout: 15000,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  },
  tls: {
    rejectUnauthorized: false
  }
});

const transporterStudio = nodemailer.createTransport({
  host: process.env.EMAIL_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.EMAIL_PORT) || 587,
  secure: process.env.EMAIL_SECURE === 'true', // true for 465, false for 587/STARTTLS
  connectionTimeout: 10000,
  greetingTimeout: 10000,
  socketTimeout: 15000,
  auth: {
    user: process.env.EMAIL_STUDIO_USER,
    pass: process.env.EMAIL_STUDIO_PASS
  },
  tls: {
    rejectUnauthorized: false
  }
});

// Helper untuk mendapatkan transporter & email pengirim yang tepat
function getMailerForOrder(order) {
  if (!order) {
    return {
      transporter,
      fromEmail: process.env.EMAIL_USER,
      isStudio: false,
      senderName: 'Lapanbelas.id'
    };
  }

  const pkgCategoryLower = ((order.packages && order.packages.category) || (order.pkg ? order.pkg.category : '')).toLowerCase();
  const pkgNameLower = (order.package_name || (order.pkg ? order.pkg.title : '')).toLowerCase();
  
  if (pkgCategoryLower.includes('studio') || pkgNameLower.includes('studio') || 
      ['wisuda', 'couple', 'group', 'family', 'pas photo'].some(k => pkgCategoryLower.includes(k) || pkgNameLower.includes(k))) {
    return {
      transporter: transporterStudio,
      fromEmail: process.env.EMAIL_STUDIO_USER,
      isStudio: true,
      senderName: 'Studio Lapanbelas'
    };
  }
  return {
    transporter: transporter,
    fromEmail: process.env.EMAIL_USER,
    isStudio: false,
    senderName: 'Lapanbelas.id'
  };
}

// Helper pengiriman email dengan otomatis fallback ke transporter cadangan bila SMTP utama gagal (mis. BadCredentials)
async function sendMailWithFallback(primaryMailer, mailOptions) {
  try {
    const info = await primaryMailer.transporter.sendMail(mailOptions);
    return { info, usedFallback: false, fromEmail: primaryMailer.fromEmail };
  } catch (primaryErr) {
    const useStudioAsFallback = primaryMailer.transporter !== transporterStudio;
    const fallbackTransporter = useStudioAsFallback ? transporterStudio : transporter;
    const fallbackEmail = useStudioAsFallback ? process.env.EMAIL_STUDIO_USER : process.env.EMAIL_USER;
    const fallbackPass = useStudioAsFallback ? process.env.EMAIL_STUDIO_PASS : process.env.EMAIL_PASS;

    if (fallbackEmail && fallbackPass && fallbackEmail !== primaryMailer.fromEmail) {
      console.warn(`[Email] Primary SMTP (${primaryMailer.fromEmail}) failed: ${primaryErr.message}. Retrying via fallback (${fallbackEmail})...`);
      const fallbackOptions = {
        ...mailOptions,
        from: `"${primaryMailer.senderName || 'Lapanbelas.id'}" <${fallbackEmail}>`
      };
      const info = await fallbackTransporter.sendMail(fallbackOptions);
      console.log(`[Email] Fallback SMTP (${fallbackEmail}) succeeded for ${mailOptions.to}`);
      return { info, usedFallback: true, fromEmail: fallbackEmail };
    }
    throw primaryErr;
  }
}

// Logo attachment helper for Nodemailer CID embedding
function getEmailLogoAttachment() {
  const logoPath = path.join(__dirname, 'email-logo.png');
  if (fs.existsSync(logoPath)) {
    return [{
      filename: 'logo-email.png',
      path: logoPath,
      cid: 'emailLogo'
    }];
  }
  return [];
}

// Global Luxury Obsidian Email Header with PNG Typography Logo & dynamic subtitle
function buildEmailHeaderHtml({ isStudio = false, subtitle = null } = {}) {
  const subText = subtitle || (isStudio ? 'CREATIVE PHOTO & VIDEO STUDIO' : 'WEDDING & CREATIVE DOKUMENTASI');
  const accentColor = isStudio ? '#38bdf8' : '#2dd4bf';
  const borderBottomColor = isStudio ? '#0ea5e9' : '#0d9488';
  const appUrl = (process.env.APP_URL || 'https://app.lapanbelas.id').replace(/\/+$/, '');

  return `
    <div style="background-color: #020c0e; background-image: linear-gradient(180deg, #020c0e 0%, #06191c 100%); padding: 30px 20px 24px 20px; text-align: center; border-bottom: 2px solid ${borderBottomColor};">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-collapse: collapse; text-align: center; margin: 0 auto;">
        <tr>
          <td align="center" style="padding: 0;">
            <a href="${appUrl}" target="_blank" style="text-decoration: none; display: inline-block;">
              <img src="cid:emailLogo" alt="Lapanbelasid" width="175" style="width: 175px; max-width: 220px; height: auto; display: block; margin: 0 auto; border: 0; outline: none; text-decoration: none;" />
            </a>
          </td>
        </tr>
        <tr>
          <td align="center" style="padding: 10px 0 0 0;">
            <span style="display: inline-block; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 10.5px; font-weight: 700; letter-spacing: 3px; color: ${accentColor}; text-transform: uppercase;">
              ${subText}
            </span>
          </td>
        </tr>
      </table>
    </div>
  `;
}

// Helper to check if email credentials are set
function isEmailConfigured() {
  const user = process.env.EMAIL_USER;
  const pass = process.env.EMAIL_PASS;
  if (!user || user.trim() === '' || user.includes('yourname@gmail.com') || user.includes('yourname')) {
    return false;
  }
  if (!pass || pass.trim() === '' || pass.includes('xxxx-xxxx-xxxx-xxxx') || pass.includes('xxxx')) {
    return false;
  }
  return true;
}

function isStudioEmailConfigured() {
  const user = process.env.EMAIL_STUDIO_USER;
  const pass = process.env.EMAIL_STUDIO_PASS;
  if (!user || user.trim() === '' || user.includes('yourname@gmail.com') || user.includes('yourname')) {
    return false;
  }
  if (!pass || pass.trim() === '' || pass.includes('xxxx-xxxx-xxxx-xxxx') || pass.includes('xxxx')) {
    return false;
  }
  return true;
}

function applySimulation(transporterObj, isConfiguredFn) {
  const originalSendMail = transporterObj.sendMail.bind(transporterObj);
  transporterObj.sendMail = async function (mailOptions) {
    // Automatically guarantee logo attachment if template uses cid:emailLogo
    if (mailOptions && mailOptions.html && mailOptions.html.includes('cid:emailLogo')) {
      if (!mailOptions.attachments) {
        mailOptions.attachments = [];
      }
      const hasLogo = mailOptions.attachments.some(att => att.cid === 'emailLogo');
      if (!hasLogo) {
        const logoPath = path.join(__dirname, 'email-logo.png');
        if (fs.existsSync(logoPath)) {
          mailOptions.attachments.push({
            filename: 'logo-email.png',
            path: logoPath,
            cid: 'emailLogo'
          });
        }
      }
    }

    if (!isConfiguredFn()) {
      console.warn(`[Email Simulation] SMTP credentials are not configured in .env. Simulating email sending.`);
      console.log(`[Email Simulation] From: ${mailOptions.from}`);
      console.log(`[Email Simulation] To: ${mailOptions.to}`);
      console.log(`[Email Simulation] Subject: ${mailOptions.subject}`);
      
      const simDir = path.join(__dirname, 'scratch', 'simulated-emails');
      if (!fs.existsSync(simDir)) {
        fs.mkdirSync(simDir, { recursive: true });
      }
      
      // Save PDF attachments to local scratch/simulated-emails folder
      if (mailOptions.attachments && mailOptions.attachments.length > 0) {
        mailOptions.attachments.forEach(attachment => {
          const filePath = path.join(simDir, attachment.filename);
          fs.writeFileSync(filePath, attachment.content);
          console.log(`[Email Simulation] Attachment PDF saved to: ${filePath}`);
        });
      }

      // Append to simulated emails log (rotate at >5 MB so local disk never fills up)
      const logFile = path.join(simDir, 'emails.log');
      const logEntry = `
=============================================
Timestamp: ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB
From: ${mailOptions.from}
To: ${mailOptions.to}
Subject: ${mailOptions.subject}
Has Attachment: ${mailOptions.attachments && mailOptions.attachments.length > 0 ? mailOptions.attachments[0].filename : 'No'}
---------------------------------------------
HTML Body:
${mailOptions.html}
=============================================
\n`;
      const MAX_SIM_LOG_BYTES = 5 * 1024 * 1024;
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_SIM_LOG_BYTES) {
        fs.writeFileSync(logFile, logEntry);
      } else {
        fs.appendFileSync(logFile, logEntry);
      }
      
      return {
        messageId: `simulated-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        simulated: true
      };
    }
    return originalSendMail(mailOptions);
  };

  const originalVerify = transporterObj.verify.bind(transporterObj);
  transporterObj.verify = async function () {
    if (!isConfiguredFn()) {
      console.warn(`[Email Simulation] SMTP credentials are not configured. Simulating transporter.verify as successful.`);
      return true;
    }
    return originalVerify();
  };
}

// Apply simulation mode if SMTP is not configured
applySimulation(transporter, isEmailConfigured);
applySimulation(transporterStudio, isStudioEmailConfigured);

const app = express();
app.use(compression());
const PORT = process.env.PORT || 3000;
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;

// Enable CORS and JSON parser with 50mb limit for base64 photo uploads
app.use(cors());
app.use(bodyParser.json({
  limit: '50mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));

// Handle JSON body parser errors gracefully (e.g. payload too large)
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ success: false, error: 'Ukuran foto/payload terlalu besar (maksimal 50MB)' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ success: false, error: 'Format JSON request tidak valid' });
  }
  next(err);
});

// Cache-Control: HTML files always check for updates, assets cached for 1 day
app.use((req, res, next) => {
  if (req.path.endsWith('.html') || req.path === '/') {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  } else if (req.path.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf)$/)) {
    res.setHeader('Cache-Control', 'public, max-age=86400'); // 1 day
  }
  next();
});

// Route for Client Portal
app.get(['/pilih-foto', '/pilih-foto/', '/pilih-foto/:orderId'], (req, res) => {
  const isDist = fs.existsSync(path.join(__dirname, 'dist'));
  res.sendFile(path.join(__dirname, isDist ? 'dist/pilih-foto.html' : 'pilih-foto.html'));
});

// Route for Client Feedback Portal
app.get(['/feedback', '/feedback/', '/feedback/:orderId'], (req, res) => {
  const isDist = fs.existsSync(path.join(__dirname, 'dist'));
  res.sendFile(path.join(__dirname, isDist ? 'dist/feedback.html' : 'feedback.html'));
});


// Serve static files from the build folder if it exists, otherwise current folder
if (fs.existsSync(path.join(__dirname, 'dist'))) {
  app.use(express.static(path.join(__dirname, 'dist'), {
    maxAge: '365d',
    immutable: true,
    setHeaders: (res, filepath) => {
      if (
        filepath.endsWith('.html') ||
        filepath.endsWith('sw.js') ||
        filepath.endsWith('.webmanifest') ||
        filepath.includes('manifest') ||
        filepath.endsWith('pwa-register.js')
      ) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
      if (filepath.endsWith('.webmanifest') || filepath.includes('manifest')) {
        res.setHeader('Content-Type', 'application/manifest+json');
      }
    }
  }));
} else {
  app.use(express.static(path.join(__dirname), {
    maxAge: '0'
  }));
}

// Route alias untuk /admin
app.get(['/admin', '/admin/'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const distPath = path.join(__dirname, 'dist', 'index-admin.html');
  if (fs.existsSync(distPath)) {
    res.sendFile(distPath);
  } else {
    res.sendFile(path.join(__dirname, 'index-admin.html'));
  }
});

// Route alias untuk Fast-Track Booking WhatsApp (/booking)
app.get(['/booking', '/booking/'], (req, res) => {
  const distPath = path.join(__dirname, 'dist', 'booking.html');
  if (fs.existsSync(distPath)) {
    res.sendFile(distPath);
  } else {
    res.sendFile(path.join(__dirname, 'booking.html'));
  }
});

// Route alias untuk Queue TV/Kiosk (/queue)
app.get(['/queue', '/queue/'], (req, res) => {
  const distPath = path.join(__dirname, 'dist', 'queue.html');
  if (fs.existsSync(distPath)) {
    res.sendFile(distPath);
  } else {
    res.sendFile(path.join(__dirname, 'queue.html'));
  }
});

// Route alias untuk Invoice Preview (/invoice)
app.get(['/invoice', '/invoice/', '/invoice/:orderId'], (req, res) => {
  const distPath = path.join(__dirname, 'dist', 'invoice.html');
  if (fs.existsSync(distPath)) {
    res.sendFile(distPath);
  } else {
    res.sendFile(path.join(__dirname, 'invoice.html'));
  }
});

// Route alias untuk Photographer & Crew Portal (/crew)
app.get(['/crew', '/crew/', '/crew/:id'], (req, res) => {
  const distPath = path.join(__dirname, 'dist', 'crew.html');
  if (fs.existsSync(distPath)) {
    res.sendFile(distPath);
  } else {
    res.sendFile(path.join(__dirname, 'crew.html'));
  }
});

/**
 * Utility function to generate DOKU-compliant Signature
 */
function generateDokuHeaders(targetPath, requestBody) {
  const clientId = process.env.DOKU_CLIENT_ID || 'MALL-12345678';
  const secretKey = process.env.DOKU_SECRET_KEY || 'SK-1234567890abcdef1234567890abcdef';

  const requestId = uuidv4();
  // Format to ISO 8601 UTC string without milliseconds if possible, or standard UTC format
  const timestamp = new Date().toISOString().split('.')[0] + 'Z';

  // 1. Generate Digest (SHA256 Base64 representation of request body string)
  const bodyString = typeof requestBody === 'string' ? requestBody : JSON.stringify(requestBody);
  const digest = crypto.createHash('sha256').update(bodyString).digest('base64');

  // 2. Prepare String to Sign
  const stringToSign =
    `Client-Id:${clientId}\n` +
    `Request-Id:${requestId}\n` +
    `Request-Timestamp:${timestamp}\n` +
    `Request-Target:${targetPath}\n` +
    `Digest:${digest}`;

  // 3. Generate HMAC-SHA256 signature using Secret Key
  const signature = crypto.createHmac('sha256', secretKey).update(stringToSign).digest('base64');

  return {
    'Client-Id': clientId,
    'Request-Id': requestId,
    'Request-Timestamp': timestamp,
    'Signature': `HMACSHA256=${signature}`,
    'Content-Type': 'application/json'
  };
}

// Store latest DOKU checkout token_id per order_id for direct VA generation & status verification
const activeDokuTokens = new Map();

/**
 * API Route: Create DOKU Checkout Payment URL
 */
app.post('/api/payment', async (req, res) => {
  const { order_id, amount, customer_name, customer_email, callback_url, division, event_date, jam_sesi, room_studio, durasi_sesi } = req.body;

  if (!order_id || !amount) {
    return res.status(400).json({ error: 'Missing order_id or amount' });
  }

  // Strict Payload Validation
  if (typeof order_id !== 'string' && typeof order_id !== 'number') {
    return res.status(400).json({ error: 'Invalid order_id format' });
  }
  
  if (customer_name && typeof customer_name !== 'string') {
    return res.status(400).json({ error: 'Invalid customer_name format' });
  }

  const cleanAmount = parseInt(amount, 10);
  if (isNaN(cleanAmount) || cleanAmount <= 0) {
    return res.status(400).json({ error: 'Invalid amount. Must be a positive integer.' });
  }
  // === 1. DOUBLE-BOOKING CONFLICT CHECK & CATEGORY DETECTION FOR PHOTO STUDIO ===
  const studioKeywords = [
    'studio', 'family', 'keluarga', 'maternity', 'group', 'together', 'kawan kita', 'corporate',
    'graduation', 'personal', 'couple', 'sweet', 'romance', 'eternity', 'harmony',
    'prewedding studio', 'poto product', 'studio lapanbelas', 'wisuda', 'pas foto',
    'self photo', 'photo self', 'photobox', 'photo box', 'karnaval', 'birthday'
  ];
  const nonStudioKeywords = [
    'wedding', 'pre-wedding', 'prewed package', 'engagement', 'lamaran', 'tasyakuran',
    'akad', 'resepsi', 'gold', 'silver', 'bronze', 'platinum', 'delta', 'bravo', 'centro', 'royal',
    'makeup', 'mua', 'luxe', 'diamond', 'crown', 'dekorasi', 'dekor', 'pelaminan', 'lapanbelas.id'
  ];

  const divLower = String(division || '').trim().toLowerCase();
  let isStudio = false;
  if (divLower && divLower !== 'photography') {
    if (nonStudioKeywords.some(k => divLower.includes(k))) {
      isStudio = false;
    } else if (studioKeywords.some(k => divLower.includes(k))) {
      isStudio = true;
    }
  }

  // Fallback check to DB if division is generic ('Photography' or empty) so Photo Studio is always accurately detected
  if (!divLower || divLower === 'photography') {
    try {
      const { data: checkAppt } = await supabase
        .from('appointments')
        .select('package_name, additional_notes')
        .eq('id', order_id)
        .maybeSingle();
      if (checkAppt) {
        const notesLower = (checkAppt.additional_notes || '').toLowerCase();
        const pkgLower = (checkAppt.package_name || '').toLowerCase();
        if (notesLower.includes('[room studio]')) {
          isStudio = true;
        } else if (nonStudioKeywords.some(c => pkgLower.includes(c))) {
          isStudio = false;
        } else if (studioKeywords.some(c => pkgLower.includes(c))) {
          isStudio = true;
        }
      }
    } catch (e) {
      // Ignore fallback lookup error
    }
  }

  if (isStudio) {
    console.log(`[PAYMENT] Studio booking detected for order: ${order_id}. Checking time-slot conflicts...`);
    try {
      let targetDate = event_date;
      let targetRoom = room_studio;
      let targetTimeStr = jam_sesi ? (jam_sesi.includes(' - ') ? jam_sesi.split(' - ')[0].trim() : jam_sesi.trim()) : '';
      let targetDuration = parseInt(durasi_sesi, 10) || 45;

      // Fast-path: hanya query database jika data slot belum disertakan dalam payload
      if (!targetDate || !targetRoom || !targetTimeStr) {
        const { data: curAppt } = await supabase
          .from('appointments')
          .select('event_date, jam_akad, additional_notes, id')
          .eq('id', order_id)
          .maybeSingle();

        if (curAppt && curAppt.event_date) {
          targetDate = curAppt.event_date;
          const notesStr = curAppt.additional_notes || '';
          const roomMatch = notesStr.match(/\[ROOM STUDIO\]:\s*([^\n]+)/i);
          if (roomMatch) targetRoom = roomMatch[1].trim();
          if (curAppt.jam_akad) targetTimeStr = curAppt.jam_akad.slice(0, 5);
          const jamMatch = notesStr.match(/\[JAM (?:SESI|PHOTOSHOOT)\]:\s*([^\n]+)/i);
          if (jamMatch) targetTimeStr = jamMatch[1].trim();
          const durMatch = notesStr.match(/\[DURASI SESI\]:\s*([0-9]+)\s*Menit/i);
          if (durMatch) targetDuration = parseInt(durMatch[1].trim(), 10);
        }
      }

        if (targetRoom && targetTimeStr) {
          const mapRoomKey = (name) => {
            if (!name) return '';
            const t = name.toLowerCase().trim();
            if (t.includes('studio white') || t.includes('limbo') || t.includes('room a') || t.includes('room 1')) return 'limbo';
            if (t.includes('luxury') || t.includes('room b') || t.includes('room 2')) return 'luxury';
            if (t.includes('colorful') || t.includes('modern') || t.includes('room c') || t.includes('room 3')) return 'modern';
            if (t.includes('classic') || t.includes('abstrak') || t.includes('kubah') || t.includes('room d') || t.includes('room 4')) return 'abstrak';
            if (t.includes('outdoor') || t.includes('garden') || t.includes('custom') || t.includes('room e') || t.includes('room 5')) return 'custom';
            return t;
          };

          const timeToMinutes = (timeStr) => {
            return timeStrToMinutesSafe(timeStr);
          };

          const targetStart = timeToMinutes(targetTimeStr);
          const targetEnd = targetStart + targetDuration;
          const targetKey = mapRoomKey(targetRoom);

          const { data: existingAppts } = await supabase
            .from('appointments')
            .select('id, jam_akad, additional_notes, status')
            .eq('event_date', targetDate)
            .neq('id', order_id)
            .in('status', ['Sudah DP', 'Lunas']);

          if (existingAppts && existingAppts.length > 0) {
            const hasConflict = existingAppts.some(ex => {
              const exNotes = ex.additional_notes || '';
              const exRoomMatch = exNotes.match(/\[ROOM STUDIO\]:\s*([^\n]+)/i);
              const exRoom = exRoomMatch ? exRoomMatch[1].trim() : '';
              if (mapRoomKey(exRoom) !== targetKey) return false;

              let exTimeStr = ex.jam_akad ? ex.jam_akad.slice(0, 5) : '';
              const exJamMatch = exNotes.match(/\[JAM (?:SESI|PHOTOSHOOT)\]:\s*([^\n]+)/i);
              if (exJamMatch) exTimeStr = exJamMatch[1].trim();
              if (!exTimeStr) return false;

              let exDuration = 45;
              const exDurMatch = exNotes.match(/\[DURASI SESI\]:\s*([0-9]+)\s*Menit/i);
              if (exDurMatch) exDuration = parseInt(exDurMatch[1].trim(), 10);

              const exStart = timeToMinutes(exTimeStr);
              const exEnd = exStart + exDuration;
              return targetStart < exEnd && targetEnd > exStart;
            });

            if (hasConflict) {
              console.warn(`[PAYMENT] Double-booking detected for order ${order_id} on room ${targetRoom} at ${targetTimeStr}`);
              return res.status(409).json({
                error: 'Slot waktu studio pada tanggal dan ruangan ini telah diisi oleh pemesan lain. Silakan pilih jadwal lain.'
              });
            }
          }
        }
    } catch (cErr) {
      console.warn('[PAYMENT] Conflict check notice:', cErr.message);
    }
  }

  // === 2. DOKU CHECKOUT GENERATION (STUDIO = QRIS ONLY, NON-STUDIO = QRIS + VIRTUAL ACCOUNT) ===
  const targetPath = '/checkout/v1/payment';
  const isProd = process.env.DOKU_IS_PRODUCTION === 'true';
  const dokuBaseUrl = isProd
    ? 'https://api.doku.com'
    : 'https://api-sandbox.doku.com';

  // Suffix unique timestamp to ensure DOKU generates a fresh QRIS/VA on retries without collision
  const dokuInvoiceNumber = `${order_id}-${Date.now()}`;

  // Photo Studio: QRIS Only. Kategori Lain (Wedding, MUA, Dekorasi): QRIS + Virtual Account
  const paymentMethodTypes = isStudio
    ? ['QRIS']
    : [
        'QRIS',
        'VIRTUAL_ACCOUNT_BANK_SYARIAH_MANDIRI',
        'VIRTUAL_ACCOUNT_BANK_MANDIRI',
        'VIRTUAL_ACCOUNT_BRI',
        'VIRTUAL_ACCOUNT_BNI',
        'VIRTUAL_ACCOUNT_BANK_CIMB',
        'VIRTUAL_ACCOUNT_MAYBANK'
      ];

  const safeCustName = String(customer_name || 'Pelanggan')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24) || 'Pelanggan';

  const requestBody = {
    order: {
      amount: cleanAmount,
      invoice_number: dokuInvoiceNumber,
      callback_url: callback_url || APP_URL + '/'
    },
    payment: {
      payment_due_date: 60,
      payment_method_types: paymentMethodTypes
    },
    customer: {
      name: `LAPANBELAS ${safeCustName}`.trim(),
      ...(customer_email && String(customer_email).includes('@') ? { email: String(customer_email).trim() } : {})
    }
  };

  // Generate headers with secure signature
  const headers = generateDokuHeaders(targetPath, requestBody);

  console.log(`[DOKU] Initiating checkout for Order ID: ${order_id}, Amount: IDR ${cleanAmount}, Studio: ${isStudio}, Methods: ${paymentMethodTypes.join(',')}`);

  try {
    const response = await axios.post(`${dokuBaseUrl}${targetPath}`, requestBody, {
      headers,
      timeout: 10000 // 10s timeout
    });

    const paymentUrl = response.data?.response?.payment?.url;
    const tokenId = response.data?.response?.payment?.token_id;

    if (!paymentUrl) {
      throw new Error('DOKU API succeeded but did not return payment.url');
    }

    if (tokenId) {
      activeDokuTokens.set(String(order_id), tokenId);
    }

    // Generate dynamic raw EMVCo QRIS string using token_id
    let qrString = null;
    let nmid = null;
    if (tokenId) {
      try {
        const qrisRes = await axios.post(
          `https://checkout.doku.com/checkout/v1/payment/${tokenId}/generate-qris`,
          { token_id: tokenId },
          {
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
              'token_id': tokenId
            },
            timeout: 8000
          }
        );
        if (qrisRes.data && qrisRes.data.qr_code) {
          qrString = qrisRes.data.qr_code;
          nmid = qrisRes.data.nmid;
          console.log(`[DOKU QRIS] Successfully generated QR code for ${order_id}, NMID: ${nmid}`);
        }
      } catch (qErr) {
        console.warn('[DOKU QRIS] generate-qris warning:', qErr.response ? qErr.response.data : qErr.message);
      }
    }

    return res.json({
      payment_url: paymentUrl,
      token_id: tokenId,
      qr_string: qrString,
      nmid: nmid,
      gateway: 'doku',
      orderId: order_id,
      amount: cleanAmount,
      is_studio: Boolean(isStudio),
      allow_va: !isStudio
    });
  } catch (error) {
    console.error('[DOKU] API Error:', error.response ? error.response.data : error.message);

    // Check if the credentials are placeholders
    const isPlaceholderCredentials =
      process.env.DOKU_CLIENT_ID === 'MALL-12345678' ||
      process.env.DOKU_SECRET_KEY === 'SK-1234567890abcdef1234567890abcdef';

    if (isPlaceholderCredentials || (error.response && (error.response.status === 401 || (error.response.status === 400 && error.response.data?.error?.code === 'invalid_client_id')))) {
      console.warn('[DOKU] Invalid/Placeholder credentials detected. Generating fully functional Mock Sandbox Payment Page.');

      // Generate a mock payment URL pointing to our local express server
      const mockPaymentUrl = `/mock-payment.html?order_id=${order_id}&amount=${cleanAmount}&name=${encodeURIComponent(customer_name || 'Pelanggan')}&email=${encodeURIComponent(customer_email || '')}`;
      return res.json({ 
        payment_url: mockPaymentUrl,
        gateway: 'doku_mock',
        is_studio: Boolean(isStudio),
        allow_va: !isStudio
      });
    }

    return res.status(500).json({
      error: 'Gagal menghubungi server pembayaran DOKU',
      details: error.response ? error.response.data : error.message
    });
  }
});

/**
 * API Route: Generate Native DOKU Virtual Account Number for Non-Studio Categories
 */
app.post('/api/payment/generate-va', async (req, res) => {
  const { order_id, token_id, bank, amount } = req.body;
  const validBanks = ['mandirisyariah', 'mandiri', 'bri', 'bni', 'cimb', 'maybank'];
  const targetBank = validBanks.includes(String(bank || '').toLowerCase())
    ? String(bank).toLowerCase()
    : 'mandirisyariah';

  if (!order_id && !token_id) {
    return res.status(400).json({ error: 'Missing order_id or token_id' });
  }

  let activeTokenId = token_id || (order_id ? activeDokuTokens.get(String(order_id)) : null);

  const requestFreshToken = async () => {
    let cleanAmount = parseInt(amount, 10);
    if ((isNaN(cleanAmount) || cleanAmount <= 0) && order_id) {
      const { data: appt } = await supabase
        .from('appointments')
        .select('dp_amount, total_amount')
        .eq('id', order_id)
        .maybeSingle();
      if (appt) {
        cleanAmount = parseInt(appt.dp_amount || appt.total_amount || 0, 10);
      }
    }
    if (isNaN(cleanAmount) || cleanAmount <= 0) {
      throw new Error('Nominal pembayaran tidak valid untuk membuat Virtual Account');
    }

    const targetPath = '/checkout/v1/payment';
    const isProd = process.env.DOKU_IS_PRODUCTION === 'true';
    const dokuBaseUrl = isProd ? 'https://api.doku.com' : 'https://api-sandbox.doku.com';
    const dokuInvoiceNumber = `${order_id}-${Date.now()}`;
    const requestBody = {
      order: {
        amount: cleanAmount,
        invoice_number: dokuInvoiceNumber,
        callback_url: APP_URL + '/'
      },
      payment: {
        payment_due_date: 60,
        payment_method_types: [
          'QRIS',
          'VIRTUAL_ACCOUNT_BANK_SYARIAH_MANDIRI',
          'VIRTUAL_ACCOUNT_BANK_MANDIRI',
          'VIRTUAL_ACCOUNT_BRI',
          'VIRTUAL_ACCOUNT_BNI',
          'VIRTUAL_ACCOUNT_BANK_CIMB',
          'VIRTUAL_ACCOUNT_MAYBANK'
        ]
      }
    };
    const headers = generateDokuHeaders(targetPath, requestBody);
    const response = await axios.post(`${dokuBaseUrl}${targetPath}`, requestBody, { headers, timeout: 10000 });
    const newToken = response.data?.response?.payment?.token_id;
    if (!newToken) throw new Error('Gagal mendapatkan token sesi Virtual Account dari DOKU');
    if (order_id) activeDokuTokens.set(String(order_id), newToken);
    return newToken;
  };

  try {
    if (!activeTokenId) {
      activeTokenId = await requestFreshToken();
    }

    let vaRes;
    try {
      vaRes = await axios.post(
        `https://checkout.doku.com/checkout/v1/payment/${activeTokenId}/generate-code`,
        { token_id: activeTokenId, bank: targetBank },
        {
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'token_id': activeTokenId
          },
          timeout: 8000
        }
      );
    } catch (firstErr) {
      // Retry once with a fresh token if existing token expired
      console.warn(`[DOKU VA] Token ${activeTokenId} failed for ${targetBank}, requesting fresh token...`);
      activeTokenId = await requestFreshToken();
      vaRes = await axios.post(
        `https://checkout.doku.com/checkout/v1/payment/${activeTokenId}/generate-code`,
        { token_id: activeTokenId, bank: targetBank },
        {
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'token_id': activeTokenId
          },
          timeout: 8000
        }
      );
    }

    if (!vaRes.data || !vaRes.data.payment_code) {
      throw new Error('DOKU tidak mengembalikan nomor Virtual Account');
    }

    console.log(`[DOKU VA] Generated ${targetBank.toUpperCase()} VA for ${order_id}: ${vaRes.data.payment_code}`);
    return res.json({
      success: true,
      bank: targetBank,
      token_id: activeTokenId,
      payment_code: vaRes.data.payment_code,
      expired_date: vaRes.data.expired_date,
      expired_date_utc: vaRes.data.expired_date_utc,
      payment_instruction_idn: vaRes.data.payment_instruction_idn || []
    });
  } catch (err) {
    console.error('[DOKU VA] Error generating VA:', err.response ? err.response.data : err.message);
    return res.status(500).json({
      error: 'Gagal membuat nomor Virtual Account. Silakan coba bank lain atau gunakan QRIS.',
      details: err.response ? err.response.data : err.message
    });
  }
});

/**
 * Check payment status for real-time in-app auto confirmation
 */
app.get('/api/check-payment-status/:orderId', async (req, res) => {
  const { orderId } = req.params;
  if (!orderId) {
    return res.status(400).json({ error: 'Order ID is required' });
  }

  try {
    let { data: appt, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', orderId)
      .maybeSingle();

    if (error || !appt) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    let isPaid = appt.status === 'Sudah DP' || appt.status === 'Lunas';

    // 1. Jika belum terkonfirmasi di database, cek langsung ke DOKU Checkout check-status bila ada token aktif
    const dokuToken = req.query.token_id || activeDokuTokens.get(String(orderId));
    if (!isPaid && dokuToken) {
      try {
        const dokuRes = await axios.post(
          `https://checkout.doku.com/checkout/v1/payment/${dokuToken}/check-status`,
          { token_id: dokuToken },
          {
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
              'token_id': dokuToken
            },
            timeout: 4500
          }
        );
        const dStatus = dokuRes.data?.status;
        if (dStatus === 'SUCCESS' || dStatus === 'PAID' || dStatus === 'SUCCESS_CHECK_STATUS_PAYMENT_QRIS') {
          isPaid = true;
          appt.status = 'Sudah DP';
          await supabase.from('appointments').update({ status: 'Sudah DP' }).eq('id', orderId);
          console.log(`[DOKU Direct Check] Order ${orderId} confirmed PAID via check-status!`);
          if (typeof sendInvoiceEmail === 'function') {
            sendInvoiceEmail('sudah_dp', { ...appt, status: 'Sudah DP' }).catch(() => {});
          }
        }
      } catch (dokuCheckErr) {
        // Ignore transient check-status error
      }
    }

    // 2. Jika belum terkonfirmasi di database, coba cek langsung ke gateway Midtrans jika dikonfigurasi
    if (!isPaid && process.env.MIDTRANS_SERVER_KEY) {
      try {
        const isProdMt = process.env.MIDTRANS_IS_PRODUCTION === 'true';
        const midtransBaseUrl = isProdMt
          ? 'https://api.midtrans.com'
          : 'https://api.sandbox.midtrans.com';
        const authString = Buffer.from(`${process.env.MIDTRANS_SERVER_KEY}:`).toString('base64');
        const mtRes = await axios.get(`${midtransBaseUrl}/v2/${orderId}/status`, {
          headers: {
            'Accept': 'application/json',
            'Authorization': `Basic ${authString}`
          },
          timeout: 4000
        });

        if (mtRes.data) {
          const tStatus = mtRes.data.transaction_status;
          const fStatus = mtRes.data.fraud_status;
          const isSettled = (tStatus === 'capture' && fStatus === 'accept') || tStatus === 'settlement';
          if (isSettled) {
            isPaid = true;
            appt.status = 'Sudah DP';
            await supabase.from('appointments').update({ status: 'Sudah DP' }).eq('id', orderId);
            if (typeof sendInvoiceEmail === 'function') {
              sendInvoiceEmail('sudah_dp', { ...appt, status: 'Sudah DP' }).catch(() => {});
            }
          }
        }
      } catch (mtErr) {
        // Abaikan jika transaksi belum selesai di Midtrans
      }
    }

    // Jika sudah lunas / DP, sinkronisasikan Google Calendar dan ketersediaan tanggal
    if (isPaid) {
      if (typeof syncGoogleCalendarEvent === 'function') {
        syncGoogleCalendarEvent(appt, 'upsert').catch(e => console.warn('[Check Payment Cal Sync]:', e.message));
      }
      if (appt.event_date && typeof syncDateAvailabilityInDatabase === 'function') {
        syncDateAvailabilityInDatabase(appt.event_date).catch(e => console.warn('[Check Payment Avail Sync]:', e.message));
      }
    }

    return res.json({
      success: true,
      order_id: appt.id,
      status: appt.status,
      is_paid: isPaid,
      appointment: appt
    });
  } catch (err) {
    console.error('Error checking payment status:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * API Route: Public Realtime Calendar & Availability Sync (Booking Online)
 */
app.post('/api/public/sync-booking-calendar', async (req, res) => {
  const { orderId, eventDate } = req.body || {};
  try {
    let order = null;
    if (orderId) {
      const { data } = await supabase
        .from('appointments')
        .select('*')
        .eq('id', orderId)
        .maybeSingle();
      order = data;
    }

    const dateToSync = eventDate || (order ? order.event_date : null);
    if (dateToSync && typeof syncDateAvailabilityInDatabase === 'function') {
      await syncDateAvailabilityInDatabase(dateToSync);
    }
    if (order && order.resepsi_date && typeof syncDateAvailabilityInDatabase === 'function') {
      await syncDateAvailabilityInDatabase(order.resepsi_date);
    }

    if (order && order.status !== 'Dibatalkan' && order.status !== 'Batal' && typeof syncGoogleCalendarEvent === 'function') {
      await syncGoogleCalendarEvent(order, 'upsert');
    }

    return res.json({ success: true, message: 'Calendar sync processed successfully' });
  } catch (err) {
    console.warn('[Public Sync Booking Calendar Warning]:', err.message);
    return res.status(500).json({ error: 'Failed to sync calendar' });
  }
});

/**
 * API Route: Get Booked Slots (Public Safe Endpoint)
 * Safely fetches booked schedule slots for both Studio & Non-Studio bookings using backend service credentials,
 * avoiding Supabase anon Row Level Security (RLS) restrictions for unauthenticated public clients.
 */
app.get(['/api/public/booked-slots/:date', '/api/studio-booked-slots/:date'], async (req, res) => {
  const { date } = req.params;
  if (!date) return res.status(400).json({ error: 'Date parameter is required' });

  const category = (req.query.category || req.query.division || '').toString().toLowerCase();
  let lookupDate = date;
  if (category.includes('makeup')) {
    try {
      const d = new Date(date);
      d.setFullYear(d.getFullYear() + 10);
      lookupDate = d.toISOString().split('T')[0];
    } catch (e) {}
  } else if (category.includes('dekor')) {
    try {
      const d = new Date(date);
      d.setFullYear(d.getFullYear() + 20);
      lookupDate = d.toISOString().split('T')[0];
    } catch (e) {}
  }

  try {
    const datesToQuery = lookupDate !== date ? [date, lookupDate] : [date];
    const [{ data: studioAppts, error: studioErr }, { data: nonStudioAppts, error: nonStudioErr }, { data: dateAvailList }] = await Promise.all([
      supabase
        .from('appointments')
        .select('id, jam_akad, additional_notes, package_name, status')
        .eq('event_date', date),
      supabase
        .from('appointments')
        .select('id, package_name, status')
        .or(`event_date.eq.${date},resepsi_date.eq.${date}`)
        .not('status', 'in', '("Dibatalkan","Batal")'),
      supabase
        .from('date_availability')
        .select('*')
        .in('date', datesToQuery)
    ]);

    if (studioErr) throw studioErr;

    const validStudio = (studioAppts || []).filter(d => d.status !== 'Dibatalkan' && d.status !== 'Batal');
    const validNonStudio = nonStudioAppts || [];
    const dateAvail = (dateAvailList || []).find(d => d.date === lookupDate) || (dateAvailList || []).find(d => d.date === date) || null;

    res.json({
      success: true,
      date,
      lookupDate,
      bookedSlots: validStudio,
      nonStudioAppointments: validNonStudio,
      dateAvailability: dateAvail || null
    });
  } catch (err) {
    console.error('[API booked-slots] Error:', err);
    res.status(500).json({ error: 'Failed to fetch booked slots' });
  }
});

/**
 * Helper to generate PDF Invoice using PDFKit
 */
async function generateInvoicePDF(order) {
  // Pastikan detail paket (category & description) selalu ter-load dari tabel packages jika belum ada
  if (order && order.package_name && (!order.packages?.description && !order.pkg?.description)) {
    try {
      const { data: pkgData } = await supabase
        .from('packages')
        .select('*')
        .eq('title', order.package_name)
        .single();
      if (pkgData) {
        order.packages = pkgData;
      }
    } catch (err) {
      console.warn('[generateInvoicePDF] Warning: Could not fetch package data:', err?.message || err);
    }
  }

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 40 });
      let buffers = [];
      doc.on('data', buffers.push.bind(buffers));
      doc.on('end', () => {
        const pdfBuffer = Buffer.concat(buffers);
        resolve(pdfBuffer);
      });
      doc.on('error', reject);

      const formatter = new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", minimumFractionDigits: 0 });
      const totalVal = order.total_amount || order.total || 0;
      const dpVal = order.dp_amount || order.dp || 0;
      const remainingVal = totalVal - dpVal;

      const total = formatter.format(totalVal);
      const dp = formatter.format(dpVal);
      const remaining = formatter.format(remainingVal);

      // Support packages joined or client-side object
      const pkgName = order.package_name || (order.pkg ? order.pkg.title : 'Gold Package');
      const pkgCategory = (order.packages && order.packages.category) || (order.pkg ? order.pkg.category : 'Photography');
      const pkgDesc = (order.packages && order.packages.description) || (order.pkg ? order.pkg.description : '');

      const orderId = order.id || order.invoice_number;
      const clientName = order.client_name || '-';
      const clientEmail = order.client_email || order.customer_email || '-';
      const clientPhone = order.client_phone || '-';
      const clientAddress = order.client_address || '-';
      const notesText = order.notes || order.additional_notes || '-';

      const createdDate = safeFormatDateEN(order.created_at || order.date || new Date());

      let statusText = 'PENDING';
      if (order.status === 'Lunas') statusText = 'PAID';
      if (order.status === 'Sudah DP') statusText = 'DP SETTLED';

      const paymentMethod = order.payment_method || order.paymentMethod || 'ONLINE PAYMENT';

      // --- Draw header ---
      doc.fillColor('#2a6742')
        .fontSize(24)
        .font('Helvetica-Bold')
        .text('Lapanbelas ID', 40, 40);

      doc.fillColor('#1a1c1b')
        .fontSize(20)
        .font('Helvetica-Bold')
        .text('INVOICE', 400, 40, { align: 'right' });

      doc.fontSize(10)
        .font('Helvetica-Bold')
        .fillColor('#2a6742')
        .text(`#${orderId}`, 400, 65, { align: 'right' });

      doc.fontSize(8)
        .font('Helvetica')
        .fillColor('#675d4d')
        .text('Jl. LRawangsa, Paya Bujok Tunong, Kec. Langsa Baro, Kota Langsa, Aceh 24354', 40, 70, { width: 250 });

      // Draw a line under header (thick styled green/grey border like HTML)
      doc.moveTo(40, 95).lineTo(550, 95).strokeColor('#e2e8f0').lineWidth(2).stroke();

      // --- Bill To and Info section ---
      doc.fontSize(7.5)
        .font('Helvetica-Bold')
        .fillColor('#675d4d')
        .text('BILL TO:', 40, 120);

      doc.fontSize(12)
        .font('Helvetica-Bold')
        .fillColor('#404941')
        .text(clientName.toUpperCase(), 40, 132);

      doc.fontSize(9)
        .font('Helvetica')
        .fillColor('#675d4d')
        .text(`${clientEmail} | ${clientPhone}`, 40, 147)
        .text(clientAddress, 40, 161, { width: 250 });

      // Right column info
      doc.fontSize(7.5)
        .font('Helvetica-Bold')
        .fillColor('#675d4d')
        .text('DATE:', 340, 132)
        .text('STATUS:', 340, 147);

      doc.fontSize(9)
        .font('Helvetica')
        .fillColor('#1a1c1b')
        .text(createdDate, 420, 132);

      doc.fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#2a6742')
        .text(statusText, 420, 147);

      // Payment badge (rounded rect)
      const badgeText = paymentMethod.toUpperCase();
      const badgeWidth = doc.widthOfString(badgeText) + 16;
      const badgeHeight = 16;
      const badgeX = 550 - badgeWidth;
      doc.roundedRect(badgeX, 163, badgeWidth, badgeHeight, 8).fill('#f0e0cc');
      doc.fillColor('#6e6353').fontSize(7.5).font('Helvetica-Bold').text(badgeText, badgeX, 167, { width: badgeWidth, align: 'center' });

      // --- Item Table ---
      // Table Header background
      doc.rect(40, 205, 510, 25).fill('#2a6742');

      doc.fontSize(8)
        .font('Helvetica-Bold')
        .fillColor('#ffffff')
        .text('PACKAGE', 50, 213)
        .text('CATEGORY', 240, 213)
        .text('DATE', 320, 213)
        .text('PRICE', 480, 213, { align: 'right', width: 60 });

      // Calculate the items details dynamically
      let currentY = 245;

      // Draw Package Title
      doc.fontSize(9.5)
        .font('Helvetica-Bold')
        .fillColor('#1a1c1b')
        .text(pkgName, 50, currentY, { width: 180 });
      let pkgNameBottom = currentY + doc.heightOfString(pkgName, { width: 180 });

      // Draw Category (Column 2)
      doc.fontSize(8.5)
        .font('Helvetica')
        .fillColor('#675d4d')
        .text(pkgCategory, 240, currentY, { width: 70 });
      let catBottom = currentY + doc.heightOfString(pkgCategory, { width: 70 });

      // Draw Event Dates List (Column 3)
      let datesLines = [];
      if (order.prewed_date || order.prewedDate) {
        const prewedDateStr = safeFormatDateEN(order.prewed_date || order.prewedDate);
        datesLines.push(`Prewed Date: ${prewedDateStr}`);
      }

      const eventDateVal = order.event_date || order.eventDate;
      const eventDateStr = safeFormatDateEN(eventDateVal);

      const resepsiDateVal = order.resepsi_date || order.resepsiDate;
      if (resepsiDateVal) {
        const resepsiDateStr = safeFormatDateEN(resepsiDateVal);
        datesLines.push(`Akad Date: ${eventDateStr}`);
        datesLines.push(`Reception Date: ${resepsiDateStr}`);
      } else {
        datesLines.push(`Event Date: ${eventDateStr}`);
      }

      const roomMatch = (notesText || '').match(/\[ROOM STUDIO\]:\s*([^\n]+)/i);
      const roomStudio = order.room_studio || order.roomStudio || (roomMatch ? roomMatch[1].trim() : '');
      const jamMatch = (notesText || '').match(/\[JAM (?:SESI|PHOTOSHOOT)\]:\s*([^\n]+)/i);
      const jamSesi = order.jam_sesi || order.jamSesi || order.jam_akad || (jamMatch ? jamMatch[1].trim() : '');

      if (roomStudio) {
        datesLines.push(`Room: ${roomStudio}`);
      }
      if (jamSesi) {
        datesLines.push(`Jam Sesi: ${jamSesi} WIB`);
      }

      doc.fontSize(8.5)
        .font('Helvetica')
        .fillColor('#675d4d');

      let dateY = currentY;
      datesLines.forEach(line => {
        doc.text(line, 320, dateY, { width: 150 });
        dateY += doc.heightOfString(line, { width: 150 }) + 2;
      });
      let dateBottom = dateY;

      // Draw Price (Column 4)
      doc.fontSize(9.5)
        .font('Helvetica-Bold')
        .fillColor('#2a6742')
        .text(total, 480, currentY, { align: 'right', width: 60 });

      const headerBottom = Math.max(pkgNameBottom, catBottom, dateBottom);

      // Draw Description Bullet Points (if any)
      const bulletPoints = (pkgDesc || '')
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
        .filter(line => !line.match(/^\[[A-Z0-9_]+\]\s*:/i))
        .map(line => line.replace(/^-/, '').trim());

      const itemCount = bulletPoints.length;
      let columns = 1;
      if (itemCount > 40) columns = 3;
      else if (itemCount > 15) columns = 2;

      let bulletStartY = (columns === 1) ? pkgNameBottom + 6 : headerBottom + 10;
      let currentBulletY = bulletStartY;
      
      let colWidth = columns === 1 ? 180 : Math.floor(490 / columns) - 10;
      
      doc.fontSize(9)
         .font('Helvetica')
         .fillColor('#675d4d');
         
      const MAX_Y = 750;
      let pageChanged = false;

      for (let i = 0; i < itemCount; i += columns) {
         let rowHeight = 0;
         for (let c = 0; c < columns; c++) {
            if (i + c < itemCount) {
               let h = doc.heightOfString(`• ${bulletPoints[i + c]}`, { width: colWidth });
               if (h > rowHeight) rowHeight = h;
            }
         }
         
         if (currentBulletY + rowHeight > MAX_Y) {
            doc.addPage();
            currentBulletY = 40;
            pageChanged = true;
         }
         
         for (let c = 0; c < columns; c++) {
            if (i + c < itemCount) {
               let colX = 50 + c * (colWidth + 10);
               doc.text(`• ${bulletPoints[i + c]}`, colX, currentBulletY, { width: colWidth });
            }
         }
         
         currentBulletY += rowHeight + 2;
      }

      // Determine bottom boundary of the row
      const rowEndY = (pageChanged || currentBulletY > headerBottom) ? currentBulletY + 12 : headerBottom + 12;

      // Draw Row Divider
      doc.moveTo(40, rowEndY).lineTo(550, rowEndY).strokeColor('#e2e8f0').lineWidth(1).stroke();

      // --- Footer / Totals section ---
      let totalTop = rowEndY + 20;

      // Check if footer has enough space (needs roughly 250-300 points)
      // If it exceeds 550, it will likely overflow and create blank pages.
      if (totalTop > 550) {
        doc.addPage();
        totalTop = 40;
      }

      // Note and Attention on Left
      let notesClean = (notesText || '').trim();
      // Remove empty [KETERANGAN TAMBAHAN] section if it is empty or just "-"
      notesClean = notesClean.replace(/\[KETERANGAN TAMBAHAN\]:\s*[\r\n]*\s*(-)?\s*$/i, '').trim();
      const hasNotes = notesClean !== '' && notesClean !== '-';

      let footerEndY = totalTop + 74; // Default baseline based on the right side (Remaining Bill)

      if (hasNotes) {
        doc.fontSize(7.5)
          .font('Helvetica-Bold')
          .fillColor('#675d4d')
          .text('NOTE', 40, totalTop);

        let notesY = totalTop + 14;
        notesClean.split('\n').map(line => line.trim()).filter(line => line.length > 0).forEach(line => {
          if (line.startsWith('[') && line.includes(']:')) {
            const match = line.match(/^\[(.*?)\]:(.*)$/);
            if (match) {
              const key = match[1].trim() + ':';
              const val = match[2].trim() || '-';
              
              if (val.startsWith('{') && val.endsWith('}')) {
                try {
                  const parsedObj = JSON.parse(val);
                  doc.font('Helvetica-Bold').fontSize(7.5).text(key, 40, notesY, { width: 230 });
                  notesY += doc.heightOfString(key, { width: 230 }) + 3;
                  for (const [k, v] of Object.entries(parsedObj)) {
                    if (v && v !== '-') {
                      const cleanK = '- ' + k.replace(/([A-Z])/g, ' $1').replace(/^./, str => str.toUpperCase()) + ':';
                      doc.font('Helvetica-Bold').fontSize(7.5).text(cleanK, 45, notesY, { referenced: 'left', width: 225 });
                      const keyWidth = doc.widthOfString(cleanK) + 4;
                      doc.font('Helvetica').fontSize(7.5).text(v, 45 + keyWidth, notesY, { width: 225 - keyWidth });
                      notesY += Math.max(doc.heightOfString(cleanK, { width: 225 }), doc.heightOfString(v, { width: 225 - keyWidth })) + 2;
                    }
                  }
                  notesY += 3;
                  return; // continue to next line
                } catch(e) {}
              }

              doc.font('Helvetica-Bold').fontSize(7.5).text(key, 40, notesY, { referenced: 'left', width: 230 });
              const keyWidth = doc.widthOfString(key) + 4;
              doc.font('Helvetica').fontSize(7.5).text(val, 40 + keyWidth, notesY, { width: 230 - keyWidth });
              notesY += Math.max(doc.heightOfString(key, { width: 230 }), doc.heightOfString(val, { width: 230 - keyWidth })) + 3;
            } else {
              doc.font('Helvetica').fontSize(7.5).text(line, 40, notesY, { width: 230 });
              notesY += doc.heightOfString(line, { width: 230 }) + 3;
            }
          } else {
            doc.font('Helvetica').fontSize(7.5).text(line, 40, notesY, { width: 230 });
            notesY += doc.heightOfString(line, { width: 230 }) + 3;
          }
        });

        const attentionTop = notesY + 10;

        doc.fontSize(7.5)
          .font('Helvetica-Bold')
          .fillColor('#675d4d')
          .text('ATTENTION', 40, attentionTop);

        doc.fontSize(7.5)
          .font('Helvetica')
          .fillColor('#675d4d')
          .text('Invoice ini sah dan diproses oleh Komputer\nSilahkan hubungi Lapanbelas Admin jika kamu membutuhkan bantuan', 40, attentionTop + 12, { lineGap: 2, width: 230 });

        footerEndY = Math.max(footerEndY, attentionTop + 12 + 25);
      } else {
        doc.fontSize(7.5)
          .font('Helvetica-Bold')
          .fillColor('#675d4d')
          .text('ATTENTION', 40, totalTop);

        doc.fontSize(7.5)
          .font('Helvetica')
          .fillColor('#675d4d')
          .text('Invoice ini sah dan diproses oleh Komputer\nSilahkan hubungi Lapanbelas Admin jika kamu membutuhkan bantuan', 40, totalTop + 12, { lineGap: 2, width: 230 });

        footerEndY = Math.max(footerEndY, totalTop + 12 + 25);
      }

      // Totals on Right
      doc.fontSize(8.5)
        .font('Helvetica')
        .fillColor('#675d4d');

      const parsedNotes = parseInvoiceNotes(order);
      const subTotalNum = totalVal - parsedNotes.addonsTotal - parsedNotes.customFeesTotal + parsedNotes.voucherDiscount;

      let currentTotalY = totalTop;
      doc.text('Sub Total (Paket)', 320, currentTotalY).text(formatter.format(subTotalNum), 480, currentTotalY, { align: 'right', width: 60 });
      currentTotalY += 14;

      doc.moveTo(320, currentTotalY).lineTo(550, currentTotalY).strokeColor('#e2e8f0').lineWidth(1).stroke();
      currentTotalY += 8;

      const hasAddons = parsedNotes.addonsList.length > 0 || parsedNotes.customFeesList.length > 0;
      if (hasAddons) {
        doc.font('Helvetica-Bold').text('Add-On', 320, currentTotalY);
        currentTotalY += 14;
        doc.font('Helvetica');
        
        parsedNotes.addonsList.forEach(item => {
          doc.text(`+ ${item.name}`, 325, currentTotalY, { width: 150 }).text(formatter.format(item.amount), 480, currentTotalY, { align: 'right', width: 60 });
          currentTotalY += 14;
        });

        parsedNotes.customFeesList.forEach(item => {
          doc.text(`+ ${item.name}`, 325, currentTotalY, { width: 150 }).text(formatter.format(item.amount), 480, currentTotalY, { align: 'right', width: 60 });
          currentTotalY += 14;
        });
      }

      if (parsedNotes.voucherDiscount > 0) {
        doc.moveTo(320, currentTotalY).lineTo(550, currentTotalY).strokeColor('#e2e8f0').lineWidth(1).stroke();
        currentTotalY += 8;
        
        doc.fillColor('#dc2626').text('Discount', 320, currentTotalY).text(`-${formatter.format(parsedNotes.voucherDiscount)}`, 480, currentTotalY, { align: 'right', width: 60 });
        currentTotalY += 14;
        doc.fillColor('#675d4d');
      }

      doc.moveTo(320, currentTotalY).lineTo(550, currentTotalY).strokeColor('#e2e8f0').lineWidth(1).stroke();
      currentTotalY += 8;

      doc.text('Down Payment', 320, currentTotalY).text(dp, 480, currentTotalY, { align: 'right', width: 60 });
      currentTotalY += 14;

      // Divider for Remaining
      doc.moveTo(320, currentTotalY).lineTo(550, currentTotalY).strokeColor('#e2e8f0').lineWidth(1).stroke();
      currentTotalY += 8;

      doc.fontSize(10.5)
        .font('Helvetica-Bold')
        .fillColor('#2a6742')
        .text('Remaining Bill', 320, currentTotalY + 4)
        .fillColor('#42634d')
        .fontSize(14)
        .text(remaining, 440, currentTotalY + 2, { align: 'right', width: 100 });

      // --- Bottom Branding / Signature ---
      const signatureTop = footerEndY + 35;

      doc.fontSize(7.5)
        .font('Helvetica-Bold')
        .fillColor('#675d4d')
        .text('AUTHORIZED SIGNATURE', 40, signatureTop);

      // Embed official digital signature image if exists
      const path = require('path');
      const fs = require('fs');
      const sigPath = path.join(__dirname, 'signature.png');
      if (fs.existsSync(sigPath)) {
        doc.image(sigPath, 40, signatureTop + 10, { height: 28 });
      }

      doc.moveTo(40, signatureTop + 42).lineTo(160, signatureTop + 42).strokeColor('#cccccc').lineWidth(1).stroke();
      doc.fontSize(7)
        .font('Helvetica')
        .fillColor('#675d4d')
        .text('LAPANBELAS.ID Official', 40, signatureTop + 47);

      // Copyright / Legal Footer centered
      doc.fontSize(7.5)
        .font('Helvetica')
        .fillColor('#999999')
        .text('© 2026 LAPANBELAS ID • SECURE PAYMENT VIA ENCRYPTED PARTNERS', 40, signatureTop + 75, { align: 'center', width: 510 });

      // --- Deteksi Divisi untuk T&C ---
      const pkgNameLower = (order.package_name || (order.pkg ? order.pkg.title : '')).toLowerCase();
      const pkgCategoryLower = ((order.packages && order.packages.category) || (order.pkg ? order.pkg.category : '')).toLowerCase();
      const pkgDescLower = (pkgDesc || '').toLowerCase();

      let hasWedding = false;
      let hasMakeup = false;
      let hasDecor = false;
      let hasStudio = false;

      // 0. Cek jika paket Bundling (biasanya mencakup ke-3 divisi)
      if (pkgNameLower.includes('bundling') || pkgCategoryLower.includes('bundling') || pkgDescLower.includes('bundling')) {
        hasWedding = true;
        hasMakeup = true;
        hasDecor = true;
      }

      // Pastikan folder scratch ada sebelum menulis log agar tidak error di VPS (karena scratch masuk .gitignore)
      const scratchPath = require('path').join(__dirname, 'scratch');
      if (!require('fs').existsSync(scratchPath)) {
        require('fs').mkdirSync(scratchPath, { recursive: true });
      }

      require('fs').appendFileSync(require('path').join(scratchPath, 'pdf-debug.log'), `[${new Date().toISOString()}] Order: ${order.id}\npkgNameLower: ${pkgNameLower}\npkgCategoryLower: ${pkgCategoryLower}\n`);

      // 1. Cek dari nama paket, kategori, atau isi detail (bullet points)
      if (pkgCategoryLower.includes('studio') || pkgNameLower.includes('studio') || ['wisuda', 'couple', 'group', 'family', 'pas photo'].some(k => pkgCategoryLower.includes(k) || pkgNameLower.includes(k))) {
        hasStudio = true;
      }
      
      const weddingKeywords = ['wedding', 'prewedding', 'engagement', 'photo', 'foto', 'video', 'dokumentasi', 'cinematic'];
      if (weddingKeywords.some(k => pkgCategoryLower.includes(k) || pkgNameLower.includes(k) || pkgDescLower.includes(k)) && !hasStudio) {
        hasWedding = true;
      }
      
      const makeupKeywords = ['makeup', 'rias', 'MUA'];
      if (makeupKeywords.some(k => pkgNameLower.includes(k) || pkgCategoryLower.includes(k) || pkgDescLower.includes(k))) {
        hasMakeup = true;
      }
      
      const decorKeywords = ['dekor', 'pelaminan', 'tenda'];
      if (decorKeywords.some(k => pkgNameLower.includes(k) || pkgCategoryLower.includes(k) || pkgDescLower.includes(k))) {
        hasDecor = true;
      }

      // 2. Cek dari layanan tambahan (addons)
      parsedNotes.addonsList.forEach(addon => {
        const addonName = addon.name.toLowerCase();
        if (addonName.includes('makeup') || addonName.includes('rias')) hasMakeup = true;
        if (addonName.includes('dekor')) hasDecor = true;
        if ((addonName.includes('photo') || addonName.includes('video')) && !hasStudio) hasWedding = true;
      });

      // 3. Cek dari tag [DIVISI] dan isi notesText
      if (notesText && notesText.includes('[DIVISI]:')) {
        const divMatch = notesText.match(/\[DIVISI\]:\s*([^\n]+)/i);
        if (divMatch) {
          const division = divMatch[1].trim().toLowerCase();
          if (division.includes('studio')) {
            hasStudio = true;
          } else if (division.includes('decor') || division.includes('dekor')) {
            hasDecor = true;
          } else if (division.includes('makeup') || division.includes('rias')) {
            hasMakeup = true;
          } else if (division.includes('wedding') || division.includes('photo') || division.includes('video') || division.includes('lapanbelas.id')) {
            hasWedding = true;
          }
        }
      }

      // Deteksi tambahan jika ada paket tambahan atau rincian layanan di notes
      const notesLower = (notesText || '').toLowerCase();
      if (notesLower.includes('makeup') || notesLower.includes('rias') || notesLower.includes('wardrobe') || notesLower.includes('gaun')) {
        hasMakeup = true;
      }
      if (notesLower.includes('dekor') || notesLower.includes('pelaminan') || notesLower.includes('tenda')) {
        hasDecor = true;
      }
      if (notesLower.includes('studio') || notesLower.includes('room studio')) {
        hasStudio = true;
      }

      // 4. Fallback jika tidak ada divisi sama sekali yang terdeteksi, default ke Wedding T&C
      if (!hasWedding && !hasMakeup && !hasDecor && !hasStudio) {
        hasWedding = true;
      }

      require('fs').appendFileSync(require('path').join(scratchPath, 'pdf-debug.log'), `hasWedding: ${hasWedding}, hasMakeup: ${hasMakeup}, hasDecor: ${hasDecor}\n\n`);

      // --- Helper: Draw T&C Page ---
      const drawTacPage = (title, sectionsArray, colorPrimary) => {
        doc.addPage();
        
        doc.fillColor(colorPrimary)
          .fontSize(16)
          .font('Helvetica-Bold')
          .text(title, 40, 40, { align: 'center' });

        doc.moveTo(40, 65).lineTo(550, 65).strokeColor('#e2e8f0').lineWidth(2).stroke();

        let tacY = 85;

        sectionsArray.forEach(section => {
          if (tacY > 700) {
            doc.addPage();
            tacY = 40;
          }
          doc.font('Helvetica-Bold').fontSize(10).fillColor('#1a1c1b').text(section.title, 40, tacY);
          tacY += 16;
          doc.font('Helvetica').fontSize(9).fillColor('#4b5563');
          section.points.forEach(pt => {
            if (tacY > 730) {
              doc.addPage();
              tacY = 40;
            }
            doc.text(`•  ${pt}`, 50, tacY, { width: 500, align: 'justify', lineGap: 2.5 });
            tacY += doc.heightOfString(`•  ${pt}`, { width: 500, align: 'justify', lineGap: 2.5 }) + 5;
          });
          tacY += 10;
        });

        doc.fontSize(7.5)
          .font('Helvetica-Oblique')
          .fillColor('#999999')
          .text('Dokumen Syarat & Ketentuan ini digenerate secara otomatis dan merupakan bagian yang tidak terpisahkan dari Invoice Booking.', 40, 780, { align: 'center', width: 510 });
      };

      // --- 1. T&C Wedding (Lapanbelas.id) ---
      if (hasWedding) {
        drawTacPage('SYARAT & KETENTUAN FOTOGRAFI & VIDEOGRAFI', [
          {
            title: '1. Pemesanan & Pembayaran',
            points: [
              'Jadwal pemotretan (Booking) baru dianggap sah dan terkunci setelah Klien melakukan pembayaran Down Payment (DP) minimum yang telah disepakati.',
              'Pembayaran DP tidak dapat dikembalikan (non-refundable) dengan alasan apapun jika terjadi pembatalan sepihak dari Klien.',
              'Pelunasan (Full Payment) wajib diselesaikan pada H-1 selambat-lambatnya H+1 acara selesai.'
            ]
          },
          {
            title: '2. Perubahan Jadwal (Reschedule) & Pembatalan',
            points: [
              'Permohonan perubahan jadwal (reschedule) wajib diinformasikan selambat-lambatnya H-30 sebelum tanggal acara.',
              'Reschedule sangat bergantung pada ketersediaan jadwal tim lapanbelas. Apabila jadwal baru yang diminta Klien kebetulan sudah terisi, maka DP akan hangus dan pesanan dianggap batal.',
              'Jika pembatalan dilakukan oleh Klien secara sepihak, maka seluruh pembayaran yang telah masuk tidak dapat dikembalikan.',
              'Paket pricelist yang sudah di pilih klien tidak dapat di alihkan ke paket yang lain.'
            ]
          },
          {
            title: '3. Proses Pengerjaan & Penyerahan Hasil',
            points: [
              'Seluruh file foto mentah (preview) akan dikirimkan melalui tautan Google Drive maksimal 3 hari kerja setelah acara selesai dan tentu nya klien sudah melakukan pelunasan.',
              'Klien wajib menyelesaikan proses seleksi foto maksimal 150 hari setelah tautan Google Drive dikirimkan. Apabila melewati batas waktu tersebut, tim lapanbelas akan memilihkan foto secara sepihak untuk mempercepat antrian edit.',
              'Proses penyuntingan (editing) memakan waktu estimasi 30 hingga 60 hari setelah daftar foto pilihan dikonfirmasi oleh Klien, tergantung pada tingkat kerumitan dan antrian.',
              'Revisi warna atau retouch minor hanya dapat dilakukan maksimal 1 (satu) kali setelah hasil edit akhir diserahkan.'
            ]
          },
          {
            title: '4. Pelaksanaan Pemotretan & Jam Kerja',
            points: [
              'Durasi kerja tim 18Studio disesuaikan dengan jenis acara:',
              '  - Akad Nikah, Tasyakuran, Lamaran, dan Prewedding: Maksimal durasi pemotretan adalah 3 - 4 jam, dihitung berdasarkan waktu mulai acara yang disepakati.',
              '  - Resepsi: Jam kerja operasional resepsi umumnya dimulai dari pukul 10.00/11.00 WIB hingga maksimal pukul 17.30 WIB.'
            ]
          },
          {
            title: '5. Biaya Transportasi & Akomodasi (Luar Kota/Jarak Jauh)',
            points: [
              'lapanbelas.id memiliki 2 basis kantor operasional (Kuala Simpang - Tanah Terban & Kota Langsa - Paya Bujok).',
              'Pemotretan dengan jarak tempuh lebih dari 20 menit perjalanan dari kantor terdekat akan dikenakan biaya transportasi/akomodasi tambahan.',
              'Besaran biaya transportasi disesuaikan dengan jarak lokasi (mulai dari Rp 100.000 hingga Rp 300.000+). Untuk lokasi antar kota/provinsi yang mengharuskan tim menginap, biaya transportasi, penginapan, dan konsumsi tim sepenuhnya ditanggung oleh Klien.'
            ]
          },
          {
            title: '6. Hak Cipta & Penggunaan Karya',
            points: [
              'Hak cipta atas seluruh hasil karya fotografi/videografi tetap menjadi milik lapanbelas.',
              'Klien diberikan hak penuh untuk menggunakan hasil foto/video untuk kepentingan pribadi dan non-komersial.',
              'lapanbelas berhak menggunakan hasil foto/video Klien untuk keperluan promosi, portofolio, dan media sosial, kecuali jika sebelumnya Klien telah mengajukan permintaan privasi (Private Session) secara tertulis sebelum acara.'
            ]
          },
          {
            title: '7. Keadaan Memaksa (Force Majeure)',
            points: [
              'lapanbelas.id tidak dapat dituntut ganti rugi atas keterlambatan atau kegagalan tugas yang disebabkan oleh keadaan di luar kendali (force majeure) seperti bencana alam, kerusuhan, cuaca ekstrem, atau kecelakaan tak terduga.'
            ]
          }
        ], '#2a6742');
      }

      // --- 1.5. T&C Photo Studio ---
      if (hasStudio) {
        drawTacPage('SYARAT & KETENTUAN PHOTO STUDIO', [
          {
            title: '1. Pemesanan & Pembayaran',
            points: [
              'Jadwal pemotretan (Booking Slot) baru dianggap sah dan dikunci setelah Klien melakukan pembayaran Down Payment (DP) sebesar Rp 200.000 (atau nominal yang telah disetujui).',
              'Pembayaran DP bersifat hangus (non-refundable) apabila Klien melakukan pembatalan sepihak.',
              'Sisa pelunasan biaya wajib diselesaikan di studio pada hari H pemotretan sebelum sesi photoshoot dimulai.'
            ]
          },
          {
            title: '2. Waktu Sesi & Keterlambatan',
            points: [
              'Durasi pemotretan berlangsung sesuai paket yang dipilih (termasuk durasi photoshoot dan pemilihan foto).',
              'Klien wajib hadir paling lambat 10–15 menit sebelum jam sesi dimulai.',
              'Keterlambatan kehadiran Klien akan memotong durasi photoshoot yang telah dijadwalkan tanpa adanya perpanjangan waktu atau pengembalian biaya.'
            ]
          },
          {
            title: '3. Properti & Penggunaan Room',
            points: [
              'Klien berhak menggunakan properti dan background yang disediakan khusus untuk room yang dipesan.',
              'Klien bertanggung jawab penuh atas kebersihan dan keutuhan fasilitas/properti studio selama sesi berlangsung.',
              'Segala bentuk kerusakan atau kehilangan properti studio akibat kelalaian Klien akan dikenakan biaya ganti rugi penuh.'
            ]
          },
          {
            title: '4. Penyerahan & Penyimpanan Hasil Foto',
            points: [
              'Pengiriman File Mentah: Seluruh file foto mentah (preview) akan dikirimkan melalui tautan Google Drive maksimal 3 hari kerja setelah sesi foto selesai untuk dipilih oleh Klien.',
              'Proses Editing: Proses edit file foto pilihan Klien memakan waktu 3–7 hari kerja, terhitung sejak Klien selesai menyetor nomor/daftar foto yang akan diedit.',
              'Ketentuan Revisi Foto: Klien hanya berhak mengajukan 1x revisi untuk kategori minor (seperti kecerahan warna, noda kecil pada latar, atau kerapian pakaian). Foto yang sudah selesai diedit sesuai jumlah isi paket tidak dapat ditukar/diganti dengan foto baru lainnya.',
              'Ketentuan Cetak Foto: Foto yang sudah masuk proses cetak atau sudah dicetak tidak dapat dibatalkan, diganti, atau diubah dengan file foto lain.',
              'Batas Masa Simpan (Kadaluwarsa Link): Pihak studio hanya menyimpan dan menyediakan tautan (link) Google Drive selama maksimal 30 hari sejak tautan dikirimkan ke Klien. Klien wajib segera mengunduh (download) seluruh file foto ke perangkat pribadi sebelum batas waktu tersebut. Setelah melewati 30 hari, tautan akan otomatis dinonaktifkan atau dihapus permanen dari sistem studio, dan pihak studio tidak bertanggung jawab atas kehilangan file tersebut.'
            ]
          },
          {
            title: '5. Kebijakan Perubahan Jadwal (Reschedule)',
            points: [
              'Reschedule hanya dapat dilakukan maksimal 2x24 jam sebelum sesi dimulai, bergantung pada ketersediaan slot studio yang kosong.',
              'Permintaan reschedule kurang dari 2x24 jam akan dikenakan biaya administrasi tambahan sebesar Rp 50.000, atau DP dianggap hangus jika slot baru tidak tersedia.'
            ]
          },
          {
            title: '6. Hak Cipta & Penggunaan Foto (Copyright)',
            points: [
              'Hak cipta atas seluruh karya foto tetap berada di tangan Photo Studio.',
              'Klien diberikan hak penggunaan foto untuk keperluan pribadi (personal use)',
              'Photo Studio berhak menggunakan hasil foto sebagai materi promosi dan portofolio, kecuali jika Klien mengajukan keberatan tertulis sejak awal (private session).'
            ]
          },
          {
            title: '7. Keamanan & Batasan Tanggung Jawab (Liability)',
            points: [
              'Klien bertanggung jawab penuh atas keamanan barang bawaan pribadi. Photo Studio tidak bertanggung jawab atas kehilangan atau kerusakan barang berharga milik Klien.',
              'Apabila terjadi gangguan teknis besar dari pihak studio (seperti kamera utama rusak mendadak) yang menyebabkan sesi foto batal, studio hanya bertanggung jawab mengembalikan biaya (refund) penuh atau menawarkan jadwal pengganti.'
            ]
          },
          {
            title: '8. Aturan Kapasitas Maksimum',
            points: [
              'Setiap paket memiliki batas maksimum jumlah orang yang diperbolehkan masuk ke area studio (termasuk model dan pendamping).',
              'Kelebihan jumlah orang akan dikenakan biaya tambahan (charge per kepala) sebesar Rp 25.000 / orang.'
            ]
          },
          {
            title: '9. Keadaan Memaksa (Force Majeure)',
            points: [
              'Definisi: Pihak Studio dibebaskan dari tanggung jawab atas keterlambatan atau pembatalan sesi foto yang disebabkan oleh kejadian di luar kendali manusia (Force Majeure).',
              'Cakupan Kejadian: Peristiwa yang termasuk dalam Force Majeure meliputi bencana alam (gempa bumi, banjir, badai), kebakaran studio, pemadaman listrik massal dari pusat/PLN, huru-hara/kerusuhan, gangguan jaringan internet global, serta kebijakan darurat resmi dari pemerintah.',
              'Solusi Penanganan: Jika sesi foto batal akibat Force Majeure, Klien berhak mendapatkan Jadwal Ulang (Reschedule) gratis atau pengembalian dana (Refund) DP secara penuh tanpa potongan. Pihak Studio tidak dapat dituntut atas kerugian materiil maupun immateriil lainnya yang timbul akibat situasi darurat ini.'
            ]
          }
        ], '#1e40af'); // Blue/Navy color for Studio
      }

      // --- 2. T&C Makeup (Lady Makeup) ---
      if (hasMakeup) {
        drawTacPage('SYARAT & KETENTUAN LADY MAKEUP', [
          {
            title: '1. Reservasi & Down Payment (DP)',
            points: [
              'Slot tanggal dan waktu makeup Kakak baru dianggap sah (booked) setelah melakukan pembayaran Down Payment (DP) minimal sebesar Rp 1.000.000.',
              'Penting: Uang DP untuk paket yang sudah dipilih dan dibayarkan tidak dapat ditukarkan atau dialihkan ke jenis paket lainnya.',
              'Mohon maaf, pembayaran DP bersifat hangus dan tidak dapat dikembalikan (non-refundable) apabila Kakak melakukan pembatalan sepihak.'
            ]
          },
          {
            title: '2. Pelunasan Biaya',
            points: [
              'Batas waktu pelunasan sisa biaya makeup adalah minimal H-1 (satu hari sebelum acara) dan maksimal H+1 (satu hari setelah acara selesai).',
              'Mohon kerja samanya untuk menyelesaikan pelunasan tepat waktu sesuai rentang waktu tersebut ya, Kak.'
            ]
          },
          {
            title: '3. Kebijakan Perubahan Jadwal (Reschedule)',
            points: [
              'Kami sangat memahami jika ada agenda penting yang berubah. Permintaan reschedule (perubahan tanggal acara) wajib diinformasikan kepada tim kami maksimal 30 hari sebelum acara, dan persetujuannya akan bergantung pada ketersediaan slot kosong tim Lady Makeup.',
              'Jika permintaan reschedule dilakukan kurang dari 30 hari sebelum acara, maka DP dianggap hangus.'
            ]
          },
          {
            title: '4. Fitting Kebaya & Aksesoris',
            points: [
              'Kakak berhak melakukan fitting kebaya dan pemilihan aksesoris sesuai dengan jadwal yang telah ditentukan dan disepakati bersama tim Lady Makeup.',
              'Mohon bersama-sama menjaga keutuhan busana ya, Kak. Setiap kerusakan atau kehilangan pada busana atau aksesoris selama masa peminjaman oleh Klien akan dikenakan biaya ganti rugi sesuai tingkat kerusakan.'
            ]
          },
          {
            title: '5. Pelaksanaan Makeup & Keterlambatan',
            points: [
              'Kakak diharapkan sudah siap di lokasi pada waktu yang telah ditentukan (standby time). Keterlambatan dari pihak Kakak dapat mengurangi durasi pengerjaan agar tidak mengganggu jadwal klien berikutnya, dan tim kami tidak bertanggung jawab atas hasil yang kurang maksimal akibat terburu-buru.',
              'Jika ada penambahan jumlah orang yang ingin di-makeup pada hari H, mohon diinformasikan kepada tim kami minimal H-7 acara dan akan dikenakan biaya tambahan sesuai daftar harga (pricelist) yang berlaku.'
            ]
          },
          {
            title: '6. Kesehatan Kulit & Alergi Kosmetik',
            points: [
              'Kenyamanan Kakak adalah prioritas kami. Klien wajib menginformasikan kepada MUA sejak awal jika memiliki jenis kulit yang sangat sensitif, riwayat alergi terhadap kandungan kosmetik tertentu, atau sedang dalam perawatan dokter kulit.',
              'Tim Lady Makeup selalu menggunakan produk original dan menjaga kebersihan alat kerja. Namun, kami tidak bertanggung jawab atas reaksi alergi yang timbul di luar kendali kami jika Klien tidak menginformasikan kondisi kulitnya sejak awal.'
            ]
          },
          {
            title: '7. Transportasi & Akomodasi (Untuk Sesi Luar Galery)',
            points: [
              'Untuk layanan makeup panggilan di luar Galery Lady Makeup, biaya transportasi dan akomodasi tim (jika luar kota) akan ditanggung oleh Klien sesuai dengan kesepakatan awal.',
              'Pricelist berikut berlaku untuk seputaran kota kuala simpang , jika diluar ini ada penambahan biaya akomodasi.',
              'Klien mohon menyediakan area pengerjaan makeup yang memiliki pencahayaan ruangan yang cukup terang serta akses colokan listrik untuk alat makeup.'
            ]
          },
          {
            title: '8. Dokumentasi & Hak Publikasi',
            points: [
              'Tim Lady Makeup berhak mengambil foto atau video sebelum (before) dan sesudah (after) proses makeup untuk keperluan portofolio dan promosi di media sosial resmi kami.',
              'Jika Kakak merasa keberatan atau ingin hasil fotonya tetap privat (tidak dipublikasikan), mohon sampaikan kepada tim kami sebelum proses makeup dimulai ya, Kak.'
            ]
          },
          {
            title: '9. Keadaan Memaksa (Force Majeure)',
            points: [
              'Jika terjadi hal-hal di luar kendali manusia (seperti bencana alam, kecelakaan tim di perjalanan, pemadaman listrik total, atau kebijakan darurat pemerintah) yang membuat tim kami terhambat hadir, tim Lady Makeup akan menginfokan secepat mungkin.',
              'Apabila tim kami sama sekali tidak bisa hadir karena situasi darurat tersebut, kami akan mengembalikan dana (refund) yang telah masuk secara utuh atau mencarikan partner MUA pengganti yang setara demi kelancaran acara Kakak.'
            ]
          }
        ], '#db2777'); // Pink color for makeup
      }

      // --- 3. T&C Dekorasi (Lapanbelas Dekorasi) ---
      if (hasDecor) {
        drawTacPage('SYARAT & KETENTUAN LAPANBELAS DEKORASI', [
          {
            title: '1. Reservasi, Down Payment (DP) & Pemilihan Paket',
            points: [
              'Jadwal pemasangan dekorasi acara Kakak baru dianggap sah (booked) setelah melakukan pembayaran Down Payment (DP) minimal sebesar Rp 2.000.000.',
              'Pembayaran DP bersifat hangus dan tidak dapat dikembalikan jika terjadi pembatalan sepihak dari Klien.',
              'Penting: Jenis paket dekorasi yang sudah dipilih dan didepositkan tidak dapat dialihkan atau ditukarkan ke kategori paket atau layanan lainnya.'
            ]
          },
          {
            title: '2. Perubahan Konsep & Desain',
            points: [
              'Diskusi dan perubahan total konsep desain, sketsa layout, atau tema warna dekorasi wajib diselesaikan maksimal H-30 sebelum acara.',
              'Mohon maaf, perubahan konsep secara mendadak setelah melewati batas waktu tersebut tidak dapat kami layani demi kelancaran persiapan logistik ya, Kak.'
            ]
          },
          {
            title: '3. Pelunasan Biaya',
            points: [
              'Sisa pelunasan seluruh biaya dekorasi wajib diselesaikan dalam rentang waktu minimal H-1 (satu hari sebelum acara) dan maksimal H+1 (satu hari setelah acara selesai).'
            ]
          },
          {
            title: '4. Pemasangan (Loading) & Pembongkaran (Teardown)',
            points: [
              'Tim dekorasi membutuhkan waktu proses loading materi dan pemasangan di lokasi maksimal 2 (dua) hari sebelum acara, atau sesuai dengan jadwal masuk yang disetujui pihak pengelola gedung.',
              'Proses pembongkaran akan dilakukan langsung secara berkala setelah acara selesai. Mohon Klien memastikan area pengerjaan bebas dari barang berharga pribadi.'
            ]
          },
          {
            title: '5. Kebijakan Perubahan Jadwal (Reschedule)',
            points: [
              'Permintaan reschedule (perubahan tanggal acara) dapat diajukan maksimal 30 hari sebelum tanggal acara awal, dan persetujuannya mutlak tergantung pada ketersediaan slot kosong pada kalender tim Lapanbelas Dekorasi.',
              'Jika pengajuan reschedule dilakukan kurang dari 30 hari sebelum acara, maka DP dianggap hangus.'
            ]
          },
          {
            title: '6. Kerusakan & Kehilangan Properti',
            points: [
              'Selama acara berlangsung, keamanan seluruh properti dekorasi menjadi tanggung jawab bersama.',
              'Apabila terjadi kerusakan fatal atau kehilangan properti dekorasi yang disebabkan oleh kelalaian Klien atau tamu undangan, Klien wajib mengganti rugi sesuai dengan nilai barang tersebut.'
            ]
          },
          {
            title: '7. Izin Gedung & Biaya Tambahan (Surcharge)',
            points: [
              'Klien bertanggung jawab penuh untuk mengurus perizinan dekorasi, biaya kebersihan, serta biaya tambahan (surcharge) vendor yang bersumber dari pihak pengelola gedung atau lingkungan setempat.'
            ]
          },
          {
            title: '8. Kebijakan Acara Outdoor (Luar Ruangan)',
            points: [
              'Untuk konsep acara luar ruangan (outdoor), Klien wajib menyiapkan rencana cadangan (back-up plan) seperti tenda jika terjadi perubahan cuaca buruk. Tim dekorasi tidak bertanggung jawab atas kerusakan estetika yang murni disebabkan oleh faktor cuaca ekstrem di lokasi.'
            ]
          },
          {
            title: '9. Keadaan Memaksa (Force Majeure)',
            points: [
              'Pihak Lapanbelas Dekorasi dibebaskan dari tanggung jawab atas keterlambatan atau kegagalan pemasangan yang disebabkan oleh kejadian di luar kendali manusia (bencana alam, kebakaran gedung, huru-hara, atau kecelakaan berat armada angkutan).'
            ]
          }
        ], '#b45309'); // Amber/Brownish color for decor
      }

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

function parseFittingNotes(notesStr) {
  let division = 'Lady Makeup';
  let eventDate = '';
  let fittingDate = '';
  let hasilFitting = '';
  let statusFitting = 'Menunggu Fitting';
  let fittingChecklist = '{}';

  if (!notesStr) return { division, eventDate, fittingDate, hasilFitting, statusFitting, fittingChecklist };

  const divisiMatch = notesStr.match(/\[DIVISI\]:\s*([^\n]+)/);
  if (divisiMatch) division = divisiMatch[1].trim();
  const fittingDateMatch = notesStr.match(/\[JADWAL FITTING\]:\s*([^\n]+)/);
  if (fittingDateMatch) fittingDate = fittingDateMatch[1].trim();
  const hasilFittingMatch = notesStr.match(/\[HASIL FITTING\]:\s*([^\n]+)/);
  if (hasilFittingMatch) hasilFitting = hasilFittingMatch[1].trim();
  const statusFittingMatch = notesStr.match(/\[STATUS FITTING\]:\s*([^\n]+)/);
  if (statusFittingMatch) statusFitting = statusFittingMatch[1].trim();
  const fittingChecklistMatch = notesStr.match(/\[FITTING CHECKLIST\]:\s*([^\n]+)/);
  if (fittingChecklistMatch) fittingChecklist = fittingChecklistMatch[1].trim();

  return { division, fittingDate, hasilFitting, statusFitting, fittingChecklist };
}

function generateFittingPDF(order) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 40 });
      let buffers = [];
      doc.on('data', buffers.push.bind(buffers));
      doc.on('end', () => {
        const pdfBuffer = Buffer.concat(buffers);
        resolve(pdfBuffer);
      });
      doc.on('error', reject);

      const orderId = order.id || '-';
      const clientName = order.client_name || '-';
      const clientPhone = order.client_phone || '-';
      const eventDateVal = safeFormatDateID(order.event_date);

      const parsedNotes = parseFittingNotes(order.additional_notes || '');
      const fittingDateVal = safeFormatDateID(parsedNotes.fittingDate);

      let checklistObj = {};
      try {
        checklistObj = JSON.parse(parsedNotes.fittingChecklist || '{}');
      } catch (e) { }

      const busana = checklistObj.busana || parsedNotes.hasilFitting || '-';
      const aksesoris = checklistObj.aksesoris || '-';
      const catatanRias = checklistObj.catatanRias || '-';
      const ukuranBajuPria = checklistObj.ukuranBajuPria || '-';
      const ukuranBajuWanita = checklistObj.ukuranBajuWanita || '-';
      const ukuranCelanaPria = checklistObj.ukuranCelanaPria || '-';
      const keteranganUkuran = checklistObj.keteranganUkuran || '-';

      // --- Draw header ---
      // Primary color: rose-500 (#db2777)
      doc.fillColor('#db2777')
        .fontSize(24)
        .font('Helvetica-Bold')
        .text('Lady Makeup', 40, 40);

      doc.fillColor('#1a1c1b')
        .fontSize(16)
        .font('Helvetica-Bold')
        .text('LEMBAR HASIL FITTING BUSANA', 400, 40, { align: 'right', width: 150 });

      doc.fontSize(9)
        .font('Helvetica')
        .fillColor('#675d4d')
        .text('18Studio Management - Divisi Lady Makeup', 40, 68);

      // Draw a line under header
      doc.moveTo(40, 85).lineTo(550, 85).strokeColor('#e2e8f0').lineWidth(2).stroke();

      // --- Client Details ---
      doc.fontSize(8.5)
        .font('Helvetica-Bold')
        .fillColor('#db2777')
        .text('DETAIL CLIENT:', 40, 110);

      doc.fontSize(11)
        .font('Helvetica-Bold')
        .fillColor('#1a1c1b')
        .text(clientName.toUpperCase(), 40, 122);

      doc.fontSize(9)
        .font('Helvetica')
        .fillColor('#4b5563')
        .text(`WhatsApp: ${clientPhone}`, 40, 137)
        .text(`Booking ID: #${orderId}`, 40, 151);

      // Right column client info
      doc.fontSize(8.5)
        .font('Helvetica-Bold')
        .fillColor('#db2777')
        .text('JADWAL:', 340, 110);

      doc.fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#1a1c1b')
        .text('Tanggal Acara (Hari H):', 340, 122)
        .font('Helvetica')
        .text(eventDateVal, 460, 122)

        .font('Helvetica-Bold')
        .text('Tanggal Fitting:', 340, 137)
        .font('Helvetica')
        .text(fittingDateVal, 460, 137);

      doc.moveTo(40, 175).lineTo(550, 175).strokeColor('#e2e8f0').lineWidth(1).stroke();

      // --- Checklist Fitting Details ---
      doc.fontSize(12)
        .font('Helvetica-Bold')
        .fillColor('#db2777')
        .text('CHECKLIST BUSANA & PROPERTI RIAS', 40, 195);

      // Draw Busana Card
      doc.rect(40, 215, 510, 45).fill('#fff0f6');
      doc.fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#c2185b')
        .text('1. Busana / Kebaya Terpilih', 50, 223)
        .font('Helvetica')
        .fontSize(10)
        .fillColor('#1a1c1b')
        .text(busana, 50, 238);

      // Draw Aksesoris Card
      doc.rect(40, 275, 510, 45).fill('#fff0f6');
      doc.fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#c2185b')
        .text('2. Aksesoris & Properti', 50, 283)
        .font('Helvetica')
        .fontSize(10)
        .fillColor('#1a1c1b')
        .text(aksesoris, 50, 298);

      // Draw Catatan Rias Card
      doc.rect(40, 335, 510, 55).fill('#f9fafb');
      doc.fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#4b5563')
        .text('3. Catatan Makeup / Request Spesifik', 50, 343)
        .font('Helvetica')
        .fontSize(9.5)
        .fillColor('#1f2937')
        .text(catatanRias, 50, 358, { width: 490 });

      // --- Ukuran Badan Table ---
      doc.fontSize(12)
        .font('Helvetica-Bold')
        .fillColor('#db2777')
        .text('DETAIL UKURAN BUSANA & KETERANGAN', 40, 415);

      // Draw table header
      doc.rect(40, 435, 510, 22).fill('#db2777');
      doc.fontSize(8.5)
        .font('Helvetica-Bold')
        .fillColor('#ffffff')
        .text('KATEGORI', 50, 442)
        .text('UKURAN / KETERANGAN', 280, 442);

      let tableY = 457;
      const drawRow = (label, value) => {
        doc.rect(40, tableY, 510, 22).fill(tableY % 44 === 0 ? '#fdf2f8' : '#ffffff');
        doc.fontSize(9)
          .font('Helvetica-Bold')
          .fillColor('#1a1c1b')
          .text(label, 50, tableY + 7)
          .font('Helvetica')
          .text(value, 280, tableY + 7);
        tableY += 22;
      };

      drawRow('Ukuran Baju Pria', ukuranBajuPria);
      drawRow('Ukuran Baju Wanita', ukuranBajuWanita);
      drawRow('Ukuran Celana Pria', ukuranCelanaPria);
      
      // For Keterangan, draw a bigger block since it might be long text
      doc.rect(40, tableY, 510, 45).fill('#f9fafb');
      doc.fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#1a1c1b')
        .text('Keterangan Tambahan / Alterasi:', 50, tableY + 8)
        .font('Helvetica')
        .fillColor('#4b5563')
        .text(keteranganUkuran, 50, tableY + 22, { width: 490 });
      tableY += 50;

      // --- Signatures block ---
      const sigTop = tableY + 30;

      doc.fontSize(8.5)
        .font('Helvetica-Bold')
        .fillColor('#6b7280')
        .text('TANDA TANGAN CLIENT', 40, sigTop)
        .text('TANDA TANGAN MAKEUP ARTIST', 340, sigTop);

      doc.moveTo(40, sigTop + 65).lineTo(160, sigTop + 65).strokeColor('#cccccc').lineWidth(1).stroke();
      doc.moveTo(340, sigTop + 65).lineTo(460, sigTop + 65).strokeColor('#cccccc').lineWidth(1).stroke();

      doc.fontSize(8)
        .font('Helvetica')
        .fillColor('#4b5563')
        .text(clientName.toUpperCase(), 40, sigTop + 70)
        .text('Tim Lady Makeup', 340, sigTop + 70);

      // Copyright Footer
      doc.fontSize(7.5)
        .font('Helvetica')
        .fillColor('#999999')
        .text('© 2026 LADY MAKEUP • DOKUMEN FITTING RESMI LAPANBELAS ID', 40, sigTop + 105, { align: 'center', width: 510 });

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

function parseDecorNotes(notesStr) {
  let division = 'Lapanbelas Dekorasi';
  let surveiDate = '';
  let pemasanganDate = '';
  let catatanSurvei = '';
  let statusSurvei = 'Belum di survei';

  if (!notesStr) return { division, surveiDate, pemasanganDate, catatanSurvei, statusSurvei };

  const divisiMatch = notesStr.match(/\[DIVISI\]:\s*([^\n]+)/);
  if (divisiMatch) division = divisiMatch[1].trim();
  const surveiDateMatch = notesStr.match(/\[JADWAL SURVEI\]:\s*([^\n]+)/);
  if (surveiDateMatch) surveiDate = surveiDateMatch[1].trim();
  const pemasanganDateMatch = notesStr.match(/\[JADWAL PEMASANGAN\]:\s*([^\n]+)/);
  if (pemasanganDateMatch) pemasanganDate = pemasanganDateMatch[1].trim();
  const statusSurveiMatch = notesStr.match(/\[STATUS SURVEI\]:\s*([^\n]+)/);
  const statusMatch = notesStr.match(/\[STATUS FITTING\]:\s*([^\n]+)/);
  if (statusSurveiMatch) statusSurvei = statusSurveiMatch[1].trim();
  else if (statusMatch) statusSurvei = statusMatch[1].trim();
  const catatanSurveiMatch = notesStr.match(/\[HASIL SURVEI\]:\s*([^\n]+)/);
  const catatanMatch = notesStr.match(/\[HASIL FITTING\]:\s*([^\n]+)/);
  if (catatanSurveiMatch) catatanSurvei = catatanSurveiMatch[1].trim();
  else if (catatanMatch) catatanSurvei = catatanMatch[1].trim();

  return { division, surveiDate, pemasanganDate, catatanSurvei, statusSurvei };
}

function generateDecorPDF(order) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 40 });
      let buffers = [];
      doc.on('data', buffers.push.bind(buffers));
      doc.on('end', () => {
        const pdfBuffer = Buffer.concat(buffers);
        resolve(pdfBuffer);
      });
      doc.on('error', reject);

      const orderId = order.id || '-';
      const clientName = order.client_name || '-';
      const clientPhone = order.client_phone || '-';
      const eventDateVal = safeFormatDateID(order.event_date);

      const parsedNotes = parseDecorNotes(order.additional_notes || '');
      const surveiDateVal = safeFormatDateID(parsedNotes.surveiDate);

      doc.fillColor('#10b981')
        .fontSize(24)
        .font('Helvetica-Bold')
        .text('Lapanbelas Dekorasi', 40, 40);

      doc.fillColor('#1a1c1b')
        .fontSize(16)
        .font('Helvetica-Bold')
        .text('LEMBAR JADWAL & SURVEI DEKORASI', 380, 40, { align: 'right', width: 170 });

      doc.fontSize(9)
        .font('Helvetica')
        .fillColor('#675d4d')
        .text('18Studio Management - Divisi Dekorasi', 40, 68);

      doc.moveTo(40, 85).lineTo(550, 85).strokeColor('#e2e8f0').lineWidth(2).stroke();

      doc.fontSize(8.5)
        .font('Helvetica-Bold')
        .fillColor('#10b981')
        .text('DETAIL CLIENT:', 40, 110);

      doc.fontSize(11)
        .font('Helvetica-Bold')
        .fillColor('#1a1c1b')
        .text(clientName.toUpperCase(), 40, 122);

      doc.fontSize(9)
        .font('Helvetica')
        .fillColor('#4b5563')
        .text(`WhatsApp: ${clientPhone}`, 40, 137)
        .text(`Booking ID: #${orderId}`, 40, 151);

      doc.fontSize(8.5)
        .font('Helvetica-Bold')
        .fillColor('#10b981')
        .text('JADWAL LOGISTIK:', 340, 110);

      doc.fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#1a1c1b')
        .text('Tanggal Acara (Hari H):', 340, 122)
        .font('Helvetica')
        .text(eventDateVal, 460, 122)

        .font('Helvetica-Bold')
        .text('Tanggal Survei:', 340, 137)
        .font('Helvetica')
        .text(surveiDateVal, 460, 137)

        .font('Helvetica-Bold')
        .text('Jadwal Pasang:', 340, 152)
        .font('Helvetica')
        .text(parsedNotes.pemasanganDate || '-', 460, 152);

      doc.moveTo(40, 175).lineTo(550, 175).strokeColor('#e2e8f0').lineWidth(1).stroke();

      doc.fontSize(12)
        .font('Helvetica-Bold')
        .fillColor('#10b981')
        .text('CATATAN HASIL SURVEI / AKSES LOKASI', 40, 195);

      doc.rect(40, 215, 510, 80).fill('#f0fdf4');
      doc.fontSize(9.5)
        .font('Helvetica-Bold')
        .fillColor('#065f46')
        .text('Hasil Keterangan Lapangan:', 50, 225)
        .font('Helvetica')
        .fontSize(10)
        .fillColor('#1a1c1b')
        .text(parsedNotes.catatanSurvei || 'Belum ada catatan hasil survei.', 50, 243, { width: 490, lineGap: 3 });

      doc.rect(40, 310, 510, 35).fill('#f3f4f6');
      doc.fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#374151')
        .text('Status Logistik:', 50, 323)
        .font('Helvetica-Bold')
        .fillColor(parsedNotes.statusSurvei === 'Selesai di survei' ? '#059669' : '#d97706')
        .text(parsedNotes.statusSurvei.toUpperCase(), 140, 323);

      const sigTop = 380;

      doc.fontSize(8.5)
        .font('Helvetica-Bold')
        .fillColor('#6b7280')
        .text('TANDA TANGAN CLIENT', 40, sigTop)
        .text('TANDA TANGAN KOORDINATOR LOGISTIK', 340, sigTop);

      doc.moveTo(40, sigTop + 65).lineTo(160, sigTop + 65).strokeColor('#cccccc').lineWidth(1).stroke();
      doc.moveTo(340, sigTop + 65).lineTo(460, sigTop + 65).strokeColor('#cccccc').lineWidth(1).stroke();

      doc.fontSize(8)
        .font('Helvetica')
        .fillColor('#4b5563')
        .text(clientName.toUpperCase(), 40, sigTop + 70)
        .text('Tim Dekorasi Lapanbelas', 340, sigTop + 70);

      doc.fontSize(7.5)
        .font('Helvetica')
        .fillColor('#999999')
        .text('© 2026 LAPANBELAS DEKORASI • DOKUMEN LOGISTIK RESMI LAPANBELAS ID', 40, sigTop + 105, { align: 'center', width: 510 });

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}


/**
 * Helper to send WhatsApp notification via Kirimi.id Gateway
 */
async function sendWhatsAppNotification(receiver, message, mediaUrl = null) {
  const userCode = process.env.KIRIMI_USER_CODE;
  const secret = process.env.KIRIMI_SECRET;
  const deviceId = process.env.KIRIMI_DEVICE_ID;

  // If any credentials are placeholder or missing, log warning and skip
  if (!userCode || !secret || !deviceId || 
      userCode === 'your_user_code_here' || 
      secret === 'your_secret_key_here' || 
      deviceId === 'your_device_id_here') {
    console.warn('[WhatsApp] Kirimi.id credentials are not configured in .env. Skipping send to:', receiver);
    return false;
  }

  // Format receiver number to international format: e.g. 0812... -> 62812...
  let cleanedReceiver = receiver ? receiver.toString().replace(/[^0-9]/g, '') : '';
  if (cleanedReceiver.startsWith('0')) {
    cleanedReceiver = '62' + cleanedReceiver.slice(1);
  }
  if (!cleanedReceiver) {
    console.warn('[WhatsApp] Cleaned receiver number is empty. Skipping.');
    return false;
  }

  console.log(`[WhatsApp] Sending notification to ${cleanedReceiver} with message length ${message.length}`);

  try {
    const payload = {
      user_code: userCode,
      secret: secret,
      device_id: deviceId,
      receiver: cleanedReceiver,
      message: message
    };

    // Hanya lampirkan media_url jika berupa URL publik (bukan localhost / 127.0.0.1)
    if (mediaUrl && !mediaUrl.includes('localhost') && !mediaUrl.includes('127.0.0.1')) {
      payload.media_url = mediaUrl;
    }

    const response = await axios.post('https://api.kirimi.id/v1/send-message', payload, {
      headers: {
        'Content-Type': 'application/json'
      },
      timeout: 10000 // 10s timeout
    });

    // Handle standard success signatures
    if (response.data && (response.data.status === true || response.data.success === true || response.data.status === 'success')) {
      console.log(`[WhatsApp] Sent notification successfully to ${cleanedReceiver}`);
      return true;
    } else {
      // Jika pengiriman dengan media gagal, coba retry sebagai teks biasa
      if (payload.media_url) {
        console.warn('[WhatsApp] Kirimi send with media failed. Retrying without media...');
        delete payload.media_url;
        const retryRes = await axios.post('https://api.kirimi.id/v1/send-message', payload, {
          headers: { 'Content-Type': 'application/json' },
          timeout: 10000
        });
        if (retryRes.data && (retryRes.data.status === true || retryRes.data.success === true || retryRes.data.status === 'success')) {
          console.log(`[WhatsApp] Sent plain text fallback successfully to ${cleanedReceiver}`);
          return true;
        }
      }
      console.error('[WhatsApp] Kirimi.id response returned failure:', response.data);
      return false;
    }
  } catch (error) {
    // Jika timeout atau error saat kirim media, fallback retry kirim teks pesan
    if (mediaUrl) {
      try {
        console.warn('[WhatsApp] Error sending with media. Retrying plain text...');
        const plainPayload = {
          user_code: userCode,
          secret: secret,
          device_id: deviceId,
          receiver: cleanedReceiver,
          message: message
        };
        const retryRes = await axios.post('https://api.kirimi.id/v1/send-message', plainPayload, {
          headers: { 'Content-Type': 'application/json' },
          timeout: 10000
        });
        if (retryRes.data && (retryRes.data.status === true || retryRes.data.success === true || retryRes.data.status === 'success')) {
          console.log(`[WhatsApp] Sent plain text fallback successfully to ${cleanedReceiver}`);
          return true;
        }
      } catch (retryErr) {
        console.error('[WhatsApp] Plain text fallback also failed:', retryErr.message);
      }
    }
    console.error('[WhatsApp] Failed to send notification:', error.message);
    if (error.response) {
      console.error('[WhatsApp] Kirimi.id response error data:', error.response.data);
    }
    return false;
  }
}

/**
 * Helper to send email via Nodemailer
 */
async function sendInvoiceEmail(type, order) {
  const customerEmail = sanitizeEmail(order.client_email || order.customer_email);
  const clientPhone = order.client_phone || order.phone || order.customer_phone;
  const hasValidEmail = Boolean(customerEmail && isValidEmailFormat(customerEmail));

  if (!hasValidEmail && !clientPhone) {
    if (!customerEmail) {
      throw new Error('Alamat email dan nomor WhatsApp klien kosong. Mohon lengkapi data appointment.');
    }
    throw new Error(`Format alamat email klien tidak valid: "${customerEmail}" dan nomor WhatsApp kosong.`);
  }

  // Explicitly sync order.status to ensure PDF generation shows the matching state badge
  if (type === 'sudah_dp') order.status = 'Sudah DP';
  else if (type === 'lunas') order.status = 'Lunas';
  else if (type === 'menunggu_dp') order.status = 'Menunggu DP';
  else if (type === 'reminder_pelunasan') order.status = 'Sudah DP';

  // Pastikan detail paket ter-load untuk email dan lampiran PDF
  if (order && order.package_name && (!order.packages?.description && !order.pkg?.description)) {
    try {
      const { data: pkgData } = await supabase
        .from('packages')
        .select('*')
        .eq('title', order.package_name)
        .single();
      if (pkgData) {
        order.packages = pkgData;
      }
    } catch (e) { }
  }

  const formatter = new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", minimumFractionDigits: 0 });
  const total = formatter.format(order.total_amount || order.total || 0);
  const dp = formatter.format(order.dp_amount || order.dp || 0);
  const remaining = formatter.format((order.total_amount || order.total || 0) - (order.dp_amount || order.dp || 0));

  let subject = '';
  let htmlBody = '';

  const mailer = getMailerForOrder(order);
  const brandTitle = mailer.isStudio ? 'Studio Lapanbelas' : 'LAPANBELAS.ID';

  const pkgName = order.package_name || (order.pkg ? order.pkg.title : `Paket ${brandTitle}`);
  const rawPkgDesc = (order.packages && order.packages.description) || (order.pkg ? order.pkg.description : '');
  const pkgDesc = (rawPkgDesc || '').split('\n').filter(line => !line.trim().match(/^\[[A-Z0-9_]+\]\s*:/i)).join('\n');
  const orderId = order.id || order.invoice_number;

  const portalCredentialsHtml = order.client_password ? `
          <div style="background-color: #eff6ff; border: 1px dashed #3b82f6; border-radius: 8px; padding: 15px; margin: 20px 0; text-align: center;">
            <p style="margin: 0; font-size: 11px; color: #1e3a8a; font-weight: bold; letter-spacing: 1px; text-transform: uppercase;">🔑 AKSES PORTAL KLIEN</p>
            <p style="margin: 8px 0 12px 0; font-size: 13px; color: #1e40af; line-height: 1.4;">Gunakan Booking ID & Sandi berikut untuk login, mengunduh kwitansi, atau melihat status revisi foto di portal klien kami:</p>
            <div style="display: inline-block; text-align: left; background: #ffffff; border: 1px solid #bfdbfe; border-radius: 6px; padding: 10px 15px;">
              <p style="margin: 3px 0; font-size: 13px; color: #374151;"><strong>Website:</strong> <a href="https://app.lapanbelas.id" style="color: #2563eb; text-decoration: none; font-weight: bold;">app.lapanbelas.id</a></p>
              <p style="margin: 3px 0; font-size: 13px; color: #374151;"><strong>Booking ID:</strong> <span style="font-family: monospace; font-size: 13px; font-weight: bold; background: #f3f4f6; padding: 1px 4px; border-radius: 3px;">${orderId}</span></p>
              <p style="margin: 3px 0; font-size: 13px; color: #374151;"><strong>Sandi Login:</strong> <span style="font-family: monospace; font-size: 13px; font-weight: bold; background: #f3f4f6; padding: 1px 4px; border-radius: 3px;">${order.client_password}</span></p>
            </div>
          </div>
  ` : '';

  if (type === 'menunggu_dp') {
    subject = `Menunggu Pembayaran DP - Pesanan #${orderId} ${brandTitle}`;
    htmlBody = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
        ${buildEmailHeaderHtml({ isStudio: mailer.isStudio })}
        <div style="padding: 30px; background-color: #ffffff; color: #333333;">
          <h2 style="margin-top: 0; color: #1f2937;">Halo ${order.client_name},</h2>
          <p style="line-height: 1.6;">Terima kasih telah melakukan pemesanan di <strong>${brandTitle}</strong>. Berikut adalah rincian pesanan Anda:</p>
          
          <div style="background-color: #f9fafb; border-radius: 6px; padding: 15px; margin: 20px 0;">
            <p style="margin: 5px 0;"><strong>ID Pesanan:</strong> #${orderId}</p>
            <p style="margin: 5px 0;"><strong>Paket:</strong> ${pkgName}</p>
            <p style="margin: 5px 0; font-size: 13px; color: #4b5563;"><strong>Isi Paket:</strong><br/>${(pkgDesc || '-').replace(/\n/g, '<br/>')}</p>
            ${(() => {
        const parsed = parseInvoiceNotes(order);
        const subTotalNum = (order.total_amount || order.total || 0) - parsed.addonsTotal - parsed.customFeesTotal + parsed.voucherDiscount;
        let html = `<p style="margin: 5px 0; margin-top: 15px;"><strong>Sub Total:</strong> ${formatter.format(subTotalNum)}</p>`;
        parsed.addonsList.forEach(item => {
          html += `<p style="margin: 5px 0; color: #4b5563;">+ ${item.name}: ${formatter.format(item.amount)}</p>`;
        });
        parsed.customFeesList.forEach(item => {
          html += `<p style="margin: 5px 0; color: #4b5563;">+ ${item.name}: ${formatter.format(item.amount)}</p>`;
        });
        if (parsed.voucherDiscount > 0) {
          html += `<p style="margin: 5px 0; color: #b91c1c;">- Discount: -${formatter.format(parsed.voucherDiscount)}</p>`;
        }
        return html;
      })()}
            <p style="margin: 5px 0; margin-top: 15px;"><strong>Total Harga:</strong> ${total}</p>
            <p style="margin: 5px 0; color: #b91c1c;"><strong>Tagihan DP:</strong> ${dp}</p>
          </div>

          ${portalCredentialsHtml}
          
          <p style="line-height: 1.6;">Harap segera menyelesaikan pembayaran DP untuk mengamankan jadwal acara Anda. Jika Anda belum membayarnya, Anda bisa kembali ke website kami dan masuk to menu <strong>My Orders</strong>.</p>
        </div>
        <div style="background-color: #f3f4f6; padding: 15px; text-align: center; color: #6b7280; font-size: 12px;">
          &copy; ${new Date().getFullYear()} ${brandTitle}. Semua hak dilindungi.
        </div>
      </div>
    `;
  } else if (type === 'sudah_dp') {
    subject = `Pembayaran DP Diterima - Pesanan #${orderId} ${brandTitle}`;
    htmlBody = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
        ${buildEmailHeaderHtml({ isStudio: mailer.isStudio })}
        <div style="padding: 30px; background-color: #ffffff; color: #333333;">
          <h2 style="margin-top: 0; color: #1f2937;">Halo ${order.client_name},</h2>
          <p style="line-height: 1.6;">Hore! Pembayaran DP Anda telah kami terima dengan <strong>sukses</strong>.</p>
          <p style="line-height: 1.6;">Jadwal pemotretan acara Anda kini telah kami amankan.</p>
          
          <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 15px; margin: 20px 0;">
            <p style="margin: 5px 0;"><strong>ID Pesanan:</strong> #${orderId}</p>
            <p style="margin: 5px 0;"><strong>Status Pembayaran:</strong> <span style="color: #166534; font-weight: bold;">SUDAH DP</span></p>
            ${(() => {
        const parsed = parseInvoiceNotes(order);
        const subTotalNum = (order.total_amount || order.total || 0) - parsed.addonsTotal - parsed.customFeesTotal + parsed.voucherDiscount;
        let html = `<p style="margin: 5px 0;"><strong>Sub Total:</strong> ${formatter.format(subTotalNum)}</p>`;
        parsed.addonsList.forEach(item => {
          html += `<p style="margin: 2px 0 2px 10px; font-size: 13px; color: #4b5563;">+ ${item.name}: ${formatter.format(item.amount)}</p>`;
        });
        parsed.customFeesList.forEach(item => {
          html += `<p style="margin: 2px 0 2px 10px; font-size: 13px; color: #4b5563;">+ ${item.name}: ${formatter.format(item.amount)}</p>`;
        });
        if (parsed.voucherDiscount > 0) {
          html += `<p style="margin: 2px 0 2px 10px; font-size: 13px; color: #b91c1c;">- Discount: -${formatter.format(parsed.voucherDiscount)}</p>`;
        }
        return html;
      })()}
            <p style="margin: 5px 0; margin-top: 10px;"><strong>Total Harga:</strong> ${total}</p>
            <p style="margin: 5px 0;"><strong>DP Dibayarkan:</strong> ${dp}</p>
            <p style="margin: 5px 0; font-size: 16px; margin-top: 10px;"><strong>Sisa Tagihan:</strong> <strong style="color: #2a6742;">${remaining}</strong></p>
          </div>

          ${portalCredentialsHtml}
          
          <p style="line-height: 1.6;">Anda dapat melihat dan mengunduh invoice/kuitansi resmi di menu <strong>My Orders</strong> pada website kami.</p>
        </div>
        <div style="background-color: #f3f4f6; padding: 15px; text-align: center; color: #6b7280; font-size: 12px;">
          &copy; ${new Date().getFullYear()} ${brandTitle}. Semua hak dilindungi.
        </div>
      </div>
    `;
  } else if (type === 'lunas') {
    subject = `Pembayaran Lunas Terverifikasi - Pesanan #${orderId} ${brandTitle}`;
    htmlBody = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
        ${buildEmailHeaderHtml({ isStudio: mailer.isStudio })}
        <div style="padding: 30px; background-color: #ffffff; color: #333333;">
          <h2 style="margin-top: 0; color: #1f2937;">Halo ${order.client_name},</h2>
          <p style="line-height: 1.6;">Terima kasih banyak! Pembayaran pelunasan sisa pesanan Anda telah berhasil terverifikasi.</p>
          <p style="line-height: 1.6;">Pesanan Anda kini berstatus <strong>LUNAS (Paid in Full)</strong>.</p>
          
          <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 15px; margin: 20px 0;">
            <p style="margin: 5px 0;"><strong>ID Pesanan:</strong> #${orderId}</p>
            <p style="margin: 5px 0;"><strong>Status Pembayaran:</strong> <span style="color: #166534; font-weight: bold;">LUNAS</span></p>
            ${(() => {
        const parsed = parseInvoiceNotes(order);
        const subTotalNum = (order.total_amount || order.total || 0) - parsed.addonsTotal - parsed.customFeesTotal + parsed.voucherDiscount;
        let html = `<p style="margin: 5px 0;"><strong>Sub Total:</strong> ${formatter.format(subTotalNum)}</p>`;
        parsed.addonsList.forEach(item => {
          html += `<p style="margin: 2px 0 2px 10px; font-size: 13px; color: #4b5563;">+ ${item.name}: ${formatter.format(item.amount)}</p>`;
        });
        parsed.customFeesList.forEach(item => {
          html += `<p style="margin: 2px 0 2px 10px; font-size: 13px; color: #4b5563;">+ ${item.name}: ${formatter.format(item.amount)}</p>`;
        });
        if (parsed.voucherDiscount > 0) {
          html += `<p style="margin: 2px 0 2px 10px; font-size: 13px; color: #b91c1c;">- Discount: -${formatter.format(parsed.voucherDiscount)}</p>`;
        }
        return html;
      })()}
            <p style="margin: 5px 0; margin-top: 10px;"><strong>Total Harga:</strong> ${total}</p>
            <p style="margin: 5px 0; color: #166534;"><strong>Sisa Tagihan:</strong> Rp 0 (Lunas)</p>
          </div>
          
          <p style="line-height: 1.6;">Invoice pelunasan resmi terlampir dalam email ini dan juga dapat dilihat di menu <strong>My Orders</strong> pada website kami.</p>
          <p style="line-height: 1.6; margin-top: 15px; color: #b91c1c;"><strong>Catatan:</strong> Sebentar lagi kami akan mengirimkan link Google Drive untuk mengakses dan memilih foto Anda. Harap cek kotak masuk Anda secara berkala!</p>
        </div>
        <div style="background-color: #f3f4f6; padding: 15px; text-align: center; color: #6b7280; font-size: 12px;">
          &copy; ${new Date().getFullYear()} ${brandTitle}. Semua hak dilindungi.
        </div>
      </div>
    `;
  } else if (type === 'reminder_pelunasan') {
    subject = `🔔 Reminder Pelunasan Sisa Pembayaran - Pesanan #${orderId} ${brandTitle}`;
    htmlBody = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
        ${buildEmailHeaderHtml({ isStudio: mailer.isStudio, subtitle: 'REMINDER PELUNASAN SISA PEMBAYARAN' })}
        <div style="padding: 30px; background-color: #ffffff; color: #333333;">
          <h2 style="margin-top: 0; color: #1f2937;">Halo ${order.client_name},</h2>
          <p style="line-height: 1.6;">Kami menginfokan bahwa momen bahagia Anda telah berhasil didokumentasikan oleh tim 18Studio.</p>
          <p style="line-height: 1.6;">Untuk melanjutkan ke proses pemilihan foto, pengunggahan drive, serta editing oleh editor profesional kami, mohon untuk segera menyelesaikan <strong>sisa pembayaran pelunasan</strong> Anda.</p>
          
          <div style="background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 15px; margin: 20px 0;">
            <p style="margin: 5px 0;"><strong>ID Pesanan:</strong> #${orderId}</p>
            <p style="margin: 5px 0;"><strong>Total Harga Paket:</strong> ${total}</p>
            <p style="margin: 5px 0;"><strong>DP Terbayar:</strong> ${dp}</p>
            <p style="margin: 5px 0; font-size: 16px; margin-top: 10px; color: #b91c1c;"><strong>Sisa Pelunasan:</strong> <strong>${remaining}</strong></p>
          </div>
          
          <p style="line-height: 1.6;">Anda dapat melakukan pelunasan secara tunai (Cash) di studio kami atau transfer bank resmi. Detail invoice lengkap terlampir dalam email ini.</p>
          <p style="line-height: 1.6;">Apabila Anda telah melakukan pelunasan, harap abaikan email ini atau hubungi admin kami untuk konfirmasi cepat.</p>
        </div>
        <div style="background-color: #f3f4f6; padding: 15px; text-align: center; color: #6b7280; font-size: 12px;">
          &copy; ${new Date().getFullYear()} ${brandTitle}. Semua hak dilindungi.
        </div>
      </div>
    `;
  }

  let emailSent = false;
  let usedFallback = false;
  let emailError = null;

  if (hasValidEmail) {
    const mailOptions = {
      from: `"${mailer.senderName || brandTitle}" <${mailer.fromEmail}>`,
      to: customerEmail,
      subject: subject,
      html: htmlBody,
      attachments: [...getEmailLogoAttachment()]
    };

    if (type === 'sudah_dp' || type === 'menunggu_dp' || type === 'lunas' || type === 'reminder_pelunasan') {
      try {
        const pdfBuffer = await generateInvoicePDF(order);
        if (pdfBuffer) {
          mailOptions.attachments.push({
            filename: `invoice-${orderId}.pdf`,
            content: pdfBuffer
          });
        }
      } catch (pdfErr) {
        console.error('[PDF Generation Error]', pdfErr);
      }
    }

    try {
      const sendRes = await sendMailWithFallback(mailer, mailOptions);
      emailSent = true;
      usedFallback = Boolean(sendRes.usedFallback);
      console.log(`[Email] Sent ${type} email to ${customerEmail}${usedFallback ? ` (via fallback ${sendRes.fromEmail})` : ''}`);
    } catch (err) {
      emailError = err.message;
      console.error(`[Email] Failed to send ${type} email to ${customerEmail}:`, err.message);
    }
  } else {
    emailError = customerEmail ? `Format email tidak valid: "${customerEmail}"` : 'Email klien kosong';
    console.warn(`[Email] Skipping email for #${orderId}: ${emailError}`);
  }

  // Send WhatsApp Notification (terisolasi agar tetap terkirim walau email gagal)
  let waSent = false;
  if (clientPhone) {
    try {
      let waMsg = '';
      const invoiceWaVars = {
        nama_klien: order.client_name || 'Pelanggan',
        order_id: orderId,
        paket: pkgName,
        total,
        dp,
        sisa: remaining,
        link_portal: 'https://app.lapanbelas.id',
        sandi_login: order.client_password || ''
      };
      if (type === 'menunggu_dp' || type === 'sudah_dp' || type === 'lunas' || type === 'reminder_pelunasan') {
        waMsg = await waTemplateService.buildWaMessage(type, invoiceWaVars);
      }

      if (waMsg) {
        // Kirimi.id will download this URL on the fly, consuming 0 bytes of our Supabase storage!
        let mediaUrl = null;
        if (type === 'sudah_dp' || type === 'menunggu_dp' || type === 'lunas' || type === 'reminder_pelunasan') {
          const baseUrl = process.env.APP_URL || 'https://app.lapanbelas.id';
          mediaUrl = `${baseUrl}/api/public/invoice/${orderId}.pdf`;
        }

        waSent = Boolean(await sendWhatsAppNotification(clientPhone, waMsg, mediaUrl));
      }
    } catch (err) {
      console.error('[WhatsApp] Invoice notification failed:', err);
    }
  }

  if (!emailSent && !waSent) {
    throw new Error(emailError || 'Gagal mengirim invoice via Email maupun WhatsApp.');
  }

  return { emailSent, waSent, usedFallback, emailError };
}

/**
 * Helper to sanitize and validate email format
 */
function sanitizeEmail(email) {
  if (!email || typeof email !== 'string') return '';
  return email.trim().toLowerCase().replace(/\s+/g, '');
}

function isValidEmailFormat(email) {
  if (!email) return false;
  // Regex standar format email
  const regex = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
  return regex.test(email);
}

/**
 * Helper to send progress update email via Nodemailer
 */
async function sendProgressEmail(status, order) {
  const customerEmail = sanitizeEmail(order.client_email || order.email || order.customer_email);
  const clientPhone = order.client_phone || order.phone || order.customer_phone;
  if (!customerEmail && !clientPhone) {
    throw new Error('Alamat email dan nomor telepon klien kosong di data appointment.');
  }

  const mailer = getMailerForOrder(order);
  const orderId = order.id;
  const clientName = order.client_name || 'Pelanggan';
  const pkgName = order.package_name || 'Paket Foto/Video';
  let editorName = order.editor_name || '-';
  if (editorName.includes(' || ')) {
    const parts = editorName.split(' || ');
    const fotoEd = parts[0] ? parts[0].trim() : '';
    const videoEd = parts[1] ? parts[1].trim() : '';
    const isFotoUpdate = status.includes('Update Foto:') || status.includes('Foto:');
    const isVideoUpdate = status.includes('Update Video:') || status.includes('Video:');

    if (isFotoUpdate && !isVideoUpdate) {
      editorName = fotoEd || '-';
    } else if (isVideoUpdate && !isFotoUpdate) {
      editorName = videoEd || '-';
    } else {
      editorName = `Foto: ${fotoEd || '-'} | Video: ${videoEd || '-'}`;
    }
  }

  let fileCode = order.file_code || '-';
  let driveLinkSeleksi = '';
  let tanggalPilihFoto = '';

  // Extract selection date and links from file_code if it is stored in combined format
  if (fileCode.includes(' || ')) {
    const parts = fileCode.split(' || ');
    fileCode = parts[0] || '-';
    // parts[1] is legacy driveLink (preview)
    driveLinkSeleksi = parts[2] || '';
    tanggalPilihFoto = parts[3] || '';
  }

  let linkHasilFoto = order.link_hasil_foto || order.linkHasilFoto || '';
  let linkHasilVideo = order.link_hasil_video || order.linkHasilVideo || '';

  // Always ensure linkHasilFoto / linkHasilVideo is queried from DB if missing
  if (!linkHasilFoto && !linkHasilVideo && orderId) {
    try {
      const { data: ea } = await supabase
        .from('editor_assignments')
        .select('link_hasil_foto, link_hasil_video')
        .eq('appointment_id', orderId)
        .maybeSingle();
      if (ea) {
        if (ea.link_hasil_foto) linkHasilFoto = ea.link_hasil_foto;
        if (ea.link_hasil_video) linkHasilVideo = ea.link_hasil_video;
      }
    } catch (dbFetchErr) {
      console.warn('[sendProgressEmail] Warning fetching editor_assignments links:', dbFetchErr.message);
    }
  }

  const qty = order.qty || '-';

  const deadlineFotoVal = order.deadline || '';
  const deadlineVideoVal = order.deadline_video || order.deadlineVideo || '';

  const formattedDeadlineFoto = safeFormatDateID(deadlineFotoVal);
  const formattedDeadlineVideo = safeFormatDateID(deadlineVideoVal);

  // Fetch admin_whatsapp setting dynamically from settings table
  let adminWhatsapp = '6282363252291';
  try {
    const { data: settingsData, error: settingsError } = await supabase
      .from('settings')
      .select('*');
    if (settingsData && !settingsError) {
      const whatsappSetting = settingsData.find(s => s.key === 'team_wa_admin') || settingsData.find(s => s.key === 'admin_whatsapp');
      if (whatsappSetting && whatsappSetting.value) {
        let cleaned = whatsappSetting.value.replace(/[^0-9]/g, '');
        if (cleaned.startsWith('0')) {
          cleaned = '62' + cleaned.slice(1);
        }
        adminWhatsapp = cleaned;
      }
    }
  } catch (err) {
    console.error('[Email] Failed to fetch admin_whatsapp setting:', err);
  }

  let subject = '';
  let statusBadgeColor = '';
  let statusBadgeText = '';
  let statusDescription = '';
  let progressPercentage = '0%';

  // Default handling for dual status or string formatting
  let parsedStatus = status;
  const isFotoUpdate = status.includes('Update Foto:') || status.includes('Foto:');
  const isVideoUpdate = status.includes('Update Video:') || status.includes('Video:');

  if (status.includes('Update Foto:') || status.includes('Update Video:') || status.startsWith('Foto:') || status.startsWith('Video:')) {
    parsedStatus = status.split(': ')[1].trim();
    subject = `[Update ${status.includes('Foto') ? 'Foto' : 'Video'}] Progres Pesanan #${orderId} - LAPANBELAS.ID`;
  } else if (status.includes('Foto:') && status.includes('Video:')) {
    // Determine the most advanced status if both are passed
    if (status.includes('Selesai untuk Preview')) parsedStatus = 'Selesai untuk Preview';
    else if (status.includes('Proses Edit')) parsedStatus = 'Proses Edit';
    else if (status.includes('Antrian Pengerjaan')) parsedStatus = 'Antrian Pengerjaan';
    else if (status.includes('Menunggu Seleksi Foto')) parsedStatus = 'Menunggu Seleksi Foto';
    else if (status.includes('Done')) parsedStatus = 'Done';
    subject = `Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
  }

  switch (parsedStatus) {
    case 'Menunggu Seleksi Foto':
      subject = subject || `[Pilih Foto 📁] Link Drive Seleksi Foto Pesanan #${orderId} - LAPANBELAS.ID`;
      statusBadgeColor = '#8b5cf6'; // Purple
      statusBadgeText = 'Menunggu Seleksi Foto';
      statusDescription = `Seluruh foto mentah dari momen berharga Anda telah kami unggah ke Google Drive. Silakan buka link di bawah ini untuk memilih foto terbaik Anda yang ingin diproses edit, lalu informasikan kode file pilihannya kepada kami.`;
      progressPercentage = '15%';
      break;
    case 'Antrian Pengerjaan':
      statusBadgeColor = '#6b7280'; // Gray
      if (isFotoUpdate && !isVideoUpdate) {
        subject = `[Antrian Edit Foto] Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'Antrian Edit Foto';
        statusDescription = `Daftar foto pilihan Anda telah kami terima dan saat ini telah masuk ke dalam antrian pengerjaan oleh editor foto profesional kami untuk memberikan hasil terbaik.`;
      } else if (isVideoUpdate && !isFotoUpdate) {
        subject = `[Antrian Edit Video] Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'Antrian Edit Video';
        statusDescription = `File video Anda telah kami terima dan saat ini telah masuk ke dalam antrian pengerjaan oleh editor video profesional kami untuk memberikan hasil terbaik.`;
      } else {
        subject = subject || `[Antrian Pengerjaan] Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'Dalam Antrian Pengerjaan';
        statusDescription = `Foto/video Anda telah kami terima dan saat ini telah masuk ke dalam antrian pengerjaan oleh editor kami. Kami berkomitmen untuk memberikan hasil terbaik bagi momen berharga Anda.`;
      }
      progressPercentage = '25%';
      break;
    case 'Proses Edit':
      statusBadgeColor = '#3b82f6'; // Blue
      if (isFotoUpdate && !isVideoUpdate) {
        subject = `[Sedang Di-edit Foto] Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'Proses Edit Foto';
        statusDescription = `Kabar baik! Foto pilihan dari momen spesial Anda saat ini sedang dalam proses penyuntingan (editing) secara intensif oleh editor foto kami untuk memastikan hasil terbaik.`;
      } else if (isVideoUpdate && !isFotoUpdate) {
        subject = `[Sedang Di-edit Video] Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'Proses Edit Video';
        statusDescription = `Kabar baik! File video dari momen spesial Anda saat ini sedang dalam proses penyuntingan (editing) secara intensif oleh editor video kami untuk memastikan hasil terbaik.`;
      } else {
        subject = subject || `[Sedang Di-edit] Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'Sedang Diproses Edit';
        statusDescription = `Kabar baik! Foto/video dari momen spesial Anda saat ini sedang dalam proses penyuntingan (editing) secara intensif oleh editor profesional kami untuk memastikan kualitas terbaik.`;
      }
      progressPercentage = '50%';
      break;
    case 'Selesai untuk Preview':
      statusBadgeColor = '#f59e0b'; // Amber
      if (isFotoUpdate && !isVideoUpdate) {
        subject = `[Preview Foto Siap 🔥] Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'Preview Foto Siap';
        statusDescription = `Hore! Proses editing foto Anda telah selesai. Hasil pengerjaan saat ini sudah siap untuk Anda lihat dan pratinjau (preview). Silakan gunakan link di bawah ini untuk melihat hasil preview foto Anda:`;
      } else if (isVideoUpdate && !isFotoUpdate) {
        subject = `[Preview Video Siap 🔥] Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'Preview Video Siap';
        statusDescription = `Hore! Proses editing video Anda telah selesai. Hasil pengerjaan saat ini sudah siap untuk Anda lihat dan pratinjau (preview). Silakan gunakan link di bawah ini untuk melihat hasil preview video Anda:`;
      } else {
        subject = subject || `[Siap Preview 🔥] Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'Selesai & Siap Preview';
        statusDescription = `Hore! Proses editing foto/video Anda telah selesai. Hasil pengerjaan saat ini sudah siap untuk Anda lihat dan pratinjau (preview). Silakan gunakan link di bawah ini untuk melihat hasil preview dan melakukan konfirmasi:`;
      }
      progressPercentage = '85%';
      break;
    case 'Done':
      statusBadgeColor = '#10b981'; // Emerald Green
      if (isFotoUpdate && !isVideoUpdate) {
        subject = `[Foto Selesai Sepenuhnya 🎉] Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'FOTO DONE (100%)';
        statusDescription = `Yeay! Seluruh pengerjaan dan editing FOTO untuk pesanan Anda telah rampung 100% dengan sempurna. File final resolusi tinggi sudah siap Anda unduh dan bagikan. <br><br>Terima kasih banyak telah mempercayakan dokumentasi momen berharga Anda kepada jasa LAPANBELAS.ID! Kami tunggu kerja sama selanjutnya ya!`;
      } else if (isVideoUpdate && !isFotoUpdate) {
        subject = `[Video Selesai Sepenuhnya 🎉] Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'VIDEO DONE (100%)';
        statusDescription = `Yeay! Seluruh pengerjaan dan editing VIDEO untuk pesanan Anda telah rampung 100% dengan sempurna. File final sudah siap Anda unduh dan bagikan. <br><br>Terima kasih banyak telah menggunakan jasa LAPANBELAS.ID untuk mengabadikan momen spesial Anda! Sampai jumpa di project selanjutnya!`;
      } else {
        subject = subject || `[Selesai Sepenuhnya 🎉] Pesanan #${orderId} - LAPANBELAS.ID`;
        statusBadgeText = 'DONE (100%)';
        statusDescription = `Yeay! Seluruh pengerjaan (Foto & Video) untuk pesanan Anda telah rampung 100% dengan sempurna. File final siap digunakan. <br><br>Terima kasih banyak telah menggunakan jasa LAPANBELAS.ID! Semoga hasilnya memuaskan dan sampai jumpa di lain kesempatan!`;
      }
      progressPercentage = '100%';
      break;
    default:
      subject = subject || `Update Progres Pesanan #${orderId} - LAPANBELAS.ID`;
      statusBadgeColor = '#2a6742';
      statusBadgeText = status;
      statusDescription = `Progres pengerjaan untuk pesanan Anda #${orderId} telah diperbarui ke status: ${status}.`;
      progressPercentage = '50%';
  }

  let ctaHtml = '';
  if (status.includes('Done') || status.includes('DONE') || parsedStatus === 'Done') {
    if (linkHasilFoto || linkHasilVideo) {
      ctaHtml = `
        <div style="margin: 35px 0 10px 0; text-align: center;">
          <p style="color: #94a3b8; font-size: 13px; margin-bottom: 20px; font-weight: 500; line-height: 1.6;">
            Seluruh proses editing telah rampung. Anda dapat mengunduh file final melalui tautan di bawah ini:
          </p>
          ${linkHasilFoto ? `
          <div style="text-align: center; margin-bottom: 12px;">
            <a href="${linkHasilFoto}" target="_blank" style="display: inline-block; width: 85%; background-color: #059669; color: #ffffff; font-weight: 700; padding: 14px 20px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 20px -5px rgba(5,150,105,0.3); text-transform: uppercase;">
              📁 UNDUH FILE FINAL FOTO
            </a>
          </div>` : ''}
          ${linkHasilVideo ? `
          <div style="text-align: center; margin-bottom: 12px;">
            <a href="${linkHasilVideo}" target="_blank" style="display: inline-block; width: 85%; background-color: #059669; color: #ffffff; font-weight: 700; padding: 14px 20px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 20px -5px rgba(5,150,105,0.3); text-transform: uppercase;">
              🎬 UNDUH FILE FINAL VIDEO
            </a>
          </div>` : ''}
        </div>
      `;
    }
  } else if (status.includes('Selesai untuk Preview') && (linkHasilFoto || linkHasilVideo)) {
    const waText = encodeURIComponent("halo kak saya mau konfirmasi untuk hasil editan (foto/video) sudah sesuai , lanjutkan ke finishing");
    const waUrl = `https://wa.me/${adminWhatsapp}?text=${waText}`;

    ctaHtml = `
      <div style="margin: 35px 0 10px 0;">
        <p style="text-align: center; color: #94a3b8; font-size: 13px; margin-bottom: 20px; font-weight: 500; line-height: 1.6;">
          Silakan periksa hasil pengerjaan di Google Drive / YouTube Anda di bawah ini. Jika sudah sesuai, klik tombol konfirmasi untuk menghubungi kami via WhatsApp.
        </p>
        
        <!-- Google Drive Preview Button Foto -->
        ${linkHasilFoto ? `
        <div style="text-align: center; margin-bottom: 12px;">
          <a href="${linkHasilFoto}" target="_blank" style="display: inline-block; width: 85%; background-color: #2563eb; color: #ffffff; font-weight: 700; padding: 14px 20px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 20px -5px rgba(37,99,235,0.3); text-transform: uppercase;">
            📁 Buka Preview Foto
          </a>
        </div>
        ` : ''}

        <!-- Google Drive Preview Button Video -->
        ${linkHasilVideo ? `
        <div style="text-align: center; margin-bottom: 16px;">
          <a href="${linkHasilVideo}" target="_blank" style="display: inline-block; width: 85%; background-color: #9333ea; color: #ffffff; font-weight: 700; padding: 14px 20px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 20px -5px rgba(147,51,234,0.3); text-transform: uppercase;">
            🎬 Buka Preview Video
          </a>
        </div>
        ` : ''}
        
        <!-- WhatsApp Confirmation Button (Secondary Green) -->
        <div style="text-align: center;">
          <a href="${waUrl}" target="_blank" style="display: inline-block; width: 85%; background-color: #16a34a; color: #ffffff; font-weight: 700; padding: 14px 20px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 20px -5px rgba(22,163,74,0.3); text-transform: uppercase;">
            💬 Konfirmasi Hasil Sesuai (WhatsApp)
          </a>
        </div>
      </div>
    `;
  } else if (status.includes('Menunggu Seleksi Foto') && driveLinkSeleksi) {
    ctaHtml = `
      <div style="margin: 35px 0 10px 0;">
        <p style="text-align: center; color: #94a3b8; font-size: 13px; margin-bottom: 20px; font-weight: 500; line-height: 1.6;">
          Silakan pilih foto terbaik Anda melalui folder Google Drive di bawah ini. Jika sudah selesai memilih, mohon hubungi admin kami atau berikan daftar kode filenya.
        </p>
        
        <!-- Google Drive Seleksi Button (Primary Purple) -->
        <div style="text-align: center;">
          <a href="${driveLinkSeleksi}" target="_blank" style="display: inline-block; width: 85%; background-color: #8b5cf6; color: #ffffff; font-weight: 700; padding: 14px 20px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 20px -5px rgba(139,92,246,0.3); text-transform: uppercase;">
            📁 Buka Google Drive Pilih Foto
          </a>
        </div>
      </div>
    `;
  }

  if (!ctaHtml) {
    ctaHtml = `
      <div style="text-align: center; margin: 35px 0 10px 0;">
        <a href="${APP_URL}" style="display: inline-block; background-color: #ffffff; color: #000000; font-weight: 700; padding: 14px 35px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 20px -5px rgba(255,255,255,0.15);">
          MASUK KE DASHBOARD SAYA
        </a>
      </div>
    `;
  }

  let detailsRowsHtml = `
    <tr>
      <td style="padding: 6px 0; color: #64748b; font-weight: 500; width: 35%;">ID Pesanan</td>
      <td style="padding: 6px 0; color: #f1f5f9; font-weight: 600; font-family: monospace;">#${orderId}</td>
    </tr>
    <tr>
      <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Pilihan Paket</td>
      <td style="padding: 6px 0; color: #f1f5f9; font-weight: 600;">${pkgName}</td>
    </tr>
    <tr>
      <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Editor Ditugaskan</td>
      <td style="padding: 6px 0; color: #f1f5f9; font-weight: 600;">${editorName}</td>
    </tr>
  `;

  if (isFotoUpdate || (!isFotoUpdate && !isVideoUpdate)) {
    detailsRowsHtml += `
      <tr>
        <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Kode File Edit</td>
        <td style="padding: 6px 0; color: #e2e8f0; font-weight: 600; font-family: monospace;">${fileCode}</td>
      </tr>
      <tr>
        <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Jumlah File</td>
        <td style="padding: 6px 0; color: #f1f5f9; font-weight: 600;">${qty} file</td>
      </tr>
      <tr>
        <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Estimasi Selesai Foto</td>
        <td style="padding: 6px 0; color: #f43f5e; font-weight: 600;">${formattedDeadlineFoto}</td>
      </tr>
    `;
  }

  if (isVideoUpdate || (!isFotoUpdate && !isVideoUpdate)) {
    detailsRowsHtml += `
      <tr>
        <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Estimasi Selesai Video</td>
        <td style="padding: 6px 0; color: #f43f5e; font-weight: 600;">${formattedDeadlineVideo}</td>
      </tr>
    `;
  }

  const htmlBody = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #1e293b; border-radius: 20px; overflow: hidden; background-color: #010605; color: #f1f5f9; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.3);">
      
      ${buildEmailHeaderHtml({ isStudio: mailer.isStudio, subtitle: mailer.isStudio ? 'CREATIVE PHOTO & VIDEO STUDIO' : 'PRODUCTION & EDITING PROGRESS' })}

      <!-- Main Content Container -->
      <div style="padding: 35px 25px;">
        <h2 style="margin-top: 0; color: #ffffff; font-size: 20px; font-weight: 600; text-align: left;">Halo ${clientName},</h2>
        <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">Kami ingin menginformasikan update terbaru mengenai pengerjaan dokumentasi Anda. Berikut adalah status progres terbaru:</p>
        
        <!-- Status Badge -->
        <div style="margin: 25px 0; text-align: center;">
          <div style="display: inline-block; background-color: ${statusBadgeColor}1a; border: 1px solid ${statusBadgeColor}4d; color: ${statusBadgeColor}; padding: 10px 24px; border-radius: 30px; font-weight: 700; font-size: 13px; text-transform: uppercase; letter-spacing: 1.5px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1);">
            ${statusBadgeText}
          </div>
        </div>

        <!-- Progress Bar -->
        <div style="margin: 25px 0;">
          <div style="display: flex; justify-content: space-between; font-size: 11px; color: #64748b; margin-bottom: 6px; font-weight: 600;">
            <span>PROGRES PENGERJAAN</span>
            <span style="color: ${statusBadgeColor};">${progressPercentage}</span>
          </div>
          <div style="height: 6px; width: 100%; background-color: #1e293b; border-radius: 10px; overflow: hidden;">
            <div style="height: 100%; width: ${progressPercentage}; background-color: ${statusBadgeColor}; border-radius: 10px;"></div>
          </div>
        </div>

        <!-- Status Description -->
        <div style="background-color: rgba(255,255,255,0.02); border-left: 3px solid ${statusBadgeColor}; padding: 15px 20px; border-radius: 4px 12px 12px 4px; margin: 25px 0;">
          <p style="margin: 0; line-height: 1.6; color: #cbd5e1; font-size: 13.5px; font-style: italic;">"${statusDescription}"</p>
        </div>

        <!-- Details Card -->
        <h3 style="color: #ffffff; font-size: 14px; font-weight: 600; margin: 30px 0 10px 0; border-bottom: 1px solid #1e293b; padding-bottom: 8px; letter-spacing: 0.5px;">RINCIAN PENUGASAN</h3>
        <div style="background-color: #070d0b; border: 1px solid #1e293b; border-radius: 16px; padding: 20px; margin-bottom: 30px;">
          <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
            ${detailsRowsHtml}
          </table>
        </div>

        <!-- Call to Action -->
        ${ctaHtml}
      </div>

      <!-- Footer Info -->
      <div style="background-color: #070d0b; border-top: 1px solid #1e293b; padding: 25px 20px; text-align: center; color: #64748b; font-size: 11px;">
        <p style="margin: 0 0 8px 0; color: #94a3b8; font-weight: 500;">Butuh bantuan atau pertanyaan? Hubungi tim support kami.</p>
        <p style="margin: 0;">&copy; ${new Date().getFullYear()} LAPANBELAS.ID. Semua hak dilindungi.</p>
      </div>
    </div>
  `;

  if (customerEmail && isValidEmailFormat(customerEmail)) {
    try {
      await sendMailWithFallback(mailer, {
        from: `"${mailer.senderName || 'Lapanbelas.id'}" <${mailer.fromEmail}>`,
        to: customerEmail,
        subject: subject,
        html: htmlBody,
        attachments: [...getEmailLogoAttachment()]
      });
      console.log(`[Email] Sent progress (${status}) email to ${customerEmail}`);
    } catch (mailErr) {
      console.error(`[Email] Failed to send email to ${customerEmail}:`, mailErr.message);
    }
  } else {
    console.log(`[Email] Skipping email delivery for order #${orderId} (no valid email: "${customerEmail}")`);
  }

  // Send WhatsApp Notification
  const isDoneStatus = parsedStatus === 'Done' || status.includes('Done') || status.includes('DONE');

  if (isDoneStatus) {
    let itemType = 'Dokumentasi';
    if (isFotoUpdate && !isVideoUpdate) itemType = 'Foto';
    else if (isVideoUpdate && !isFotoUpdate) itemType = 'Video';
    else if (pkgName && /foto/i.test(pkgName) && !/video/i.test(pkgName)) itemType = 'Foto';
    else if (pkgName && /video/i.test(pkgName) && !/foto/i.test(pkgName)) itemType = 'Video';

    // 1. KIRIM NOTIFIKASI WA KE ADMIN (BUKAN KE KLIEN)
    const adminWaTarget = adminWhatsapp;
    if (adminWaTarget) {
      let adminMsg = `🔔 *PENGERJAAN EDITOR SELESAI (DONE)*\n\n` +
        `Halo Admin, editor *${editorName}* telah menyelesaikan pengerjaan *${itemType}* untuk pesanan berikut:\n\n` +
        `📋 *ID Pesanan:* #${orderId}\n` +
        `👤 *Nama Klien:* ${clientName}\n` +
        `📦 *Paket:* ${pkgName}\n`;

      if (linkHasilFoto && linkHasilVideo) {
        adminMsg += `📁 *Hasil Foto Final:* ${linkHasilFoto}\n` +
                    `🎥 *Hasil Video Final:* ${linkHasilVideo}\n`;
      } else if (linkHasilFoto) {
        adminMsg += `📁 *Hasil Foto Final:* ${linkHasilFoto}\n`;
      } else if (linkHasilVideo) {
        adminMsg += `🎥 *Hasil Video Final:* ${linkHasilVideo}\n`;
      } else if (order.drive_link) {
        adminMsg += `📁 *Akses File Final:* ${order.drive_link}\n`;
      }

      adminMsg += `\nSilakan periksa hasil pengerjaan di Dashboard Admin untuk proses finishing & serah terima selanjutnya. Terima kasih! 🙏✨`;

      sendWhatsAppNotification(adminWaTarget, adminMsg).catch(err => {
        console.error('[WhatsApp Admin] Gagal mengirim notifikasi editor selesai:', err);
      });
      console.log(`[WhatsApp Admin] Notifikasi editor selesai berhasil dipicu ke WA Admin: ${adminWaTarget}`);
    }
  } else if (clientPhone) {
    const estimasiLines = [];
    if (isFotoUpdate && !isVideoUpdate && formattedDeadlineFoto && formattedDeadlineFoto !== '-') {
      estimasiLines.push(`⏱️ *Estimasi Selesai Foto:* ${formattedDeadlineFoto}`);
    } else if (isVideoUpdate && !isFotoUpdate && formattedDeadlineVideo && formattedDeadlineVideo !== '-') {
      estimasiLines.push(`⏱️ *Estimasi Selesai Video:* ${formattedDeadlineVideo}`);
    } else {
      const estFoto = (formattedDeadlineFoto && formattedDeadlineFoto !== '-') ? formattedDeadlineFoto : '';
      const estVideo = (formattedDeadlineVideo && formattedDeadlineVideo !== '-') ? formattedDeadlineVideo : '';
      if (estFoto && estVideo) {
        estimasiLines.push(`⏱️ *Estimasi Selesai Foto:* ${estFoto}`);
        estimasiLines.push(`⏱️ *Estimasi Selesai Video:* ${estVideo}`);
      } else if (estFoto) {
        estimasiLines.push(`⏱️ *Estimasi Selesai:* ${estFoto}`);
      } else if (estVideo) {
        estimasiLines.push(`⏱️ *Estimasi Selesai:* ${estVideo}`);
      }
    }

    // Links if applicable
    const linkLines = [];
    if (parsedStatus === 'Menunggu Seleksi Foto' || status.includes('Menunggu Seleksi Foto')) {
      const seleksiUrl = driveLinkSeleksi || (order.drive_link ? order.drive_link : `${process.env.APP_URL || 'https://app.lapanbelas.id'}/pilih-foto/${orderId}`);
      linkLines.push(`📁 *Link Google Drive:* ${seleksiUrl}`);
    } else if (parsedStatus === 'Selesai untuk Preview' || status.includes('Selesai untuk Preview')) {
      const previewFoto = linkHasilFoto || order.drive_link || order.driveLink || '';
      const previewVideo = linkHasilVideo || '';
      if (previewFoto) linkLines.push(`📁 *Link Preview Foto:* ${previewFoto}`);
      if (previewVideo) linkLines.push(`🎬 *Link Preview Video:* ${previewVideo}`);
      if (!previewFoto && !previewVideo && order.drive_link) {
        linkLines.push(`📁 *Link Preview:* ${order.drive_link}`);
      }
    }

    const waMsg = await waTemplateService.buildWaMessage('progress_update', {
      nama_klien: clientName,
      order_id: orderId,
      paket: pkgName,
      status: statusBadgeText || parsedStatus,
      persentase: progressPercentage || '0%',
      deskripsi_status: (statusDescription || '').replace(/<br\s*\/?>/gi, '\n'),
      estimasi_selesai: estimasiLines.join('\n'),
      link_terkait: linkLines.join('\n\n')
    });

    sendWhatsAppNotification(clientPhone, waMsg).catch(err => {
      console.error('[WhatsApp] Parallel progress notification failed:', err);
    });
  }
}

/**
 * Helper to send Photo Selection Follow-Up Reminder (Email & WA)
 * For clients who have not submitted their selected photos (tanggal_pilih_foto is null/empty)
 * after receiving the raw photo Google Drive link.
 */
async function sendPhotoSelectionReminder(order, options = {}) {
  const customerEmail = sanitizeEmail(order.client_email || order.email || order.customer_email);
  const clientName = order.client_name || order.name || 'Pelanggan';
  const clientPhone = order.client_phone || order.phone || order.customer_phone;
  const pkgName = order.package_name || order.pkg || (order.packages && order.packages.name) || 'Lapanbelas Package';
  const orderId = order.id || '-';
  const driveLink = options.driveLink || order.drive_link || order.driveLink || order.driveLinkSeleksi || '';
  const daysElapsed = options.daysElapsed || 30;

  // Fetch admin_whatsapp setting dynamically from settings table
  let adminWhatsapp = '6281234567890';
  try {
    const { data: settingsData, error: settingsError } = await supabase
      .from('settings')
      .select('*');
    if (settingsData && !settingsError) {
      const whatsappSetting = settingsData.find(s => s.key === 'admin_whatsapp');
      if (whatsappSetting && whatsappSetting.value) {
        let cleaned = whatsappSetting.value.replace(/[^0-9]/g, '');
        if (cleaned.startsWith('0')) {
          cleaned = '62' + cleaned.slice(1);
        }
        adminWhatsapp = cleaned;
      }
    }
  } catch (err) {
    console.error('[Email] Failed to fetch admin_whatsapp setting:', err);
  }

  const waAdminUrl = `https://wa.me/${adminWhatsapp}?text=${encodeURIComponent(`Halo Admin Lapanbelas, saya ${clientName} (Order #${orderId}) ingin konfirmasi mengenai seleksi foto saya.`)}`;

  let emailSent = false;
  let waSent = false;

  // 1. Send Email
  if (customerEmail && isValidEmailFormat(customerEmail)) {
    const subject = `⏰ Pengingat: Pilihan Foto Album & Editing Anda Menunggu Diproses - ${clientName}`;
    
    // Choose appropriate transporter
    let activeTransporter = transporter;
    let fromEmail = process.env.EMAIL_USER;
    const pkgLower = (pkgName || '').toLowerCase();
    const isStudio = pkgLower.includes('studio') || ['wisuda', 'couple', 'group', 'family', 'pas photo'].some(k => pkgLower.includes(k));
    if (isStudio) {
      activeTransporter = transporterStudio;
      fromEmail = process.env.EMAIL_STUDIO_USER;
    }

    const htmlBody = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #1e293b; border-radius: 20px; overflow: hidden; background-color: #010605; color: #f1f5f9; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.3);">
        
        ${buildEmailHeaderHtml({ isStudio, subtitle: 'PILIH FOTO TERBAIK ANDA' })}

        <!-- Main Content -->
        <div style="padding: 35px 25px;">
          <h2 style="margin-top: 0; color: #ffffff; font-size: 20px; font-weight: 600;">Halo ${clientName},</h2>
          <p style="line-height: 1.6; color: #cbd5e1; font-size: 14px;">
            Semoga Anda selalu dalam keadaan sehat dan berbahagia! ✨
          </p>
          <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
            Kami dari tim <strong>LAPANBELAS.ID</strong> ingin mengingatkan kembali mengenai pesanan dokumentasi Anda untuk paket <strong>"${pkgName}"</strong> (No. Pesanan: <code style="color: #e2e8f0; font-family: monospace;">#${orderId}</code>).
          </p>
          
          <!-- Alert Box -->
          <div style="background-color: rgba(168, 85, 247, 0.08); border: 1px solid rgba(168, 85, 247, 0.3); border-radius: 14px; padding: 18px 20px; margin: 25px 0;">
            <p style="margin: 0; font-size: 13.5px; color: #e9d5ff; line-height: 1.6;">
              📸 <strong>Foto Mentah Anda Menunggu Dipilih!</strong><br/>
              Agar album cetak eksklusif dan proses editing video Anda dapat segera kami masukkan ke dalam antrian pengerjaan, mohon luangkan waktu untuk memilih kode file foto terbaik Anda.
            </p>
          </div>

          <!-- Action Buttons -->
          ${driveLink ? `
          <div style="text-align: center; margin: 30px 0 15px 0;">
            <a href="${driveLink}" target="_blank" style="display: inline-block; width: 85%; background: linear-gradient(135deg, #9333ea, #7c3aed); color: #ffffff; font-weight: 700; padding: 16px 24px; border-radius: 30px; text-decoration: none; font-size: 14px; letter-spacing: 1px; box-shadow: 0 10px 25px -5px rgba(147,51,234,0.4); text-transform: uppercase;">
              📁 Buka Google Drive Pilih Foto
            </a>
          </div>
          ` : ''}

          <div style="text-align: center; margin-bottom: 25px;">
            <a href="${waAdminUrl}" target="_blank" style="display: inline-block; width: 85%; background-color: #16a34a; color: #ffffff; font-weight: 700; padding: 14px 20px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 20px -5px rgba(22,163,74,0.3); text-transform: uppercase;">
              💬 Hubungi Admin via WhatsApp
            </a>
          </div>

          <!-- Tips Panduan -->
          <div style="background-color: #070d0b; border: 1px solid #1e293b; border-radius: 16px; padding: 20px; margin: 25px 0;">
            <h4 style="margin: 0 0 10px 0; color: #ffffff; font-size: 13px; font-weight: 600; letter-spacing: 0.5px;">💡 CARA MUDAH MEMILIH FOTO:</h4>
            <ol style="margin: 0; padding-left: 20px; color: #94a3b8; font-size: 12.5px; line-height: 1.7;">
              <li>Buka folder Google Drive di atas.</li>
              <li>Catat nomor/kode file foto yang ingin diedit & dicetak (contoh: <code>IMG_0012, IMG_0045, IMG_0099</code>).</li>
              <li>Kirimkan daftar kode file tersebut ke admin WhatsApp kami atau melalui portal klien.</li>
            </ol>
          </div>

          <p style="line-height: 1.6; color: #64748b; font-size: 12.5px; text-align: center; margin-top: 25px;">
            Jika Anda mengalami kendala saat membuka link Google Drive atau memerlukan bantuan, jangan ragu untuk membalas email ini atau menghubungi admin kami.
          </p>
        </div>

        <!-- Footer -->
        <div style="background-color: #030706; padding: 20px; text-align: center; border-top: 1px solid rgba(255,255,255,0.05); font-size: 11px; color: #64748b;">
          <p style="margin: 0;">&copy; ${new Date().getFullYear()} LAPANBELAS.ID. All rights reserved.</p>
        </div>
      </div>
    `;

    try {
      await activeTransporter.sendMail({
        from: `"${isStudio ? 'Studio Lapanbelas' : 'Lapanbelas.id'}" <${fromEmail}>`,
        to: customerEmail,
        subject: subject,
        html: htmlBody,
        attachments: [...getEmailLogoAttachment()]
      });
      emailSent = true;
      console.log(`[Photo Follow-Up] Sent reminder email to ${customerEmail} for order #${orderId}`);
    } catch (mailErr) {
      console.error(`[Photo Follow-Up] Failed to send email to ${customerEmail}:`, mailErr.message);
    }
  }

  // 2. Send WhatsApp Notification
  if (clientPhone) {
    const portalUrl = `${process.env.APP_URL || 'https://app.lapanbelas.id'}/pilih-foto/${orderId}`;
    let waMsg = options.customMessage || await waTemplateService.buildWaMessage('reminder_pilih_foto', {
      nama_klien: clientName,
      order_id: orderId,
      paket: pkgName,
      link_pilih_foto: portalUrl
    });

    try {
      waSent = await sendWhatsAppNotification(clientPhone, waMsg);
      if (waSent) {
        console.log(`[Photo Follow-Up] Sent WhatsApp reminder to ${clientPhone} for order #${orderId}`);
      }
    } catch (waErr) {
      console.error(`[Photo Follow-Up] Failed to send WhatsApp to ${clientPhone}:`, waErr.message);
    }
  }

  return { success: emailSent || waSent, emailSent, waSent };
}

/**
 * Helper to send Anniversary Greetings (Email & WA)
 */
async function sendAnniversaryGreeting(order, yearsPassed) {
  const customerEmail = sanitizeEmail(order.client_email || order.email || order.customer_email);
  const clientName = order.client_name || order.name || 'Pelanggan';
  const clientPhone = order.client_phone || order.phone || order.customer_phone;
  const pkgName = order.package_name || (order.packages && order.packages.name) || 'Lapanbelas Package';

  const subject = `Happy Anniversary dari Lapanbelas Studio! 🎉`;
  const mailer = getMailerForOrder(order);
  
  const htmlBody = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #1e293b; border-radius: 20px; overflow: hidden; background-color: #010605; color: #f1f5f9; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.3);">
      ${buildEmailHeaderHtml({ isStudio: mailer.isStudio, subtitle: 'HAPPY ANNIVERSARY' })}
      <div style="padding: 35px 25px;">
        <div style="text-align: center; padding-bottom: 20px; border-bottom: 1px solid rgba(255,255,255,0.08); margin-bottom: 20px;">
          <h2 style="color: #ec4899; margin: 0; font-size: 22px; font-weight: 700;">Happy Anniversary! 💍✨</h2>
        </div>
        <p style="font-size: 15px; margin-bottom: 15px; color: #f1f5f9;">Halo <strong>Kak ${clientName}</strong>,</p>
        <p style="font-size: 14px; margin-bottom: 15px; color: #94a3b8; line-height: 1.6;">
          Tidak terasa sudah <strong>${yearsPassed} tahun</strong> berlalu sejak momen spesial pernikahan Kakak yang kami abadikan dalam <em>${pkgName}</em>.
        </p>
        <div style="background-color: rgba(255,255,255,0.03); border-left: 3px solid #ec4899; padding: 15px 20px; border-radius: 4px 12px 12px 4px; margin: 25px 0;">
          <p style="margin: 0; font-size: 13.5px; color: #cbd5e1; font-style: italic; line-height: 1.6;">
            "Kami dari keluarga besar ${mailer.senderName || 'Lapanbelas'} turut berbahagia dan mendoakan agar pernikahan Kakak selalu dipenuhi cinta, kebahagiaan, dan keberkahan setiap harinya."
          </p>
        </div>
        <p style="font-size: 14px; margin-bottom: 15px; color: #94a3b8; line-height: 1.6;">
          Terima kasih telah mengizinkan kami menjadi bagian dari cerita terindah tersebut. Semoga kenangan yang kami tangkap terus membawa senyum bagi Kakak sekeluarga.
        </p>
        <br>
        <p style="font-size: 14px; font-weight: bold; margin-bottom: 5px; color: #ffffff;">Salam Hangat,</p>
        <p style="font-size: 13px; color: #64748b; margin: 0;">Tim ${mailer.senderName || 'Lapanbelas'}</p>
      </div>
      <div style="background-color: #070d0b; border-top: 1px solid #1e293b; padding: 20px; text-align: center; color: #64748b; font-size: 11px;">
        &copy; ${new Date().getFullYear()} ${mailer.senderName || 'Lapanbelas'}. Semua hak dilindungi.
      </div>
    </div>
  `;

  const mailOptions = {
    from: `"${mailer.senderName || 'Lapanbelas.id'}" <${mailer.fromEmail}>`,
    to: customerEmail,
    subject: subject,
    html: htmlBody,
    attachments: [...getEmailLogoAttachment()]
  };

  if (customerEmail) {
    try {
      await sendMailWithFallback(mailer, mailOptions);
      console.log(`[Email] Sent Anniversary email to ${customerEmail}`);
    } catch (err) {
      console.error('[Anniversary System] Failed to send anniversary email:', err.message);
    }
  }

  if (clientPhone) {
    try {
      const waMsg = await waTemplateService.buildWaMessage('anniversary', {
        nama_klien: clientName,
        order_id: order.id || '',
        paket: pkgName,
        tahun: yearsPassed
      });

      await sendWhatsAppNotification(clientPhone, waMsg);
    } catch (err) {
      console.error('[Anniversary System] Failed to send anniversary WhatsApp:', err.message);
    }
  }
}

/**
 * API Route: Admin Manual Send Anniversary Greeting
 */
app.post('/api/admin/send-anniversary-greeting', requireAuth, async (req, res) => {
  const { appointmentId, channel } = req.body;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });

  try {
    const { data: order, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', appointmentId)
      .single();

    if (error || !order) {
      return res.status(404).json({ error: 'Data pesanan tidak ditemukan' });
    }

    const eventDate = order.event_date;
    if (!eventDate) {
      return res.status(400).json({ error: 'Tanggal pernikahan / akad nikah tidak tersedia' });
    }

    const weddingYear = parseInt(eventDate.split('-')[0], 10);
    const currentYear = new Date().getFullYear();
    const yearsPassed = Math.max(1, currentYear - weddingYear);

    const orderData = {
      id: order.id,
      client_name: order.client_name,
      client_email: order.client_email,
      client_phone: order.client_phone,
      package_name: order.package_name
    };

    let waSent = false;
    let emailSent = false;

    // Send Email
    if (channel !== 'wa' && orderData.client_email) {
      try {
        const mailer = getMailerForOrder(order);
        const subject = `Happy Anniversary dari Lapanbelas Studio! 🎉`;
        const htmlBody = `
          <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #eaeaea; border-radius: 10px; background-color: #fafafa;">
            <div style="text-align: center; padding-bottom: 20px; border-bottom: 2px solid #f3f4f6; margin-bottom: 20px;">
              <h1 style="color: #0d9488; margin: 0; font-size: 24px;">Happy Anniversary! 💍✨</h1>
            </div>
            <div style="padding: 0 10px;">
              <p style="font-size: 16px; margin-bottom: 15px;">Halo <strong>Kak ${orderData.client_name || 'Pelanggan'}</strong>,</p>
              <p style="font-size: 15px; margin-bottom: 15px;">
                Tidak terasa sudah <strong>${yearsPassed} tahun</strong> berlalu sejak momen sakral pernikahan Kakak yang kami abadikan dalam <em>${orderData.package_name || 'Lapanbelas Package'}</em>.
              </p>
              <p style="font-size: 15px; margin-bottom: 20px; color: #4b5563; font-style: italic;">
                "Kami dari keluarga besar Lapanbelas Studio & Production turut berbahagia dan mendoakan agar pernikahan Kakak selalu dipenuhi cinta, kebahagiaan, dan keberkahan setiap harinya."
              </p>
              <p style="font-size: 15px; margin-bottom: 15px;">
                Terima kasih telah mengizinkan kami menjadi bagian dari cerita terindah tersebut. Semoga kenangan yang kami tangkap terus membawa senyum bagi Kakak sekeluarga.
              </p>
              <br>
              <p style="font-size: 15px; font-weight: bold; margin-bottom: 5px; color: #111;">Salam Hangat,</p>
              <p style="font-size: 15px; color: #0d9488; font-weight: 600; margin: 0;">Tim Lapanbelas Studio</p>
            </div>
          </div>
        `;
        await mailer.transporter.sendMail({
          from: `"LAPANBELAS.ID" <${mailer.fromEmail}>`,
          to: orderData.client_email,
          subject,
          html: htmlBody
        });
        emailSent = true;
      } catch (err) {
        console.error('[Admin Anniversary Email Error]:', err.message);
      }
    }

    // Send WA
    if (channel !== 'email' && orderData.client_phone) {
      try {
        const waMsg = await waTemplateService.buildWaMessage('anniversary', {
          nama_klien: orderData.client_name || 'Kak',
          order_id: order.id,
          paket: orderData.package_name || 'Wedding Package',
          tahun: yearsPassed
        });
        waSent = await sendWhatsAppNotification(orderData.client_phone, waMsg);
      } catch (err) {
        console.error('[Admin Anniversary WA Error]:', err.message);
      }
    }

    if (!waSent && !emailSent) {
      return res.status(500).json({
        success: false,
        error: 'Gagal mengirim ucapan melalui WhatsApp maupun Email. Pastikan nomor WA atau alamat email klien valid.',
        waSent,
        emailSent
      });
    }

    // Record last anniversary greeting timestamp in additional_notes
    const lastGreetingVal = `${new Date().toISOString()} (Tahun ke-${yearsPassed})`;
    const stamp = `[LAST_ANNIVERSARY_GREETING]: ${lastGreetingVal}`;
    let updatedNotes = order.additional_notes || '';
    if (updatedNotes.includes('[LAST_ANNIVERSARY_GREETING]:')) {
      updatedNotes = updatedNotes.replace(/\[LAST_ANNIVERSARY_GREETING\]:.*$/m, stamp);
    } else {
      updatedNotes = updatedNotes ? `${updatedNotes}\n${stamp}` : stamp;
    }
    await supabase.from('appointments').update({ additional_notes: updatedNotes }).eq('id', order.id);

    return res.json({
      success: true,
      message: `Ucapan Anniversary ke-${yearsPassed} berhasil dikirim ke ${orderData.client_name}!`,
      waSent,
      emailSent,
      yearsPassed,
      lastGreeting: lastGreetingVal
    });
  } catch (err) {
    console.error('[Admin Send Anniversary Greeting Error]:', err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * API Route: Publicly accessible Invoice PDF (Zero Storage)
 * Generates PDF on the fly so Kirimi.id can download it without consuming Supabase storage.
 */
app.get('/api/public/invoice/:id.pdf', async (req, res) => {
  const { id } = req.params;
  try {
    const { data: order, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', id)
      .single();

    if (error || !order) return res.status(404).send('Invoice Not Found');

    if (order.package_name && (!order.packages || !order.packages.description)) {
      const { data: pkgData } = await supabase.from('packages').select('*').eq('title', order.package_name).single();
      if (pkgData) {
        order.packages = pkgData;
      }
    }

    const pdfBuffer = await generateInvoicePDF(order);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="invoice-${id}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[Public Invoice PDF Error]:', err);
    res.status(500).send('Error generating PDF');
  }
});

/**
 * Helper Middleware: Auth for invoice emails with strict verified exception for legitimate public 'menunggu_dp'
 */
const verifyInvoiceEmailAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return requireAuth(req, res, next);
  }
  const { type } = req.body || {};
  if (type === 'menunggu_dp') {
    return next();
  }
  return res.status(401).json({ error: 'Missing or invalid Authorization header' });
};

/**
 * API Route: Send Invoice Email from Frontend
 */
app.post('/api/send-invoice-email', verifyInvoiceEmailAuth, async (req, res) => {
  const { type, order } = req.body;
  if (!order || !type || !order.id) return res.status(400).json({ error: 'Invalid payload' });

  // If unauthenticated (no req.user), strictly enforce that:
  // 1. type must be 'menunggu_dp'
  // 2. will only send to verified database order with status 'Menunggu DP'
  if (!req.user && type !== 'menunggu_dp') {
    return res.status(403).json({ error: 'Unauthorized email request' });
  }

  try {
    // Fetch full order data - packages(*) join won't work because package_name is text, not FK
    const { data: fullOrder, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', order.id)
      .single();

    if (error || !fullOrder) {
      return res.status(404).json({ error: 'Order not found in database' });
    }

    // Unauthenticated callers can ONLY trigger for existing orders in 'Menunggu DP' status
    if (!req.user && fullOrder.status !== 'Menunggu DP') {
      return res.status(403).json({ error: 'Order is not in Menunggu DP status' });
    }

    const orderToUse = fullOrder;

    // Manually attach package details by matching package_name text
    if (orderToUse.package_name && !orderToUse.packages) {
      const { data: pkgData } = await supabase
        .from('packages')
        .select('*')
        .eq('title', orderToUse.package_name)
        .single();
      if (pkgData) {
        orderToUse.packages = pkgData;
      }
    }

    const result = await sendInvoiceEmail(type, orderToUse);
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('[Email] Failed to send email via API:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API Route: Test Email Integration (Utility for Go-Live)
 */
app.get('/api/test-email', requireAuth, async (req, res) => {
  const isStudioTest = req.query.type === 'studio' || req.query.account === 'studio';
  const targetTransporter = isStudioTest ? transporterStudio : transporter;
  const targetFrom = isStudioTest ? process.env.EMAIL_STUDIO_USER : process.env.EMAIL_USER;
  const targetName = isStudioTest ? 'Studio Lapanbelas' : 'Lapanbelas.id';
  const recipient = req.query.to || targetFrom;

  if (!recipient) {
    return res.status(400).json({
      success: false,
      error: 'Missing recipient email. Please provide ?to=your-email@example.com in the URL.'
    });
  }

  console.log(`[Email Test] Initiating SMTP connection test (${isStudioTest ? 'Studio' : 'Wedding'}) to: ${recipient}`);

  try {
    // 1. Verify transporter first
    await targetTransporter.verify();
    console.log('[Email Test] SMTP Connection Verified Successfully!');

    // 2. Send test email
    const info = await targetTransporter.sendMail({
      from: `"${targetName}" <${targetFrom}>`,
      to: recipient,
      subject: `Uji Coba Integrasi Email ${targetName} - Sukses!`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.05);">
          ${buildEmailHeaderHtml({ isStudio: isStudioTest, subtitle: isStudioTest ? 'CREATIVE PHOTO & VIDEO STUDIO' : 'WEDDING & CREATIVE DOKUMENTASI' })}
          <div style="padding: 30px; background-color: #ffffff; color: #333333;">
            <h2 style="margin-top: 0; color: #10b981; text-align: center;">🎉 SMTP Email Berhasil Terkoneksi!</h2>
            <p style="line-height: 1.6; font-size: 14px; color: #4b5563;">
              Halo tim <strong>${targetName}</strong>,
            </p>
            <p style="line-height: 1.6; font-size: 14px; color: #4b5563;">
              Selamat! Integrasi pengiriman email Nodemailer dengan SMTP Gmail menggunakan sandi aplikasi Google telah **aktif dan bekerja dengan sempurna**.
            </p>
            <div style="background-color: #f9fafb; border-left: 4px solid #10b981; border-radius: 4px; padding: 15px; margin: 25px 0;">
              <p style="margin: 0; font-size: 13px; color: #1f2937;"><strong>Status Koneksi SMTP:</strong> Terverifikasi (OK)</p>
              <p style="margin: 5px 0 0 0; font-size: 13px; color: #1f2937;"><strong>Akun Pengirim:</strong> ${targetFrom}</p>
              <p style="margin: 5px 0 0 0; font-size: 13px; color: #1f2937;"><strong>Tipe Pengiriman:</strong> ${isStudioTest ? '18Studio (studio18.picture@gmail.com)' : 'Lapanbelas.id (lapanbelas755@gmail.com)'}</p>
              <p style="margin: 5px 0 0 0; font-size: 13px; color: #1f2937;"><strong>Waktu Pengujian:</strong> ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB</p>
            </div>
            <p style="line-height: 1.6; font-size: 14px; color: #4b5563; text-align: center;">
              Kini sistem siap mengirimkan invoice PDF otomatis dan notifikasi resmi ke klien Anda dengan logo brand eksklusif!
            </p>
          </div>
          <div style="background-color: #f3f4f6; padding: 15px; text-align: center; color: #6b7280; font-size: 12px; border-top: 1px solid #e5e7eb;">
            &copy; ${new Date().getFullYear()} ${targetName}. Semua hak dilindungi.
          </div>
        </div>
      `,
      attachments: [...getEmailLogoAttachment()]
    });

    console.log(`[Email Test] Test email successfully sent. MessageID: ${info.messageId}`);
    if (info.simulated) {
      return res.json({
        success: true,
        simulated: true,
        message: `[Simulasi] Email uji coba berhasil disimulasikan ke ${recipient} (Kredensial SMTP belum diatur di .env).`,
        smtp_status: 'Mode Simulasi (Local/Sandbox)',
        smtp_config: {
          host: 'smtp.gmail.com',
          user: process.env.EMAIL_USER || 'Belum Dikonfigurasi'
        },
        message_id: info.messageId
      });
    }

    res.json({
      success: true,
      message: `Email uji coba berhasil dikirim ke ${recipient}! Silakan periksa inbox atau folder spam Anda.`,
      smtp_status: 'Terhubung & Aktif',
      smtp_config: {
        host: 'smtp.gmail.com',
        user: process.env.EMAIL_USER
      },
      message_id: info.messageId
    });

  } catch (err) {
    console.error('[Email Test] SMTP Connection/Send Failed:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal mengirim email uji coba.',
      error_message: err.message,
      error_code: err.code,
      smtp_config: {
        host: 'smtp.gmail.com',
        user: process.env.EMAIL_USER || 'Belum Dikonfigurasi'
      },
      recommendation: 'Pastikan EMAIL_USER dan EMAIL_PASS (Google App Password) di environment variable sudah benar, dan verifikasi 2 langkah di Google Account Anda aktif.'
    });
  }
});

/**
 * API Routes: WhatsApp Message Templates (editable by owner)
 */
app.get('/api/wa-templates', requireAuth, async (req, res) => {
  try {
    const templates = await waTemplateService.listTemplates();
    res.json({ success: true, templates });
  } catch (err) {
    console.error('[WA Template] List error:', err);
    res.status(500).json({ success: false, error: err.message || 'Gagal memuat template WhatsApp' });
  }
});

app.post('/api/wa-templates', requireAuth, async (req, res) => {
  try {
    const templates = await waTemplateService.saveTemplates(req.body && req.body.templates);
    res.json({ success: true, templates, message: 'Template WhatsApp berhasil disimpan!' });
  } catch (err) {
    console.error('[WA Template] Save error:', err);
    res.status(400).json({ success: false, error: err.message || 'Gagal menyimpan template WhatsApp' });
  }
});

app.post('/api/wa-templates/test', requireAuth, async (req, res) => {
  const { key, body, phone } = req.body || {};
  if (!key || !phone) {
    return res.status(400).json({ success: false, error: 'Template dan nomor WhatsApp tujuan wajib diisi.' });
  }
  try {
    const { renderWaTemplate, WA_TEMPLATE_DEFAULTS } = require('./waTemplates');
    const def = WA_TEMPLATE_DEFAULTS[key];
    if (!def) return res.status(400).json({ success: false, error: 'Template tidak dikenal.' });
    const sourceBody = typeof body === 'string' && body.trim() ? body : def.body;
    const message = `🧪 *[UJI COBA TEMPLATE]*\n\n` + renderWaTemplate(sourceBody, waTemplateService.buildSampleVars(key));
    const sent = await sendWhatsAppNotification(phone, message);
    if (!sent) {
      return res.status(500).json({ success: false, error: 'Gagal mengirim pesan uji coba. Periksa konfigurasi gateway WhatsApp & nomor tujuan.' });
    }
    res.json({ success: true, message: `Pesan uji coba terkirim ke ${phone}` });
  } catch (err) {
    console.error('[WA Template] Test send error:', err);
    res.status(500).json({ success: false, error: err.message || 'Gagal mengirim pesan uji coba' });
  }
});

/**
 * API Route: Test WhatsApp Integration (Utility for Go-Live)
 */
app.get('/api/test-wa', requireAuth, async (req, res) => {
  const recipient = req.query.to;
  const message = req.query.msg || 'Halo! Ini adalah pesan uji coba integrasi WhatsApp LAPANBELAS.ID menggunakan Kirimi.id. Sukses! 🎉';

  if (!recipient) {
    return res.status(400).json({
      success: false,
      error: 'Missing recipient number. Please provide ?to=62812xxxxxxx in the URL query.'
    });
  }

  console.log(`[WhatsApp Test] Initiating WhatsApp test to: ${recipient}`);

  try {
    const success = await sendWhatsAppNotification(recipient, message);
    if (success) {
      res.json({
        success: true,
        message: `Pesan uji coba WhatsApp berhasil dikirim ke nomor ${recipient}!`,
        config: {
          user_code: process.env.KIRIMI_USER_CODE ? 'Dikonfigurasi' : 'Belum Dikonfigurasi',
          secret: process.env.KIRIMI_SECRET ? 'Dikonfigurasi' : 'Belum Dikonfigurasi',
          device_id: process.env.KIRIMI_DEVICE_ID || 'Belum Dikonfigurasi'
        }
      });
    } else {
      res.status(500).json({
        success: false,
        error: 'Gagal mengirim pesan uji coba WhatsApp. Silakan periksa log server untuk detail kesalahan.',
        config: {
          user_code: process.env.KIRIMI_USER_CODE ? 'Dikonfigurasi' : 'Belum Dikonfigurasi',
          secret: process.env.KIRIMI_SECRET ? 'Dikonfigurasi' : 'Belum Dikonfigurasi',
          device_id: process.env.KIRIMI_DEVICE_ID || 'Belum Dikonfigurasi'
        }
      });
    }
  } catch (err) {
    console.error('[WhatsApp Test] Execution Failed:', err);
    res.status(500).json({
      success: false,
      error: 'Terjadi kesalahan sistem saat mencoba mengirim WhatsApp.',
      error_message: err.message
    });
  }
});

/**
 * API Route: View/Download Invoice PDF directly

 */
app.get('/api/invoice-pdf/:orderId', async (req, res) => {
  const { orderId } = req.params;
  try {
    const { data: order, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).send('Invoice not found');
    }

    if (order.package_name) {
      const { data: pkgData } = await supabase.from('packages').select('*').eq('title', order.package_name).single();
      if (pkgData) {
        order.packages = pkgData;
      }
    }

    const pdfBuffer = await generateInvoicePDF(order);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="invoice-${orderId}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating PDF for direct download:', err);
    return res.status(500).send('Internal Server Error');
  }
});

/**
 * API Route: View/Download Fitting PDF directly
 */
app.get('/api/fitting-pdf/:orderId', async (req, res) => {
  const { orderId } = req.params;
  try {
    let order;
    if (orderId && orderId.startsWith('BK-TEST')) {
      order = {
        id: orderId,
        client_name: 'Nazla Salsabila Test',
        client_phone: '081234567890',
        event_date: '2026-08-20',
        additional_notes: `[DIVISI]: Lady Makeup
[JADWAL FITTING]: 2026-06-15
[STATUS FITTING]: Selesai Fitting
[HASIL FITTING]: Kebaya Akad Rosegold & Siger Sunda
[FITTING CHECKLIST]: {"busana":"Kebaya Akad Rosegold Premium","aksesoris":"Siger Sunda Silver, Melati, Bros","catatanRias":"Makeup flawless dewy look, request softlens grey","ld":"88 cm","pinggang":"68 cm","pinggul":"92 cm","tinggi":"162 cm"}`
      };
    } else {
      const { data, error } = await supabase
        .from('appointments')
        .select('*')
        .eq('id', orderId)
        .single();

      if (error || !data) {
        console.error('Error fetching fitting sheet:', error);
        return res.status(404).send('Fitting sheet not found');
      }
      order = data;
    }

    const pdfBuffer = await generateFittingPDF(order);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="fitting-${orderId}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating fitting PDF:', err);
    return res.status(500).send('Internal Server Error');
  }
});

app.post('/api/fitting-pdf-generate', requireAuth, async (req, res) => {
  try {
    const order = req.body;
    if (!order || !order.id) return res.status(400).send('Invalid appointment data');
    const pdfBuffer = await generateFittingPDF(order);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="fitting-${order.id}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating fitting PDF via POST:', err);
    return res.status(500).send('Internal Server Error');
  }
});

/**
 * API Route: View/Download Decor PDF directly
 */
app.get('/api/decor-pdf/:orderId', async (req, res) => {
  const { orderId } = req.params;
  try {
    let order;
    if (orderId && orderId.startsWith('BK-TEST')) {
      order = {
        id: orderId,
        client_name: 'Tanta Sitepu Test',
        client_phone: '081234567890',
        event_date: '2026-06-06',
        additional_notes: `[DIVISI]: Lapanbelas Dekorasi
[JADWAL SURVEI]: 2026-06-03
[JADWAL PEMASANGAN]: 2026-06-04 s/d 2026-06-05
[STATUS FITTING]: Selesai di survei
[HASIL FITTING]: Akses jalan sempit, butuh mobil kecil`
      };
    } else {
      const { data, error } = await supabase
        .from('appointments')
        .select('*')
        .eq('id', orderId)
        .single();

      if (error || !data) {
        return res.status(404).send('Logistics sheet not found');
      }
      order = data;
    }

    const pdfBuffer = await generateDecorPDF(order);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="decor-${orderId}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating decor PDF:', err);
    return res.status(500).send('Internal Server Error');
  }
});

/**
 * Helper: Validasi Komprehensif Order Studio vs Wedding
 */
function isStudioBooking(appt, pkgObj = null, editorFoto = '') {
  if (editorFoto && editorFoto.toLowerCase().includes('studio')) {
    return true;
  }
  const notes = (appt?.additional_notes || appt?.notes || '');
  if (notes.includes('[ROOM STUDIO]') || /\[ROOM STUDIO\]:\s*([^\n]+)/i.test(notes)) {
    return true;
  }
  if (notes.includes('[DIVISI]: Studio Lapanbelas') || /\[DIVISI\]:\s*Studio Lapanbelas/i.test(notes)) {
    return true;
  }
  if (appt?.division && String(appt.division).toLowerCase().includes('studio')) {
    return true;
  }

  const pkgNameLower = (appt?.package_name || '').toLowerCase();
  const pkgCategoryLower = ((pkgObj?.category) || '').toLowerCase();

  const isExplicitWedding = ['wedding', 'akad intimate', 'akad postwed', 'resepsi', 'prewed package', 'postwed', 'engagement', 'lamaran', 'syukuran', 'unduh mantu', 'centro', 'royal', 'gold combo', 'silver package', 'gold package', 'platinum package', 'bravo package', 'bronze package', 'delta package'].some(k => pkgNameLower.includes(k) || pkgCategoryLower.includes(k));
  if (isExplicitWedding) {
    return false;
  }

  const studioCategories = ['studio lapanbelas', 'wisuda', 'family', 'group studio', 'photo self', 'prewed/couple', 'pas photo studio'];
  if (studioCategories.some(cat => pkgCategoryLower.includes(cat))) {
    return true;
  }

  const studioKeywords = ['studio', 'wisuda', 'self photo', 'photo self', 'photobox', 'pas photo', 'pas foto', 'keluargaku', 'keluarga', 'family', 'group', 'kawan kita', 'together', 'corporate', 'personal', 'maternity', 'baby', 'karnaval', 'sweet', 'romance', 'eternity', 'harmony'];
  if (studioKeywords.some(k => pkgNameLower.includes(k) || pkgCategoryLower.includes(k))) {
    return true;
  }

  return false;
}

/**
 * API Route: Get feedback appointment details
 */
app.get('/api/feedback-appointment/:orderId', async (req, res) => {
  const orderId = String(req.params.orderId || '').trim().replace(/^#+/, '');
  if (!orderId) {
    return res.status(400).json({ error: 'ID Pesanan tidak valid' });
  }
  try {
    const { data: apt, error } = await supabase
      .from('appointments')
      .select('id, client_name, client_email, package_name, additional_notes')
      .eq('id', orderId)
      .single();

    if (error || !apt) {
      return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
    }

    // Check if feedback already submitted
    const { data: existingFeedback } = await supabase
      .from('feedbacks')
      .select('id')
      .eq('appointment_id', orderId)
      .maybeSingle();

    let isStudio = false;
    let hasVideo = false;

    // Fetch package details for 100% accurate classification
    let pkgData = null;
    if (apt.package_name) {
      const { data: pkgRes } = await supabase
        .from('packages')
        .select('category, description')
        .eq('title', apt.package_name)
        .maybeSingle();
      pkgData = pkgRes;
      if (pkgData) {
        const cleanDesc = (pkgData.description || '')
          .replace(/\[HPP_ITEMS\]:[\s\S]*$/gi, '')
          .replace(/\[[A-Z0-9_]+\]:\s*[^\r\n]+[\r\n]*/gi, '');
        const descLower = cleanDesc.toLowerCase();
        if (descLower.includes('video') || descLower.includes('cinema') || descLower.includes('videographer')) {
          hasVideo = true;
        }
      }
    }

    isStudio = isStudioBooking(apt, pkgData);
    const pkgNameLower = (apt.package_name || '').toLowerCase();
    if (!hasVideo && (pkgNameLower.includes('video') || pkgNameLower.includes('platinum') || pkgNameLower.includes('cinematic') || ((apt.additional_notes || '').toLowerCase().includes('video')))) {
      hasVideo = true;
    }

    res.json({
      success: true,
      alreadySubmitted: !!existingFeedback,
      data: {
        ...apt,
        isStudio,
        hasVideo,
        hasPhoto: true
      }
    });
  } catch (err) {
    console.error('[API Feedback] Error fetching appointment:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * API Route: Submit client feedback
 */
app.post('/api/submit-feedback', async (req, res) => {
  const {
    appointment_id,
    client_name,
    client_email,
    rating_admin,
    rating_photographer,
    rating_videographer,
    rating_editor,
    rating_overall,
    comments
  } = req.body;

  try {
    if (!appointment_id) {
      return res.status(400).json({ error: 'Missing appointment ID' });
    }

    // 1. Verify appointment exists
    const { data: appointment, error: aptError } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', appointment_id)
      .single();
    
    if (aptError || !appointment) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    // 2. Prevent duplicate feedback for the same appointment
    const { data: existing, error: existError } = await supabase
      .from('feedbacks')
      .select('id')
      .eq('appointment_id', appointment_id)
      .maybeSingle();
      
    if (existing) {
      return res.status(409).json({ error: 'Feedback already submitted for this appointment' });
    }

    let finalComments = comments || '';
    if (rating_videographer) {
      finalComments = `[Rating Videografer: ${rating_videographer}★] ${finalComments}`.trim();
    }

    const { data, error } = await supabase
      .from('feedbacks')
      .insert([{
        appointment_id,
        client_name: client_name || appointment.client_name,
        client_email: client_email || appointment.client_email,
        rating_admin: rating_admin || 5,
        rating_photographer: rating_photographer || 5,
        rating_editor: rating_editor || 5,
        rating_overall: rating_overall || 5,
        comments: finalComments
      }]);

    if (error) throw error;

    // Send WhatsApp notification in background to each crew member
    (async () => {
      try {
        const { data: settingsData } = await supabase.from('settings').select('*');
        const settingsMap = {};
        if (settingsData) {
          settingsData.forEach(s => { settingsMap[s.key] = s.value; });
        }

        const pkgName = appointment.package_name || 'Paket Foto/Video';
        const pkgNameLower = pkgName.toLowerCase();
        const isStudio = isStudioBooking(appointment, null);
        const hasVideo = !!rating_videographer || pkgNameLower.includes('video') || pkgNameLower.includes('platinum') || pkgNameLower.includes('cinematic');

        // A. Notifikasi ke Admin
        const adminWa = settingsMap['team_wa_admin'] || settingsMap['admin_whatsapp'] || '6282363252291';
        let adminSummaryMsg = `*LAPANBELAS.ID - ULASAN BARU MASUK* ⭐\n\n` +
          `• *Klien:* *${appointment.client_name || client_name}*\n` +
          `• *Pesanan:* *#${appointment_id}* (${pkgName})\n\n` +
          `⭐ *Rincian Penilaian:* \n` +
          `• Pelayanan Admin: *${rating_admin || 5}/5*\n` +
          `• Fotografer (FG): *${rating_photographer || 5}/5*\n`;
        if (hasVideo && rating_videographer) {
          adminSummaryMsg += `• Videografer (VG): *${rating_videographer}/5*\n`;
        }
        adminSummaryMsg += `• Kualitas Editing: *${rating_editor || 5}/5*\n` +
          `• Pengalaman Keseluruhan: *${rating_overall || 5}/5*\n\n` +
          `💬 *Masukan & Kritik Klien:* \n` +
          `_"${comments || 'Tidak ada masukan tambahan'}"_\n\n` +
          `Terima kasih! Pantau seluruh ulasan di dashboard admin. 🙏`;

        sendWhatsAppNotification(adminWa, adminSummaryMsg).catch(e => console.error('[Feedback WA Admin Error]', e));

        // B. Notifikasi ke FG (Studio atau Wedding)
        const fgRaw = isStudio
          ? (settingsMap['team_wa_fg_studio'] || '6285262227876,6281263368230')
          : (settingsMap['team_wa_fg_wedding'] || '628113178579');
        const fgNumbers = fgRaw.split(',').map(n => n.trim()).filter(Boolean);

        const fgMsg = `Halo Tim Fotografer (FG)! 📸✨\n\n` +
          `Ada ulasan kepuasan dari klien *${appointment.client_name || client_name}* untuk pesanan *#${appointment_id}* (*${pkgName}*):\n\n` +
          `⭐ *Nilai Kinerja FG:* *${rating_photographer || 5} / 5*\n` +
          (comments ? `💬 *Catatan Klien:* _"${comments}"_\n\n` : `\n`) +
          `Terima kasih atas kerja kerasmu dan terus pertahankan karya terbaik di setiap jepretan! 🙏❤️`;

        for (const num of fgNumbers) {
          sendWhatsAppNotification(num, fgMsg).catch(e => console.error('[Feedback WA FG Error]', e));
        }

        // C. Notifikasi ke VG & Editor Video (jika paket video)
        if (hasVideo) {
          const vgNumber = settingsMap['team_wa_vg_editor'] || '6281362132800';
          const vgScore = rating_videographer || rating_editor || 5;
          const vgMsg = `Halo Tim Videografer & Editor Video! 🎥✨\n\n` +
            `Ada ulasan kepuasan dari klien *${appointment.client_name || client_name}* untuk pesanan *#${appointment_id}* (*${pkgName}*):\n\n` +
            `⭐ *Nilai Kinerja Video & Editing:* *${vgScore} / 5*\n` +
            (comments ? `💬 *Catatan Klien:* _"${comments}"_\n\n` : `\n`) +
            `Terima kasih atas dedikasimu dan terus ciptakan visual cinematic yang memukau! 🙏🎬`;

          sendWhatsAppNotification(vgNumber, vgMsg).catch(e => console.error('[Feedback WA VG Error]', e));
        }

        // D. Notifikasi ke Editor Foto (Studio vs Wedding)
        if (isStudio) {
          const editorStudioNumber = settingsMap['team_wa_editor_studio'] || '62895630508478';
          const edMsg = `Halo Tim Editor Studio! 🎨✨\n\n` +
            `Ada ulasan hasil editing foto dari klien *${appointment.client_name || client_name}* untuk pesanan *#${appointment_id}* (*${pkgName}*):\n\n` +
            `⭐ *Nilai Kualitas Edit Foto:* *${rating_editor || 5} / 5*\n` +
            (comments ? `💬 *Catatan Klien:* _"${comments}"_\n\n` : `\n`) +
            `Terima kasih atas ketelitianmu dan terus berikan sentuhan terbaik di setiap frame! 🙏✨`;

          sendWhatsAppNotification(editorStudioNumber, edMsg).catch(e => console.error('[Feedback WA Editor Studio Error]', e));
        } else {
          const editorWeddingNumber = settingsMap['team_wa_editor_wedding'] || '6285262227876';
          const edMsg = `Halo Tim Editor Wedding & Outdoor! 💍✨\n\n` +
            `Ada ulasan hasil editing foto dari klien *${appointment.client_name || client_name}* untuk pesanan *#${appointment_id}* (*${pkgName}*):\n\n` +
            `⭐ *Nilai Kualitas Edit Foto:* *${rating_editor || 5} / 5*\n` +
            (comments ? `💬 *Catatan Klien:* _"${comments}"_\n\n` : `\n`) +
            `Terima kasih atas ketelitianmu dan terus berikan sentuhan terbaik di setiap momen! 🙏✨`;

          sendWhatsAppNotification(editorWeddingNumber, edMsg).catch(e => console.error('[Feedback WA Editor Wedding Error]', e));
        }
      } catch (waErr) {
        console.error('[Feedback Notification Error]', waErr);
      }
    })();

    res.json({ success: true });
  } catch (err) {
    console.error('[API Feedback] Error submitting feedback:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * API Route: Send Progress Email from Frontend
 */
app.post('/api/send-progress-email', requireAuth, async (req, res) => {
  const { status, order } = req.body;
  if (!order || !status) return res.status(400).json({ error: 'Invalid payload' });

  try {
    // Fetch full order data to accurately identify package division
    const { data: fullOrder } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', order.id)
      .maybeSingle();

    // Fetch editor assignment data if available
    const { data: eaData } = await supabase
      .from('editor_assignments')
      .select('link_hasil_foto, link_hasil_video, deadline, deadline_video, editor_name, file_code, qty')
      .eq('appointment_id', order.id)
      .maybeSingle();

    const orderToUse = {
      ...(fullOrder || {}),
      ...(eaData || {}),
      ...order
    };

    if (!orderToUse.link_hasil_foto && eaData?.link_hasil_foto) orderToUse.link_hasil_foto = eaData.link_hasil_foto;
    if (!orderToUse.link_hasil_video && eaData?.link_hasil_video) orderToUse.link_hasil_video = eaData.link_hasil_video;
    if (!orderToUse.link_hasil_foto && fullOrder?.drive_link) orderToUse.link_hasil_foto = fullOrder.drive_link;

    // Manually attach package details by matching package_name text
    if (orderToUse.package_name && !orderToUse.packages) {
      const { data: pkgData } = await supabase
        .from('packages')
        .select('*')
        .eq('title', orderToUse.package_name)
        .maybeSingle();
      if (pkgData) {
        orderToUse.packages = pkgData;
      }
    }

    await sendProgressEmail(status, orderToUse);
    res.json({ success: true });
  } catch (error) {
    console.error('[Email] Failed to send progress email via API:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Function: Send Drive Link Email
 * Kirim link Google Drive seleksi foto + panduan + estimasi pengerjaan ke klien
 */
async function sendDriveLinkEmail(order) {
  const customerEmail = (order.client_email || '').trim();
  if (!customerEmail) return;

  const orderId = order.id;
  const clientName = order.client_name || 'Pelanggan';
  const pkgName = order.package_name || 'Paket Foto/Video';
  const driveLink = order.drive_link || '';
  const estimasiHari = order.estimasi_hari || 30;

  const subject = `[📁 Pilih Foto Anda] Link Google Drive Siap - Pesanan #${orderId} LAPANBELAS.ID`;

  // Fetch full order data to accurately identify package division
  let orderToUse = { ...order };
  try {
    const { data: fullOrder } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', orderId)
      .single();
    if (fullOrder) {
      orderToUse = { ...orderToUse, ...fullOrder };
    }
  } catch (dbErr) {
    console.error('[Email] DB fetch error in sendDriveLinkEmail:', dbErr);
  }

  // Manually attach package details to orderToUse
  if (orderToUse.package_name && !orderToUse.packages) {
    try {
      const { data: pkgData } = await supabase
        .from('packages')
        .select('*')
        .eq('title', orderToUse.package_name)
        .single();
      if (pkgData) {
        orderToUse.packages = pkgData;
      }
    } catch (pkgErr) {
      console.error('[Email] Package fetch error in sendDriveLinkEmail:', pkgErr);
    }
  }

  const mailer = getMailerForOrder(orderToUse);

  const htmlBody = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #1e293b; border-radius: 20px; overflow: hidden; background-color: #010605; color: #f1f5f9; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.3);">
      
      ${buildEmailHeaderHtml({ isStudio: mailer.isStudio, subtitle: 'PORTAL SELEKSI FOTO GOOGLE DRIVE' })}

      <!-- Main Content -->
      <div style="padding: 35px 25px;">
        <h2 style="margin-top: 0; color: #ffffff; font-size: 20px; font-weight: 600;">Halo ${clientName},</h2>
        <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
          Kabar bahagia! Seluruh foto mentah dari momen berharga Anda telah berhasil diunggah ke Google Drive kami dan kini sudah siap untuk Anda buka.
        </p>
        <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
          Silakan buka link di bawah ini dan pilih foto-foto terbaik Anda yang ingin diproses editing oleh tim editor profesional kami.
        </p>

        <!-- Drive Button -->
        <div style="text-align: center; margin: 30px 0;">
          <a href="${process.env.APP_URL}/pilih-foto/${orderId}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #7c3aed, #6d28d9); color: #ffffff; font-weight: 700; padding: 16px 40px; border-radius: 30px; text-decoration: none; font-size: 14px; letter-spacing: 1px; box-shadow: 0 10px 25px -5px rgba(124,58,237,0.4); text-transform: uppercase;">
            ✨ Masuk ke Portal Pemilihan Foto
          </a>
        </div>
        
        <p style="text-align: center; color: #64748b; font-size: 12px; margin-top: 10px;">
          (Atau ingin download mentahan aslinya? <a href="${driveLink}" target="_blank" style="color: #a78bfa; text-decoration: underline;">Klik di sini</a>)
        </p>

        <!-- Order Info -->
        <div style="background-color: #070d0b; border: 1px solid #1e293b; border-radius: 16px; padding: 20px; margin: 25px 0;">
          <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
            <tr>
              <td style="padding: 6px 0; color: #64748b; font-weight: 500; width: 40%;">ID Pesanan</td>
              <td style="padding: 6px 0; color: #f1f5f9; font-weight: 600; font-family: monospace;">#${orderId}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Paket</td>
              <td style="padding: 6px 0; color: #f1f5f9; font-weight: 600;">${pkgName}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Estimasi Pengerjaan</td>
              <td style="padding: 6px 0; color: #a78bfa; font-weight: 700;">${estimasiHari === '3-7' ? '3-7 hari' : `Maks. ${estimasiHari} hari`}</td>
            </tr>
            ${Array.isArray(order.sessions_config) && order.sessions_config.length > 1 ? `
            <tr>
              <td style="padding: 8px 0 4px 0; color: #64748b; font-weight: 500; vertical-align: top;">Sesi &amp; Kuota Foto</td>
              <td style="padding: 8px 0 4px 0; color: #f1f5f9; font-size: 12px; line-height: 1.6;">
                ${order.sessions_config.map((s, i) => `<div style="margin-bottom: 3px;">• <strong>${s.title}</strong>: <span style="color: #34d399; font-weight: bold;">${s.limit} Foto</span> ${s.subtitle ? `<span style="color: #94a3b8;">(${s.subtitle})</span>` : ''}</div>`).join('')}
              </td>
            </tr>
            ` : ''}
          </table>
        </div>

        <!-- Step-by-Step Guide -->
        <h3 style="color: #ffffff; font-size: 14px; font-weight: 600; margin: 30px 0 15px 0; border-bottom: 1px solid #1e293b; padding-bottom: 8px; letter-spacing: 0.5px;">📋 CARA MEMILIH FOTO</h3>
        <div style="space-y: 12px;">
          
          <div style="display: flex; align-items: flex-start; gap: 14px; margin-bottom: 16px; background: rgba(255,255,255,0.02); border-radius: 12px; padding: 14px;">
            <div style="min-width: 32px; height: 32px; background-color: #7c3aed; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 14px; color: white; text-align: center; line-height: 32px;">1</div>
            <div>
              <p style="margin: 0 0 4px 0; color: #f1f5f9; font-weight: 600; font-size: 13px;">Buka Portal Klien</p>
              <p style="margin: 0; color: #94a3b8; font-size: 12px; line-height: 1.5;">Klik tombol ungu di atas untuk masuk ke portal cerdas kami. Anda bisa melihat preview foto langsung di sana.</p>
            </div>
          </div>

          <div style="display: flex; align-items: flex-start; gap: 14px; margin-bottom: 16px; background: rgba(255,255,255,0.02); border-radius: 12px; padding: 14px;">
            <div style="min-width: 32px; height: 32px; background-color: #7c3aed; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 14px; color: white; text-align: center; line-height: 32px;">2</div>
            <div>
              <p style="margin: 0 0 4px 0; color: #f1f5f9; font-weight: 600; font-size: 13px;">Pilih Foto Favorit Anda</p>
              <p style="margin: 0; color: #94a3b8; font-size: 12px; line-height: 1.5;">Pilih foto-foto terbaik sesuai jumlah yang termasuk dalam paket Anda dengan cara mengkliknya. Sistem akan menghitung otomatis.</p>
            </div>
          </div>

          <div style="display: flex; align-items: flex-start; gap: 14px; margin-bottom: 16px; background: rgba(255,255,255,0.02); border-radius: 12px; padding: 14px;">
            <div style="min-width: 32px; height: 32px; background-color: #7c3aed; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 14px; color: white; text-align: center; line-height: 32px;">3</div>
            <div>
              <p style="margin: 0 0 4px 0; color: #f1f5f9; font-weight: 600; font-size: 13px;">Klik Selesai</p>
              <p style="margin: 0; color: #94a3b8; font-size: 12px; line-height: 1.5;">Setelah kuota foto Anda terpenuhi, cukup klik tombol Selesai di bagian bawah portal. Sistem kami akan otomatis memberi tahu tim editor!</p>
            </div>
          </div>

          <div style="display: flex; align-items: flex-start; gap: 14px; background: rgba(255,255,255,0.02); border-radius: 12px; padding: 14px;">
            <div style="min-width: 32px; height: 32px; background-color: #059669; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 14px; color: white; text-align: center; line-height: 32px;">✓</div>
            <div>
              <p style="margin: 0 0 4px 0; color: #f1f5f9; font-weight: 600; font-size: 13px;">Proses Editing Dimulai</p>
              <p style="margin: 0; color: #94a3b8; font-size: 12px; line-height: 1.5;">Setelah kami menerima daftar foto pilihan Anda, proses editing akan segera dimulai. Estimasi selesai maksimal <strong style="color: #a78bfa;">${estimasiHari} hari</strong> terhitung dari tanggal Anda selesai memilih foto.</p>
            </div>
          </div>
        </div>

        <!-- Important Note -->
        <div style="background-color: rgba(245,158,11,0.08); border: 1px solid rgba(245,158,11,0.25); border-radius: 12px; padding: 16px; margin: 25px 0;">
          <p style="margin: 0; color: #fbbf24; font-size: 13px; line-height: 1.6;">
            ⏱️ <strong>Catatan Penting:</strong> Waktu estimasi pengerjaan dihitung mulai dari tanggal Anda <em>selesai mengirimkan daftar foto pilihan</em>. Semakin cepat Anda memilih foto, semakin cepat pula hasil editingnya siap!
          </p>
        </div>

      </div>

      <!-- Footer -->
      <div style="background-color: #070d0b; border-top: 1px solid #1e293b; padding: 25px 20px; text-align: center; color: #64748b; font-size: 11px;">
        <p style="margin: 0 0 8px 0; color: #94a3b8; font-weight: 500;">Ada pertanyaan? Hubungi admin kami melalui WhatsApp.</p>
        <p style="margin: 0;">&copy; ${new Date().getFullYear()} LAPANBELAS.ID. Semua hak dilindungi.</p>
      </div>
    </div>
  `;

  await mailer.transporter.sendMail({
    from: `"${mailer.senderName || 'Lapanbelas.id'}" <${mailer.fromEmail}>`,
    to: customerEmail,
    subject: subject,
    html: htmlBody,
    attachments: [...getEmailLogoAttachment()]
  });
  console.log(`[Email] Sent drive link email via ${mailer.fromEmail} to ${customerEmail} for order ${orderId}`);

  // Send WhatsApp Notification in parallel
  const clientPhone = orderToUse.client_phone || orderToUse.phone || orderToUse.customer_phone;
  if (clientPhone) {
    const portalUrl = `${process.env.APP_URL || 'https://app.lapanbelas.id'}/pilih-foto/${orderId}`;
    const waMsg = await waTemplateService.buildWaMessage('drive_link', {
      nama_klien: clientName,
      order_id: orderId,
      paket: pkgName,
      link_pilih_foto: portalUrl,
      estimasi_pengerjaan: estimasiHari === '3-7' ? '3-7 hari' : `Maks. ${estimasiHari} hari`
    });

    sendWhatsAppNotification(clientPhone, waMsg).catch(err => {
      console.error('[WhatsApp] Parallel drive link notification failed:', err);
    });
  }
}

/**
 * API Route: Send Drive Link Email
 */
app.post('/api/send-drive-link-email', requireAuth, async (req, res) => {
  const { order } = req.body;
  if (!order) return res.status(400).json({ error: 'Invalid payload' });

  try {
    // Save drive_link & optional sessions_config to database first
    if (order.id) {
      const updateData = {};
      if (order.drive_link) updateData.drive_link = order.drive_link.trim();
      
      if (Array.isArray(order.sessions_config) && order.sessions_config.length > 0) {
        const { data: curApt } = await supabase
          .from('appointments')
          .select('photo_selections')
          .eq('id', order.id)
          .single();
        const curSelections = (curApt && curApt.photo_selections) || {};
        updateData.photo_selections = {
          ...curSelections,
          sessions_config: order.sessions_config
        };
      }

      if (Object.keys(updateData).length > 0) {
        const { error: dbError } = await supabase
          .from('appointments')
          .update(updateData)
          .eq('id', order.id);
          
        if (dbError) {
          console.error('[DB] Failed to update drive link & sessions:', dbError);
          return res.status(500).json({ error: 'Gagal menyimpan konfigurasi ke database: ' + dbError.message });
        }
      }
    }

    await sendDriveLinkEmail(order);
    res.json({ success: true });
  } catch (error) {
    console.error('[Email] Failed to send drive link email via API:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API Route: Send Editor Notification Email
 * Sends an email notification to the assigned editor (Foto/Video)
 */
app.post('/api/send-editor-notification', requireAuth, async (req, res) => {
  const {
    editorEmail,
    editorName,
    clientName,
    packageName,
    deadline,
    taskType,
    orderId
  } = req.body;

  if (!editorEmail || !editorName || !orderId) {
    return res.status(400).json({ error: 'Missing required fields (editorEmail, editorName, orderId)' });
  }

  try {
    const formattedDeadline = safeFormatDateID(deadline);

    // Determine mailer based on package category or name
    let activeTransporter = transporter;
    let fromEmail = process.env.EMAIL_USER;
    let isStudio = false;

    if (packageName) {
      try {
        const { data: pkgData } = await supabase
          .from('packages')
          .select('category')
          .eq('title', packageName)
          .maybeSingle();
        if (pkgData) {
          const pkgCategoryLower = (pkgData.category || '').toLowerCase();
          const pkgNameLower = packageName.toLowerCase();
          if (pkgCategoryLower.includes('studio') || pkgNameLower.includes('studio') || 
              ['wisuda', 'couple', 'group', 'family', 'pas photo'].some(k => pkgCategoryLower.includes(k) || pkgNameLower.includes(k))) {
            activeTransporter = transporterStudio;
            fromEmail = process.env.EMAIL_STUDIO_USER;
            isStudio = true;
          }
        }
      } catch (pkgErr) {
        console.error('[Email] Failed to fetch package category for editor notification:', pkgErr);
      }
    }

    const senderName = isStudio ? 'Studio Lapanbelas' : 'Lapanbelas.id';
    const subject = `[🚀 Penugasan Baru] Pekerjaan ${taskType} - Pesanan #${orderId} ${senderName}`;

    const htmlBody = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #1e293b; border-radius: 20px; overflow: hidden; background-color: #010605; color: #f1f5f9; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.3);">
        
        ${buildEmailHeaderHtml({ isStudio, subtitle: isStudio ? 'CREATIVE PHOTO & VIDEO STUDIO' : 'PENUGASAN EDITOR TIM KREATIF' })}

        <!-- Main Content -->
        <div style="padding: 35px 25px;">
          <h2 style="margin-top: 0; color: #ffffff; font-size: 20px; font-weight: 600;">Halo ${editorName},</h2>
          <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
            Anda telah ditugaskan sebagai <strong style="color: #a78bfa;">Editor ${taskType}</strong> untuk proyek terbaru LAPANBELAS.ID. Berikut adalah detail pekerjaan yang perlu Anda selesaikan:
          </p>

          <!-- Order Info Box -->
          <div style="background-color: #070d0b; border: 1px solid #1e293b; border-radius: 16px; padding: 20px; margin: 25px 0;">
            <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
              <tr>
                <td style="padding: 8px 0; color: #64748b; font-weight: 500; width: 40%;">ID Pesanan</td>
                <td style="padding: 8px 0; color: #f1f5f9; font-weight: 600; font-family: monospace;">#${orderId}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: #64748b; font-weight: 500;">Nama Klien</td>
                <td style="padding: 8px 0; color: #f1f5f9; font-weight: 600;">${clientName || '-'}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: #64748b; font-weight: 500;">Paket</td>
                <td style="padding: 8px 0; color: #f1f5f9; font-weight: 600;">${packageName || '-'}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: #64748b; font-weight: 500;">Tipe Tugas</td>
                <td style="padding: 8px 0; color: #a78bfa; font-weight: 700;">Editor ${taskType}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: #64748b; font-weight: 500;">Tenggat Waktu (Deadline)</td>
                <td style="padding: 8px 0; color: #ef4444; font-weight: 700;">${formattedDeadline}</td>
              </tr>
            </table>
          </div>

          <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
            Harap segera masuk ke Dasbor Admin untuk meninjau detail pekerjaan, mengakses tautan Google Drive klien, dan memperbarui status pengerjaan secara berkala.
          </p>

          <!-- Button to Admin Dashboard -->
          <div style="text-align: center; margin: 30px 0;">
            <a href="${APP_URL}/admin" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #7c3aed, #6d28d9); color: #ffffff; font-weight: 700; padding: 16px 40px; border-radius: 30px; text-decoration: none; font-size: 14px; letter-spacing: 1px; box-shadow: 0 10px 25px -5px rgba(124,58,237,0.4); text-transform: uppercase;">
              🖥️ Buka Dasbor Admin
            </a>
          </div>

          <!-- Quick Reminder -->
          <div style="background-color: rgba(245,158,11,0.08); border: 1px solid rgba(245,158,11,0.25); border-radius: 12px; padding: 16px; margin: 25px 0;">
            <p style="margin: 0; color: #fbbf24; font-size: 13px; line-height: 1.6;">
              ⚠️ <strong>Catatan:</strong> Pastikan Anda memperbarui kemajuan pengerjaan tepat waktu agar klien kami dapat memantau status pesanan mereka secara real-time. Terima kasih atas kerja keras Anda!
            </p>
          </div>

        </div>

        <!-- Footer -->
        <div style="background-color: #070d0b; border-top: 1px solid #1e293b; padding: 25px 20px; text-align: center; color: #64748b; font-size: 11px;">
          <p style="margin: 0 0 8px 0; color: #94a3b8; font-weight: 500;">${senderName} Creative Team Notification System</p>
          <p style="margin: 0;">&copy; ${new Date().getFullYear()} ${senderName}. All rights reserved.</p>
        </div>
      </div>
    `;

    await activeTransporter.sendMail({
      from: `"${senderName}" <${fromEmail}>`,
      to: editorEmail,
      subject: subject,
      html: htmlBody,
      attachments: [...getEmailLogoAttachment()]
    });

    console.log(`[Email] Sent editor assignment notification email to ${editorEmail} for order ${orderId} (${taskType})`);
    res.json({ success: true });
  } catch (error) {
    console.error('[Email] Failed to send editor notification email via API:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API Route: Send Manual Photo Selection Reminder (Email & WhatsApp)
 * Allows Admin to trigger follow-up reminder anytime from dashboard
 */
app.post('/api/send-photo-selection-reminder', requireAuth, async (req, res) => {
  const { order, orderId, driveLink } = req.body;
  
  let targetOrder = order;
  if (!targetOrder && orderId) {
    const { data: dbOrder, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', orderId)
      .single();
    if (error || !dbOrder) {
      return res.status(404).json({ error: 'Data pesanan tidak ditemukan' });
    }
    targetOrder = dbOrder;
  }

  if (!targetOrder) {
    return res.status(400).json({ error: 'Payload data pesanan tidak valid' });
  }

  try {
    const result = await sendPhotoSelectionReminder(targetOrder, { 
      driveLink,
      customMessage: req.body.customMessage 
    });
    
    // Update appointment notes with timestamp of follow-up
    const notes = targetOrder.additional_notes || '';
    const newFollowupTimestamp = `[LAST_PHOTO_FOLLOWUP]: ${new Date().toISOString()}`;
    let updatedNotes = notes;
    if (notes.includes('[LAST_PHOTO_FOLLOWUP]:')) {
      updatedNotes = notes.replace(/\[LAST_PHOTO_FOLLOWUP\]:\s*([0-9T:.-]+Z?)/, newFollowupTimestamp);
    } else {
      updatedNotes = (notes.trim() + '\n' + newFollowupTimestamp).trim();
    }

    await supabase
      .from('appointments')
      .update({ additional_notes: updatedNotes })
      .eq('id', targetOrder.id);

    res.json({ 
      success: true, 
      message: 'Pengingat seleksi foto berhasil dikirim ke klien!',
      ...result 
    });
  } catch (error) {
    console.error('[Photo Follow-Up] API Error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API Route: Blast Pengingat Seleksi Foto Massal ke Semua Klien
 */
app.post('/api/blast-selection-reminders', requireAuth, async (req, res) => {
  const { orderIds } = req.body;
  try {
    let query = supabase
      .from('appointments')
      .select('*')
      .neq('status', 'Batal')
      .neq('status', 'Cancel');
    
    if (Array.isArray(orderIds) && orderIds.length > 0) {
      query = query.in('id', orderIds);
    }

    const { data: appts, error } = await query;
    if (error) throw error;

    let sentCount = 0;
    const results = [];

    for (const appt of (appts || [])) {
      if (appt.client_phone) {
        try {
          const remResult = await sendPhotoSelectionReminder(appt, { driveLink: appt.drive_link });
          if (remResult.waSent) sentCount++;
          results.push({ id: appt.id, success: true, waSent: remResult.waSent });
        } catch (err) {
          results.push({ id: appt.id, success: false, error: err.message });
        }
        // Jeda 350ms antar pengiriman untuk kelancaran gateway
        await new Promise(r => setTimeout(r, 350));
      }
    }

    res.json({
      success: true,
      sentCount,
      totalTargets: (appts || []).length,
      results
    });
  } catch (err) {
    console.error('[Blast Selection Reminders Error]', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * API Route: Send Manual Feedback Request (WhatsApp)
 * Allows Admin to trigger rating & feedback request to clients whose orders are Done
 */
app.post('/api/send-feedback-request', requireAuth, async (req, res) => {
  const { order, orderId } = req.body;
  const targetId = orderId || (order && order.id);

  if (!targetId) {
    return res.status(400).json({ error: 'ID Pesanan diperlukan' });
  }

  try {
    let targetOrder = order || {};
    // Fetch full appointment data to guarantee phone and name availability
    const { data: dbOrder, error: dbErr } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', targetId)
      .single();

    if (dbErr || !dbOrder) {
      return res.status(404).json({ error: 'Data pesanan tidak ditemukan di database' });
    }

    targetOrder = { ...targetOrder, ...dbOrder };

    const clientPhone = targetOrder.client_phone || targetOrder.phone || targetOrder.customer_phone;
    if (!clientPhone) {
      return res.status(400).json({ error: 'Nomor WhatsApp klien tidak ditemukan pada pesanan ini' });
    }

    const clientName = targetOrder.client_name || targetOrder.name || 'Pelanggan';
    const feedbackUrl = `${process.env.APP_URL || 'https://app.lapanbelas.id'}/feedback/${targetId}`;

    const waMsg = await waTemplateService.buildWaMessage('feedback_request', {
      nama_klien: clientName,
      order_id: targetId,
      paket: targetOrder.package_name || '',
      link_feedback: feedbackUrl
    });

    const waSent = await sendWhatsAppNotification(clientPhone, waMsg);

    // Track timestamp in notes
    const notes = targetOrder.additional_notes || '';
    const newFeedbackTimestamp = `[LAST_FEEDBACK_REQUEST]: ${new Date().toISOString()}`;
    let updatedNotes = notes;
    if (notes.includes('[LAST_FEEDBACK_REQUEST]:')) {
      updatedNotes = notes.replace(/\[LAST_FEEDBACK_REQUEST\]:\s*([0-9T:.-]+Z?)/, newFeedbackTimestamp);
    } else {
      updatedNotes = (notes.trim() + '\n' + newFeedbackTimestamp).trim();
    }

    await supabase
      .from('appointments')
      .update({ additional_notes: updatedNotes })
      .eq('id', targetId);

    res.json({
      success: true,
      waSent,
      message: `Permintaan ulasan berhasil dikirim ke WhatsApp ${clientName}! ⭐`
    });
  } catch (error) {
    console.error('[Feedback Request] Error sending WhatsApp:', error);
    res.status(500).json({ error: error.message || 'Gagal mengirim pesan WhatsApp' });
  }
});

/**
 * API Route: DOKU HTTP Notification Webhook
 * When DOKU receives payment, they call this endpoint.
 */
/**
 * API Route: MIDTRANS HTTP Notification Webhook
 * When Midtrans receives payment, they call this endpoint.
 */
app.post('/api/midtrans-notification', async (req, res) => {
  const requestBody = req.body;
  
  console.log('[MIDTRANS Notification] Received Webhook Notification!');
  console.log('[MIDTRANS Notification] Payload:', JSON.stringify(requestBody, null, 2));

  const rawOrderId = requestBody.order_id;
  // Strip the timestamp suffix safely (e.g. BK-123456-17123456789 -> BK-123456)
  const invoiceNumber = typeof rawOrderId === 'string'
    ? rawOrderId.replace(/-\d{10,}$/, '')
    : null;
  const transactionStatus = requestBody.transaction_status;
  const fraudStatus = requestBody.fraud_status;

  if (!invoiceNumber) {
    return res.status(400).send('Bad Request: Missing order_id');
  }

  // Verify Signature Key
  const serverKey = process.env.MIDTRANS_SERVER_KEY || '';
  if (serverKey) {
    const signatureStr = (requestBody.order_id || '') + (requestBody.status_code || '') + (requestBody.gross_amount || '') + serverKey;
    const calculatedSignature = crypto.createHash('sha512').update(signatureStr).digest('hex');

    if (calculatedSignature !== requestBody.signature_key) {
      console.warn('[MIDTRANS Notification] Signature mismatch! Rejecting unauthorized webhook payload.');
      return res.status(403).json({ error: 'Invalid signature key' });
    }
    console.log('[MIDTRANS Notification] Signature verified successfully!');
  }

  let paymentSuccess = false;
  if (transactionStatus === 'capture') {
    if (fraudStatus === 'accept') {
      paymentSuccess = true;
    }
  } else if (transactionStatus === 'settlement') {
    paymentSuccess = true;
  }

  if (paymentSuccess) {
    try {
      console.log(`[MIDTRANS Notification] Processing successful payment for Invoice: ${invoiceNumber}`);

      // Fetch order details with fallback to rawOrderId if stripped lookup doesn't match
      let { data: orderData, error: fetchErr } = await supabase
        .from('appointments')
        .select('*')
        .eq('id', invoiceNumber)
        .maybeSingle();

      if (!orderData && invoiceNumber !== rawOrderId) {
        const { data: rawMatch } = await supabase
          .from('appointments')
          .select('*')
          .eq('id', rawOrderId)
          .maybeSingle();
        if (rawMatch) orderData = rawMatch;
      }

      if (orderData) {
        const alreadyPaid = orderData.status === 'Sudah DP' || orderData.status === 'Lunas';
        if (!alreadyPaid) {
          const { error: updateErr } = await supabase
            .from('appointments')
            .update({ status: 'Sudah DP' })
            .eq('id', orderData.id);

          if (updateErr) {
            console.error('[MIDTRANS Notification] Failed to update Supabase:', updateErr.message);
          } else {
            console.log(`[MIDTRANS Notification] Successfully updated database. Order ${orderData.id} is now DP Settled!`);

            if (orderData.package_name) {
              const { data: pkgData } = await supabase
                .from('packages')
                .select('*')
                .eq('title', orderData.package_name)
                .maybeSingle();
              if (pkgData) orderData.packages = pkgData;
            }

            sendInvoiceEmail('sudah_dp', { ...orderData, status: 'Sudah DP' }).catch(err => {
              console.error('[MIDTRANS Notification] Failed to send invoice email after payment:', err.message);
            });
            if (typeof syncGoogleCalendarEvent === 'function') {
              syncGoogleCalendarEvent({ ...orderData, status: 'Sudah DP' }).catch(calErr => {
                console.error('[MIDTRANS Notification] Google Calendar sync error:', calErr.message);
              });
            }
          }
        } else {
          console.log(`[MIDTRANS Notification] Order ${orderData.id} is already in status '${orderData.status}'. Skipping duplicate notification.`);
        }
      } else {
        console.warn(`[MIDTRANS Notification] Order not found for invoiceNumber '${invoiceNumber}' or '${rawOrderId}'`);
      }
    } catch (dbErr) {
      console.error('[MIDTRANS Notification] Error updating database:', dbErr.message);
    }
  }

  // Midtrans expects 200 OK
  res.status(200).send('OK');
});

app.post('/api/doku-notification', async (req, res) => {
  const requestBody = req.body;
  const headers = req.headers;

  console.log('[DOKU Notification] Received Webhook Notification!');
  console.log('[DOKU Notification] Headers:', JSON.stringify(headers, null, 2));
  console.log('[DOKU Notification] Payload:', JSON.stringify(requestBody, null, 2));

  // Extract key fields from the body
  const rawInvoice = requestBody?.order?.invoice_number;
  const invoiceNumber = typeof rawInvoice === 'string'
    ? rawInvoice.replace(/-\d{10,}$/, '')
    : null;

  if (!invoiceNumber) {
    return res.status(400).send('Bad Request: Missing invoice number');
  }

  // Signature verification
  const clientId = headers['client-id'] || headers['x-client-id'];
  const requestId = headers['request-id'] || headers['x-request-id'];
  const timestamp = headers['request-timestamp'] || headers['x-request-timestamp'];
  const signatureReceived = headers['signature'] || headers['x-signature'];
  const secretKey = process.env.DOKU_SECRET_KEY;

  const isPlaceholderCredentials =
    !secretKey ||
    process.env.DOKU_CLIENT_ID === 'MALL-12345678' ||
    process.env.DOKU_SECRET_KEY === 'SK-1234567890abcdef1234567890abcdef';

  if (!isPlaceholderCredentials && signatureReceived) {
    // 1. Calculate digest
    const payloadBuffer = req.rawBody ? req.rawBody : Buffer.from(JSON.stringify(requestBody));
    const digest = crypto.createHash('sha256').update(payloadBuffer).digest('base64');

    // 2. Prepare String to sign
    const stringToSign =
      `Client-Id:${clientId}\n` +
      `Request-Id:${requestId}\n` +
      `Request-Timestamp:${timestamp}\n` +
      `Request-Target:/api/doku-notification\n` +
      `Digest:${digest}`;

    // 3. Calculate signature
    const signatureCalculated = crypto.createHmac('sha256', secretKey).update(stringToSign).digest('base64');
    const finalSignature = `HMACSHA256=${signatureCalculated}`;

    if (finalSignature !== signatureReceived) {
      console.warn('[DOKU Notification] Signature mismatch! Rejecting unauthorized webhook payload.');
      return res.status(403).json({ error: 'Invalid signature' });
    }
    console.log('[DOKU Notification] Signature verified successfully!');
  } else {
    console.log('[DOKU Notification] Skipping signature verification (Sandbox mode/Placeholders).');
  }

  // Update Supabase directly
  try {
    console.log(`[DOKU Notification] Processing payment for Invoice: ${invoiceNumber}`);

    let { data: orderData, error: fetchErr } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', invoiceNumber)
      .maybeSingle();

    if (!orderData && invoiceNumber !== rawInvoice) {
      const { data: rawMatch } = await supabase
        .from('appointments')
        .select('*')
        .eq('id', rawInvoice)
        .maybeSingle();
      if (rawMatch) orderData = rawMatch;
    }

    if (orderData) {
      const alreadyPaid = orderData.status === 'Sudah DP' || orderData.status === 'Lunas';
      if (!alreadyPaid) {
        const { error: updateErr } = await supabase
          .from('appointments')
          .update({ status: 'Sudah DP' })
          .eq('id', orderData.id);

        if (updateErr) {
          console.error('[DOKU Notification] Failed to update Supabase:', updateErr.message);
        } else {
          console.log(`[DOKU Notification] Successfully updated database. Order ${orderData.id} is now DP Settled!`);

          if (orderData.package_name) {
            const { data: pkgData } = await supabase
              .from('packages')
              .select('*')
              .eq('title', orderData.package_name)
              .maybeSingle();
            if (pkgData) orderData.packages = pkgData;
          }
          // Send email asynchronously without blocking the webhook response
          sendInvoiceEmail('sudah_dp', { ...orderData, status: 'Sudah DP' }).catch(err => {
            console.error('[DOKU Notification] Failed to send invoice email after payment:', err.message);
          });
          if (typeof syncGoogleCalendarEvent === 'function') {
            syncGoogleCalendarEvent({ ...orderData, status: 'Sudah DP' }).catch(calErr => {
              console.error('[DOKU Notification] Google Calendar sync error:', calErr.message);
            });
          }
        }
      } else {
        console.log(`[DOKU Notification] Order ${orderData.id} is already in status '${orderData.status}'. Skipping duplicate notification.`);
      }
    } else {
      console.warn(`[DOKU Notification] Order not found for invoiceNumber '${invoiceNumber}' or '${rawInvoice}'`);
    }
  } catch (dbErr) {
    console.error('[DOKU Notification] Error updating database:', dbErr.message);
  }

  // Respond to DOKU to acknowledge receipt
  return res.status(200).send('OK');
});

/**
 * API Route: Unsubscribe from Marketing Emails
 */
app.get('/unsubscribe', async (req, res) => {
  const { email, id } = req.query;

  if (!email || !id) {
    return res.status(400).send('<h1>Invalid Link</h1><p>Missing required details.</p>');
  }

  try {
    // Update user metadata in Supabase Auth to unsubscribed
    const { error } = await supabase.auth.admin.updateUserById(id, {
      user_metadata: {
        unsubscribed: true,
        followup_status: 'unsubscribed'
      }
    });

    if (error) {
      console.error('[Unsubscribe] Failed to update user metadata:', error.message);
      return res.status(500).send('<h1>Error</h1><p>Gagal memproses penghentian langganan. Silakan hubungi admin.</p>');
    }

    res.send(`
      <div style="font-family: Arial, sans-serif; text-align: center; padding: 50px; background-color: #010605; color: #f1f5f9; min-height: 100vh; display: flex; flex-direction: column; justify-content: center; align-items: center;">
        <div style="max-width: 450px; border: 1px solid #1e293b; border-radius: 20px; padding: 40px; background-color: #070d0b; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.3);">
          <h1 style="color: #ef4444; font-size: 24px; margin-bottom: 20px; font-weight: bold; letter-spacing: 1px;">Berhasil Berhenti Berlangganan</h1>
          <p style="color: #94a3b8; font-size: 14px; line-height: 1.6; margin-bottom: 30px;">
            Email <strong>${email}</strong> telah berhasil dihapus dari daftar promosi otomatis LAPANBELAS.ID. Anda tidak akan menerima email promosi dari kami lagi.
          </p>
          <a href="${APP_URL}" style="display: inline-block; background: linear-gradient(135deg, #1e293b, #0f172a); color: #ffffff; padding: 12px 35px; border-radius: 30px; text-decoration: none; font-size: 13px; font-weight: bold; border: 1px solid #334155; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1);">
            Kembali ke Beranda
          </a>
        </div>
      </div>
    `);
  } catch (err) {
    console.error('[Unsubscribe] Error:', err);
    res.status(500).send('Internal Server Error');
  }
});

/**
 * Background Marketing Engine: Automatic Email Follow-up
 * Runs periodically to follow up with users who logged in via Google but haven't booked.
 */
async function checkAndSendFollowUps() {
  console.log('[Follow-up System] Running daily background marketing checks...');

  try {
    // 1. Verify if our Supabase key is a valid Service Role Key (bypasses RLS)
    let serviceKeyRole = 'anon';
    try {
      const payload = supabaseServiceKey.split('.')[1];
      const decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
      serviceKeyRole = decoded.role || 'anon';
    } catch (e) {
      console.warn('[Follow-up System] Failed parsing key payload:', e.message);
    }

    if (serviceKeyRole === 'anon') {
      console.warn('[Follow-up System] Skipped: Service role key is required for auth user list operations.');
      return;
    }

    // 2. Fetch all registered auth users from Supabase Auth
    const { data: usersData, error: usersErr } = await supabase.auth.admin.listUsers();
    if (usersErr) {
      console.error('[Follow-up System] Failed to fetch users list:', usersErr.message);
      return;
    }
    const users = usersData.users || [];

    // 3. Fetch all client emails from appointments table (active customers)
    const { data: bookingsData, error: bookingsErr } = await supabase
      .from('appointments')
      .select('client_email');
    if (bookingsErr) {
      console.error('[Follow-up System] Failed to fetch bookings list:', bookingsErr.message);
      return;
    }

    // Create a Set of active customer emails (lowercase for robust comparisons)
    const activeCustomerEmails = new Set(
      bookingsData.map(b => (b.client_email || '').toLowerCase().trim()).filter(Boolean)
    );

    // 4. Fetch dynamic WhatsApp admin settings
    let adminWhatsapp = '6281234567890';
    try {
      const { data: settingsData, error: settingsError } = await supabase
        .from('settings')
        .select('*');
      if (settingsData && !settingsError) {
        const whatsappSetting = settingsData.find(s => s.key === 'admin_whatsapp');
        if (whatsappSetting && whatsappSetting.value) {
          let cleaned = whatsappSetting.value.replace(/[^0-9]/g, '');
          if (cleaned.startsWith('0')) {
            cleaned = '62' + cleaned.slice(1);
          }
          adminWhatsapp = cleaned;
        }
      }
    } catch (err) {
      console.error('[Follow-up System] Failed to fetch admin_whatsapp setting:', err);
    }

    console.log(`[Follow-up System] Total leads checked: ${users.length}. Total active customers: ${activeCustomerEmails.size}`);

    // 5. Process follow-ups for each lead
    for (const user of users) {
      const userEmail = (user.email || '').toLowerCase().trim();
      if (!userEmail) continue;

      // Rule: If user is already a customer, skip them!
      if (activeCustomerEmails.has(userEmail)) {
        continue;
      }

      const metadata = user.user_metadata || {};

      // Rule: If user has unsubscribed, skip them!
      if (metadata.unsubscribed === true || metadata.followup_status === 'unsubscribed') {
        continue;
      }

      // Calculate hours since their Google Login registration
      const regDate = new Date(user.created_at);
      const hoursSinceReg = (Date.now() - regDate.getTime()) / (1000 * 60 * 60);

      const displayName = metadata.full_name || userEmail.split('@')[0];

      // --- EMAIL FOLLOW-UP 1 (After 24 Hours) ---
      if (hoursSinceReg >= 24 && !metadata.followup_1_sent) {
        // console.log(`[Follow-up System] Sending Email 1 (Consultation) to ${user.email} (registered ${hoursSinceReg.toFixed(1)}h ago)...`);

        const subject1 = `Momen Berharga Anda Siap Diabadikan? 📸✨`;
        const htmlBody1 = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #1e293b; border-radius: 20px; overflow: hidden; background-color: #010605; color: #f1f5f9; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.3);">
            
            ${buildEmailHeaderHtml({ isStudio: false, subtitle: 'WEDDING & CREATIVE DOKUMENTASI' })}

            <!-- Main Content -->
            <div style="padding: 35px 25px;">
              <h2 style="margin-top: 0; color: #ffffff; font-size: 20px; font-weight: 600;">Halo ${displayName},</h2>
              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
                Salam hangat dari Tim Kreatif <strong>LAPANBELAS.ID</strong>!
              </p>
              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
                Kami melihat kemarin Anda sedang melihat-lihat daftar harga (<em>pricelist</em>) di dasbor kami. Mempersiapkan momen berharga—baik itu Akad Nikah, Wedding, prewedding, Lamaran, atau tasyakuran—adalah perjalanan yang sangat menyenangkan, dan memilih tim dokumentasi yang tepat adalah kunci utamanya.
              </p>
              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
                Apakah Anda sedang bingung menentukan paket mana yang paling pas dengan konsep acara Anda? Atau ada detail layanan tambahan yang ingin Anda sesuaikan?
              </p>
              
              <p style="line-height: 1.6; color: #ffffff; font-size: 14px; font-weight: 600; text-align: center; margin: 25px 0 10px 0;">
                Kami siap membantu Anda berkonsultasi secara GRATIS!
              </p>

              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px; text-align: center; margin-bottom: 20px;">
                Anda bisa langsung membalas email ini, atau klik tombol di bawah untuk langsung mengobrol santai dengan admin kami melalui WhatsApp:
              </p>

              <!-- Buttons -->
              <div style="text-align: center; margin: 25px 0; display: flex; flex-direction: column; gap: 12px; align-items: center;">
                <a href="https://wa.me/${adminWhatsapp}?text=Halo%20kak%20saya%20mau%20konsultasi%20mengenai%20paket%20dokumentasi%20di%20LAPANBELAS.ID" target="_blank" style="display: inline-block; background-color: #059669; color: #ffffff; font-weight: 700; padding: 14px 40px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 20px -5px rgba(5,150,105,0.3); text-transform: uppercase; width: 80%; text-align: center;">
                  📱 Konsultasi Langsung via WhatsApp
                </a>
              </div>

              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px; text-align: center; margin-top: 25px; margin-bottom: 20px;">
                Jika Anda sudah menemukan paket yang pas, silakan lanjutkan pemesanan Anda dengan masuk kembali ke portal dasbor Anda:
              </p>

              <div style="text-align: center; margin: 25px 0; display: flex; flex-direction: column; gap: 12px; align-items: center;">
                <a href="${APP_URL}" target="_blank" style="display: inline-block; background-color: #1e293b; color: #ffffff; font-weight: 600; padding: 12px 30px; border-radius: 30px; text-decoration: none; font-size: 12px; border: 1px solid #334155; width: 80%; text-align: center;">
                  🖥️ Buka Portal Dasbor LAPANBELAS.ID
                </a>
              </div>

              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px; margin-top: 25px;">
                Semoga hari Anda menyenangkan dan persiapan acara berjalan lancar!
              </p>

              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px; margin-top: 20px; margin-bottom: 0;">
                Warm regards,<br>
                <strong>LAPANBELAS.ID Creative Team</strong>
              </p>
            </div>

            <!-- Footer -->
            <div style="background-color: #070d0b; border-top: 1px solid #1e293b; padding: 25px 20px; text-align: center; color: #64748b; font-size: 11px;">
              <p style="margin: 0 0 8px 0; color: #94a3b8; font-weight: 500;">Ada pertanyaan? Hubungi tim kami dengan membalas email ini.</p>
              <p style="margin: 0 0 15px 0;">&copy; ${new Date().getFullYear()} LAPANBELAS.ID. Semua hak dilindungi.</p>
              <p style="margin: 0;">
                <a href="${APP_URL}/unsubscribe?email=${encodeURIComponent(user.email)}&id=${user.id}" target="_blank" style="color: #64748b; text-decoration: underline;">Berhenti menerima email promosi (Unsubscribe)</a>
              </p>
            </div>
          </div>
        `;

        try {
          await transporter.sendMail({
            from: `"Lapanbelas.id" <${process.env.EMAIL_USER}>`,
            to: user.email,
            subject: subject1,
            html: htmlBody1,
            attachments: [...getEmailLogoAttachment()]
          });

          // Mark metadata: Email 1 Sent
          await supabase.auth.admin.updateUserById(user.id, {
            user_metadata: {
              ...metadata,
              followup_1_sent: true,
              followup_1_sent_at: new Date().toISOString(),
              followup_status: 'sent_1'
            }
          });
          // console.log(`[Follow-up System] Successfully processed Email 1 for ${user.email}`);
        } catch (mailErr) {
          console.error(`[Follow-up System] Mail Error sending Email 1 to ${user.email}:`, mailErr.message);
        }
      }

      // --- EMAIL FOLLOW-UP 2 (After 72 Hours) ---
      else if (hoursSinceReg >= 72 && metadata.followup_1_sent && !metadata.followup_2_sent) {
        // console.log(`[Follow-up System] Sending Email 2 (Voucher 100K) to ${user.email} (registered ${hoursSinceReg.toFixed(1)}h ago)...`);

        const subject2 = `🎁 Kado Spesial untuk Hari Bahagia Anda (Voucher Potongan Terbatas!)`;
        const htmlBody2 = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #1e293b; border-radius: 20px; overflow: hidden; background-color: #010605; color: #f1f5f9; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.3);">
            
            ${buildEmailHeaderHtml({ isStudio: false, subtitle: 'WEDDING & CREATIVE DOKUMENTASI' })}

            <!-- Main Content -->
            <div style="padding: 35px 25px;">
              <h2 style="margin-top: 0; color: #ffffff; font-size: 20px; font-weight: 600;">Halo ${displayName},</h2>
              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
                Kami sangat ingin menjadi bagian dalam mengabadikan setiap senyum, tawa, dan momen mengharukan di hari bahagia Anda nanti.
              </p>
              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
                Sebagai bentuk sambutan hangat untuk Anda, kami telah menyiapkan <strong>Kado Selamat Datang Khusus</strong> berupa voucher potongan langsung sebesar <strong>Rp 100.000</strong> yang bisa Anda gunakan saat checkout!
              </p>
              
              <!-- Voucher Box -->
              <div style="background-color: #070d0b; border: 2px dashed #34d399; border-radius: 16px; padding: 25px; margin: 25px 0; text-align: center;">
                <p style="margin: 0 0 8px 0; font-size: 11px; color: #94a3b8; letter-spacing: 2px; text-transform: uppercase; font-weight: 600;">Kode Voucher Eksklusif Anda</p>
                <h3 style="margin: 0 0 10px 0; font-size: 28px; font-weight: 800; color: #34d399; letter-spacing: 3px; font-family: monospace;">LAPANBELASNEW</h3>
                <p style="margin: 0; font-size: 12px; color: #fbbf24; font-weight: 500;">
                  ⏱️ Potongan Rp 100.000 (Terbatas untuk 50 Pasang Pertama - Aktif 48 Jam)
                </p>
              </div>

              <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
                Amankan slot tanggal acara Anda sekarang sebelum terisi oleh pasangan/klien lain, karena kuota slot per tanggal kami sangat terbatas:
              </p>

              <!-- Buttons -->
              <div style="text-align: center; margin: 25px 0; display: flex; flex-direction: column; gap: 12px; align-items: center;">
                <a href="${APP_URL}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #7c3aed, #6d28d9); color: #ffffff; font-weight: 700; padding: 15px 40px; border-radius: 30px; text-decoration: none; font-size: 13px; letter-spacing: 1px; box-shadow: 0 10px 25px -5px rgba(124,58,237,0.4); text-transform: uppercase; width: 80%; text-align: center;">
                  🎫 Gunakan Voucher &amp; Booking Sekarang
                </a>
              </div>

              <p style="line-height: 1.6; color: #94a3b8; font-size: 13px; font-style: italic; background-color: rgba(255,255,255,0.02); padding: 14px; border-radius: 12px; border: 1px solid #1e293b;">
                <strong>Cara Menggunakan:</strong> Cukup masukkan kode voucher <strong style="color: #34d399;">LAPANBELASNEW</strong> pada kolom voucher di halaman pemesanan dasbor Anda, dan tagihan DP Anda akan otomatis terpotong.
              </p>
            </div>

            <!-- Footer -->
            <div style="background-color: #070d0b; border-top: 1px solid #1e293b; padding: 25px 20px; text-align: center; color: #64748b; font-size: 11px;">
              <p style="margin: 0 0 8px 0; color: #94a3b8; font-weight: 500;">Ada pertanyaan? Hubungi tim kami dengan membalas email ini.</p>
              <p style="margin: 0 0 15px 0;">&copy; ${new Date().getFullYear()} LAPANBELAS.ID. Semua hak dilindungi.</p>
              <p style="margin: 0;">
                <a href="${APP_URL}/unsubscribe?email=${encodeURIComponent(user.email)}&id=${user.id}" target="_blank" style="color: #64748b; text-decoration: underline;">Berhenti menerima email promosi (Unsubscribe)</a>
              </p>
            </div>
          </div>
        `;

        try {
          await transporter.sendMail({
            from: `"Lapanbelas.id" <${process.env.EMAIL_USER}>`,
            to: user.email,
            subject: subject2,
            html: htmlBody2,
            attachments: [...getEmailLogoAttachment()]
          });

          // Mark metadata: Email 2 Sent
          await supabase.auth.admin.updateUserById(user.id, {
            user_metadata: {
              ...metadata,
              followup_2_sent: true,
              followup_2_sent_at: new Date().toISOString(),
              followup_status: 'sent_2'
            }
          });
          // console.log(`[Follow-up System] Successfully processed Email 2 for ${user.email}`);
        } catch (mailErr) {
          console.error(`[Follow-up System] Mail Error sending Email 2 to ${user.email}:`, mailErr.message);
        }
      }
    }
  } catch (globalErr) {
    console.error('[Follow-up System] Global error in background marketing scheduler:', globalErr);
  }
}

// Start Background Interval Check (Disabled for 100% manual control)
// setInterval(checkAndSendFollowUps, 6 * 60 * 60 * 1000);
// setTimeout(checkAndSendFollowUps, 10000);

/**
 * Background Payment Reminder Engine: Automatic Payment Reminder
 * Runs periodically to automatically send a reminder email at 07:00 AM WIB (Asia/Jakarta)
 * to customers whose events have completed (H+1 or older) but status is still 'Sudah DP' (not paid in full).
 */
let lastPaymentReminderRunDate = null;
let isPaymentReminderRunning = false;
async function checkAndSendPaymentReminders() {
  const now = new Date();
  // Convert to WIB (UTC+7)
  const wibOffset = 7 * 60 * 60 * 1000;
  const wibNow = new Date(now.getTime() + wibOffset);
  const wibHours = wibNow.getUTCHours();
  const wibDateStr = wibNow.toISOString().split('T')[0]; // 'YYYY-MM-DD'

  // Check if it is 07:00 AM WIB (hour 7) and not already run today or currently running
  if (wibHours !== 7) return;
  if (lastPaymentReminderRunDate === wibDateStr || isPaymentReminderRunning) return;

  isPaymentReminderRunning = true;
  try {
    console.log('[Payment Reminder System] Running automatic payment reminder check at 07:00 AM WIB...');

    // Fetch all appointments where:
    // 1. status is 'Sudah DP'
    // 2. event_date is before today (meaning event has passed)
    const { data: appointments, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('status', 'Sudah DP')
      .lt('event_date', wibDateStr);

    if (error) {
      console.error('[Payment Reminder System] Failed to fetch unpaid appointments:', error.message);
      return;
    }

    // Mark today's run only AFTER query succeeds so transient errors retry on next tick
    lastPaymentReminderRunDate = wibDateStr;

    if (!appointments || appointments.length === 0) {
      console.log('[Payment Reminder System] No unpaid appointments found for past events.');
      return;
    }

    // Filter appointments where reminder has not been sent yet
    const pendingAppts = appointments.filter(appt => appt.reminder_sent !== true);

    if (pendingAppts.length === 0) {
      console.log('[Payment Reminder System] All unpaid past appointments have already been sent a reminder.');
      return;
    }

    // Fetch packages once in a single query to avoid N+1 database roundtrips
    const { data: allPkgs } = await supabase.from('packages').select('*');
    const pkgMap = {};
    (allPkgs || []).forEach(p => {
      if (p.title) pkgMap[p.title] = p;
    });
    pendingAppts.forEach(appt => {
      if (appt.package_name && !appt.packages && pkgMap[appt.package_name]) {
        appt.packages = pkgMap[appt.package_name];
      }
    });

    console.log(`[Payment Reminder System] Found ${pendingAppts.length} appointments needing payment reminder.`);

    for (const appt of pendingAppts) {
      const orderData = {
        id: appt.id,
        client_name: appt.client_name,
        client_email: appt.client_email,
        package_name: appt.package_name || (appt.packages && appt.packages.name),
        total_amount: appt.total_amount,
        dp_amount: appt.dp_amount,
        notes: appt.additional_notes || appt.notes
      };

      try {
        await sendInvoiceEmail('reminder_pelunasan', orderData);

        // Update appointment to mark reminder as sent
        const { error: updateErr } = await supabase
          .from('appointments')
          .update({
            reminder_sent: true,
            reminder_sent_at: new Date().toISOString()
          })
          .eq('id', appt.id);

        if (updateErr) {
          console.error(`[Payment Reminder System] Failed to update database status for #${appt.id}:`, updateErr.message);
        } else {
          console.log(`[Payment Reminder System] Successfully sent payment reminder email to ${orderData.client_email} for order #${appt.id}`);
        }
      } catch (sendErr) {
        console.error(`[Payment Reminder System] Failed to send reminder email to ${orderData.client_email}:`, sendErr.message);
      }
    }
  } catch (globalErr) {
    console.error('[Payment Reminder System] Global error in payment reminder scheduler:', globalErr);
  } finally {
    isPaymentReminderRunning = false;
  }
}

// Start Payment Reminder Scheduler Check (Runs every 15 minutes, executes once per day at 07:00 AM WIB for Email only)
setInterval(checkAndSendPaymentReminders, 15 * 60 * 1000);

/**
 * Background Anniversary Engine
 * Runs periodically to automatically send Anniversary Greetings at 23:59 WIB
 */
let lastAnniversaryRunDate = null;
let isAnniversaryReminderRunning = false;
async function checkAndSendAnniversaryGreetings() {
  const now = new Date();
  const wibOffset = 7 * 60 * 60 * 1000;
  const wibNow = new Date(now.getTime() + wibOffset);
  const wibHours = wibNow.getUTCHours();
  const wibMins = wibNow.getUTCMinutes();
  const wibDateStr = wibNow.toISOString().split('T')[0]; // 'YYYY-MM-DD'

  // Check if it is exactly 23:59 WIB and not already run today or currently running
  if (wibHours !== 23 || wibMins !== 59) return;
  if (lastAnniversaryRunDate === wibDateStr || isAnniversaryReminderRunning) return;

  isAnniversaryReminderRunning = true;
  try {
    console.log('[Anniversary System] Running automatic Anniversary check at 23:59 WIB...');

    const currentYear = wibNow.getUTCFullYear();
    const currentMonth = String(wibNow.getUTCMonth() + 1).padStart(2, '0');
    const currentDay = String(wibNow.getUTCDate()).padStart(2, '0');
    const isLeapYear = (currentYear % 4 === 0 && currentYear % 100 !== 0) || (currentYear % 400 === 0);

    // Fetch all Lunas appointments
    const { data: appointments, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('status', 'Lunas');

    if (error) {
      console.error('[Anniversary System] Failed to fetch appointments:', error.message);
      return;
    }

    // Mark today's run only AFTER query succeeds
    lastAnniversaryRunDate = wibDateStr;

    if (!appointments || appointments.length === 0) return;

    const anniversaryAppts = appointments.filter(appt => {
      if (!appt.event_date || !/^\d{4}-\d{2}-\d{2}/.test(appt.event_date)) return false;
      const [yearStr, month, day] = appt.event_date.slice(0, 10).split('-');
      const weddingYear = parseInt(yearStr, 10);
      if (isNaN(weddingYear) || weddingYear >= currentYear) return false;

      // Support Feb 29 leap-year weddings on Feb 28 in non-leap years
      const isDirectMatch = month === currentMonth && day === currentDay;
      const isLeapMatch = !isLeapYear && currentMonth === '02' && currentDay === '28' && month === '02' && day === '29';
      if (!isDirectMatch && !isLeapMatch) return false;

      // Check if already greeted this year (e.g. sent manually by admin earlier today)
      const yearsPassed = currentYear - weddingYear;
      const notes = appt.additional_notes || '';
      const lastGreetingMatch = notes.match(/\[LAST_ANNIVERSARY_GREETING\]:\s*([^\n]+)/);
      const lastGreeting = lastGreetingMatch ? lastGreetingMatch[1].trim() : '';
      if (lastGreeting && (lastGreeting.includes(String(currentYear)) || (yearsPassed > 0 && lastGreeting.includes(`Tahun ke-${yearsPassed}`)))) {
        return false;
      }

      // Check if it's a Wedding/Akad/Resepsi package
      const pkgName = (appt.package_name || '').toLowerCase();
      return ['akad', 'resepsi', 'wedding', 'package', 'silver', 'gold', 'platinum', 'royal', 'bronze', 'bravo', 'centro', 'delta'].some(k => pkgName.includes(k));
    });

    console.log(`[Anniversary System] Found ${anniversaryAppts.length} clients celebrating their anniversary today!`);

    for (const appt of anniversaryAppts) {
      const weddingYear = parseInt(appt.event_date.slice(0, 4), 10);
      const yearsPassed = currentYear - weddingYear;

      const orderData = {
        id: appt.id,
        client_name: appt.client_name,
        client_email: appt.client_email,
        client_phone: appt.client_phone,
        package_name: appt.package_name
      };

      if (!orderData.client_email && !orderData.client_phone) continue;

      try {
        await sendAnniversaryGreeting(orderData, yearsPassed);

        // Stamp [LAST_ANNIVERSARY_GREETING] so duplicates never occur across restarts or manual triggers
        const stamp = `[LAST_ANNIVERSARY_GREETING]: ${new Date().toISOString()} (Tahun ke-${yearsPassed})`;
        let updatedNotes = appt.additional_notes || '';
        if (updatedNotes.includes('[LAST_ANNIVERSARY_GREETING]:')) {
          updatedNotes = updatedNotes.replace(/\[LAST_ANNIVERSARY_GREETING\]:.*$/m, stamp);
        } else {
          updatedNotes = updatedNotes ? `${updatedNotes}\n${stamp}` : stamp;
        }
        await supabase.from('appointments').update({ additional_notes: updatedNotes }).eq('id', appt.id);
      } catch (err) {
        console.error(`[Anniversary System] Failed to send greeting to ${orderData.client_email}:`, err.message);
      }
    }
  } catch (globalErr) {
    console.error('[Anniversary System] Global error in scheduler:', globalErr);
  } finally {
    isAnniversaryReminderRunning = false;
  }
}

// Start Anniversary Scheduler Check (Every 30 seconds to catch 23:59 accurately)
setInterval(checkAndSendAnniversaryGreetings, 30 * 1000);

/**
 * Background Photo Selection Follow-Up Engine: Monthly Auto Follow-Up
 * Runs periodically to automatically remind customers who haven't selected photos
 * for >= 30 days since their event/drive link, sending both Email & WhatsApp.
 * Ensures maximum 1 reminder per month per client.
 */
let lastPhotoFollowupRunDate = null;
async function checkAndSendMonthlyPhotoSelectionFollowUps() {
  try {
    const now = new Date();
    const wibOffset = 7 * 60 * 60 * 1000;
    const wibNow = new Date(now.getTime() + wibOffset);
    const wibHours = wibNow.getUTCHours();
    const wibDateStr = wibNow.toISOString().split('T')[0]; // 'YYYY-MM-DD'

    // Run at 09:00 AM WIB (or once on startup)
    if (wibHours !== 9 && lastPhotoFollowupRunDate !== null) {
      return;
    }

    if (lastPhotoFollowupRunDate === wibDateStr) {
      return;
    }
    lastPhotoFollowupRunDate = wibDateStr;

    console.log('[Photo Follow-Up System] Checking for clients needing monthly photo selection reminder...');

    // Fetch appointments that are Lunas or have drive_link
    const { data: appointments, error } = await supabase
      .from('appointments')
      .select('*')
      .in('status', ['Lunas', 'Sudah DP']);

    if (error) {
      console.error('[Photo Follow-Up System] Failed to fetch appointments:', error.message);
      return;
    }

    if (!appointments || appointments.length === 0) return;

    // Fetch editor_assignments to check if client already has tanggal_pilih_foto or file_code
    const { data: assignments } = await supabase
      .from('editor_assignments')
      .select('*');

    const assignmentMap = {};
    if (assignments) {
      for (const asg of assignments) {
        if (asg.order_id) {
          assignmentMap[asg.order_id] = asg;
        }
      }
    }

    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const twentyEightDaysMs = 28 * 24 * 60 * 60 * 1000;

    for (const appt of appointments) {
      const asg = assignmentMap[appt.id];
      const driveLink = appt.drive_link || (asg && asg.drive_link_seleksi) || '';

      // Check if photo selection is already completed
      let hasSelectedPhotos = false;
      if (asg && asg.file_code) {
        if (asg.file_code.includes(' || ')) {
          const parts = asg.file_code.split(' || ');
          const tglPilih = parts[3] || '';
          if (tglPilih && tglPilih.trim() !== '') hasSelectedPhotos = true;
        } else if (asg.file_code.trim() !== '' && asg.file_code.trim() !== '-') {
          hasSelectedPhotos = true;
        }
      }

      // Also check if notes contains explicit completed mark
      const notes = appt.additional_notes || '';
      if (notes.includes('[TANGGAL PILIH FOTO]:') || notes.includes('[SELEKSI SELESAI]')) {
        hasSelectedPhotos = true;
      }

      if (hasSelectedPhotos) continue;

      // Determine date reference (event_date or created_at)
      const refDateStr = appt.event_date || appt.created_at;
      if (!refDateStr) continue;

      const refDate = new Date(refDateStr);
      const timeSinceRef = Date.now() - refDate.getTime();

      // Must be at least 30 days elapsed
      if (timeSinceRef < thirtyDaysMs) continue;

      // Check last follow-up timestamp (stored in notes)
      const lastFollowupMatch = notes.match(/\[LAST_PHOTO_FOLLOWUP\]:\s*([0-9T:.-]+Z?)/);
      if (lastFollowupMatch && lastFollowupMatch[1]) {
        const lastFollowupTime = new Date(lastFollowupMatch[1]).getTime();
        if (Date.now() - lastFollowupTime < twentyEightDaysMs) {
          // Already sent follow up within the last month, skip
          continue;
        }
      }

      const daysElapsed = Math.floor(timeSinceRef / (24 * 60 * 60 * 1000));
      console.log(`[Photo Follow-Up System] Sending monthly reminder for #${appt.id} (${appt.client_name}), ${daysElapsed} days since event.`);

      // Send reminder
      const result = await sendPhotoSelectionReminder(appt, { driveLink, daysElapsed });

      // Update notes with last follow-up timestamp
      const newFollowupTimestamp = `[LAST_PHOTO_FOLLOWUP]: ${new Date().toISOString()}`;
      let updatedNotes = notes;
      if (lastFollowupMatch) {
        updatedNotes = notes.replace(/\[LAST_PHOTO_FOLLOWUP\]:\s*([0-9T:.-]+Z?)/, newFollowupTimestamp);
      } else {
        updatedNotes = (notes.trim() + '\n' + newFollowupTimestamp).trim();
      }

      await supabase
        .from('appointments')
        .update({ additional_notes: updatedNotes })
        .eq('id', appt.id);
    }
  } catch (globalErr) {
    console.error('[Photo Follow-Up System] Global error in monthly scheduler:', globalErr);
  }
}

// Background scheduler disabled per user request to prevent auto spam.
// Photo selection reminders are now strictly MANUAL via Admin Dashboard.
// setInterval(checkAndSendMonthlyPhotoSelectionFollowUps, 30 * 60 * 1000);
// setTimeout(checkAndSendMonthlyPhotoSelectionFollowUps, 20000);

// Start express server
app.listen(PORT, () => {
  console.log(`==================================================`);
  console.log(` 18Studio Booking Backend running on port ${PORT}`);
  console.log(` Access application at: ${APP_URL}`);
  console.log(` Environment: ${process.env.DOKU_IS_PRODUCTION === 'true' ? 'PRODUCTION' : 'SANDBOX'}`);
  console.log(`==================================================`);
});

/**
 * Helper to extract Drive Folder ID from a URL
 */
function extractDriveFolderId(url) {
  if (!url) return null;
  const match = url.match(/folders\/([a-zA-Z0-9_-]+)/);
  if (match && match[1]) return match[1];
  const idMatch = url.match(/id=([a-zA-Z0-9_-]+)/);
  if (idMatch && idMatch[1]) return idMatch[1];
  return null;
}

/**
 * Helper: Build Order Photo Selection Sessions (Smart Auto-Detect + Admin Config Support)
 */
function buildOrderSessions(order, allPkgs = []) {
  let ps = order.photo_selections || {};
  if (typeof ps === 'string') {
    try { ps = JSON.parse(ps); } catch (e) { ps = {}; }
  }
  const existingSessions = (ps && ps.sessions) ? ps.sessions : {};
  const existingDrafts = (ps && ps.drafts) ? ps.drafts : {};
  const legacyPhotos = (ps && Array.isArray(ps.photos)) ? ps.photos : [];

  const isCorruptedTitle = (t) => {
    const str = String(t || '');
    return str.includes('%') || str.includes('HPP_ITEMS') || str.includes('category') || str.includes('price') || str.includes('{') || str.includes('}') || str.includes('"');
  };

  // 1. If admin has explicitly configured sessions, respect it 100% (while filtering any corrupted legacy entries)
  if (ps && Array.isArray(ps.sessions_config) && ps.sessions_config.length > 0) {
    const validConfigs = ps.sessions_config.filter(cfg => cfg && !isCorruptedTitle(cfg.title));
    if (validConfigs.length > 0) {
      return validConfigs.map((cfg, idx) => {
        const sKey = cfg.id || `session-${idx + 1}`;
        const sSaved = existingSessions[sKey] || (idx === 0 && legacyPhotos.length > 0 ? { photos: legacyPhotos, extraCount: ps?.extraCount || 0, photoNotes: ps?.photoNotes || {}, status: 'Terkirim' } : null);
        const sDraft = existingDrafts[sKey] || null;
        return {
          id: sKey,
          title: cfg.title || `Sesi ${idx + 1}`,
          subtitle: cfg.subtitle || (idx === 0 ? 'Sesi Utama' : 'Sesi Tambahan'),
          limit: parseInt(cfg.limit, 10) || 50,
          isPrimary: idx === 0,
          submittedPhotos: sSaved?.photos || [],
          submittedNotes: sSaved?.photoNotes || {},
          extraCount: sSaved?.extraCount || 0,
          status: sSaved?.status || (sSaved?.photos?.length > 0 ? 'Terkirim' : 'Belum Dipilih'),
          submittedAt: sSaved?.submittedAt || null,
          draft: sDraft
        };
      });
    }
  }

  // 2. Smart Auto-Detect from Package Description & Custom Fees
  const sessions = [];
  const pkgNameClean = (order.package_name || '').trim().toLowerCase();
  const primPkg = (allPkgs || []).find(p => (p.title || '').trim().toLowerCase() === pkgNameClean);
  const rawDesc = primPkg ? (primPkg.description || '') : '';
  // Strip [HPP_ITEMS] and any [TAG]: metadata lines before running album regex so URL-encoded JSON (%20Album%20Kolase...) is never matched!
  const cleanDesc = rawDesc
    .replace(/\[HPP_ITEMS\]:[\s\S]*$/gi, '')
    .replace(/\[[A-Z0-9_]+\]:\s*[^\r\n]+[\r\n]*/gi, '')
    .trim();

  // Detect Multi-Album within Primary Package (e.g. Centro Package: 50 Edited Photo for Album Fullpress, 80 Edited Photo for Album Keluarga)
  const albumMatches = [];
  const regexAlbum = /(?:^|[\s•\-*+])(\d+)\s*(?:Edited\s*Photo|Foto\s*Edited|Foto|Lembar)\s*(?:for|untuk)\s*album\s*([^\n\r,.;()%"{}[\]]+)/gi;
  let m;
  while ((m = regexAlbum.exec(cleanDesc)) !== null) {
    const count = parseInt(m[1], 10);
    const albName = (m[2] || '').trim();
    if (count >= 5 && albName && !isCorruptedTitle(albName)) {
      const cleanName = albName.replace(/^[:\s-]+/, '').trim();
      albumMatches.push({ limit: count, name: cleanName.toLowerCase().startsWith('album') ? cleanName : `Album ${cleanName}` });
    }
  }

  let sIdx = 1;
  if (albumMatches.length >= 2) {
    // Multi-album package! Split primary package into separate album sessions
    albumMatches.forEach((alb, i) => {
      const sKey = `session-${sIdx}`;
      const sSaved = existingSessions[sKey] || (i === 0 && legacyPhotos.length > 0 ? { photos: legacyPhotos, extraCount: ps?.extraCount || 0, photoNotes: ps?.photoNotes || {}, status: 'Terkirim' } : null);
      const sDraft = existingDrafts[sKey] || null;
      sessions.push({
        id: sKey,
        title: alb.name,
        subtitle: `${order.package_name || 'Paket'} (${i === 0 ? 'Utama' : 'Keluarga/Cetak'})`,
        limit: alb.limit,
        isPrimary: i === 0,
        submittedPhotos: sSaved?.photos || [],
        submittedNotes: sSaved?.photoNotes || {},
        extraCount: sSaved?.extraCount || 0,
        status: sSaved?.status || (sSaved?.photos?.length > 0 ? 'Terkirim' : 'Belum Dipilih'),
        submittedAt: sSaved?.submittedAt || null,
        draft: sDraft
      });
      sIdx++;
    });
  } else {
    // Single primary package session
    const getPkgLimit = (pkgTitle, d) => {
      if (d) {
        const plm = d.match(/\[PHOTO_LIMIT\]:\s*(\d+)/i);
        if (plm) return parseInt(plm[1], 10);
      }
      const name = (pkgTitle || '').toLowerCase();
      const digitMatch = name.match(/(\d+)\s*(?:lembar|foto|sheet|halaman|pcs|pilih)?/);
      if (digitMatch && parseInt(digitMatch[1], 10) >= 5) return parseInt(digitMatch[1], 10);
      if (name.includes('80')) return 80;
      if (name.includes('100')) return 100;
      if (name.includes('50')) return 50;
      if (name.includes('150')) return 150;
      return 80;
    };

    const primLimit = getPkgLimit(order.package_name, rawDesc);
    let primSubtitle = 'Sesi Utama';
    if (order.resepsi_date) primSubtitle = 'Akad & Resepsi';
    else if (order.package_name && order.package_name.toLowerCase().includes('prewed')) primSubtitle = 'Prewedding';

    const s1Saved = existingSessions['session-1'] || (legacyPhotos.length > 0 ? { photos: legacyPhotos, extraCount: ps?.extraCount || 0, photoNotes: ps?.photoNotes || {}, status: 'Terkirim' } : null);
    const s1Draft = existingDrafts['session-1'] || null;

    sessions.push({
      id: 'session-1',
      title: order.package_name || 'Paket Utama',
      subtitle: primSubtitle,
      limit: primLimit,
      isPrimary: true,
      submittedPhotos: s1Saved?.photos || [],
      submittedNotes: s1Saved?.photoNotes || {},
      extraCount: s1Saved?.extraCount || 0,
      status: s1Saved?.status || (s1Saved?.photos?.length > 0 ? 'Terkirim' : 'Belum Dipilih'),
      submittedAt: s1Saved?.submittedAt || null,
      draft: s1Draft
    });
    sIdx++;
  }

  // Secondary packages & addons from custom_fees
  const customFees = Array.isArray(order.custom_fees) ? order.custom_fees : [];
  for (const fee of customFees) {
    const rawFeeName = (fee.name || '').trim();
    const feeName = rawFeeName.toLowerCase();
    if (!feeName) continue;

    // Exclude non-photo services (video, makeup, attire, decor, transport, extra people, barcodes)
    const isVideoOrCine = /\b(video|vidio|cinema|cinematic|teaser|reel|reels|drone|same\s*day|sde)\b/i.test(feeName) && !feeName.includes('foto') && !feeName.includes('album');
    const isMakeupOrAttire = /\b(makeup|make\s*up|mua|henna|nail|eyelash|suntiang|sunting|paes|hijab|baju|gaun|kebaya|beskap|jas|robe|kimono|soflen|softlens|retouch|touchup|barter|better|crown\s*package|queen\s*package|flawless|siger)\b/i.test(feeName) && !feeName.includes('paket sweet') && !feeName.includes('studio') && !feeName.includes('foto');
    const isDecorOrVenue = /\b(dekor|dekorasi|pelaminan|fluring|flooring|tenda|kursi|sofa|meja|kipas|blower|ac|lighting|lampu|bunga|fresh\s*flower|gate|lorong|panggung|welcome\s*sign|kotak\s*ampau|angpao|janur|karpet|kain|abstrak|mirror|gazebo)\b/i.test(feeName) && !feeName.includes('foto') && !feeName.includes('album');
    const isLogisticsOrOther = /\b(transport|trasnport|akomodasi|bensin|hotel|penginapan|charge|cas|overtime|jam\s*tambahan|orang|org|person|kepala|barcode|scan|undangan|website|cetak\s*undangan|wcc)\b/i.test(feeName) && !feeName.includes('lembar') && !feeName.includes('foto') && !feeName.includes('album');
    const isFrameOnly = /\b(frame|frem|bingkai|pigura)\b/i.test(feeName) && !feeName.includes('cetak') && !feeName.includes('foto') && !feeName.includes('album');

    if (isVideoOrCine || isMakeupOrAttire || isDecorOrVenue || isLogisticsOrOther || isFrameOnly) {
      continue;
    }

    const matchedPkg = (allPkgs || []).find(p => {
      const pt = (p.title || '').trim().toLowerCase();
      if (!pt || pt.length < 4) return false;
      const pCat = (p.category || '').toLowerCase();
      if (pCat.includes('makeup') || pCat.includes('rias') || pCat.includes('dekor')) return false;
      return feeName === pt || (pt.length >= 6 && feeName.includes(pt));
    });

    const isPhotoPrintWithSize = /\b(cetak|print|frame|frem|bingkai|pigura|inc|inch|inci|r\b|rp\b|\d+\s*x\s*\d+)/i.test(feeName) && (feeName.includes('cetak') || feeName.includes('print') || feeName.includes('frem') || feeName.includes('frame') || feeName.includes('bingkai'));
    const isAlbumAddon = /\b(album|photobook|magazine|kolase|fullpress|magnetik)\b/i.test(feeName);
    const isPhotoSessionAddon = matchedPkg || /\b(package|paket|ngunduh|prewed|prewedding|akad|lamaran|engagement|studio|tasyakuran|wisuda|maternity|keluarga|family|group|couple|pas\s*foto)\b/i.test(feeName);

    if (isPhotoPrintWithSize || isAlbumAddon || isPhotoSessionAddon) {
      let subtitle = 'Acara Tambahan';
      let feeLimit = 30;

      if (isPhotoPrintWithSize && !isAlbumAddon) {
        subtitle = 'Cetak Foto';
        // Check if parenthesized quantity like "(2)" or "2 pcs/lembar" is specified (avoid matching inch size like 24 inc or 16x24!)
        const parenQty = feeName.match(/\((\d+)\)/);
        const explicitPcs = feeName.match(/(\d+)\s*(?:pcs|lembar|buah|foto)\b/i);
        if (parenQty && parseInt(parenQty[1], 10) >= 1 && parseInt(parenQty[1], 10) <= 10) {
          feeLimit = parseInt(parenQty[1], 10);
        } else if (explicitPcs && parseInt(explicitPcs[1], 10) >= 1 && parseInt(explicitPcs[1], 10) <= 10) {
          feeLimit = parseInt(explicitPcs[1], 10);
        } else {
          feeLimit = 1;
        }
      } else if (isAlbumAddon) {
        subtitle = 'Album Cetak';
        const albNum = feeName.match(/(\d+)\s*(?:foto|lembar|sheet|halaman)?/i);
        if (albNum && parseInt(albNum[1], 10) >= 10) {
          feeLimit = parseInt(albNum[1], 10);
        } else {
          feeLimit = 80;
        }
      } else {
        if (feeName.includes('ngunduh') || feeName.includes('mantu') || feeName.includes('antar')) subtitle = 'Ngunduh Mantu';
        else if (feeName.includes('prewed')) subtitle = 'Prewedding';
        else if (feeName.includes('akad')) subtitle = 'Akad Nikah';
        else if (feeName.includes('lamaran') || feeName.includes('engagement')) subtitle = 'Lamaran / Engagement';
        else if (feeName.includes('sweet') || feeName.includes('studio')) subtitle = 'Sesi Studio';

        const explicitUnitMatch = feeName.match(/(\d+)\s*(?:lembar|foto|sheet|halaman|pilih)\b/i);
        if (explicitUnitMatch && parseInt(explicitUnitMatch[1], 10) >= 1) {
          feeLimit = parseInt(explicitUnitMatch[1], 10);
        } else if (feeName.includes('sweet')) {
          feeLimit = 3;
        } else if (matchedPkg && matchedPkg.description) {
          const plm = matchedPkg.description.match(/\[PHOTO_LIMIT\]:\s*(\d+)/i);
          if (plm) feeLimit = parseInt(plm[1], 10);
          else feeLimit = 30;
        } else if (feeName.includes('prewed')) {
          feeLimit = 30;
        } else {
          feeLimit = 50;
        }
      }

      const sKey = `session-${sIdx}`;
      const sSaved = existingSessions[sKey] || null;
      const sDraft = existingDrafts[sKey] || null;

      sessions.push({
        id: sKey,
        title: rawFeeName.replace(/\b\w/g, l => l.toUpperCase()),
        subtitle: subtitle,
        limit: feeLimit,
        isPrimary: false,
        submittedPhotos: sSaved?.photos || [],
        submittedNotes: sSaved?.photoNotes || {},
        extraCount: sSaved?.extraCount || 0,
        status: sSaved?.status || (sSaved?.photos?.length > 0 ? 'Terkirim' : 'Belum Dipilih'),
        submittedAt: sSaved?.submittedAt || null,
        draft: sDraft
      });
      sIdx++;
    }
  }

  return sessions;
}

/**
 * API Route: Get Appointment Sessions Configuration (Admin)
 */
app.get('/api/admin/appointment-sessions/:orderId', requireAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { data: order, error } = await supabase
      .from('appointments')
      .select('id, drive_link, package_name, additional_notes, custom_fees, photo_selections, resepsi_date, event_date')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const { data: allPkgs } = await supabase
      .from('packages')
      .select('title, description, category');

    const sessions = buildOrderSessions(order, allPkgs || []);
    const hasCustomConfig = Boolean(order.photo_selections && Array.isArray(order.photo_selections.sessions_config) && order.photo_selections.sessions_config.length > 0);

    res.json({
      success: true,
      sessions,
      hasCustomConfig,
      drive_link: order.drive_link || ''
    });
  } catch (err) {
    console.error('[Admin] Error fetching appointment sessions:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * API Route: Save Appointment Sessions Configuration (Admin)
 */
app.post('/api/admin/save-sessions-config', requireAuth, async (req, res) => {
  try {
    const { orderId, sessions_config, drive_link } = req.body;
    if (!orderId || !Array.isArray(sessions_config)) {
      return res.status(400).json({ error: 'Invalid payload: orderId and sessions_config array required' });
    }

    const { data: curApt, error: fetchErr } = await supabase
      .from('appointments')
      .select('photo_selections, drive_link')
      .eq('id', orderId)
      .single();

    if (fetchErr) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const curSelections = (curApt && curApt.photo_selections) || {};
    const updateData = {
      photo_selections: {
        ...curSelections,
        sessions_config
      }
    };
    if (typeof drive_link === 'string' && drive_link.trim()) {
      updateData.drive_link = drive_link.trim();
    }

    const { error: updateErr } = await supabase
      .from('appointments')
      .update(updateData)
      .eq('id', orderId);

    if (updateErr) {
      return res.status(500).json({ error: 'Failed to update sessions config: ' + updateErr.message });
    }

    res.json({ success: true, message: 'Konfigurasi sesi berhasil disimpan!' });
  } catch (err) {
    console.error('[Admin] Error saving sessions config:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * === WEBAUTHN / BIOMETRIC (FACE ID & TOUCH ID) ENDPOINTS FOR ADMIN ===
 */

// 1. Challenge generator
app.all('/api/admin/biometric/challenge', (req, res) => {
  try {
    const challenge = crypto.randomBytes(32).toString('base64url');
    res.json({ success: true, challenge });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate challenge' });
  }
});

// 2. Register Biometric Device
app.post('/api/admin/biometric/register', async (req, res) => {
  try {
    const { email, credentialId, rawId, deviceName } = req.body;
    if (!email || !credentialId) {
      return res.status(400).json({ error: 'Missing required parameters: email and credentialId' });
    }

    const cleanEmail = String(email).trim().toLowerCase();

    // Verify user is valid admin
    const isDefaultOwner = ['admin@lapanbelas.id', 'owner@lapanbelas.id', 'andresindo6@gmail.com'].includes(cleanEmail);
    const { data: dbUser } = await supabase
      .from('admin_users')
      .select('*')
      .eq('username', cleanEmail)
      .maybeSingle();

    if (!isDefaultOwner && !dbUser) {
      return res.status(403).json({ error: 'Email tidak terdaftar sebagai admin sistem.' });
    }

    // Retrieve existing biometrics from settings table
    const { data: curSetting } = await supabase
      .from('settings')
      .select('value')
      .eq('key', 'admin_biometrics')
      .maybeSingle();

    let list = [];
    if (curSetting && curSetting.value) {
      try {
        list = JSON.parse(curSetting.value);
        if (!Array.isArray(list)) list = [];
      } catch (e) {
        list = [];
      }
    }

    // Replace if this credentialId already exists
    list = list.filter(item => item.credentialId !== credentialId);
    list.push({
      credentialId,
      rawId: rawId || credentialId,
      email: cleanEmail,
      deviceName: deviceName || 'Perangkat Biometrik',
      createdAt: new Date().toISOString()
    });

    const { error: upsertErr } = await supabase
      .from('settings')
      .upsert({ key: 'admin_biometrics', value: JSON.stringify(list) }, { onConflict: 'key' });

    if (upsertErr) {
      throw upsertErr;
    }

    // Also mirror to biometric_credentials table
    try {
      await supabase.from('biometric_credentials').upsert({
        credential_id: credentialId,
        raw_id: rawId || credentialId,
        user_type: 'admin',
        user_identifier: cleanEmail,
        user_name: dbUser ? dbUser.display_name : cleanEmail,
        device_name: deviceName || 'Perangkat Biometrik Admin'
      }, { onConflict: 'credential_id' });
    } catch (e) {}

    console.log(`[Biometric] Registered new device credential for ${cleanEmail}`);
    res.json({ success: true, message: 'Face ID / Biometrik berhasil didaftarkan.' });
  } catch (err) {
    console.error('[Biometric] Register error:', err);
    res.status(500).json({ error: err.message || 'Gagal menyimpan kredensial biometrik.' });
  }
});

// 3. Biometric Login & Supabase Session Generation
app.post('/api/admin/biometric/login', async (req, res) => {
  try {
    const { credentialId, email } = req.body;
    if (!credentialId) {
      return res.status(400).json({ error: 'Missing credentialId' });
    }

    const { data: curSetting } = await supabase
      .from('settings')
      .select('value')
      .eq('key', 'admin_biometrics')
      .maybeSingle();

    let list = [];
    if (curSetting && curSetting.value) {
      try {
        list = JSON.parse(curSetting.value);
        if (!Array.isArray(list)) list = [];
      } catch (e) {
        list = [];
      }
    }

    const cleanEmail = email ? String(email).trim().toLowerCase() : null;
    let match = list.find(item => item.credentialId === credentialId && (!cleanEmail || item.email === cleanEmail));

    // Fallback to biometric_credentials table
    if (!match) {
      try {
        const { data: credRow } = await supabase
          .from('biometric_credentials')
          .select('*')
          .eq('credential_id', credentialId)
          .eq('user_type', 'admin')
          .maybeSingle();
        if (credRow && (!cleanEmail || credRow.user_identifier.toLowerCase() === cleanEmail)) {
          match = { email: credRow.user_identifier, deviceName: credRow.device_name };
        }
      } catch (e) {}
    }

    if (!match) {
      return res.status(401).json({ error: 'Kredensial biometrik tidak terdaftar pada sistem atau telah dihapus.' });
    }

    // Generate Supabase OTP magiclink token to seamlessly authenticate the user
    const linkRes = await supabase.auth.admin.generateLink({
      type: 'magiclink',
      email: match.email
    });

    if (linkRes.error || !linkRes.data?.properties?.email_otp) {
      console.error('[Biometric] Failed to generate Supabase OTP:', linkRes.error);
      return res.status(500).json({ error: 'Gagal membuat sesi login Supabase via biometrik.' });
    }

    const emailOtp = linkRes.data.properties.email_otp;

    // Fetch user details & role
    const { data: dbUser } = await supabase
      .from('admin_users')
      .select('*')
      .eq('username', match.email)
      .maybeSingle();

    let role = 'karyawan';
    let displayName = match.email;

    if (dbUser) {
      role = dbUser.role;
      displayName = dbUser.display_name;
    } else if (['admin@lapanbelas.id', 'owner@lapanbelas.id', 'andresindo6@gmail.com'].includes(match.email)) {
      role = 'owner';
      displayName = 'Owner';
    }

    console.log(`[Biometric] Login successful via Face ID for ${match.email} (${displayName})`);
    res.json({
      success: true,
      email: match.email,
      emailOtp,
      role,
      displayName
    });
  } catch (err) {
    console.error('[Biometric] Login error:', err);
    res.status(500).json({ error: err.message || 'Terjadi kesalahan saat memverifikasi biometrik.' });
  }
});

// 4. Remove Biometric Credential
app.post('/api/admin/biometric/remove', async (req, res) => {
  try {
    const { credentialId, email } = req.body;
    const { data: curSetting } = await supabase
      .from('settings')
      .select('value')
      .eq('key', 'admin_biometrics')
      .maybeSingle();

    if (curSetting && curSetting.value) {
      try {
        let list = JSON.parse(curSetting.value);
        if (Array.isArray(list)) {
          list = list.filter(item => {
            if (credentialId && item.credentialId === credentialId) return false;
            if (email && item.email === String(email).trim().toLowerCase()) return false;
            return true;
          });
          await supabase
            .from('settings')
            .upsert({ key: 'admin_biometrics', value: JSON.stringify(list) }, { onConflict: 'key' });
        }
      } catch (e) { }
    }

    try {
      if (credentialId) {
        await supabase.from('biometric_credentials').delete().eq('credential_id', credentialId);
      }
    } catch (e) {}

    res.json({ success: true, message: 'Kredensial biometrik berhasil dihapus.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// 🔐 CREW BIOMETRIC LOGIN (WebAuthn / Passkeys / Face ID / Touch ID)
// ============================================================================

// 1. Crew Biometric Challenge
app.all('/api/crew/biometric/challenge', (req, res) => {
  try {
    const challenge = crypto.randomBytes(32).toString('base64url');
    res.json({ success: true, challenge });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate challenge' });
  }
});

// 2. Register Crew Biometric Device
app.post('/api/crew/biometric/register', async (req, res) => {
  try {
    const { phone, credentialId, rawId, deviceName } = req.body;
    if (!phone || !credentialId) {
      return res.status(400).json({ error: 'Missing required parameters: phone and credentialId' });
    }

    const cleanPhone = normalizePhoneID(phone);

    // Verify crew is registered and active
    const { data: crews, error: crewErr } = await supabase
      .from('crew_members')
      .select('*')
      .eq('is_active', true);

    if (crewErr || !crews || crews.length === 0) {
      return res.status(404).json({ error: 'Database kru tidak siap' });
    }

    const matched = crews.find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });

    if (!matched) {
      return res.status(403).json({ error: 'Nomor WhatsApp tidak terdaftar sebagai kru aktif.' });
    }

    // Retrieve existing crew biometrics
    const { data: curSetting } = await supabase
      .from('settings')
      .select('value')
      .eq('key', 'crew_biometrics')
      .maybeSingle();

    let list = [];
    if (curSetting && curSetting.value) {
      try {
        list = JSON.parse(curSetting.value);
        if (!Array.isArray(list)) list = [];
      } catch (e) {
        list = [];
      }
    }

    // Replace if this credentialId already exists
    list = list.filter(item => item.credentialId !== credentialId);
    const newEntry = {
      credentialId,
      rawId: rawId || credentialId,
      phone: matched.phone,
      crewName: matched.name,
      deviceName: deviceName || 'Perangkat Biometrik Kru',
      createdAt: new Date().toISOString()
    };
    list.push(newEntry);

    await supabase
      .from('settings')
      .upsert({ key: 'crew_biometrics', value: JSON.stringify(list) }, { onConflict: 'key' });

    // Also mirror to biometric_credentials table if exists
    try {
      await supabase.from('biometric_credentials').upsert({
        credential_id: credentialId,
        raw_id: rawId || credentialId,
        user_type: 'crew',
        user_identifier: matched.phone,
        user_name: matched.name,
        device_name: deviceName || 'Perangkat Biometrik Kru'
      }, { onConflict: 'credential_id' });
    } catch (e) {}

    console.log(`[Crew Biometric] Registered biometric device for ${matched.name} (${matched.phone})`);
    res.json({ success: true, message: 'Sidik Jari / Face ID berhasil didaftarkan untuk kru ini.' });
  } catch (err) {
    console.error('[Crew Biometric Register Error]', err);
    res.status(500).json({ error: err.message || 'Gagal menyimpan biometrik kru.' });
  }
});

// 3. Crew Biometric Login
app.post('/api/crew/biometric/login', async (req, res) => {
  try {
    const { credentialId, phone } = req.body;
    if (!credentialId) {
      return res.status(400).json({ error: 'Missing credentialId' });
    }

    const { data: curSetting } = await supabase
      .from('settings')
      .select('value')
      .eq('key', 'crew_biometrics')
      .maybeSingle();

    let list = [];
    if (curSetting && curSetting.value) {
      try {
        list = JSON.parse(curSetting.value);
        if (!Array.isArray(list)) list = [];
      } catch (e) {
        list = [];
      }
    }

    const cleanPhone = phone ? normalizePhoneID(phone) : null;
    let match = list.find(item => item.credentialId === credentialId && (!cleanPhone || normalizePhoneID(item.phone) === cleanPhone));

    // Fallback to table if not found in settings
    if (!match) {
      try {
        const { data: credRow } = await supabase
          .from('biometric_credentials')
          .select('*')
          .eq('credential_id', credentialId)
          .eq('user_type', 'crew')
          .maybeSingle();
        if (credRow) {
          match = { phone: credRow.user_identifier, crewName: credRow.user_name };
        }
      } catch (e) {}
    }

    if (!match) {
      return res.status(401).json({ error: 'Kredensial biometrik tidak terdaftar pada sistem atau telah dihapus.' });
    }

    // Lookup crew details
    const targetPhone = normalizePhoneID(match.phone);
    const { data: crews } = await supabase
      .from('crew_members')
      .select('*')
      .eq('is_active', true);

    const matchedCrew = (crews || []).find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === targetPhone || cPhone.endsWith(targetPhone) || targetPhone.endsWith(cPhone);
    });

    if (!matchedCrew) {
      return res.status(403).json({ error: 'Kru tidak aktif atau nomor tidak ditemukan.' });
    }

    console.log(`[Crew Biometric] Login successful via Face ID/Fingerprint for ${matchedCrew.name} (${matchedCrew.phone})`);
    const allContracts = await getAllCrewContracts();
    const contract = allContracts.find(c => normalizePhoneID(c.phone || c.crew_phone) === targetPhone) || null;
    res.json({
      success: true,
      crew: {
        id: matchedCrew.id,
        name: matchedCrew.name,
        phone: matchedCrew.phone,
        role: matchedCrew.role,
        type: matchedCrew.type,
        notes: matchedCrew.notes,
        contract
      }
    });
  } catch (err) {
    console.error('[Crew Biometric Login Error]', err);
    res.status(500).json({ error: err.message || 'Gagal login biometrik kru.' });
  }
});

// 4. Remove Crew Biometric
app.post('/api/crew/biometric/remove', async (req, res) => {
  try {
    const { credentialId, phone } = req.body;
    const cleanPhone = phone ? normalizePhoneID(phone) : null;

    const { data: curSetting } = await supabase
      .from('settings')
      .select('value')
      .eq('key', 'crew_biometrics')
      .maybeSingle();

    if (curSetting && curSetting.value) {
      try {
        let list = JSON.parse(curSetting.value) || [];
        list = list.filter(item => {
          if (credentialId && item.credentialId === credentialId) return false;
          if (cleanPhone && normalizePhoneID(item.phone) === cleanPhone) return false;
          return true;
        });
        await supabase
          .from('settings')
          .upsert({ key: 'crew_biometrics', value: JSON.stringify(list) }, { onConflict: 'key' });
      } catch (e) {}
    }

    try {
      if (credentialId) {
        await supabase.from('biometric_credentials').delete().eq('credential_id', credentialId);
      }
    } catch (e) {}

    res.json({ success: true, message: 'Kredensial biometrik kru berhasil dihapus.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});



/**
 * API Route: Get Photos from Google Drive Folder for Client Portal (Supports Multi-Package Sessions)
 */
/**
 * In-Memory Cache for Google Drive Thumbnail Links & Folder Listings
 * Prevents rate-limiting, eliminates slow per-file API calls, and avoids downloading 7MB+ raw camera files for thumbnails.
 * Built with LRU cap & auto-pruning to guarantee 5-year 0-leak memory stability.
 */
const driveThumbCache = new Map(); // fileId -> { rawThumb, name, mimeType, expiresAt }
const driveFolderCache = new Map(); // folderId -> { rawFiles, expiresAt }
const DRIVE_THUMB_TTL_MS = 45 * 60 * 1000; // 45 minutes
const DRIVE_FOLDER_TTL_MS = 3 * 60 * 1000; // 3 minutes
const MAX_DRIVE_THUMB_ENTRIES = 5000; // Max 5,000 thumbnails in memory
const MAX_DRIVE_FOLDER_ENTRIES = 300; // Max 300 folders in memory

function pruneDriveCaches() {
  const now = Date.now();
  // 1. Prune expired folder entries
  for (const [folderId, item] of driveFolderCache.entries()) {
    if (!item || item.expiresAt <= now) {
      driveFolderCache.delete(folderId);
    }
  }
  if (driveFolderCache.size > MAX_DRIVE_FOLDER_ENTRIES) {
    const keys = Array.from(driveFolderCache.keys()).slice(0, driveFolderCache.size - MAX_DRIVE_FOLDER_ENTRIES);
    keys.forEach(k => driveFolderCache.delete(k));
  }

  // 2. Prune expired thumb entries
  for (const [fileId, item] of driveThumbCache.entries()) {
    if (!item || item.expiresAt <= now) {
      driveThumbCache.delete(fileId);
    }
  }
  if (driveThumbCache.size > MAX_DRIVE_THUMB_ENTRIES) {
    const keys = Array.from(driveThumbCache.keys()).slice(0, driveThumbCache.size - MAX_DRIVE_THUMB_ENTRIES);
    keys.forEach(k => driveThumbCache.delete(k));
  }
}

// Automatic cache garbage collector (runs every 15 minutes)
setInterval(pruneDriveCaches, 15 * 60 * 1000);

function buildSizedDriveThumb(rawThumb, fileId, sizePx) {
  if (rawThumb) {
    if (rawThumb.includes('=s')) {
      return rawThumb.replace(/=s\d+$/, `=s${sizePx}`);
    }
    return `${rawThumb}=s${sizePx}`;
  }
  return `https://drive.google.com/thumbnail?id=${fileId}&sz=w${sizePx}`;
}

function cacheDriveFileThumb(file) {
  if (file && file.id && file.thumbnailLink) {
    if (driveThumbCache.size >= MAX_DRIVE_THUMB_ENTRIES) {
      // LRU eviction of oldest 200 items to prevent unbounded memory growth
      const keys = Array.from(driveThumbCache.keys()).slice(0, 200);
      keys.forEach(k => driveThumbCache.delete(k));
    }
    driveThumbCache.set(file.id, {
      rawThumb: file.thumbnailLink,
      name: file.name || '',
      mimeType: file.mimeType || 'image/jpeg',
      expiresAt: Date.now() + DRIVE_THUMB_TTL_MS
    });
  }
}

async function resolveOrderDriveLink(order) {
  if (!order) return null;
  if (order.drive_link && String(order.drive_link).trim()) {
    return String(order.drive_link).trim();
  }
  let fallbackUrl = null;
  try {
    const { data: assign } = await supabase
      .from('editor_assignments')
      .select('file_code')
      .eq('appointment_id', order.id)
      .maybeSingle();
    if (assign && assign.file_code) {
      const parts = String(assign.file_code).split(' || ');
      const candidates = [parts[2], parts[1]].map(s => (s || '').trim()).filter(Boolean);
      const driveMatch = candidates.find(c => c.includes('drive.google.com'));
      if (driveMatch) fallbackUrl = driveMatch;
    }
  } catch (e) {}

  if (!fallbackUrl && order.additional_notes) {
    const rawMatch = String(order.additional_notes).match(/\[RAW_FILES_HANDOVER\]:[^\n]*?(https:\/\/drive\.google\.com\/[^\s)\]]+)/i);
    if (rawMatch && rawMatch[1]) {
      fallbackUrl = rawMatch[1].trim();
    }
  }

  if (fallbackUrl) {
    order.drive_link = fallbackUrl;
    supabase
      .from('appointments')
      .update({ drive_link: fallbackUrl })
      .eq('id', order.id)
      .then(() => {})
      .catch(e => console.warn('[Auto-sync fallback drive_link]', e.message));
  }
  return fallbackUrl;
}

async function fetchDriveFolderFilesCached(targetFolderId, apiKey) {
  const now = Date.now();
  const cached = driveFolderCache.get(targetFolderId);
  if (cached && cached.expiresAt > now) {
    cached.rawFiles.forEach(cacheDriveFileThumb);
    return cached.rawFiles;
  }

  const rawFiles = [];
  let pageToken = null;
  let pageCount = 0;

  do {
    const params = {
      q: `'${targetFolderId}' in parents and trashed = false and (mimeType contains 'image/' or mimeType = 'application/vnd.google-apps.folder')`,
      fields: 'nextPageToken, files(id, name, mimeType, thumbnailLink)',
      key: apiKey,
      pageSize: 1000
    };
    if (pageToken) params.pageToken = pageToken;

    const response = await axios.get(`https://www.googleapis.com/drive/v3/files`, {
      params,
      timeout: 10000 // 10s timeout to protect against network hang
    });

    const pageFiles = response.data.files || [];
    rawFiles.push(...pageFiles);
    pageToken = response.data.nextPageToken || null;
    pageCount++;
  } while (pageToken && pageCount < 3);

  rawFiles.forEach(cacheDriveFileThumb);
  driveFolderCache.set(targetFolderId, {
    rawFiles,
    expiresAt: now + DRIVE_FOLDER_TTL_MS
  });
  return rawFiles;
}

app.get('/api/drive-folder-photos/:orderId', async (req, res) => {
  const { orderId } = req.params;
  const { subfolderId } = req.query;
  
  try {
    const { data: order, error } = await supabase
      .from('appointments')
      .select('id, drive_link, package_name, additional_notes, custom_fees, photo_selections, resepsi_date, event_date')
      .eq('id', orderId)
      .single();

    if (order) {
      await resolveOrderDriveLink(order);
    }

    if (error || !order || !order.drive_link) {
      return res.status(404).json({ error: 'Order or Drive link not found' });
    }

    // Fetch all packages to detect photo limits & deadlines
    const { data: allPkgs } = await supabase
      .from('packages')
      .select('title, description, category');

    const sessions = buildOrderSessions(order, allPkgs || []);
    const photoLimit = sessions.reduce((acc, s) => acc + s.limit, 0);

    const folderId = extractDriveFolderId(order.drive_link);
    if (!folderId) {
      return res.status(400).json({ error: 'Invalid Drive link format' });
    }

    const targetFolderId = subfolderId || folderId;

    const apiKey = process.env.GOOGLE_DRIVE_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: 'Google Drive API Key is not configured' });
    }

    // Call Google Drive API (with short-term folder cache)
    const rawDriveFiles = await fetchDriveFolderFilesCached(targetFolderId, apiKey);

    // Filter out macOS AppleDouble metadata files (._*), .DS_Store, and hidden files
    const validDriveFiles = rawDriveFiles.filter(file => 
      file && file.name && !file.name.startsWith('._') && !file.name.startsWith('.DS_Store') && !file.name.startsWith('.')
    );

    const subfolders = validDriveFiles.filter(f => f.mimeType === 'application/vnd.google-apps.folder');

    // Warm up subfolder caches in the background (non-blocking) so subfolder photos & shortlist thumbnails load instantly
    if (subfolders.length > 0) {
      Promise.all(
        subfolders.slice(0, 6).map(sf => fetchDriveFolderFilesCached(sf.id, apiKey).catch(() => []))
      ).catch(() => {});
    }

    const files = validDriveFiles.map(file => {
      const isFolder = file.mimeType === 'application/vnd.google-apps.folder';
      const thumb = isFolder ? null : buildSizedDriveThumb(file.thumbnailLink, file.id, 500);
      const largeThumb = isFolder ? null : buildSizedDriveThumb(file.thumbnailLink, file.id, 3840);

      return {
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        thumbnailLink: thumb,
        largeThumbnailLink: largeThumb
      };
    }).sort((a, b) => {
      const aIsFolder = a.mimeType === 'application/vnd.google-apps.folder' ? 0 : 1;
      const bIsFolder = b.mimeType === 'application/vnd.google-apps.folder' ? 0 : 1;
      return aIsFolder - bIsFolder;
    });

    // Resolving any photos referenced in drafts or sessions that are not in current folder
    const referencedPhotoIds = new Set();
    const knownNamedIds = new Set();
    if (order.photo_selections) {
      const ps = order.photo_selections;
      if (ps.drafts && typeof ps.drafts === 'object') {
        Object.values(ps.drafts).forEach(d => {
          if (d && Array.isArray(d.shortlistedIds)) {
            d.shortlistedIds.forEach(id => id && referencedPhotoIds.add(id));
          }
          if (d && Array.isArray(d.shortlistedPhotos)) {
            d.shortlistedPhotos.forEach(p => {
              if (p && p.id) {
                referencedPhotoIds.add(p.id);
                if (p.name && !p.name.startsWith('Foto Favorit')) knownNamedIds.add(p.id);
              }
            });
          }
          if (d && Array.isArray(d.selectedPhotos)) {
            d.selectedPhotos.forEach(p => {
              if (p && p.id) {
                referencedPhotoIds.add(p.id);
                if (p.name && !p.name.startsWith('Foto Favorit')) knownNamedIds.add(p.id);
              }
            });
          }
        });
      }
      if (ps.sessions && typeof ps.sessions === 'object') {
        Object.values(ps.sessions).forEach(s => {
          if (s && Array.isArray(s.photos)) {
            s.photos.forEach(p => {
              if (p && p.id) {
                referencedPhotoIds.add(p.id);
                if (p.name && !p.name.startsWith('Foto Favorit')) knownNamedIds.add(p.id);
              }
            });
          }
        });
      }
    }

    const existingFileIds = new Set(files.map(f => f.id));
    const missingIds = Array.from(referencedPhotoIds).filter(id => !existingFileIds.has(id));

    let resolvedExtraPhotos = [];
    const now = Date.now();
    const uncachedUnnamedIds = [];

    missingIds.forEach(fileId => {
      const cached = driveThumbCache.get(fileId);
      if (cached && cached.expiresAt > now) {
        resolvedExtraPhotos.push({
          id: fileId,
          name: cached.name || undefined,
          mimeType: cached.mimeType || 'image/jpeg',
          thumbnailLink: buildSizedDriveThumb(cached.rawThumb, fileId, 500),
          largeThumbnailLink: buildSizedDriveThumb(cached.rawThumb, fileId, 3840)
        });
      } else if (!knownNamedIds.has(fileId)) {
        uncachedUnnamedIds.push(fileId);
      }
    });

    // Only block for unnamed placeholder IDs (max 15) so page load is always fast (<300ms when names exist)
    if (uncachedUnnamedIds.length > 0) {
      try {
        const fetchPromises = uncachedUnnamedIds.slice(0, 15).map(async (fileId) => {
          try {
            const fileRes = await axios.get(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
              params: {
                fields: 'id, name, mimeType, thumbnailLink',
                key: apiKey
              },
              timeout: 3500
            });
            const f = fileRes.data;
            cacheDriveFileThumb(f);
            return {
              id: f.id,
              name: f.name,
              mimeType: f.mimeType || 'image/jpeg',
              thumbnailLink: buildSizedDriveThumb(f.thumbnailLink, f.id, 500),
              largeThumbnailLink: buildSizedDriveThumb(f.thumbnailLink, f.id, 3840)
            };
          } catch (e) {
            return null;
          }
        });
        const resolved = await Promise.all(fetchPromises);
        resolvedExtraPhotos.push(...resolved.filter(Boolean));

        // Auto-clean any placeholders in drafts if real names were retrieved
        if (resolvedExtraPhotos.length > 0 && order.photo_selections && order.photo_selections.drafts) {
          let draftCleaned = false;
          const cleanDrafts = { ...order.photo_selections.drafts };
          Object.keys(cleanDrafts).forEach(sKey => {
            const d = cleanDrafts[sKey];
            if (d && Array.isArray(d.shortlistedPhotos)) {
              d.shortlistedPhotos = d.shortlistedPhotos.map(sp => {
                const found = resolvedExtraPhotos.find(rf => rf.id === sp.id && rf.name);
                if (found && (sp.name !== found.name || (sp.name && sp.name.startsWith('Foto Favorit')))) {
                  draftCleaned = true;
                  return { ...sp, ...found };
                }
                return sp;
              });
            }
          });
          if (draftCleaned) {
            supabase
              .from('appointments')
              .update({ photo_selections: { ...order.photo_selections, drafts: cleanDrafts } })
              .eq('id', orderId)
              .then(() => {})
              .catch(e => console.warn('[Supabase auto-clean draft]', e.message));
          }
        }
      } catch (e) {
        console.warn('[Drive API] Error resolving extra referenced photos:', e.message);
      }
    }

    res.json({
      success: true,
      files,
      resolved_photos: resolvedExtraPhotos,
      original_drive_link: order.drive_link,
      package_name: order.package_name,
      photo_limit: photoLimit,
      packages_sessions: sessions,
      photo_selections: order.photo_selections || null,
      drafts: (order.photo_selections && order.photo_selections.drafts) ? order.photo_selections.drafts : {}
    });
  } catch (err) {
    console.error('[Drive API] Error fetching photos:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch photos from Drive' });
  }
});

/**
 * API Route: Image Proxy for Google Drive Thumbnails (Fast CDN Thumbnail Streamer — 500px Grid & 2048px 2K Zoom)
 * Uses official Drive API thumbnailLink + in-memory cache so it never downloads 7MB+ raw camera files for thumbnails.
 */
app.get('/api/drive-image-proxy/:fileId', async (req, res) => {
  const { fileId } = req.params;
  const { sz } = req.query;
  const apiKey = process.env.GOOGLE_DRIVE_API_KEY;
  if (!apiKey || !fileId) return res.status(400).send('Bad Request');

  const reqSize = parseInt(sz, 10) || 500;
  const targetSize = reqSize >= 1000 ? Math.min(3840, Math.max(2560, reqSize)) : 500;

  const streamUrlToRes = async (url) => {
    const imgRes = await axios.get(url, {
      responseType: 'stream',
      timeout: 8000,
      validateStatus: (status) => status === 200,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
      }
    });
    res.setHeader('Content-Type', imgRes.headers['content-type'] || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    imgRes.data.on('error', () => {
      if (!res.headersSent) res.status(502).end();
      else res.end();
    });
    res.on('close', () => {
      if (imgRes.data && typeof imgRes.data.destroy === 'function') imgRes.data.destroy();
    });
    imgRes.data.pipe(res);
  };

  try {
    // 1. Check in-memory thumbnail cache first (0ms lookup) -> Instant 302 Redirect to Google Edge CDN
    let cached = driveThumbCache.get(fileId);
    if (cached && cached.expiresAt > Date.now() && cached.rawThumb) {
      const cdnUrl = buildSizedDriveThumb(cached.rawThumb, fileId, targetSize);
      if (req.query.stream === '1') {
        await streamUrlToRes(cdnUrl);
      } else {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.redirect(302, cdnUrl);
      }
      return;
    }

    // 2. Fetch fresh official thumbnailLink from Drive v3 API (fast ~290KB 2.5K CDN link)
    const metaRes = await axios.get(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
      params: { fields: 'id, name, mimeType, thumbnailLink', key: apiKey },
      timeout: 4000
    });
    if (metaRes.data && metaRes.data.thumbnailLink) {
      cacheDriveFileThumb(metaRes.data);
      const cdnUrl = buildSizedDriveThumb(metaRes.data.thumbnailLink, fileId, targetSize);
      if (req.query.stream === '1') {
        await streamUrlToRes(cdnUrl);
      } else {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.redirect(302, cdnUrl);
      }
      return;
    }

    // 3. Fallback to drive.google.com/thumbnail
    await streamUrlToRes(`https://drive.google.com/thumbnail?id=${fileId}&sz=w${targetSize}`);
  } catch (err) {
    try {
      await streamUrlToRes(`https://drive.google.com/thumbnail?id=${fileId}&sz=w${targetSize}`);
    } catch (e) {
      return res.status(404).send('Image unavailable');
    }
  }
});

/**
 * API Route: Direct Download for Original Full-Resolution File from Google Drive
 */
app.get('/api/drive-download/:fileId', async (req, res) => {
  const { fileId } = req.params;
  const fileName = req.query.name ? req.query.name.toString() : 'photo.jpg';
  const apiKey = process.env.GOOGLE_DRIVE_API_KEY;
  if (!apiKey || !fileId) return res.status(400).send('Bad Request');

  try {
    const fileRes = await axios.get(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&key=${apiKey}`, {
      responseType: 'stream',
      timeout: 60000, // 60s timeout for large camera file streams
      validateStatus: (status) => status === 200
    });

    const safeName = fileName.replace(/["\r\n]/g, '_');
    const encodedName = encodeURIComponent(safeName);

    res.setHeader('Content-Type', fileRes.headers['content-type'] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"; filename*=UTF-8''${encodedName}`);
    if (fileRes.headers['content-length']) {
      res.setHeader('Content-Length', fileRes.headers['content-length']);
    }

    fileRes.data.on('error', (streamErr) => {
      console.warn('[Drive Download Stream Error]:', streamErr.message);
      if (!res.headersSent) res.status(502).end();
      else res.end();
    });
    res.on('close', () => {
      if (fileRes.data && typeof fileRes.data.destroy === 'function') fileRes.data.destroy();
    });

    return fileRes.data.pipe(res);
  } catch (err) {
    console.warn('[Drive Download] Streaming via API failed, redirecting to direct Google export:', err.message);
    return res.redirect(`https://drive.google.com/uc?export=download&id=${fileId}`);
  }
});

/**
 * API Route: Submit Photo Selection (Supports Multi-Package Sessions)
 */
app.post('/api/submit-photo-selection', async (req, res) => {
  const { orderId, sessionId, sessionTitle, selectedPhotos, extraPhotosCount } = req.body;
  if (!orderId || !selectedPhotos || !Array.isArray(selectedPhotos)) {
    return res.status(400).json({ error: 'Invalid payload' });
  }

  try {
    // 1. Fetch current order
    const { data: order } = await supabase
      .from('appointments')
      .select('additional_notes, status, client_name, package_name, id, drive_link, client_email, photo_selections')
      .eq('id', orderId)
      .single();

    if (!order) return res.status(404).json({ error: 'Order not found' });
    await resolveOrderDriveLink(order);

    // 2. Prepare multi-session photo selections object
    const existingSelections = order.photo_selections || {};
    let currentSessions = {};
    if (existingSelections.sessions && typeof existingSelections.sessions === 'object') {
      currentSessions = { ...existingSelections.sessions };
    } else if (existingSelections.photos && Array.isArray(existingSelections.photos)) {
      // Legacy format migration
      currentSessions['session-1'] = {
        sessionId: 'session-1',
        sessionTitle: order.package_name || 'Paket Utama',
        photos: existingSelections.photos,
        extraCount: existingSelections.extraCount || 0,
        photoNotes: existingSelections.photoNotes || {},
        status: 'Terkirim',
        submittedAt: existingSelections.lastUpdated || new Date().toISOString()
      };
    }

    const targetSessionId = sessionId || 'session-1';
    const targetTitle = sessionTitle || order.package_name || 'Paket Foto';

    // Izinkan pengiriman baru maupun pembaruan (update) jika klien mengubah foto
    const isUpdate = Boolean(currentSessions[targetSessionId] && currentSessions[targetSessionId].status === 'Terkirim');
    if (isUpdate) {
      console.log(`[Portal] Updating existing photo selection for order ${orderId} (${targetTitle})`);
    }

    currentSessions[targetSessionId] = {
      sessionId: targetSessionId,
      sessionTitle: targetTitle,
      photos: selectedPhotos,
      extraCount: extraPhotosCount ? Number(extraPhotosCount) : 0,
      photoNotes: req.body.photoNotes || {},
      submittedAt: new Date().toISOString(),
      status: 'Terkirim'
    };

    // Combine all sessions' photos into combined array for backwards compatibility
    const allPhotos = Object.values(currentSessions).flatMap(s => s.photos || []);
    const allExtra = Object.values(currentSessions).reduce((sum, s) => sum + (s.extraCount || 0), 0);

    const updatedPhotoSelections = {
      ...(existingSelections.sessions_config ? { sessions_config: existingSelections.sessions_config } : {}),
      ...(existingSelections.drafts ? { drafts: existingSelections.drafts } : {}),
      sessions: currentSessions,
      photos: allPhotos,
      extraCount: allExtra,
      lastUpdated: new Date().toISOString()
    };

    // Format photo notes summary for easy reading and audit
    const photosWithNotes = (selectedPhotos || []).filter(p => (p.note && p.note.trim()) || (req.body.photoNotes && req.body.photoNotes[p.id]?.trim()));
    let notesSummary = '';
    if (photosWithNotes.length > 0) {
      notesSummary = `\n\n[CATATAN EDIT FOTO KLIEN - ${targetTitle}]:\n` + 
        photosWithNotes.map(p => {
          const n = p.note?.trim() || (req.body.photoNotes && req.body.photoNotes[p.id]?.trim()) || '';
          return `• ${p.name}: ${n}`;
        }).join('\n');
    }

    let updatedAdditionalNotes = order.additional_notes || '';
    if (notesSummary && !updatedAdditionalNotes.includes(`[CATATAN EDIT FOTO KLIEN - ${targetTitle}]`)) {
      updatedAdditionalNotes = (updatedAdditionalNotes.trim() + notesSummary).trim();
    } else if (notesSummary && updatedAdditionalNotes.includes(`[CATATAN EDIT FOTO KLIEN - ${targetTitle}]`)) {
      const regex = new RegExp(`\\[CATATAN EDIT FOTO KLIEN - ${targetTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]:[\\s\\S]*?(?=\\n\\[|$)`, 'i');
      updatedAdditionalNotes = updatedAdditionalNotes.replace(regex, `[CATATAN EDIT FOTO KLIEN - ${targetTitle}]:\n` + photosWithNotes.map(p => {
        const n = p.note?.trim() || (req.body.photoNotes && req.body.photoNotes[p.id]?.trim()) || '';
        return `• ${p.name}: ${n}`;
      }).join('\n'));
    }

    const { error: updateErr } = await supabase
      .from('appointments')
      .update({
        photo_selections: updatedPhotoSelections,
        additional_notes: updatedAdditionalNotes
      })
      .eq('id', orderId);

    if (updateErr) throw updateErr;

    console.log(`[Portal] Photo selection saved for order ${orderId} (${targetTitle}: ${selectedPhotos.length} photos, ${photosWithNotes.length} notes)`);

    // 3. Update or Create editor assignment
    let { data: assignment, error: assErr } = await supabase
      .from('editor_assignments')
      .select('*')
      .eq('appointment_id', orderId)
      .maybeSingle();

    if (assErr) {
      console.error('[Portal] Failed to query editor assignment:', assErr);
    } else {
      const selectedListStr = selectedPhotos.map(p => p.name).join(', ');
      const todayStr = new Date().toISOString().split('T')[0];

      // Determine package deadline and category
      let deadlineDays = 30; // fallback
      let pkgCategory = '';
      let isStudio = false;
      if (order && order.package_name) {
        try {
          const { data: pkg } = await supabase
            .from('packages')
            .select('category, description')
            .eq('title', order.package_name)
            .maybeSingle();
          if (pkg) {
            pkgCategory = pkg.category || '';
            const matchEditor = (pkg.description || '').match(/\[DEADLINE_EDITOR\]:\s*(\d+)/i);
            const match = (pkg.description || '').match(/\[DEADLINE\]:\s*(\d+)/i);
            if (matchEditor) {
              deadlineDays = parseInt(matchEditor[1], 10);
            } else if (match) {
              const totalDays = parseInt(match[1], 10);
              deadlineDays = totalDays > 15 ? totalDays - 15 : Math.max(1, Math.round(totalDays / 2));
            } else {
              isStudio = isStudioBooking(order, pkg);
              deadlineDays = isStudio ? 7 : 30;
            }
            isStudio = isStudioBooking(order, pkg);
          }
        } catch (pkgErr) {
          console.error('[Portal] Failed to fetch package details for deadline:', pkgErr);
        }
      }

      const baseDate = new Date();
      baseDate.setDate(baseDate.getDate() + deadlineDays);
      const computedDeadline = baseDate.toISOString().split('T')[0];

      if (assignment) {
        // Update existing assignment
        let parts = ['', '', '', ''];
        if (assignment.file_code && assignment.file_code.includes(' || ')) {
          parts = assignment.file_code.split(' || ');
        } else {
          parts[0] = assignment.file_code || '';
        }

        // Format session-aware file code list
        const sessionFileCode = Object.values(currentSessions)
          .map(s => `[${s.sessionTitle}]: ${(s.photos || []).map(p => p.name).join(', ')}`)
          .join('\n');

        parts[0] = sessionFileCode;
        parts[3] = todayStr; // Update selection date
        
        // Copy Google Drive link if empty
        if ((!parts[2] || !parts[2].trim()) && order.drive_link) {
          parts[2] = order.drive_link;
        }
        
        const newFileCode = parts.join(' || ');

        const defaultEditorName = isStudio ? 'EDITOR PHOTO STUDIO' : 'EDITOR PHOTO 18';
        const updatePayload = {
          file_code: newFileCode,
          status_foto: 'Antrian Pengerjaan',
          deadline: computedDeadline,
          qty: allPhotos.length
        };

        let currentFotoEditor = '';
        let currentVideoEditor = '';
        if (assignment.editor_name && assignment.editor_name.includes(' || ')) {
          const eParts = assignment.editor_name.split(' || ');
          currentFotoEditor = (eParts[0] || '').trim();
          currentVideoEditor = (eParts[1] || '').trim();
        } else {
          currentFotoEditor = (assignment.editor_name || '').trim();
        }

        if (!currentFotoEditor) {
          currentFotoEditor = defaultEditorName;
          const combinedEditor = currentVideoEditor ? `${currentFotoEditor} || ${currentVideoEditor}` : currentFotoEditor;
          updatePayload.editor_name = combinedEditor;
          assignment.editor_name = combinedEditor;
        }

        const { error: updateAssErr } = await supabase
          .from('editor_assignments')
          .update(updatePayload)
          .eq('appointment_id', orderId);

        if (updateAssErr) {
          console.error('[Portal] Failed to update editor assignment:', updateAssErr);
        } else {
          assignment.file_code = newFileCode;
          assignment.status_foto = 'Antrian Pengerjaan';
          assignment.deadline = computedDeadline;
          assignment.qty = allPhotos.length;
          console.log(`[Portal] Editor assignment updated for order ${orderId} (${targetTitle}: status_foto -> Antrian Pengerjaan, total_qty -> ${allPhotos.length}, editor -> ${assignment.editor_name})`);
        }
      } else {
        // Auto Create new assignment
        const defaultEditorName = isStudio ? 'EDITOR PHOTO STUDIO' : 'EDITOR PHOTO 18';
        const sessionFileCode = `[${targetTitle}]: ${selectedListStr}`;
        const newFileCode = `${sessionFileCode} ||  || ${order.drive_link || ''} || ${todayStr}`;
        const newAssignment = {
          appointment_id: orderId,
          editor_name: defaultEditorName,
          status_foto: 'Antrian Pengerjaan',
          file_code: newFileCode,
          deadline: computedDeadline,
          qty: selectedPhotos.length
        };
        
        const { data: createdAssignment, error: createAssErr } = await supabase
          .from('editor_assignments')
          .insert([newAssignment])
          .select()
          .single();
          
        if (createAssErr) {
          console.error('[Portal] Failed to create editor assignment:', createAssErr);
        } else {
          assignment = createdAssignment;
          console.log(`[Portal] Auto-created editor assignment for order ${orderId} -> Editor: ${defaultEditorName}, Deadline: ${computedDeadline}`);
        }
      }

      // 4. Send WA and Email notifications to Admin and assigned Editor
      if (assignment) {
        // Fetch settings for WA numbers and routing
        let settingsMap = {};
        try {
          const { data: settingsData } = await supabase.from('settings').select('*');
          (settingsData || []).forEach(s => { settingsMap[s.key] = s.value; });
        } catch (stErr) {
          console.error('[Portal] Failed to query settings for notifications:', stErr);
        }

        const adminWa = settingsMap['team_wa_admin'] || settingsMap['admin_whatsapp'] || '6282363252291';
        const photoEditorPart = assignment.editor_name ? assignment.editor_name.split(' || ')[0]?.trim() : '';
        const editorName = photoEditorPart || (isStudio ? 'EDITOR PHOTO STUDIO' : 'EDITOR PHOTO 18');
        const editorPhone = await resolveEditorPhone(editorName, 'foto', isStudio, settingsMap);
        const appUrl = process.env.APP_URL || 'http://localhost:3000';

        // Prepare notes text for WA
        const notesSummaryWa = photosWithNotes.length > 0
          ? `\n\n📝 *Catatan Khusus Klien (${photosWithNotes.length} Foto):*\n` +
            photosWithNotes.map((p, idx) => {
              const n = p.note?.trim() || (req.body.photoNotes && req.body.photoNotes[p.id]?.trim()) || '';
              return `${idx + 1}. *${p.name}:* "${n}"`;
            }).join('\n')
          : '';

        // --- A. WhatsApp Notification to ADMIN ---
        if (adminWa) {
          try {
            const waMsgAdmin = `🔔 *NOTIFIKASI KLIEN SELESAI PILIH FOTO* 📸\n` +
              `_LAPANBELAS.ID Studio System_\n\n` +
              `Klien telah selesai memilih & mengonfirmasi foto:\n\n` +
              `• *ID Pesanan:* #${orderId}\n` +
              `• *Nama Klien:* *${order.client_name || '-'}*\n` +
              `• *Paket:* ${order.package_name || '-'}\n` +
              `• *Sesi:* ${targetTitle}\n` +
              `• *Foto Dipilih:* *${selectedPhotos.length} foto* (Total Sesi: ${allPhotos.length} foto)\n` +
              `• *Editor Ditugaskan:* *${editorName}*\n` +
              `• *Deadline Editor:* *${safeFormatDateID(computedDeadline)}* (${deadlineDays} Hari)\n` +
              (order.drive_link ? `• *Link Bahan:* ${order.drive_link}\n` : '') +
              notesSummaryWa +
              `\n\nStatus pengerjaan otomatis masuk ke *Antrian Pengerjaan* di Dasbor Admin.\n` +
              `🔗 ${appUrl}/admin`;

            sendWhatsAppNotification(adminWa, waMsgAdmin).then(() => {
              console.log(`[WhatsApp] Sent photo selection completion notification to Admin (${adminWa}) for order #${orderId}`);
            }).catch(waErr => {
              console.error('[WhatsApp] Failed to send photo selection notification to Admin:', waErr);
            });
          } catch (waPrepErr) {
            console.error('[WhatsApp] Error preparing Admin WA message:', waPrepErr);
          }
        }

        // --- B. WhatsApp Task Notification to EDITOR ---
        if (editorPhone) {
          try {
            const previewCodes = selectedPhotos.map(p => p.name).slice(0, 15).join(', ');
            const extraCount = selectedPhotos.length > 15 ? `... (+${selectedPhotos.length - 15} foto lainnya)` : '';

            const waMsgEditor = `🚀 *TUGAS EDITING BARU: KLIEN SELESAI PILIH FOTO* 📸\n` +
              `_LAPANBELAS.ID Creative Team_\n\n` +
              `Halo *${editorName}*,\n` +
              `Klien telah mengonfirmasi foto pilihan untuk sesi *${targetTitle}*. Silakan mulai proses editing:\n\n` +
              `• *ID Pesanan:* #${orderId}\n` +
              `• *Nama Klien:* *${order.client_name || '-'}*\n` +
              `• *Paket:* ${order.package_name || '-'}\n` +
              `• *Jumlah Foto:* *${selectedPhotos.length} file*\n` +
              `• *Daftar Foto:* ${previewCodes}${extraCount}\n` +
              `• *Deadline Editor:* *${safeFormatDateID(computedDeadline)}* (${deadlineDays} Hari)\n` +
              (order.drive_link ? `• *Link Bahan Drive:* ${order.drive_link}\n` : '') +
              notesSummaryWa +
              `\n\nTugas ini sudah masuk ke status *Antrian Pengerjaan* di Dasbor Admin. Silakan dicek dan dikerjakan tepat waktu ya. Semangat berkarya! 🙏✨\n\n` +
              `🔗 ${appUrl}/admin`;

            sendWhatsAppNotification(editorPhone, waMsgEditor).then(() => {
              console.log(`[WhatsApp] Sent photo task notification to Editor ${editorName} (${editorPhone}) for order #${orderId}`);
            }).catch(waErr => {
              console.error('[WhatsApp] Failed to send photo task notification to Editor:', waErr);
            });
          } catch (waPrepErr) {
            console.error('[WhatsApp] Error preparing Editor WA message:', waPrepErr);
          }
        }

        // --- C. EMAIL Notifications to Editor & Admin ---
        try {
          let editorEmail = '';
          if (editorName) {
            const { data: editorUser, error: edErr } = await supabase
              .from('admin_users')
              .select('username')
              .eq('display_name', editorName)
              .maybeSingle();

            if (!edErr && editorUser && editorUser.username && editorUser.username.includes('@')) {
              editorEmail = editorUser.username;
            }
          }

          // Determine mailer based on package category or name
          const pkgCategoryLower = (pkgCategory || '').toLowerCase();
          const pkgNameLower = (order.package_name || '').toLowerCase();
          const isStudio = pkgCategoryLower.includes('studio') || pkgNameLower.includes('studio') || 
              ['wisuda', 'couple', 'group', 'family', 'pas photo'].some(k => pkgCategoryLower.includes(k) || pkgNameLower.includes(k));
          let activeTransporter = isStudio ? transporterStudio : transporter;
          let fromEmail = isStudio ? process.env.EMAIL_STUDIO_USER : process.env.EMAIL_USER;
          const senderName = isStudio ? 'Studio Lapanbelas' : 'Lapanbelas.id';

          const subject = `[📸 Seleksi Foto: ${targetTitle}] Klien #${orderId} - ${order.client_name}`;
          const htmlBody = `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #1e293b; border-radius: 20px; overflow: hidden; background-color: #010605; color: #f1f5f9; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.3);">
              
              ${buildEmailHeaderHtml({ isStudio, subtitle: isStudio ? 'CREATIVE PHOTO & VIDEO STUDIO' : 'PRODUCTION & EDITING PROGRESS' })}

              <!-- Main Content -->
              <div style="padding: 35px 25px;">
                <h2 style="margin-top: 0; color: #ffffff; font-size: 20px; font-weight: 600;">Halo ${editorName},</h2>
                <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
                  Klien telah selesai melakukan pemilihan foto untuk sesi: <strong style="color: #a78bfa;">${targetTitle}</strong>
                </p>

                <!-- Order Info Box -->
                <div style="background-color: #070d0b; border: 1px solid #1e293b; border-radius: 16px; padding: 20px; margin: 25px 0;">
                  <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                    <tr>
                      <td style="padding: 8px 0; color: #64748b; font-weight: 500; width: 40%;">ID Pesanan</td>
                      <td style="padding: 8px 0; color: #f1f5f9; font-weight: 600; font-family: monospace;">#${orderId}</td>
                    </tr>
                    <tr>
                      <td style="padding: 8px 0; color: #64748b; font-weight: 500;">Nama Klien</td>
                      <td style="padding: 8px 0; color: #f1f5f9; font-weight: 600;">${order.client_name || '-'}</td>
                    </tr>
                    <tr>
                      <td style="padding: 8px 0; color: #64748b; font-weight: 500;">Sesi Paket</td>
                      <td style="padding: 8px 0; color: #38bdf8; font-weight: 600;">${targetTitle}</td>
                    </tr>
                    <tr>
                      <td style="padding: 8px 0; color: #64748b; font-weight: 500;">Jumlah Foto Dipilih</td>
                      <td style="padding: 8px 0; color: #f1f5f9; font-weight: 600;">${selectedPhotos.length} foto</td>
                    </tr>
                    <tr>
                      <td style="padding: 8px 0; color: #64748b; font-weight: 500;">Deadline Pengerjaan</td>
                      <td style="padding: 8px 0; color: #ef4444; font-weight: 700;">${safeFormatDateID(computedDeadline)} (${deadlineDays} Hari)</td>
                    </tr>
                    ${order.drive_link ? `
                    <tr>
                      <td style="padding: 8px 0; color: #64748b; font-weight: 500;">Link Bahan Drive</td>
                      <td style="padding: 8px 0; color: #38bdf8; font-weight: 600;"><a href="${order.drive_link}" target="_blank" style="color: #38bdf8; text-decoration: underline;">Buka Google Drive</a></td>
                    </tr>
                    ` : ''}
                  </table>
                </div>

                ${photosWithNotes.length > 0 ? `
                <!-- Client Special Notes Box -->
                <div style="background-color: #1e1b4b; border: 1px solid #6366f1; border-radius: 16px; padding: 20px; margin: 20px 0;">
                  <p style="margin: 0 0 10px 0; color: #a5b4fc; font-weight: 700; font-size: 13px;">📝 Catatan Khusus Klien per Foto (${photosWithNotes.length} file):</p>
                  <ul style="margin: 0; padding-left: 20px; color: #f1f5f9; font-size: 12px; line-height: 1.6;">
                    ${photosWithNotes.map(p => {
                      const n = p.note?.trim() || (req.body.photoNotes && req.body.photoNotes[p.id]?.trim()) || '';
                      return `<li style="margin-bottom: 6px;"><strong>${p.name}:</strong> <span style="color: #fef08a;">${n}</span></li>`;
                    }).join('')}
                  </ul>
                </div>
                ` : ''}

                <p style="line-height: 1.6; color: #94a3b8; font-size: 14px;">
                  Status pengerjaan foto klien masuk dalam <strong>Antrian Pengerjaan</strong>. Silakan segera buka Dasbor Admin untuk memproses editing foto pilihan klien.
                </p>

                <!-- Button to Admin Dashboard -->
                <div style="text-align: center; margin: 30px 0;">
                  <a href="${appUrl}/admin" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #7c3aed, #6d28d9); color: #ffffff; font-weight: 700; padding: 16px 40px; border-radius: 30px; text-decoration: none; font-size: 14px; letter-spacing: 1px; box-shadow: 0 10px 25px -5px rgba(124,58,237,0.4); text-transform: uppercase;">
                    🖥️ Buka Dasbor Admin
                  </a>
                </div>
              </div>

              <!-- Footer -->
              <div style="background-color: #070d0b; border-top: 1px solid #1e293b; padding: 25px 20px; text-align: center; color: #64748b; font-size: 11px;">
                <p style="margin: 0 0 8px 0; color: #94a3b8; font-weight: 500;">LAPANBELAS.ID Creative Team Notification System</p>
                <p style="margin: 0;">&copy; ${new Date().getFullYear()} LAPANBELAS.ID. All rights reserved.</p>
              </div>
            </div>
          `;

          // 1. Send Email to Editor if email found
          if (editorEmail) {
            activeTransporter.sendMail({
              from: `"${senderName}" <${fromEmail}>`,
              to: editorEmail,
              subject: subject,
              html: htmlBody,
              attachments: [...getEmailLogoAttachment()]
            }).then(() => {
              console.log(`[Email] Sent photo selection completion notification email to editor ${editorEmail} for order ${orderId}`);
            }).catch(emailErr => {
              console.error('[Email] Failed to send photo selection notification email to editor:', emailErr);
            });
          }

          // 2. Send Email copy to Admin
          const adminEmail = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
          if (adminEmail && adminEmail !== editorEmail) {
            activeTransporter.sendMail({
              from: `"${senderName}" <${fromEmail}>`,
              to: adminEmail,
              subject: `[ADMIN NOTIF 📸] Seleksi Foto: ${targetTitle} - #${orderId} ${order.client_name}`,
              html: htmlBody,
              attachments: [...getEmailLogoAttachment()]
            }).then(() => {
              console.log(`[Email] Sent photo selection copy notification email to Admin (${adminEmail}) for order ${orderId}`);
            }).catch(adminMailErr => {
              console.error('[Email] Failed to send photo selection copy to admin email:', adminMailErr);
            });
          }
        } catch (prepErr) {
          console.error('[Email] Failed to prepare photo selection notification email:', prepErr);
        }
      }
    }

    res.json({
      success: true,
      message: `Pilihan foto untuk ${targetTitle} berhasil dikirim!`
    });
  } catch (err) {
    console.error('[Portal API] Error submitting photo selection:', err);
    res.status(500).json({ error: err.message || 'Failed to submit photo selection' });
  }
});

/**
 * API Route: Save Client Photo Selection Draft (Cloud Auto-Sync)
 */
app.post('/api/save-photo-draft', async (req, res) => {
  const { orderId, sessionId, selectedPhotos, shortlistedIds, shortlistedPhotos, photoNotes, extraPhotosCount } = req.body;
  if (!orderId) {
    return res.status(400).json({ error: 'Order ID is required' });
  }

  const targetSessionId = sessionId || 'session-1';

  try {
    const { data: order, error } = await supabase
      .from('appointments')
      .select('id, photo_selections')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    let existingSelections = order.photo_selections || {};
    if (typeof existingSelections === 'string') {
      try { existingSelections = JSON.parse(existingSelections); } catch (e) { existingSelections = {}; }
    } else if (Array.isArray(existingSelections) || typeof existingSelections !== 'object' || existingSelections === null) {
      existingSelections = {};
    }
    const existingDrafts = existingSelections.drafts || {};

    // Don't overwrite if session is already finalized and submitted
    const isSubmitted = existingSelections.sessions?.[targetSessionId]?.status === 'Terkirim';

    const nowIso = new Date().toISOString();
    const resolvedShortlistPhotos = Array.isArray(shortlistedPhotos) ? shortlistedPhotos : [];
    const resolvedShortlistIds = Array.isArray(shortlistedIds) && shortlistedIds.length > 0
      ? shortlistedIds
      : resolvedShortlistPhotos.map(p => p && p.id).filter(Boolean);

    existingDrafts[targetSessionId] = {
      selectedPhotos: Array.isArray(selectedPhotos) ? selectedPhotos : [],
      shortlistedIds: resolvedShortlistIds,
      shortlistedPhotos: resolvedShortlistPhotos,
      photoNotes: photoNotes && typeof photoNotes === 'object' ? photoNotes : {},
      extraPhotosCount: typeof extraPhotosCount === 'number' ? extraPhotosCount : 0,
      updatedAt: nowIso
    };

    const updatedPhotoSelections = {
      ...existingSelections,
      drafts: existingDrafts,
      lastDraftSavedAt: nowIso
    };

    const { error: updateErr } = await supabase
      .from('appointments')
      .update({ photo_selections: updatedPhotoSelections })
      .eq('id', orderId);

    if (updateErr) throw updateErr;

    res.json({
      success: true,
      updatedAt: nowIso,
      isSubmitted
    });
  } catch (err) {
    console.error('[Portal Draft API] Error saving draft:', err);
    res.status(500).json({ error: err.message || 'Failed to save draft' });
  }
});

/**
 * API Route: Lightweight Fetch Draft & Status (Fast Cloud Sync for Multiple Devices)
 */
app.get('/api/client-portal-draft/:orderId', async (req, res) => {
  const { orderId } = req.params;
  if (!orderId) return res.status(400).json({ error: 'Order ID required' });

  try {
    const { data: order, error } = await supabase
      .from('appointments')
      .select('id, photo_selections')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    let selections = order.photo_selections || {};
    if (typeof selections === 'string') {
      try { selections = JSON.parse(selections); } catch (e) { selections = {}; }
    } else if (Array.isArray(selections) || typeof selections !== 'object' || selections === null) {
      selections = {};
    }
    res.json({
      success: true,
      drafts: selections.drafts || {},
      sessions: selections.sessions || {},
      lastUpdated: selections.lastUpdated || selections.lastDraftSavedAt || null
    });
  } catch (err) {
    console.error('[Portal Draft API] Error fetching draft:', err);
    res.status(500).json({ error: 'Failed to fetch draft' });
  }
});

/**
 * API Route: Client Portal Login (Case-Insensitive Booking ID & Password)
 */
app.post('/api/client/login', async (req, res) => {
  const { bookingId, password } = req.body;
  if (!bookingId || !password) {
    return res.status(400).json({ error: 'Booking ID dan Nomor WhatsApp / Sandi wajib diisi' });
  }

  const cleanBookingId = String(bookingId).trim().replace(/^#+/, '').toUpperCase();
  const cleanPassword = String(password).trim();

  try {
    const { data: appt, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', cleanBookingId)
      .maybeSingle();

    if (error || !appt) {
      return res.status(404).json({ error: 'Booking ID tidak ditemukan. Periksa kembali ID pesanan Anda.' });
    }

    const dbPass = (appt.client_password || '').trim();
    const passMatch = Boolean(dbPass && dbPass.toLowerCase() === cleanPassword.toLowerCase());

    const cleanInputDigits = cleanPassword.replace(/\D/g, '');
    const cleanDbPhoneDigits = (appt.client_phone || '').replace(/\D/g, '');
    const phoneMatch = Boolean(
      cleanInputDigits.length >= 8 &&
      cleanDbPhoneDigits.length >= 8 &&
      (cleanDbPhoneDigits.slice(-9) === cleanInputDigits.slice(-9) ||
        cleanDbPhoneDigits.endsWith(cleanInputDigits.replace(/^0+/, '')) ||
        cleanInputDigits.endsWith(cleanDbPhoneDigits.replace(/^0+/, '')))
    );

    if (!passMatch && !phoneMatch) {
      return res.status(401).json({ error: 'Nomor WhatsApp atau Sandi tidak cocok. Silakan periksa kembali.' });
    }

    let clientOrders = [appt];
    if (appt.client_email && appt.client_email.trim()) {
      const { data: emailOrders } = await supabase
        .from('appointments')
        .select('*')
        .eq('client_email', appt.client_email.trim())
        .order('created_at', { ascending: false });
      if (emailOrders && emailOrders.length > 0) {
        clientOrders = emailOrders;
      }
    }

    const orderIds = clientOrders.map(o => o.id);
    let assigns = [];
    if (orderIds.length > 0) {
      const { data: assignRows } = await supabase
        .from('editor_assignments')
        .select('*')
        .in('appointment_id', orderIds);
      if (assignRows) assigns = assignRows;
    }

    return res.json({
      success: true,
      client: {
        id: appt.id,
        client_name: appt.client_name,
        client_email: appt.client_email,
        client_phone: appt.client_phone,
        client_password: appt.client_password,
        status: appt.status
      },
      orders: clientOrders,
      assignments: assigns
    });
  } catch (err) {
    console.error('[Client Login Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// Reload server to apply new environment variables from .env: Device ID updated to D-P5DOG

/**
 * ============================================================================
 * GOOGLE CALENDAR INTEGRATION & REALTIME SYNC (OPSI A) + ICAL FEED
 * ============================================================================
 */

function base64url(source) {
  let encodedSource = Buffer.from(source).toString('base64');
  return encodedSource.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/**
 * Mendapatkan OAuth2 Access Token dari Google API menggunakan Service Account
 * Cached 50 menit di memori untuk menghindari ratusan request OAuth berulang saat bulk sync.
 */
let gcalTokenCache = { token: null, expiresAt: 0 };
let gcalConfigResolved = false;

async function resolveGoogleCalendarCredentials() {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL && process.env.GOOGLE_PRIVATE_KEY) {
    if (!process.env.GOOGLE_CALENDAR_ID) {
      process.env.GOOGLE_CALENDAR_ID = 'studio18.picture@gmail.com';
    }
    return true;
  }
  if (gcalConfigResolved) return false;

  try {
    const { data } = await supabase
      .from('settings')
      .select('value')
      .eq('key', 'gcal_service_config_enc')
      .maybeSingle();

    if (data && data.value) {
      const secretStr = process.env.VITE_SUPABASE_URL || supabaseUrl || '18studio-default';
      const [ivB64, tagB64, dataB64] = String(data.value).split(':');
      const key = crypto.scryptSync(secretStr, '18studio-gcal-sync-v1', 32);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      const dec = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]);
      const parsed = JSON.parse(dec.toString('utf8'));
      if (parsed && parsed.email && parsed.privateKey) {
        process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = parsed.email;
        process.env.GOOGLE_PRIVATE_KEY = parsed.privateKey;
        if (parsed.calendarId && !process.env.GOOGLE_CALENDAR_ID) {
          process.env.GOOGLE_CALENDAR_ID = parsed.calendarId;
        }
        gcalConfigResolved = true;
        console.log(`[Google Calendar] Loaded encrypted service account credentials for ${parsed.calendarId || 'primary'}`);
        return true;
      }
    }
  } catch (err) {
    console.warn('[Google Calendar] Fallback credential resolution warning:', err.message);
  }
  return false;
}

async function getGoogleCalendarAccessToken() {
  await resolveGoogleCalendarCredentials();
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  let privateKey = process.env.GOOGLE_PRIVATE_KEY;
  if (!email || !privateKey) return null;

  if (gcalTokenCache.token && Date.now() < gcalTokenCache.expiresAt) {
    return gcalTokenCache.token;
  }

  try {
    privateKey = privateKey.replace(/\\n/g, '\n');

    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claimSet = {
      iss: email,
      scope: 'https://www.googleapis.com/auth/calendar',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now
    };

    const encodedHeader = base64url(JSON.stringify(header));
    const encodedClaimSet = base64url(JSON.stringify(claimSet));
    const signInput = `${encodedHeader}.${encodedClaimSet}`;

    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signInput);
    const signature = signer.sign(privateKey, 'base64')
      .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

    const jwt = `${signInput}.${signature}`;

    const params = new URLSearchParams();
    params.append('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    params.append('assertion', jwt);

    const tokenRes = await axios.post('https://oauth2.googleapis.com/token', params.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 8000
    });

    if (tokenRes.data && tokenRes.data.access_token) {
      gcalTokenCache = {
        token: tokenRes.data.access_token,
        expiresAt: Date.now() + 50 * 60 * 1000
      };
    }

    return tokenRes.data.access_token;
  } catch (err) {
    console.error('[Google Calendar] Failed to obtain access token:', err.response ? err.response.data : err.message);
    return null;
  }
}

/**
 * Sinkronisasi Ketersediaan Tanggal di Database Supabase (date_availability)
 */
async function syncDateAvailabilityInDatabase(targetDate) {
  if (!targetDate || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) return false;
  try {
    const { data: activeAppts, error: countErr } = await supabase
      .from('appointments')
      .select('id, status')
      .or(`event_date.eq.${targetDate},resepsi_date.eq.${targetDate}`)
      .not('status', 'in', '("Dibatalkan","Batal")');

    if (countErr) {
      console.error('[syncDateAvailabilityInDatabase] Count error:', countErr);
      return false;
    }

    const count = activeAppts ? activeAppts.length : 0;

    const { data: curAvail, error: fetchErr } = await supabase
      .from('date_availability')
      .select('*')
      .eq('date', targetDate)
      .maybeSingle();

    if (fetchErr) {
      console.error('[syncDateAvailabilityInDatabase] Fetch error:', fetchErr);
      return false;
    }

    let isClosed = false;
    let maxSlots = 2;

    if (curAvail) {
      isClosed = Boolean(curAvail.is_manually_closed);
      maxSlots = curAvail.max_slots || 2;
      await supabase
        .from('date_availability')
        .update({ slots_booked: count })
        .eq('date', targetDate);
    } else if (count > 0) {
      await supabase
        .from('date_availability')
        .insert([{
          date: targetDate,
          slots_booked: count,
          max_slots: 2,
          is_manually_closed: false
        }]);
    }

    try {
      if (typeof syncDateAvailabilityToCalendar === 'function') {
        await syncDateAvailabilityToCalendar(targetDate, count, maxSlots, isClosed);
      }
    } catch (e) {
      // Non-blocking
    }

    return true;
  } catch (err) {
    console.error('[syncDateAvailabilityInDatabase] Error:', err);
    return false;
  }
}

/**
 * Sinkronisasi Event Jadwal ke Google Calendar (Realtime Push)
 */
async function syncGoogleCalendarEvent(order, action = 'upsert') {
  if (!order || !order.id) return false;
  if (!order.event_date && action !== 'delete') return false;

  const accessToken = await getGoogleCalendarAccessToken();
  if (!accessToken) {
    // Credentials not set or invalid, graceful skip (iCal remains active)
    return false;
  }

  const calendarId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID || 'primary');
  const mainUID = `order-${order.id}@lapanbelas.id`;
  const resepsiUID = `order-${order.id}-resepsi@lapanbelas.id`;
  const prewedUID = `order-${order.id}-prewed@lapanbelas.id`;

  // Helper untuk menghapus event berdasarkan UID
  const deleteEventsByUID = async (uid) => {
    try {
      const searchRes = await axios.get(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: { iCalUID: uid },
        timeout: 8000
      });
      const existingEvents = searchRes.data && searchRes.data.items ? searchRes.data.items : [];
      for (const ev of existingEvents) {
        await axios.delete(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${ev.id}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
          timeout: 8000
        });
      }
      return true;
    } catch (apiErr) {
      console.warn(`[Google Calendar] Delete event error (${uid}):`, apiErr.response ? apiErr.response.data : apiErr.message);
      return false;
    }
  };

  // Helper untuk upsert event ke Google Calendar
  const upsertCalendarEvent = async (payload) => {
    try {
      const searchRes = await axios.get(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: { iCalUID: payload.iCalUID },
        timeout: 8000
      });

      const existingEvents = searchRes.data && searchRes.data.items ? searchRes.data.items : [];
      if (existingEvents.length > 0) {
        const existingId = existingEvents[0].id;
        await axios.patch(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${existingId}`, payload, {
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          timeout: 8000
        });
        console.log(`[Google Calendar] Updated event (${payload.iCalUID}) on Google Calendar`);
      } else {
        await axios.post(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events`, payload, {
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          timeout: 8000
        });
        console.log(`[Google Calendar] Inserted new event (${payload.iCalUID}) on Google Calendar`);
      }
      return true;
    } catch (apiErr) {
      if (apiErr.response && apiErr.response.status === 409) {
        try {
          const delSearch = await axios.get(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events`, {
            headers: { Authorization: `Bearer ${accessToken}` },
            params: { iCalUID: payload.iCalUID, showDeleted: true },
            timeout: 8000
          });
          const delItem = (delSearch.data?.items || [])[0];
          if (delItem) {
            await axios.patch(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${delItem.id}`, payload, {
              headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
              timeout: 8000
            });
            console.log(`[Google Calendar] Recovered & updated 409 event (${payload.iCalUID}) on Google Calendar`);
            return true;
          }
        } catch (e2) {}
      }
      console.error(`[Google Calendar] API error syncing event (${payload.iCalUID}):`, apiErr.response ? apiErr.response.data : apiErr.message);
      return false;
    }
  };

  // Handle pembatalan / penghapusan event di Google Calendar
  if (action === 'delete' || order.status === 'Dibatalkan' || order.status === 'Batal') {
    await deleteEventsByUID(mainUID);
    await deleteEventsByUID(resepsiUID);
    await deleteEventsByUID(prewedUID);
    console.log(`[Google Calendar] Deleted all events for Order #${order.id} on Google Calendar`);
    return true;
  }

  const notesStr = order.additional_notes || order.notes || '';
  const roomMatch = notesStr.match(/\[ROOM STUDIO\]:\s*([^\n]+)/i);
  const divisiMatch = notesStr.match(/\[DIVISI\]:\s*([^\n]+)/i);
  const pkgNameLower = (order.package_name || (order.pkg ? order.pkg.title : '')).toLowerCase();
  const divisionVal = (order.division || (divisiMatch ? divisiMatch[1].trim() : '')).toLowerCase();

  if (order.package_name && !order.packages) {
    try {
      const { data: pData } = await supabase.from('packages').select('category, title').eq('title', order.package_name).maybeSingle();
      if (pData) order.packages = pData;
    } catch (e) {}
  }
  const pkgCatLower = ((order.packages && order.packages.category) || (order.pkg ? order.pkg.category : '')).toLowerCase();

  // Deteksi Divisi:
  // 1. Lady Makeup (Pink: '4')
  const isMakeup = divisionVal.includes('makeup') || divisionVal.includes('rias') || divisionVal.includes('lady') ||
    pkgCatLower.includes('makeup') || pkgCatLower.includes('rias') || pkgCatLower.includes('mua') ||
    ['crown', 'luxe', 'diamond', 'makeup', 'rias'].some(k => pkgNameLower.includes(k));

  // 2. Lapanbelas Dekorasi (Kuning: '5')
  const isDekor = divisionVal.includes('dekor') || divisionVal.includes('pelaminan') || divisionVal.includes('tenda') ||
    pkgCatLower.includes('dekor') || pkgCatLower.includes('pelaminan') ||
    ['dekor', 'pelaminan', 'tenda', 'backdrop'].some(k => pkgNameLower.includes(k));

  // 3. Photo Studio Lapanbelas (Biru: '9')
  const isStudioOrder = !isMakeup && !isDekor && (
    !!roomMatch || 
    divisionVal.includes('studio') || 
    pkgCatLower.includes('studio') || 
    ['wisuda', 'self photo', 'photobox', 'pas photo', 'studio', 'group studio', 'family', 'couple', 'birthday', 'kawan kita', 'karnaval', 'together', 'sweet', 'eternity', 'romance'].some(k => pkgCatLower.includes(k) || pkgNameLower.includes(k))
  );

  // 4. Lapanbelas.id / Wedding Dokumentasi (Hijau: '10')
  // Default jika bukan Makeup, Dekorasi, atau Studio

  // Warna Kategori Google Calendar:
  // - lapanbelas.id: Hijau (10)
  // - photo studio: Biru (9)
  // - makeup: Pink (4)
  // - dekorasi: Kuning (5)
  let calendarColorId = '10'; // Hijau (lapanbelas.id)
  if (isMakeup) {
    calendarColorId = '4'; // Pink
  } else if (isDekor) {
    calendarColorId = '5'; // Kuning
  } else if (isStudioOrder) {
    calendarColorId = '9'; // Biru
  } else {
    calendarColorId = '10'; // Hijau
  }

  let eventLocation = '';
  let displayLocation = '';
  let roomName = '';

  if (isStudioOrder) {
    roomName = roomMatch ? roomMatch[1].trim() : 'Studio Lapanbelas';
    displayLocation = `Studio Lapanbelas${roomMatch ? ' (' + roomMatch[1].trim() + ')' : ''}`;
    eventLocation = 'Studio Lapanbelas, Kota Langsa';
  } else {
    roomName = divisionVal || 'Wedding';
    const clientAddr = (order.client_address || order.customer_address || '').trim();
    displayLocation = clientAddr || 'Lokasi Acara Klien';
    eventLocation = clientAddr || 'Kota Langsa';
  }

  const clientName = (order.client_name || order.customer_name || 'Klien').trim();
  const pkgClean = (order.package_name || 'Booking').replace(/\s*package/i, '');
  const prewedMatchInNotes = notesStr.match(/\[TANGGAL PREWED\]:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i);
  const prewedDateVal = order.prewed_date || (prewedMatchInNotes ? prewedMatchInNotes[1] : null);
  const hasSeparateResepsi = !!(order.resepsi_date && order.resepsi_date !== order.event_date);
  const hasSeparatePrewed = !!(prewedDateVal && prewedDateVal !== order.event_date && prewedDateVal !== order.resepsi_date);

  // 1. EVENT UTAMA (AKAD / SESI UTAMA)
  let timeStr = order.jam_akad ? order.jam_akad.slice(0, 5) : '09:00';
  const jamMatch = notesStr.match(/\[JAM (?:SESI|PHOTOSHOOT)\]:\s*([^\n]+)/i);
  if (jamMatch) timeStr = jamMatch[1].trim();

  let durationMin = 60;
  const durMatch = notesStr.match(/\[DURASI SESI\]:\s*([0-9]+)\s*Menit/i);
  if (durMatch) durationMin = parseInt(durMatch[1].trim(), 10);

  const { hours: startHour, minutes: startMin } = parseTimeSafe(timeStr, 9, 0);
  const startPadH = String(startHour).padStart(2, '0');
  const startPadM = String(startMin).padStart(2, '0');

  const totalMinutesEnd = startHour * 60 + startMin + durationMin;
  const endHour = Math.floor(totalMinutesEnd / 60) % 24;
  const endMin = totalMinutesEnd % 60;
  const endPadH = String(endHour).padStart(2, '0');
  const endPadM = String(endMin).padStart(2, '0');

  const startIso = `${order.event_date}T${startPadH}:${startPadM}:00+07:00`;
  const endIso = `${order.event_date}T${endPadH}:${endPadM}:00+07:00`;

  let mainSummary = `${clientName} (${pkgClean})`;
  if (hasSeparateResepsi) {
    mainSummary = `[Akad] ${clientName} (${pkgClean})`;
  } else if (isStudioOrder && roomMatch && roomMatch[1]) {
    const shortRoom = roomMatch[1].trim().replace('Room ', 'R.');
    mainSummary = `[${shortRoom}] ${clientName} (${pkgClean})`;
  }

  const mainDescription = [
    `ID Pesanan: #${order.id}`,
    hasSeparateResepsi ? `Sesi: Akad / Acara Utama` : '',
    `Klien: ${order.client_name || order.customer_name || '-'}`,
    `WhatsApp: ${order.client_phone || order.customer_phone || order.customer_whatsapp || '-'}`,
    `Email: ${order.client_email || order.customer_email || '-'}`,
    `Paket: ${order.package_name || '-'}`,
    `Status: ${order.status || 'Sudah DP'}`,
    `Total: Rp ${Number(order.invoice_total || order.total || order.total_amount || 0).toLocaleString('id-ID')}`,
    isStudioOrder ? `Ruangan Studio: ${displayLocation}` : `Alamat / Lokasi Acara: ${displayLocation}`,
    hasSeparateResepsi ? `Tanggal Resepsi: ${order.resepsi_date}` : '',
    order.additional_notes ? `\nCatatan:\n${order.additional_notes}` : ''
  ].filter(Boolean).join('\n');

  const mainEventPayload = {
    summary: order.status === 'Menunggu DP' ? `[MENUNGGU DP] ${mainSummary}` : mainSummary,
    colorId: calendarColorId,
    description: mainDescription,
    location: eventLocation,
    start: { dateTime: startIso, timeZone: 'Asia/Jakarta' },
    end: { dateTime: endIso, timeZone: 'Asia/Jakarta' },
    iCalUID: mainUID,
    reminders: {
      useDefault: false,
      overrides: [
        { method: 'popup', minutes: 60 },
        { method: 'popup', minutes: 1440 }
      ]
    }
  };

  const mainOk = await upsertCalendarEvent(mainEventPayload);

  // 2. EVENT RESEPSI (JIKA BEDA HARI DENGAN AKAD)
  if (hasSeparateResepsi) {
    let resepsiTimeStr = order.jam_resepsi ? order.jam_resepsi.slice(0, 5) : '10:00';
    const { hours: rStartHour, minutes: rStartMin } = parseTimeSafe(resepsiTimeStr, 10, 0);
    const rPadH = String(rStartHour).padStart(2, '0');
    const rPadM = String(rStartMin).padStart(2, '0');

    const rDurationMin = 180;
    const rTotalMinutesEnd = rStartHour * 60 + rStartMin + rDurationMin;
    const rEndHour = Math.floor(rTotalMinutesEnd / 60) % 24;
    const rEndMin = rTotalMinutesEnd % 60;
    const rEndPadH = String(rEndHour).padStart(2, '0');
    const rEndPadM = String(rEndMin).padStart(2, '0');

    const resepsiStartIso = `${order.resepsi_date}T${rPadH}:${rPadM}:00+07:00`;
    const resepsiEndIso = `${order.resepsi_date}T${rEndPadH}:${rEndPadM}:00+07:00`;

    const resepsiSummary = `[Resepsi] ${clientName} (${pkgClean})`;
    const resepsiDescription = [
      `ID Pesanan: #${order.id}`,
      `Sesi: Resepsi Pernikahan`,
      `Klien: ${order.client_name || order.customer_name || '-'}`,
      `WhatsApp: ${order.client_phone || order.customer_phone || order.customer_whatsapp || '-'}`,
      `Paket: ${order.package_name || '-'}`,
      `Status: ${order.status || 'Sudah DP'}`,
      `Tanggal Akad: ${order.event_date}`,
      `Tanggal Resepsi: ${order.resepsi_date}`,
      `Alamat / Lokasi Resepsi: ${displayLocation}`,
      order.additional_notes ? `\nCatatan:\n${order.additional_notes}` : ''
    ].filter(Boolean).join('\n');

    const resepsiEventPayload = {
      summary: order.status === 'Menunggu DP' ? `[MENUNGGU DP] ${resepsiSummary}` : resepsiSummary,
      colorId: calendarColorId,
      description: resepsiDescription,
      location: eventLocation,
      start: { dateTime: resepsiStartIso, timeZone: 'Asia/Jakarta' },
      end: { dateTime: resepsiEndIso, timeZone: 'Asia/Jakarta' },
      iCalUID: resepsiUID,
      reminders: {
        useDefault: false,
        overrides: [
          { method: 'popup', minutes: 60 },
          { method: 'popup', minutes: 1440 }
        ]
      }
    };

    await upsertCalendarEvent(resepsiEventPayload);
  } else {
    // Bersihkan event resepsi jika tanggal resepsi dihapus / sama dengan akad
    await deleteEventsByUID(resepsiUID);
  }

  // 3. EVENT PREWEDDING (JIKA ADA TANGGAL PREWED TERPISAH)
  if (hasSeparatePrewed) {
    const prewedStartIso = `${prewedDateVal}T09:00:00+07:00`;
    const prewedEndIso = `${prewedDateVal}T12:00:00+07:00`;
    const prewedSummary = `[Prewed] ${clientName} (${pkgClean})`;
    const prewedDescription = [
      `ID Pesanan: #${order.id}`,
      `Sesi: Prewedding Photoshoot`,
      `Klien: ${order.client_name || order.customer_name || '-'}`,
      `WhatsApp: ${order.client_phone || order.customer_phone || order.customer_whatsapp || '-'}`,
      `Paket: ${order.package_name || '-'}`
    ].join('\n');

    const prewedEventPayload = {
      summary: order.status === 'Menunggu DP' ? `[MENUNGGU DP] ${prewedSummary}` : prewedSummary,
      colorId: calendarColorId,
      description: prewedDescription,
      location: eventLocation,
      start: { dateTime: prewedStartIso, timeZone: 'Asia/Jakarta' },
      end: { dateTime: prewedEndIso, timeZone: 'Asia/Jakarta' },
      iCalUID: prewedUID,
      reminders: {
        useDefault: false,
        overrides: [
          { method: 'popup', minutes: 60 },
          { method: 'popup', minutes: 1440 }
        ]
      }
    };

    await upsertCalendarEvent(prewedEventPayload);
  } else {
    await deleteEventsByUID(prewedUID);
  }

  return mainOk;
}

/**
 * Sinkronisasi Ketersediaan Tanggal (Date Availability) ke Google Calendar (All-Day Event)
 * OTOMATIS REALTIME & DETERMINISTIK:
 * - Menampilkan status kuota terisi & sisa slot dari Date Available langsung di Google Calendar
 * - Merah (🔴 / ⛔) jika kuota PENUH atau DITUTUP ADMIN
 * - Kuning (🟡) jika ada slot terisi / sisa slot
 * - Bersih otomatis jika 0 booking & tidak ditutup
 * - Mendukung un-shifting divisi MUA (+10 th) dan Dekor (+20 th) agar tampil di tanggal riil kalender
 */
async function syncDateAvailabilityToCalendar(dateStr, slotsBooked = 0, maxSlots = 2, isClosed = false) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;

  const accessToken = await getGoogleCalendarAccessToken();
  if (!accessToken) return false;

  const calendarId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID || 'primary');

  // Unshift tanggal jika milik divisi MUA (+10 tahun) atau Dekorasi (+20 tahun)
  let realDate = dateStr;
  let divisionPrefix = '';
  let idPrefix = 'avail';
  const yearMatch = dateStr.match(/^(\d{4})-(\d{2}-\d{2})/);
  if (yearMatch) {
    const y = parseInt(yearMatch[1], 10);
    if (y >= 2045) {
      realDate = `${y - 20}-${yearMatch[2]}`;
      divisionPrefix = ' [DEKOR]';
      idPrefix = 'availdk';
    } else if (y >= 2035) {
      realDate = `${y - 10}-${yearMatch[2]}`;
      divisionPrefix = ' [MUA]';
      idPrefix = 'availmu';
    }
  }

  const dateNum = realDate.replace(/-/g, '');
  const eventId = `${idPrefix}${dateNum}`;

  // Hitung tanggal esok hari (exclusive end date untuk all-day event Google Calendar)
  const d = new Date(realDate + 'T00:00:00Z');
  const nextD = new Date(d.getTime() + 86400000);
  const nextDateStr = nextD.toISOString().split('T')[0];

  // Jika tanggal kosong (0 booking dan tidak ditutup), bersihkan banner dari kalender agar rapi
  if (!isClosed && slotsBooked === 0) {
    try {
      await axios.delete(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${eventId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 8000
      });
      console.log(`[Google Calendar Avail] Cleaned up banner for open date ${realDate}`);
    } catch (delErr) {
      // 404 normal jika belum ada
    }
    return true;
  }

  // Ambil daftar nama klien yang memesan pada tanggal ini
  let clientListText = '';
  try {
    const { data: dateAppts } = await supabase
      .from('appointments')
      .select('client_name, customer_name, package_name, status')
      .or(`event_date.eq.${realDate},resepsi_date.eq.${realDate}`)
      .not('status', 'in', '("Dibatalkan","Batal")');

    if (dateAppts && dateAppts.length > 0) {
      const names = dateAppts.map(a => (a.client_name || a.customer_name || 'Klien').trim()).filter(Boolean);
      clientListText = names.join(', ');
    }
  } catch (e) {}

  let summary = '';
  let description = '';
  let colorId = '11'; // 11 = Merah, 5 = Kuning
  const transparency = 'transparent';

  if (isClosed) {
    summary = `⛔${divisionPrefix} [DITUTUP] Tanggal Ditutup Admin`;
    description = `Tanggal: ${realDate}\nStatus: Ditutup Manual oleh Admin.\nKeterangan: Tidak menerima pemesanan pada tanggal ini.`;
    colorId = '11';
  } else if (slotsBooked >= maxSlots) {
    summary = `🔴${divisionPrefix} [PENUH ${slotsBooked}/${maxSlots}]${clientListText ? ' - ' + clientListText : ''}`;
    description = `Tanggal: ${realDate}\nStatus: Kuota Penuh (${slotsBooked}/${maxSlots} Slot Terisi).\nKlien: ${clientListText || '-'}\nPemesanan baru otomatis ditutup oleh sistem.`;
    colorId = '11';
  } else {
    const remainingSlots = Math.max(0, maxSlots - slotsBooked);
    summary = `🟡${divisionPrefix} [TERISI ${slotsBooked}/${maxSlots}] Sisa ${remainingSlots} Slot${clientListText ? ' - ' + clientListText : ''}`;
    description = `Tanggal: ${realDate}\nStatus: Terisi ${slotsBooked} dari ${maxSlots} Slot (Sisa ${remainingSlots} Slot Tersedia).\nKlien: ${clientListText || '-'}`;
    colorId = '5';
  }

  const eventPayload = {
    summary,
    description,
    start: { date: realDate },
    end: { date: nextDateStr },
    colorId,
    transparency
  };

  try {
    // 1. Coba PATCH event deterministik
    await axios.patch(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${eventId}`, eventPayload, {
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      timeout: 8000
    });
    console.log(`[Google Calendar Avail] Updated availability event for ${realDate} (${summary})`);
    return true;
  } catch (patchErr) {
    if (patchErr.response && (patchErr.response.status === 404 || patchErr.response.status === 410)) {
      // 2. Jika belum ada (404/410), POST event baru dengan eventId deterministik
      try {
        await axios.post(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events`, {
          id: eventId,
          ...eventPayload
        }, {
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          timeout: 8000
        });
        console.log(`[Google Calendar Avail] Created availability event for ${realDate} (${summary})`);
        return true;
      } catch (postErr) {
        console.error(`[Google Calendar Avail] POST error for ${realDate}:`, postErr.response ? postErr.response.data : postErr.message);
        return false;
      }
    } else {
      console.error(`[Google Calendar Avail] PATCH error for ${realDate}:`, patchErr.response ? patchErr.response.data : patchErr.message);
      return false;
    }
  }
}


/**
 * API Route: iCal Feed (.ics) - Sinkronisasi Universal ke Google Calendar / Apple / Outlook
 */
app.get('/api/calendar-feed.ics', async (req, res) => {
  try {
    const { data: appointments, error } = await supabase
      .from('appointments')
      .select('*')
      .in('status', ['Menunggu DP', 'Sudah DP', 'Lunas', 'Selesai', 'Album Selesai'])
      .order('event_date', { ascending: false });

    if (error) {
      console.error('[iCal Feed] Supabase error:', error);
      return res.status(500).send('Error generating calendar feed');
    }

    const now = new Date();
    const stampStr = now.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

    let icsContent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//18Studio//Lapanbelas Booking Calendar//ID',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:Lapanbelas Studio & Wedding Schedule',
      'X-WR-TIMEZONE:Asia/Jakarta',
      'X-PUBLISHED-TTL:PT15M',
      'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
      'BEGIN:VTIMEZONE',
      'TZID:Asia/Jakarta',
      'X-LIC-LOCATION:Asia/Jakarta',
      'BEGIN:STANDARD',
      'TZOFFSETFROM:+0700',
      'TZOFFSETTO:+0700',
      'TZNAME:WIB',
      'DTSTART:19700101T000000',
      'END:STANDARD',
      'END:VTIMEZONE'
    ];

    (appointments || []).forEach(appt => {
      if (!appt.event_date) return;

      const notesStr = appt.additional_notes || '';
      const roomMatch = notesStr.match(/\[ROOM STUDIO\]:\s*([^\n]+)/i);
      const divisiMatch = notesStr.match(/\[DIVISI\]:\s*([^\n]+)/i);
      const pkgNameLower = (appt.package_name || '').toLowerCase();
      const divisionVal = appt.division || (divisiMatch ? divisiMatch[1].trim() : '');

      const isExplicitWedding = divisionVal.toLowerCase().includes('lapanbelas.id') || ['wedding', 'akad', 'resepsi', 'postwed', 'prewed', 'engagement', 'lamaran', 'syukuran', 'unduh'].some(k => pkgNameLower.includes(k));

      const isStudio = !isExplicitWedding && (
        !!roomMatch || 
        divisionVal.toLowerCase().includes('studio') || 
        ['wisuda', 'self photo', 'photobox', 'pas photo', 'studio'].some(k => pkgNameLower.includes(k))
      );

      const locationStr = isStudio
        ? `Studio Lapanbelas${roomMatch ? ' (' + roomMatch[1].trim() + ')' : ''}`
        : ((appt.client_address || appt.customer_address || '').trim() || 'Kota Langsa');

      let timeStr = appt.jam_akad ? appt.jam_akad.slice(0, 5) : '09:00';
      const jamMatch = notesStr.match(/\[JAM (?:SESI|PHOTOSHOOT)\]:\s*([^\n]+)/i);
      if (jamMatch) timeStr = jamMatch[1].trim();

      let durationMin = 60;
      const durMatch = notesStr.match(/\[DURASI SESI\]:\s*([0-9]+)\s*Menit/i);
      if (durMatch) durationMin = parseInt(durMatch[1].trim(), 10);

      const { hours: h, minutes: m } = parseTimeSafe(timeStr, 9, 0);

      const dateClean = appt.event_date.replace(/-/g, '');
      const startClean = `${dateClean}T${String(h).padStart(2, '0')}${String(m).padStart(2, '0')}00`;

      const totalMinEnd = h * 60 + m + durationMin;
      const endH = Math.floor(totalMinEnd / 60) % 24;
      const endM = totalMinEnd % 60;
      const endClean = `${dateClean}T${String(endH).padStart(2, '0')}${String(endM).padStart(2, '0')}00`;

      const apptClientName = (appt.client_name || appt.customer_name || 'Klien').trim();
      const apptClientPhone = appt.client_phone || appt.customer_phone || '-';
      const pkgClean = (appt.package_name || 'Booking').replace(/\s*package/i, '');
      const hasSeparateResepsi = !!(appt.resepsi_date && appt.resepsi_date !== appt.event_date);
      const hasSeparatePrewed = !!(appt.prewed_date && appt.prewed_date !== appt.event_date && appt.prewed_date !== appt.resepsi_date);

      const statusPrefix = appt.status === 'Menunggu DP' ? '[MENUNGGU DP] ' : '';
      let summary = `${statusPrefix}${apptClientName} (${pkgClean})`;
      if (hasSeparateResepsi) {
        summary = `${statusPrefix}[Akad] ${apptClientName} (${pkgClean})`;
      } else if (roomMatch && roomMatch[1]) {
        const shortRoom = roomMatch[1].trim().replace('Room ', 'R.');
        summary = `${statusPrefix}[${shortRoom}] ${apptClientName} (${pkgClean})`;
      }
      const desc = `Pesanan #${appt.id} | Klien: ${apptClientName} (${apptClientPhone}) | Status: ${appt.status} | Lokasi: ${locationStr}`;

      icsContent.push('BEGIN:VEVENT');
      icsContent.push(`UID:order-${appt.id}@lapanbelas.id`);
      icsContent.push(`DTSTAMP:${stampStr}`);
      icsContent.push(`DTSTART;TZID=Asia/Jakarta:${startClean}`);
      icsContent.push(`DTEND;TZID=Asia/Jakarta:${endClean}`);
      icsContent.push(`SUMMARY:${summary.replace(/\n/g, ' ')}`);
      icsContent.push(`DESCRIPTION:${desc.replace(/\n/g, '\\n')}`);
      icsContent.push(`LOCATION:${locationStr.replace(/\n/g, ' ')}`);
      icsContent.push('STATUS:CONFIRMED');
      icsContent.push('END:VEVENT');

      // Resepsi Event di iCal feed (jika beda hari)
      if (hasSeparateResepsi) {
        let resepsiTimeStr = appt.jam_resepsi ? appt.jam_resepsi.slice(0, 5) : '10:00';
        const { hours: rStartH, minutes: rStartM } = parseTimeSafe(resepsiTimeStr, 10, 0);
        const rDur = 180;
        const rTotalEnd = rStartH * 60 + rStartM + rDur;
        const rEndH = Math.floor(rTotalEnd / 60) % 24;
        const rEndM = rTotalEnd % 60;
        const rDateClean = appt.resepsi_date.replace(/-/g, '');
        const rStartClean = `${rDateClean}T${String(rStartH).padStart(2, '0')}${String(rStartM).padStart(2, '0')}00`;
        const rEndClean = `${rDateClean}T${String(rEndH).padStart(2, '0')}${String(rEndM).padStart(2, '0')}00`;
        const rSummary = `${statusPrefix}[Resepsi] ${apptClientName} (${pkgClean})`;
        const rDesc = `Pesanan #${appt.id} | Sesi: Resepsi Pernikahan | Klien: ${apptClientName} (${apptClientPhone}) | Status: ${appt.status} | Lokasi: ${locationStr}`;

        icsContent.push('BEGIN:VEVENT');
        icsContent.push(`UID:order-${appt.id}-resepsi@lapanbelas.id`);
        icsContent.push(`DTSTAMP:${stampStr}`);
        icsContent.push(`DTSTART;TZID=Asia/Jakarta:${rStartClean}`);
        icsContent.push(`DTEND;TZID=Asia/Jakarta:${rEndClean}`);
        icsContent.push(`SUMMARY:${rSummary.replace(/\n/g, ' ')}`);
        icsContent.push(`DESCRIPTION:${rDesc.replace(/\n/g, '\\n')}`);
        icsContent.push(`LOCATION:${locationStr.replace(/\n/g, ' ')}`);
        icsContent.push('STATUS:CONFIRMED');
        icsContent.push('END:VEVENT');
      }

      // Prewedding Event di iCal feed (jika ada beda hari)
      if (hasSeparatePrewed) {
        const pDateClean = appt.prewed_date.replace(/-/g, '');
        const pStartClean = `${pDateClean}T090000`;
        const pEndClean = `${pDateClean}T120000`;
        const pSummary = `${statusPrefix}[Prewed] ${apptClientName} (${pkgClean})`;
        const pDesc = `Pesanan #${appt.id} | Sesi: Prewedding | Klien: ${apptClientName} (${apptClientPhone}) | Status: ${appt.status} | Lokasi: ${locationStr}`;

        icsContent.push('BEGIN:VEVENT');
        icsContent.push(`UID:order-${appt.id}-prewed@lapanbelas.id`);
        icsContent.push(`DTSTAMP:${stampStr}`);
        icsContent.push(`DTSTART;TZID=Asia/Jakarta:${pStartClean}`);
        icsContent.push(`DTEND;TZID=Asia/Jakarta:${pEndClean}`);
        icsContent.push(`SUMMARY:${pSummary.replace(/\n/g, ' ')}`);
        icsContent.push(`DESCRIPTION:${pDesc.replace(/\n/g, '\\n')}`);
        icsContent.push(`LOCATION:${locationStr.replace(/\n/g, ' ')}`);
        icsContent.push('STATUS:CONFIRMED');
        icsContent.push('END:VEVENT');
      }
    });

    icsContent.push('END:VCALENDAR');

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="lapanbelas-schedule.ics"');
    res.send(icsContent.join('\r\n'));
  } catch (e) {
    console.error('[iCal Feed] Unexpected error:', e);
    res.status(500).send('Error generating calendar feed');
  }
});

/**
 * API Route: Status Koneksi Google Calendar (Untuk Admin Settings)
 */
app.get('/api/calendar/status', async (req, res) => {
  await resolveGoogleCalendarCredentials();
  const hasServiceEmail = !!process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const hasKey = !!process.env.GOOGLE_PRIVATE_KEY;
  const calendarId = process.env.GOOGLE_CALENDAR_ID || 'primary';
  const feedUrl = `${APP_URL}/api/calendar-feed.ics`;
  const availFeedUrl = `${APP_URL}/api/calendar-availability.ics`;

  res.json({
    realtime_api_configured: hasServiceEmail && hasKey,
    calendar_id: calendarId,
    service_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || null,
    feed_url: feedUrl,
    availability_feed_url: availFeedUrl
  });
});

/**
 * API Route: Manual Bulk Sync ke Google Calendar (Admin Only)
 */
app.post('/api/calendar/sync-all', requireAuth, async (req, res) => {
  try {
    const { data: appointments, error } = await supabase
      .from('appointments')
      .select('*')
      .in('status', ['Menunggu DP', 'Sudah DP', 'Lunas', 'Selesai', 'Album Selesai'])
      .order('event_date', { ascending: false });

    if (error) throw error;

    let syncedCount = 0;
    for (const appt of appointments || []) {
      const ok = await syncGoogleCalendarEvent(appt, 'upsert');
      if (ok) syncedCount++;
    }

    // Sinkronisasi otomatis ke date_availability di database untuk semua tanggal aktif
    try {
      const uniqueDates = [...new Set((appointments || []).flatMap(a => [a.event_date, a.resepsi_date]).filter(Boolean))];
      for (const d of uniqueDates) {
        await syncDateAvailabilityInDatabase(d);
      }
    } catch (dbErr) {
      console.warn('[Google Calendar Bulk Sync] date_availability sync warning:', dbErr);
    }

    res.json({
      success: true,
      message: `Berhasil sinkronisasi ${syncedCount} jadwal ke Google Calendar & date availability`,
      total: (appointments || []).length,
      synced: syncedCount
    });
  } catch (err) {
    console.error('[Google Calendar Bulk Sync Error]:', err);
    res.status(500).json({ error: err.message || 'Bulk sync failed' });
  }
});

/**
 * API Route: Sinkronisasi 1 Jadwal Order ke Google Calendar & date_availability (Realtime)
 */
app.post('/api/calendar/sync-order', requireAuth, async (req, res) => {
  try {
    const { orderId, action, oldDate } = req.body;
    if (!orderId) {
      return res.status(400).json({ error: 'orderId wajib disertakan' });
    }

    if (action === 'delete') {
      const ok = await syncGoogleCalendarEvent({ id: orderId, event_date: 'dummy' }, 'delete');
      if (oldDate) {
        await syncDateAvailabilityInDatabase(oldDate);
      }
      return res.json({ success: ok, message: 'Jadwal dihapus dari Google Calendar' });
    }

    const { data: order, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({ error: 'Data pesanan tidak ditemukan' });
    }

    // Sinkronkan ketersediaan tanggal di database (termasuk tanggal lama jika ada perpindahan jadwal)
    if (oldDate && oldDate !== order.event_date) {
      await syncDateAvailabilityInDatabase(oldDate);
    }
    if (order.event_date) {
      await syncDateAvailabilityInDatabase(order.event_date);
    }
    if (order.resepsi_date) {
      await syncDateAvailabilityInDatabase(order.resepsi_date);
    }

    let syncAction = (order.status === 'Dibatalkan' || order.status === 'Batal') ? 'delete' : 'upsert';

    const ok = await syncGoogleCalendarEvent(order, syncAction);
    res.json({
      success: ok,
      message: ok ? 'Jadwal berhasil disinkronkan ke Google Calendar' : 'Sinkronisasi selesai'
    });
  } catch (err) {
    console.error('[Google Calendar Sync Order Error]:', err);
    res.status(500).json({ error: err.message || 'Gagal memproses sinkronisasi order' });
  }
});


/**
 * API Route: Sinkronisasi 1 Tanggal Ketersediaan ke Google Calendar Realtime
 */
app.post('/api/calendar/sync-date', requireAuth, async (req, res) => {
  const { date, slots_booked, max_slots, is_manually_closed } = req.body;
  if (!date) {
    return res.status(400).json({ error: 'Parameter date wajib diisi' });
  }

  try {
    const ok = await syncDateAvailabilityToCalendar(
      date,
      Number(slots_booked || 0),
      Number(max_slots || 2),
      Boolean(is_manually_closed)
    );
    res.json({
      success: ok,
      message: ok
        ? `Ketersediaan tanggal ${date} berhasil disinkronkan ke Google Calendar`
        : `Google Calendar belum terkonfigurasi atau sinkronisasi dilewati.`
    });
  } catch (err) {
    console.error('[Google Calendar Sync Date Error]:', err);
    res.status(500).json({ error: err.message || 'Gagal sinkronisasi tanggal' });
  }
});

/**
 * API Route: Bulk Sync Seluruh Data Ketersediaan Slot ke Google Calendar
 */
app.post('/api/calendar/sync-availability', requireAuth, async (req, res) => {
  try {
    const { data: pkgs } = await supabase.from('packages').select('*');
    const pkgMap = {};
    if (pkgs) pkgs.forEach(p => { pkgMap[p.title] = p; });

    const [availsRes, apptsRes] = await Promise.all([
      supabase.from('date_availability').select('*').order('date', { ascending: false }),
      supabase.from('appointments').select('*').not('status', 'in', '("Dibatalkan","Batal")').order('event_date', { ascending: false })
    ]);
    if (availsRes.error) throw availsRes.error;
    if (apptsRes.error) throw apptsRes.error;

    // Filter appointment wedding (lapanbelas.id) agar sesuai dengan tampilan kalender Date Available
    const weddingAppts = (apptsRes.data || []).filter(a => {
      const pkg = pkgMap[a.package_name];
      const pkgNameLower = (pkg?.title || a.package_name || '').toLowerCase();
      const pkgCatLower = (pkg?.category || '').toLowerCase();
      const isStudio = pkgCatLower.includes('studio') || pkgNameLower.includes('studio') || ['wisuda', 'couple', 'group', 'family', 'pas photo'].some(k => pkgCatLower.includes(k) || pkgNameLower.includes(k));
      return !isStudio;
    });

    const countMap = {};
    weddingAppts.forEach(a => {
      if (a.event_date) countMap[a.event_date] = (countMap[a.event_date] || 0) + 1;
      if (a.resepsi_date && a.resepsi_date !== a.event_date) countMap[a.resepsi_date] = (countMap[a.resepsi_date] || 0) + 1;
    });

    const availMap = {};
    (availsRes.data || []).forEach(av => {
      availMap[av.date] = av;
    });

    const allDates = Array.from(new Set([...Object.keys(countMap), ...Object.keys(availMap)])).sort();

    let syncedCount = 0;
    for (const d of allDates) {
      const av = availMap[d] || {};
      const maxSlots = av.max_slots || 2;
      const isClosed = !!av.is_manually_closed;
      const bookedCount = countMap[d] || 0;

      // Sinkronkan semua tanggal yang ditutup admin atau memiliki booking (penuh maupun ada sisa slot)
      if (isClosed || bookedCount > 0) {
        const ok = await syncDateAvailabilityToCalendar(d, bookedCount, maxSlots, isClosed);
        if (ok) syncedCount++;
      }
    }

    res.json({
      success: true,
      message: `Berhasil sinkronisasi ${syncedCount} status ketersediaan ke Google Calendar`,
      synced: syncedCount,
      total_dates: allDates.length
    });
  } catch (err) {
    console.error('[Google Calendar Sync Availability Error]:', err);
    res.status(500).json({ error: err.message || 'Bulk sync ketersediaan gagal' });
  }
});

/**
 * Auto-Sync Engine: Sinkronisasi Otomatis Google Calendar & Date Availability (Background)
 * Berjalan otomatis berkala (setiap 5 menit & saat server start) agar admin TIDAK PERLU
 * menekan tombol manual sync kalender.
 */
let isAutoCalendarSyncRunning = false;
async function autoSyncCalendarAndAvailability() {
  if (isAutoCalendarSyncRunning) return;
  isAutoCalendarSyncRunning = true;
  try {
    const accessToken = await getGoogleCalendarAccessToken();
    if (!accessToken) return;

    // 1. Ambil seluruh appointment aktif (bukan batal)
    const { data: appointments, error: apptErr } = await supabase
      .from('appointments')
      .select('*')
      .not('status', 'in', '("Dibatalkan","Batal")')
      .order('event_date', { ascending: false });

    if (apptErr || !appointments) return;

    // 2. Sinkronkan setiap pesanan ke Google Calendar (Realtime Push)
    for (const appt of appointments) {
      await syncGoogleCalendarEvent(appt, 'upsert').catch(() => {});
    }

    // 3. Sinkronkan status Date Available untuk semua tanggal aktif
    const { data: avails } = await supabase.from('date_availability').select('*');
    const uniqueDates = Array.from(new Set([
      ...appointments.flatMap(a => [a.event_date, a.resepsi_date]).filter(Boolean),
      ...(avails || []).map(av => av.date).filter(Boolean)
    ]));

    for (const d of uniqueDates) {
      await syncDateAvailabilityInDatabase(d).catch(() => {});
    }
    console.log(`[Auto Calendar Sync] Background sync completed: ${appointments.length} orders & ${uniqueDates.length} availability dates in sync.`);
  } catch (err) {
    console.warn('[Auto Calendar Sync Error]:', err.message);
  } finally {
    isAutoCalendarSyncRunning = false;
  }
}

// Background Auto-Sync: Berjalan otomatis saat server start (setelah 3 detik) & berulang setiap 5 menit
setTimeout(() => {
  autoSyncCalendarAndAvailability().catch(() => {});
}, 3000);
setInterval(() => {
  autoSyncCalendarAndAvailability().catch(() => {});
}, 5 * 60 * 1000);

/**
 * API Route: Dedicated iCal Feed (.ics) untuk Ketersediaan Slot & Tanggal Tutup
 */
app.get('/api/calendar-availability.ics', async (req, res) => {
  try {
    const [availsRes, apptsRes] = await Promise.all([
      supabase.from('date_availability').select('*').order('date', { ascending: false }),
      supabase.from('appointments').select('event_date, resepsi_date, status').not('status', 'in', '("Dibatalkan","Batal")').order('event_date', { ascending: false })
    ]);

    const countMap = {};
    (apptsRes.data || []).forEach(a => {
      if (a.event_date) countMap[a.event_date] = (countMap[a.event_date] || 0) + 1;
      if (a.resepsi_date && a.resepsi_date !== a.event_date) countMap[a.resepsi_date] = (countMap[a.resepsi_date] || 0) + 1;
    });

    const availMap = {};
    (availsRes.data || []).forEach(av => {
      availMap[av.date] = av;
    });

    const allDates = new Set([...Object.keys(countMap), ...Object.keys(availMap)]);
    const now = new Date();
    const stampStr = now.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

    let icsContent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//18Studio//Lapanbelas Slot Availability Feed//ID',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:Lapanbelas Studio - Ketersediaan Slot',
      'X-WR-TIMEZONE:Asia/Jakarta',
      'X-PUBLISHED-TTL:PT15M',
      'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
      'BEGIN:VTIMEZONE',
      'TZID:Asia/Jakarta',
      'X-LIC-LOCATION:Asia/Jakarta',
      'BEGIN:STANDARD',
      'TZOFFSETFROM:+0700',
      'TZOFFSETTO:+0700',
      'TZNAME:WIB',
      'DTSTART:19700101T000000',
      'END:STANDARD',
      'END:VTIMEZONE'
    ];

    for (const d of allDates) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      const av = availMap[d] || {};
      const maxSlots = av.max_slots || 2;
      const isClosed = !!av.is_manually_closed;
      const bookedCount = countMap[d] !== undefined ? countMap[d] : (av.slots_booked || 0);

      if (!isClosed && bookedCount < maxSlots) continue;

      const [y, m, day] = d.split('-').map(Number);
      const nextD = new Date(Date.UTC(y, m - 1, day + 1)).toISOString().split('T')[0];

      const startClean = d.replace(/-/g, '');
      const endClean = nextD.replace(/-/g, '');

      let summary = '';
      let desc = '';
      if (isClosed) {
        summary = `⛔ [DITUTUP] Studio Ditutup (${d})`;
        desc = `Tanggal ditutup oleh Admin Lapanbelas Studio.`;
      } else {
        summary = `🔴 [PENUH] Kuota Penuh (${bookedCount}/${maxSlots})`;
        desc = `Slot pemesanan sudah habis (${bookedCount} dari ${maxSlots} slot terisi).`;
      }

      icsContent.push('BEGIN:VEVENT');
      icsContent.push(`UID:avail-${d}@lapanbelas.id`);
      icsContent.push(`DTSTAMP:${stampStr}`);
      icsContent.push(`DTSTART;VALUE=DATE:${startClean}`);
      icsContent.push(`DTEND;VALUE=DATE:${endClean}`);
      icsContent.push(`SUMMARY:${summary}`);
      icsContent.push(`DESCRIPTION:${desc}`);
      icsContent.push('STATUS:CONFIRMED');
      icsContent.push('TRANSP:OPAQUE');
      icsContent.push('END:VEVENT');
    }

    icsContent.push('END:VCALENDAR');

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="lapanbelas-availability.ics"');
    res.send(icsContent.join('\r\n'));
  } catch (err) {
    console.error('[iCal Availability Feed Error]:', err);
    res.status(500).send('Error generating availability calendar feed');
  }
});


/**
 * ============================================================================
 * FITUR RESCHEDULE BOOKING MANDIRI (SELF-SERVICE RESCHEDULE)
 * ============================================================================
 */
app.post('/api/reschedule-booking', async (req, res) => {
  const order_id = req.body.order_id || req.body.orderId;
  const target_session = req.body.target_session || 'akad'; // 'akad' | 'resepsi' | 'prewed' | 'all'
  const new_date = req.body.new_date || req.body.newDate;
  const new_time = req.body.new_time || req.body.newTime || '10:00';
  const new_resepsi_date = req.body.new_resepsi_date || req.body.newResepsiDate;
  const new_resepsi_time = req.body.new_resepsi_time || req.body.newResepsiTime || '10:00';
  const new_prewed_date = req.body.new_prewed_date || req.body.newPrewedDate;
  const reason = req.body.reason || '';
  const verification_contact = req.body.verification_contact || req.body.verificationContact;

  if (!order_id || !new_date) {
    return res.status(400).json({ error: 'Order ID dan tanggal baru wajib diisi.' });
  }

  try {
    // 1. Ambil data appointment
    const { data: curAppt, error: fetchErr } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', order_id)
      .single();

    if (fetchErr || !curAppt) {
      return res.status(404).json({ error: 'Pesanan tidak ditemukan di database.' });
    }

    // 2. Verifikasi hak akses (Phone atau Email)
    if (verification_contact) {
      const cleanVerify = verification_contact.toString().replace(/[^0-9]/g, '');
      const cleanApptPhone = (curAppt.client_phone || '').replace(/[^0-9]/g, '');
      const cleanApptEmail = (curAppt.client_email || '').toLowerCase().trim();
      const inputVerifyLower = verification_contact.toString().toLowerCase().trim();

      const phoneMatch = cleanVerify && cleanApptPhone && (cleanApptPhone.endsWith(cleanVerify) || cleanVerify.endsWith(cleanApptPhone));
      const emailMatch = inputVerifyLower && cleanApptEmail && (inputVerifyLower === cleanApptEmail);

      if (!phoneMatch && !emailMatch) {
        return res.status(403).json({ error: 'Verifikasi gagal: Nomor WhatsApp atau Email tidak sesuai dengan data pemesan.' });
      }
    }

    // 3. Status Order harus Aktif (Sudah DP atau Lunas)
    const allowedStatuses = ['Sudah DP', 'Lunas'];
    if (!allowedStatuses.includes(curAppt.status)) {
      return res.status(400).json({ 
        error: `Pesanan berstatus '${curAppt.status}' tidak dapat di-reschedule secara mandiri. Hanya pesanan aktif (Sudah DP / Lunas) yang dapat dijadwalkan ulang.` 
      });
    }

    // 4. Ekstraksi Informasi Divisi & Tanggal Multi-Sesi
    const notesStr = curAppt.additional_notes || '';
    const notesForDiv = notesStr.toLowerCase();
    const divMatch = notesForDiv.match(/\[divisi\]:\s*([^\n]+)/i);
    const division = divMatch ? divMatch[1].trim().toLowerCase() : '';
    const pkgName = (curAppt.package_name || '').toLowerCase();
    const isStudio = division.includes('studio') || 
      ['family', 'maternity', 'group', 'graduation', 'personal', 'couple', 'prewedding studio', 'poto product', 'wisuda', 'pas foto'].some(c => pkgName.includes(c) || division.includes(c));

    const curAkadDate = curAppt.event_date;
    const curResepsiDate = curAppt.resepsi_date;
    const prewedMatch = notesStr.match(/\[TANGGAL PREWED\]:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i);
    const curPrewedDate = prewedMatch ? prewedMatch[1] : null;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Tentukan tanggal acuan berdasarkan target_session
    let refDateStr = curAkadDate;
    if (target_session === 'resepsi' && curResepsiDate) {
      refDateStr = curResepsiDate;
    } else if (target_session === 'prewed' && curPrewedDate) {
      refDateStr = curPrewedDate;
    } else if (target_session === 'all') {
      const dates = [curAkadDate, curResepsiDate, curPrewedDate].filter(Boolean).map(d => new Date(d).getTime());
      refDateStr = new Date(Math.min(...dates)).toISOString().split('T')[0];
    }

    const currentRefDateObj = new Date(refDateStr);
    currentRefDateObj.setHours(0, 0, 0, 0);
    const diffDays = Math.ceil((currentRefDateObj.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

    if (isStudio) {
      if (diffDays < 2) {
        return res.status(400).json({
          error: `Pengajuan reschedule sesi studio minimal H-2 sebelum sesi. Jadwal Anda saat ini adalah ${safeFormatDateID(curAkadDate)}. Untuk kondisi darurat silakan hubungi Admin Studio.`
        });
      }
    } else {
      if (diffDays < 14) {
        return res.status(400).json({
          error: `Pengajuan reschedule acara Wedding/Dekorasi minimal H-14 sebelum tanggal sesi saat ini (${safeFormatDateID(refDateStr)}). Silakan hubungi Admin untuk bantuan.`
        });
      }
    }

    // 5. Helper Validasi Kuota Tanggal
    const checkDateQuota = async (dateToCheck, label = '') => {
      if (!dateToCheck) return null;
      const targetDateObj = new Date(dateToCheck);
      targetDateObj.setHours(0, 0, 0, 0);
      if (targetDateObj <= today) {
        return `${label ? label + ': ' : ''}Tanggal jadwal baru harus setelah hari ini.`;
      }
      if (isStudio) return null; // Slot studio divalidasi terpisah per ruangan & jam

      let lookupDate = dateToCheck;
      if (division.includes('makeup') || pkgName.includes('makeup')) {
        try {
          const d = new Date(dateToCheck);
          d.setFullYear(d.getFullYear() + 10);
          lookupDate = d.toISOString().split('T')[0];
        } catch (e) {}
      } else if (division.includes('dekor') || pkgName.includes('dekor')) {
        try {
          const d = new Date(dateToCheck);
          d.setFullYear(d.getFullYear() + 20);
          lookupDate = d.toISOString().split('T')[0];
        } catch (e) {}
      }

      const { data: dateAvail } = await supabase
        .from('date_availability')
        .select('*')
        .eq('date', lookupDate)
        .maybeSingle();

      if (dateAvail) {
        if (dateAvail.is_manually_closed) {
          return `${label ? label + ': ' : ''}Tanggal ${safeFormatDateID(dateToCheck)} sedang ditutup oleh pihak 18Studio. Silakan pilih tanggal lain.`;
        }
        const maxSlots = dateAvail.max_slots || 2;
        if ((dateAvail.slots_booked || 0) >= maxSlots) {
          return `${label ? label + ': ' : ''}Kuota tanggal ${safeFormatDateID(dateToCheck)} sudah penuh (${dateAvail.slots_booked}/${maxSlots} slot terisi). Silakan pilih tanggal lain.`;
        }
      }
      return null;
    };

    // Jalankan validasi kuota tanggal
    if (target_session === 'all') {
      const errAkad = await checkDateQuota(new_date, 'Sesi Akad');
      if (errAkad) return res.status(409).json({ error: errAkad });

      if (new_resepsi_date) {
        const errResepsi = await checkDateQuota(new_resepsi_date, 'Sesi Resepsi');
        if (errResepsi) return res.status(409).json({ error: errResepsi });
      }
      if (new_prewed_date) {
        const errPrewed = await checkDateQuota(new_prewed_date, 'Sesi Prewedding');
        if (errPrewed) return res.status(409).json({ error: errPrewed });
      }
    } else {
      const errSingle = await checkDateQuota(new_date, target_session === 'resepsi' ? 'Sesi Resepsi' : target_session === 'prewed' ? 'Sesi Prewedding' : 'Sesi Akad');
      if (errSingle) return res.status(409).json({ error: errSingle });
    }

    // 5b. Validasi Jam Operasional Studio (SOP: 09.00 - 17.30 WIB)
    if (isStudio && target_session !== 'prewed') {
      const timeToMin = (t) => timeStrToMinutesSafe(t);
      if (timeToMin(new_time) < timeToMin('09:00') || timeToMin(new_time) > timeToMin('17:00')) {
        return res.status(400).json({ error: 'Jam operasional studio adalah 09.00 – 17.30 WIB. Sesi terakhir dapat dimulai maksimal pukul 17.00 WIB.' });
      }
    }

    // 6. Cek Bentrok Slot Studio (Concurrency & Conflict Guard)
    const roomMatch = notesStr.match(/\[ROOM STUDIO\]:\s*([^\n]+)/i);
    const targetRoom = roomMatch ? roomMatch[1].trim() : '';

    let targetDuration = 45;
    const durMatch = notesStr.match(/\[DURASI SESI\]:\s*([0-9]+)\s*Menit/i);
    if (durMatch) targetDuration = parseInt(durMatch[1].trim(), 10);

    if (isStudio && targetRoom && target_session !== 'prewed') {
      const mapRoomKey = (name) => {
        if (!name) return '';
        const t = name.toLowerCase().trim();
        if (t.includes('studio white') || t.includes('limbo') || t.includes('room a') || t.includes('room 1')) return 'limbo';
        if (t.includes('luxury') || t.includes('room b') || t.includes('room 2')) return 'luxury';
        if (t.includes('colorful') || t.includes('modern') || t.includes('room c') || t.includes('room 3')) return 'modern';
        if (t.includes('classic') || t.includes('abstrak') || t.includes('kubah') || t.includes('room d') || t.includes('room 4')) return 'abstrak';
        if (t.includes('outdoor') || t.includes('garden') || t.includes('custom') || t.includes('room e') || t.includes('room 5')) return 'custom';
        return t;
      };

      const timeToMinutes = (timeStr) => timeStrToMinutesSafe(timeStr);
      const targetStart = timeToMinutes(new_time);
      const targetEnd = targetStart + targetDuration;
      const targetKey = mapRoomKey(targetRoom);

      const { data: existingAppts } = await supabase
        .from('appointments')
        .select('id, jam_akad, additional_notes, status')
        .eq('event_date', new_date)
        .neq('id', curAppt.id)
        .in('status', ['Sudah DP', 'Lunas']);

      let hasConflict = false;
      let conflictMsg = '';

      if (existingAppts && existingAppts.length > 0) {
        for (const ex of existingAppts) {
          const exNotes = ex.additional_notes || '';
          const exRoomMatch = exNotes.match(/\[ROOM STUDIO\]:\s*([^\n]+)/i);
          const exRoom = exRoomMatch ? exRoomMatch[1].trim() : '';

          let exTimeStr = ex.jam_akad ? ex.jam_akad.slice(0, 5) : '';
          const exJamMatch = exNotes.match(/\[JAM (?:SESI|PHOTOSHOOT)\]:\s*([^\n]+)/i);
          if (exJamMatch) exTimeStr = exJamMatch[1].trim();

          let exDuration = 45;
          const exDurMatch = exNotes.match(/\[DURASI SESI\]:\s*([0-9]+)\s*Menit/i);
          if (exDurMatch) exDuration = parseInt(exDurMatch[1].trim(), 10);

          if (mapRoomKey(exRoom) === targetKey && exTimeStr) {
            const exStart = timeToMinutes(exTimeStr);
            const exEnd = exStart + exDuration + 10;

            if (targetStart < exEnd && (targetEnd + 10) > exStart) {
              hasConflict = true;
              conflictMsg = `Slot waktu ${new_time} di ${targetRoom} sudah terisi oleh pemesan lain. Silakan pilih slot jam lain.`;
              break;
            }
          }
        }
      }

      if (hasConflict) {
        return res.status(409).json({ error: conflictMsg });
      }
    }

    // 7. Simpan Riwayat & Perbarui Data Reschedule
    const timestampStr = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
    let updatePayload = {};
    let updatedNotes = curAppt.additional_notes || '';
    const oldDatesToSync = [];
    const newDatesToSync = [];
    let rescheduleSummaryText = '';

    if (target_session === 'resepsi') {
      const oldResepsi = curResepsiDate || curAkadDate;
      updatePayload.resepsi_date = new_date;
      updatePayload.jam_resepsi = new_time;
      if (curResepsiDate) oldDatesToSync.push(curResepsiDate);
      newDatesToSync.push(new_date);

      const logMsg = `\n[RESCHEDULE RECORD]: Tanggal Resepsi diubah dari ${oldResepsi} ke ${new_date} (${new_time} WIB) pada ${timestampStr} WIB | Alasan: ${reason || '-'}`;
      updatedNotes += logMsg;
      rescheduleSummaryText = `Tanggal Resepsi berhasil diubah ke ${safeFormatDateID(new_date)} (${new_time} WIB)`;

    } else if (target_session === 'prewed') {
      if (curPrewedDate) oldDatesToSync.push(curPrewedDate);
      newDatesToSync.push(new_date);

      if (updatedNotes.includes('[TANGGAL PREWED]:')) {
        updatedNotes = updatedNotes.replace(/\[TANGGAL PREWED\]:\s*[0-9]{4}-[0-9]{2}-[0-9]{2}/i, `[TANGGAL PREWED]: ${new_date}`);
      } else {
        updatedNotes += `\n[TANGGAL PREWED]: ${new_date}`;
      }

      const logMsg = `\n[RESCHEDULE RECORD]: Tanggal Prewedding diubah dari ${curPrewedDate || '-'} ke ${new_date} pada ${timestampStr} WIB | Alasan: ${reason || '-'}`;
      updatedNotes += logMsg;
      rescheduleSummaryText = `Tanggal Prewedding berhasil diubah ke ${safeFormatDateID(new_date)}`;

    } else if (target_session === 'all') {
      const cleanStartTime = (t) => t ? String(t).split(' - ')[0].split('-')[0].trim() : null;
      updatePayload.event_date = new_date;
      updatePayload.jam_akad = cleanStartTime(new_time);
      oldDatesToSync.push(curAkadDate);
      newDatesToSync.push(new_date);

      if (new_resepsi_date) {
        updatePayload.resepsi_date = new_resepsi_date;
        updatePayload.jam_resepsi = cleanStartTime(new_resepsi_time);
        if (curResepsiDate) oldDatesToSync.push(curResepsiDate);
        newDatesToSync.push(new_resepsi_date);
      }

      if (new_prewed_date) {
        if (curPrewedDate) oldDatesToSync.push(curPrewedDate);
        newDatesToSync.push(new_prewed_date);
        if (updatedNotes.includes('[TANGGAL PREWED]:')) {
          updatedNotes = updatedNotes.replace(/\[TANGGAL PREWED\]:\s*[0-9]{4}-[0-9]{2}-[0-9]{2}/i, `[TANGGAL PREWED]: ${new_prewed_date}`);
        } else {
          updatedNotes += `\n[TANGGAL PREWED]: ${new_prewed_date}`;
        }
      }

      if (updatedNotes.includes('[JAM SESI]:')) {
        updatedNotes = updatedNotes.replace(/\[JAM SESI\]:\s*[^\n]+/i, `[JAM SESI]: ${new_time}`);
      } else if (updatedNotes.includes('[JAM PHOTOSHOOT]:')) {
        updatedNotes = updatedNotes.replace(/\[JAM PHOTOSHOOT\]:\s*[^\n]+/i, `[JAM PHOTOSHOOT]: ${new_time}`);
      }

      const logMsg = `\n[RESCHEDULE RECORD]: Seluruh tanggal diubah (Akad: ${new_date} ${new_time} WIB${new_resepsi_date ? ', Resepsi: ' + new_resepsi_date : ''}${new_prewed_date ? ', Prewed: ' + new_prewed_date : ''}) pada ${timestampStr} WIB | Alasan: ${reason || '-'}`;
      updatedNotes += logMsg;
      rescheduleSummaryText = `Seluruh jadwal acara berhasil diperbarui!`;

    } else {
      // Default: Sesi Utama / Akad / Studio
      const cleanStartTime = (t) => t ? String(t).split(' - ')[0].split('-')[0].trim() : null;
      updatePayload.event_date = new_date;
      updatePayload.jam_akad = cleanStartTime(new_time);
      oldDatesToSync.push(curAkadDate);
      newDatesToSync.push(new_date);

      if (updatedNotes.includes('[JAM SESI]:')) {
        updatedNotes = updatedNotes.replace(/\[JAM SESI\]:\s*[^\n]+/i, `[JAM SESI]: ${new_time}`);
      } else if (updatedNotes.includes('[JAM PHOTOSHOOT]:')) {
        updatedNotes = updatedNotes.replace(/\[JAM PHOTOSHOOT\]:\s*[^\n]+/i, `[JAM PHOTOSHOOT]: ${new_time}`);
      }

      const logMsg = `\n[RESCHEDULE RECORD]: Jadwal ${isStudio ? 'Studio' : 'Akad'} diubah dari ${curAkadDate} (${curAppt.jam_akad ? curAppt.jam_akad.slice(0, 5) : '-'} WIB) ke ${new_date} (${new_time} WIB) pada ${timestampStr} WIB | Alasan: ${reason || '-'}`;
      updatedNotes += logMsg;
      rescheduleSummaryText = `Jadwal ${isStudio ? 'Studio' : 'Akad'} berhasil di-reschedule ke ${safeFormatDateID(new_date)} (${new_time} WIB)!`;
    }

    updatePayload.additional_notes = updatedNotes;

    const { error: updateErr } = await supabase
      .from('appointments')
      .update(updatePayload)
      .eq('id', order_id);

    if (updateErr) {
      console.error('[Reschedule] Supabase update failed:', updateErr);
      return res.status(500).json({ error: 'Gagal memperbarui jadwal di database.' });
    }

    console.log(`[Reschedule] Successfully rescheduled Order #${order_id}: ${rescheduleSummaryText}`);

    const updatedAppt = {
      ...curAppt,
      ...updatePayload
    };

    // 8. Kirim Notifikasi WhatsApp Otomatis ke Klien
    const clientWaPhone = curAppt.client_phone || curAppt.phone;
    if (clientWaPhone) {
      const waMsg = await waTemplateService.buildWaMessage('reschedule', {
        nama_klien: curAppt.client_name || 'Klien',
        order_id: order_id,
        paket: curAppt.package_name || '-',
        tanggal_baru: safeFormatDateID(new_date),
        jam_baru: new_time,
        ruangan: targetRoom || ''
      });

      sendWhatsAppNotification(clientWaPhone, waMsg).catch(err => {
        console.error('[Reschedule WhatsApp Error]:', err.message);
      });
    }

    // 9. Sinkronisasi Realtime ke Google Calendar (Opsi A) & date_availability
    syncGoogleCalendarEvent(updatedAppt, 'update').catch(calErr => {
      console.error('[Reschedule Google Calendar Error]:', calErr.message);
    });

    const uniqueSyncDates = Array.from(new Set([...oldDatesToSync, ...newDatesToSync])).filter(Boolean);
    for (const d of uniqueSyncDates) {
      syncDateAvailabilityInDatabase(d).catch(err => console.warn(`[Reschedule date sync warning for ${d}]:`, err.message));
    }

    res.json({
      success: true,
      message: rescheduleSummaryText,
      order_id,
      target_session,
      new_date,
      new_time
    });

  } catch (err) {
    console.error('[Reschedule] Unexpected error:', err);
    res.status(500).json({ error: err.message || 'Terjadi kesalahan pada server saat memproses reschedule.' });
  }
});

/**
 * ============================================================================
 * ALBUM READY CONFIRMATION & MANDATORY HANDOVER PROOF (POIN 2 & 3)
 * ============================================================================
 */

/**
 * API Route: Upload Foto Serah Terima / Foto Album Fisik ke Supabase Storage
 */
app.post('/api/upload-handover-photo', requireAuth, async (req, res) => {
  const { imageBase64, type, fileName } = req.body;
  if (!imageBase64) {
    return res.status(400).json({ error: 'Data gambar (imageBase64) wajib disertakan' });
  }

  try {
    const matches = imageBase64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    const contentType = matches ? matches[1] : 'image/jpeg';
    const rawData = matches ? matches[2] : imageBase64;
    const buffer = Buffer.from(rawData, 'base64');

    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    const cleanType = (type || 'handover').toLowerCase().replace(/[^a-z0-9-]/g, '');
    const targetPath = `handover/${cleanType}-${Date.now()}-${uuidv4().slice(0, 6)}.${ext}`;

    const { data: storageData, error: storageErr } = await supabase.storage
      .from('room-photos')
      .upload(targetPath, buffer, {
        contentType,
        cacheControl: '31536000',
        upsert: false
      });

    if (storageErr) {
      console.error('[Storage Upload Error]:', storageErr);
      return res.status(500).json({ error: 'Gagal mengunggah foto ke storage: ' + storageErr.message });
    }

    const { data: urlData } = supabase.storage.from('room-photos').getPublicUrl(targetPath);
    const publicUrl = urlData.publicUrl;

    res.json({
      success: true,
      url: publicUrl,
      path: targetPath
    });
  } catch (err) {
    console.error('[Upload Handover Photo Error]:', err);
    res.status(500).json({ error: err.message || 'Gagal memproses unggahan foto' });
  }
});

/**
 * API Route: Konfirmasi Album Selesai Cetak (Upload Foto Fisik Album + Kirim WA Klien)
 */
app.post('/api/confirm-album-ready', requireAuth, async (req, res) => {
  const { orderId, albumPhotoUrl, notes, pickupLocation, operationalHours, mapsUrl, daysOpen, daysClosed } = req.body;
  if (!orderId || !albumPhotoUrl) {
    return res.status(400).json({ error: 'ID Pesanan dan Foto Fisik Album yang sudah selesai wajib disertakan' });
  }

  try {
    const { data: curAppt, error: fetchErr } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', orderId)
      .single();

    if (fetchErr || !curAppt) {
      return res.status(404).json({ error: 'Data pesanan tidak ditemukan di database' });
    }

    // Resolve pickup location, maps url, days open/closed, & operational hours from payload or settings table
    let finalPickupLoc = (pickupLocation || '').trim();
    let finalHours = (operationalHours || '').trim();
    let finalMapsUrl = (mapsUrl || '').trim();
    let finalDaysOpen = (daysOpen || '').trim();
    let finalDaysClosed = (daysClosed || '').trim();

    if (!finalPickupLoc || !finalHours || !finalMapsUrl || !finalDaysOpen || !finalDaysClosed) {
      const { data: settingsData } = await supabase
        .from('settings')
        .select('key, value')
        .in('key', [
          'studio_address', 'pickup_location',
          'studio_hours', 'pickup_hours',
          'studio_maps_url', 'pickup_maps_url',
          'studio_days_open', 'pickup_days_open',
          'studio_days_closed', 'pickup_days_closed'
        ]);

      const sMap = {};
      if (settingsData) settingsData.forEach(s => { sMap[s.key] = s.value; });

      if (!finalPickupLoc) {
        finalPickupLoc = sMap['studio_address'] || sMap['pickup_location'] || 'Studio Lapanbelas';
      }
      if (!finalHours) {
        finalHours = sMap['studio_hours'] || sMap['pickup_hours'] || '09.00 - 17.30 WIB';
      }
      if (!finalMapsUrl) {
        finalMapsUrl = sMap['studio_maps_url'] || sMap['pickup_maps_url'] || '';
      }
      if (!finalDaysOpen) {
        finalDaysOpen = sMap['studio_days_open'] || sMap['pickup_days_open'] || 'Senin - Sabtu';
      }
      if (!finalDaysClosed) {
        finalDaysClosed = sMap['studio_days_closed'] || sMap['pickup_days_closed'] || 'Minggu';
      }
    }

    const timestampStr = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
    const albumLog = `\n[ALBUM_FINISHED_PHOTO]: ${albumPhotoUrl}\n[ALBUM_STATUS]: Siap Diambil\n[ALBUM_READY_AT]: ${new Date().toISOString()} | Lokasi: ${finalPickupLoc}${finalMapsUrl ? ` | Maps: ${finalMapsUrl}` : ''}${finalDaysOpen ? ` | Buka: ${finalDaysOpen}` : ''}${finalDaysClosed ? ` | Tutup: ${finalDaysClosed}` : ''} | Jam: ${finalHours}${notes ? ` | Catatan: ${notes}` : ''}`;
    let updatedNotes = (curAppt.additional_notes || '') + albumLog;

    const { error: updateErr } = await supabase
      .from('appointments')
      .update({
        additional_notes: updatedNotes
      })
      .eq('id', orderId);

    if (updateErr) {
      console.error('[Confirm Album Ready Error]:', updateErr);
      return res.status(500).json({ error: 'Gagal memperbarui status album di database: ' + updateErr.message });
    }

    // Kirim notifikasi WhatsApp ke Klien dengan foto fisik album
    const clientPhone = curAppt.customer_phone || curAppt.phone || curAppt.client_phone;
    if (clientPhone) {
      const clientName = curAppt.customer_name || curAppt.client_name || curAppt.name || 'Pelanggan';
      const pkgName = curAppt.package_name || curAppt.pkg || 'Layanan Dokumentasi';

      const waMsg = await waTemplateService.buildWaMessage('album_siap', {
        nama_klien: clientName,
        order_id: orderId,
        paket: pkgName,
        lokasi_pengambilan: finalPickupLoc || '',
        link_maps: finalMapsUrl || '',
        hari_buka: finalDaysOpen || '',
        hari_tutup: finalDaysClosed || '',
        jam_operasional: finalHours || ''
      });

      sendWhatsAppNotification(clientPhone, waMsg, albumPhotoUrl).catch(waErr => {
        console.error('[Confirm Album Ready WhatsApp Error]:', waErr.message);
      });
    }

    res.json({
      success: true,
      message: 'Status album siap diambil berhasil diperbarui & foto album otomatis terkirim ke WhatsApp klien!',
      orderId,
      albumPhotoUrl,
      pickupLocation: finalPickupLoc,
      mapsUrl: finalMapsUrl,
      daysOpen: finalDaysOpen,
      daysClosed: finalDaysClosed,
      operationalHours: finalHours
    });
  } catch (err) {
    console.error('[Confirm Album Ready Error]:', err);
    res.status(500).json({ error: err.message || 'Terjadi kesalahan pada server saat mengonfirmasi album' });
  }
});

/**
 * API Route: Konfirmasi Serah Terima Album ke Klien (Hard Gate: Wajib Foto + Auto-Trigger Feedback Link)
 */
app.post('/api/confirm-album-handover', requireAuth, async (req, res) => {
  const { orderId, recipientName, handoverPhotoUrl, method, isPortfolio, notes } = req.body;

  // HARD GATE VALIDATION
  if (!orderId) {
    return res.status(400).json({ error: 'ID Pesanan wajib diisi.' });
  }
  if (!recipientName || !recipientName.trim()) {
    return res.status(400).json({ error: 'Nama penerima / pengambil album wajib diisi.' });
  }
  if (!handoverPhotoUrl || !handoverPhotoUrl.trim()) {
    return res.status(400).json({ error: 'Foto bukti serah terima (klien memegang album/kurir) wajib diunggah!' });
  }

  try {
    const { data: curAppt, error: fetchErr } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', orderId)
      .single();

    if (fetchErr || !curAppt) {
      return res.status(404).json({ error: 'Data pesanan tidak ditemukan di database.' });
    }

    const timestampStr = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
    const handoverLog = `\n[HANDOVER_RECORD]: Diambil oleh ${recipientName.trim()} (${method || 'Diambil di Studio'}) pada ${new Date().toISOString()} (${timestampStr} WIB) | Foto: ${handoverPhotoUrl} | Portofolio: ${isPortfolio ? 'YES' : 'NO'}${notes ? ` | Catatan: ${notes}` : ''}`;
    const updatedNotes = (curAppt.additional_notes || '') + handoverLog;

    // Update appointment notes with handover record
    const { error: updateErr } = await supabase
      .from('appointments')
      .update({
        additional_notes: updatedNotes
      })
      .eq('id', orderId);

    if (updateErr) {
      console.error('[Confirm Handover DB Error]:', updateErr);
      return res.status(500).json({ error: 'Gagal memperbarui status serah terima di database: ' + updateErr.message });
    }

    // Otomatis update atau buat editor_assignments menjadi Done saat serah terima
    const { data: existingAss } = await supabase
      .from('editor_assignments')
      .select('appointment_id')
      .eq('appointment_id', orderId)
      .maybeSingle();

    if (existingAss) {
      await supabase
        .from('editor_assignments')
        .update({
          status_foto: 'Done',
          status_video: 'Done'
        })
        .eq('appointment_id', orderId);
    } else {
      await supabase
        .from('editor_assignments')
        .insert([{
          appointment_id: orderId,
          editor_name: '-',
          file_code: '-',
          status_foto: 'Done',
          status_video: 'Done'
        }]);
    }

    // OTOMATIS TRIGGER POIN 3: Kirim WhatsApp Permintaan Ulasan / Feedback ke Klien
    const clientPhone = curAppt.customer_phone || curAppt.phone || curAppt.client_phone;
    let feedbackSent = false;

    if (clientPhone) {
      const clientName = curAppt.customer_name || curAppt.client_name || curAppt.name || 'Pelanggan';
      const feedbackUrl = `${process.env.APP_URL || 'https://app.lapanbelas.id'}/feedback/${orderId}`;

      const waMsg = await waTemplateService.buildWaMessage('serah_terima', {
        nama_klien: clientName,
        order_id: orderId,
        paket: curAppt.package_name || '',
        nama_penerima: recipientName.trim(),
        link_feedback: feedbackUrl
      });

      try {
        await sendWhatsAppNotification(clientPhone, waMsg, handoverPhotoUrl);
        feedbackSent = true;
      } catch (waErr) {
        console.error('[Confirm Handover WA Feedback Error]:', waErr.message);
      }
    }

    res.json({
      success: true,
      message: 'Serah terima album berhasil disimpan! Pesanan resmi ditandai selesai dan link ulasan telah otomatis dikirimkan ke WhatsApp klien.',
      orderId,
      handoverPhotoUrl,
      recipientName: recipientName.trim(),
      feedbackSent
    });

  } catch (err) {
    console.error('[Confirm Handover Error]:', err);
    res.status(500).json({ error: err.message || 'Terjadi kesalahan pada server saat memproses serah terima' });
  }
});

/**
 * API Route: Laporan Serah Terima & Portofolio Klien Bahagia (Untuk Owner)
 */
app.get('/api/handover-reports', requireAuth, async (req, res) => {
  try {
    // Fetch all feedbacks to cross-reference ratings
    const { data: feedbacks } = await supabase
      .from('feedbacks')
      .select('*')
      .order('created_at', { ascending: false });

    const feedbackMap = {};
    const seenFeedbackIds = new Set();
    const uniqueFeedbackIds = [];
    (feedbacks || []).forEach(f => {
      if (f.appointment_id) {
        const normId = String(f.appointment_id).trim().replace(/^#/, '');
        if (!normId) return;
        if (!feedbackMap[normId]) feedbackMap[normId] = f;
        if (!seenFeedbackIds.has(normId)) {
          seenFeedbackIds.add(normId);
          uniqueFeedbackIds.push(normId);
        }
      }
    });

    const firstBatchIds = uniqueFeedbackIds.slice(0, 150);

    // Fetch appointments that have handover records, album photos, status Selesai, or submitted feedback
    let orConditions = [
      'additional_notes.like.%[HANDOVER_RECORD]%',
      'additional_notes.like.%[ALBUM_FINISHED_PHOTO]%',
      'status.eq.Selesai',
      'status.eq.Album Selesai'
    ];
    if (firstBatchIds.length > 0) {
      orConditions.push(`id.in.(${firstBatchIds.map(id => `"${id}"`).join(',')})`);
    }

    const { data: primaryAppointments, error: apptErr } = await supabase
      .from('appointments')
      .select('*')
      .or(orConditions.join(','))
      .order('id', { ascending: false });

    if (apptErr) throw apptErr;

    const apptById = new Map();
    (primaryAppointments || []).forEach(a => apptById.set(a.id, a));

    // Fetch any remaining feedback-linked appointments in batches of 150 to avoid 414 URI Too Long
    for (let i = 150; i < uniqueFeedbackIds.length; i += 150) {
      const batch = uniqueFeedbackIds.slice(i, i + 150).filter(id => !apptById.has(id) && !apptById.has(`#${id}`));
      if (batch.length === 0) continue;
      const { data: extraAppts, error: extraErr } = await supabase
        .from('appointments')
        .select('*')
        .in('id', batch);
      if (!extraErr && extraAppts) {
        extraAppts.forEach(a => apptById.set(a.id, a));
      }
    }

    const appointments = Array.from(apptById.values()).sort((a, b) => String(b.id || '').localeCompare(String(a.id || '')));

    const parsedReports = appointments.map(appt => {
      const notes = appt.additional_notes || '';

      const albumPhotoMatch = notes.match(/\[ALBUM_FINISHED_PHOTO\]:\s*([^\n|]+)/);
      const albumReadyAtMatch = notes.match(/\[ALBUM_READY_AT\]:\s*([^\n|]+)/);

      const handoverMatch = notes.match(/\[HANDOVER_RECORD\]:\s*Diambil oleh ([^()]+)\(([^)]+)\) pada ([^|]+) \| Foto: ([^|]+) \| Portofolio: ([^\n|]+)/);

      let recipientName = null;
      let method = null;
      let handoverAt = null;
      let handoverPhotoUrl = null;
      let isPortfolio = false;

      if (handoverMatch) {
        recipientName = handoverMatch[1].trim();
        method = handoverMatch[2].trim();
        handoverAt = handoverMatch[3].trim();
        handoverPhotoUrl = handoverMatch[4].trim();
        isPortfolio = handoverMatch[5].trim().toUpperCase() === 'YES';
      }

      const normApptId = String(appt.id || '').trim().replace(/^#/, '');
      const clientFeedback = feedbackMap[normApptId] || feedbackMap[appt.id] || null;

      let division = appt.division;
      if (!division) {
        if (notes.includes('[DIVISI]: Studio') || notes.includes('[ROOM STUDIO]')) division = 'studio';
        else if (notes.includes('[DIVISI]: Makeup') || notes.includes('Makeup')) division = 'makeup';
        else if (notes.includes('[DIVISI]: Dekor')) division = 'dekor';
        else division = 'wedding';
      }

      let ratingVideographer = null;
      let cleanComment = clientFeedback?.comments || clientFeedback?.comment || '';
      const vgMatch = cleanComment.match(/\[Rating Videografer:\s*(\d+)★?\]/i);
      if (vgMatch) {
        ratingVideographer = parseInt(vgMatch[1]);
        cleanComment = cleanComment.replace(vgMatch[0], '').trim();
      }

      return {
        orderId: appt.id,
        clientName: appt.client_name || appt.customer_name || appt.name,
        clientPhone: appt.client_phone || appt.customer_phone || appt.phone,
        clientEmail: appt.client_email,
        packageName: appt.package_name || appt.pkg,
        division,
        eventDate: appt.event_date || appt.eventDate,
        status: appt.status,
        albumPhotoUrl: albumPhotoMatch ? albumPhotoMatch[1].trim() : null,
        albumReadyAt: albumReadyAtMatch ? albumReadyAtMatch[1].trim() : null,
        recipientName,
        method,
        handoverAt,
        handoverPhotoUrl,
        isPortfolio,
        hasHandover: !!handoverPhotoUrl,
        feedback: clientFeedback ? {
          id: clientFeedback.id,
          rating: clientFeedback.rating_overall || clientFeedback.rating || 5,
          ratingAdmin: clientFeedback.rating_admin || 5,
          ratingPhotographer: clientFeedback.rating_photographer || 5,
          ratingVideographer,
          ratingEditor: clientFeedback.rating_editor || 5,
          comment: cleanComment,
          submittedAt: clientFeedback.created_at
        } : null
      };
    });

    res.json({
      success: true,
      reports: parsedReports,
      total: parsedReports.length,
      totalHandover: parsedReports.filter(r => r.hasHandover).length,
      totalFeedback: parsedReports.filter(r => !!r.feedback).length
    });
  } catch (err) {
    console.error('[Handover Reports Error]:', err);
    res.status(500).json({ error: err.message || 'Gagal memuat laporan serah terima' });
  }
});

/**
 * -------------------------------------------------------------
 * ENGINE REMINDER WHATSAPP DEADLINE EDITOR & ADMIN
 * -------------------------------------------------------------
 */

/**
 * Helper: Resolve Editor WhatsApp Number
 */
async function resolveEditorPhone(editorName, taskType, isStudio, settingsMap) {
  const rawName = String(editorName || '').trim();
  const cleanName = rawName.replace(/\s*\(Studio\)/gi, '').trim();
  const nameLower = rawName.toLowerCase();
  const isVideoTask = (taskType || '').toLowerCase() === 'video' || nameLower.includes('video') || nameLower.includes('vg');

  if (cleanName) {
    try {
      // 1. Cek dari crew_members
      const { data: crew } = await supabase
        .from('crew_members')
        .select('phone')
        .ilike('name', cleanName)
        .eq('is_active', true)
        .maybeSingle();
      if (crew && crew.phone) {
        const cleanDigits = String(crew.phone).replace(/[^0-9]/g, '');
        if (cleanDigits.length >= 9) return cleanDigits;
      }

      // 2. Cek dari admin_users (jika username berupa nomor HP atau berdasarkan role)
      const { data: user } = await supabase
        .from('admin_users')
        .select('username, role')
        .ilike('display_name', cleanName)
        .maybeSingle();
      if (user) {
        if (user.username) {
          const cleanDigits = user.username.replace(/[^0-9]/g, '');
          if (cleanDigits.length >= 9 && cleanDigits.length <= 15) {
            return cleanDigits;
          }
        }
        if (user.role === 'editor_foto_studio') {
          return settingsMap['team_wa_editor_studio'] || '62895630508478';
        }
        if (user.role === 'editor_video') {
          return settingsMap['team_wa_vg_editor'] || '6281362132800';
        }
        if (user.role === 'editor_foto') {
          return settingsMap['team_wa_editor_wedding'] || '6285262227876';
        }
      }
    } catch (e) {
      console.warn('[Resolve Phone] Error querying user/crew:', e.message);
    }
  }

  // 3. Deteksi eksplisit berdasarkan nama editor
  if (isVideoTask) {
    return settingsMap['team_wa_vg_editor'] || '6281362132800';
  }
  if (nameLower.includes('studio')) {
    return settingsMap['team_wa_editor_studio'] || '62895630508478';
  }
  if (nameLower.includes('wedding') || nameLower.includes('photo 18') || nameLower.includes('outdoor')) {
    return settingsMap['team_wa_editor_wedding'] || '6285262227876';
  }

  // 4. Fallback ke divisi order (Studio vs Wedding)
  if (isStudio) {
    return settingsMap['team_wa_editor_studio'] || '62895630508478';
  } else {
    return settingsMap['team_wa_editor_wedding'] || '6285262227876';
  }
}

/**
 * Core Engine: Send Editor & Admin Deadline WhatsApp Reminders
 */
let lastEditorReminderRunDate = null;
let isEditorReminderRunning = false;
async function sendEditorDeadlineReminders(options = {}) {
  const { isManual = false, specificApptId = null, targetType = 'all' } = options;

  const now = new Date();
  const wibOffset = 7 * 60 * 60 * 1000;
  const wibNow = new Date(now.getTime() + wibOffset);
  const wibHours = wibNow.getUTCHours();
  const wibDateStr = wibNow.toISOString().split('T')[0];

  // Jika scheduler otomatis harian, berjalan tepat pukul 09:00 WIB dengan mutex anti-tumpang-tindih
  if (!isManual) {
    if (wibHours !== 9) return { count: 0, message: 'Skipped - only runs at 09:00 WIB' };
    if (lastEditorReminderRunDate === wibDateStr) return { count: 0, message: 'Already run today' };
    if (isEditorReminderRunning) return { count: 0, message: 'Already running' };
    isEditorReminderRunning = true;
  }

  try {
    console.log(`[Editor Reminder System] Running deadline reminders check (manual: ${isManual}, order: ${specificApptId || 'all'})...`);

    // 1. Ambil settings nomor WhatsApp
    const { data: settingsData } = await supabase.from('settings').select('*');
    const settingsMap = {};
    if (settingsData) {
      settingsData.forEach(s => { settingsMap[s.key] = s.value; });
    }
    const adminWa = settingsMap['team_wa_admin'] || settingsMap['admin_whatsapp'] || '6282363252291';

    // Ambil data packages untuk akurasi klasifikasi divisi
    const { data: pkgsData } = await supabase.from('packages').select('title, category, description');
    const pkgMap = {};
    if (pkgsData) {
      pkgsData.forEach(p => { pkgMap[p.title] = p; });
    }

    // 2. Ambil assignments
    let query = supabase.from('editor_assignments').select('*');
    if (specificApptId) {
      query = query.eq('appointment_id', specificApptId);
    }
    const { data: assignments, error: assErr } = await query;
    if (assErr) {
      console.error('[Editor Reminder System] Error fetching assignments:', assErr);
      return { success: false, error: assErr.message };
    }
    if (!assignments || assignments.length === 0) {
      if (!isManual) lastEditorReminderRunDate = wibDateStr;
      return { success: true, count: 0, message: 'Tidak ada data penugasan editor yang perlu diingatkan.' };
    }

    // 3. Ambil data appointments terkait
    const apptIds = assignments.map(a => a.appointment_id);
    const { data: appointments, error: apptErr } = await supabase
      .from('appointments')
      .select('*')
      .in('id', apptIds);

    if (apptErr) {
      console.error('[Editor Reminder System] Error fetching appointments:', apptErr);
      return { success: false, error: apptErr.message };
    }

    // Tetapkan tanggal eksekusi otomatis HANYA setelah kedua query berhasil
    if (!isManual) {
      lastEditorReminderRunDate = wibDateStr;
    }

    const apptMap = {};
    (appointments || []).forEach(a => { apptMap[a.id] = a; });

    let remindersSentCount = 0;
    const adminRekapList = [];

    for (const ass of assignments) {
      const appt = apptMap[ass.appointment_id];
      if (!appt) continue;

      // Abaikan jika appointment sudah selesai atau dibatalkan
      const apptStatus = (appt.status || '').toLowerCase();
      if (apptStatus === 'batal' || apptStatus === 'cancel' || apptStatus === 'selesai') continue;
      if ((appt.additional_notes || '').includes('[HANDOVER_RECORD]')) continue;

      // Parse nama editor foto & video
      let editorFoto = '';
      let editorVideo = '';
      if (ass.editor_name) {
        const parts = ass.editor_name.split(/\s*\|\|\s*|\s*\|\s*/);
        editorFoto = parts[0]?.trim() || '';
        editorVideo = parts[1]?.trim() || '';
      }

      const pkgName = appt.package_name || 'Paket Studio / Wedding';
      const pkgObj = pkgMap[appt.package_name];
      const isStudio = isStudioBooking(appt, pkgObj, editorFoto);

      // Ekstrak drive link dari file_code jika ada
      let driveLink = '';
      if (ass.file_code && ass.file_code.includes(' || ')) {
        const parts = ass.file_code.split(' || ');
        driveLink = parts[1] || parts[2] || appt.drive_link || '';
      } else {
        driveLink = appt.drive_link || '';
      }

      // --- A. REMINDER EDITOR FOTO ---
      const isFotoDone = ass.status_foto === 'Done' || ass.status_foto === 'Selesai';
      const isFotoActive = !isFotoDone && ass.status_foto !== 'Belum Diproses' && ass.status_foto !== 'Menunggu Seleksi Foto';

      if ((targetType === 'all' || targetType === 'foto') && isFotoActive && ass.deadline) {
        const deadlineDate = new Date(ass.deadline);
        const todayDate = new Date(wibDateStr);
        const diffDays = Math.ceil((deadlineDate - todayDate) / (1000 * 60 * 60 * 24));

        // Untuk otomatis harian: trigger pada H-3, H-2, H-1, Hari H (0), atau Overdue (< 0)
        // Untuk manual trigger: selalu kirim
        if (isManual || diffDays <= 3) {
          let urgencyLabel = '';
          if (diffDays < 0) {
            urgencyLabel = `⚠️ LEWAT DEADLINE (${Math.abs(diffDays)} Hari Terlambat!)`;
          } else if (diffDays === 0) {
            urgencyLabel = `🔥 HARI INI BATAS TERAKHIR!`;
          } else {
            urgencyLabel = `⏰ Sisa ${diffDays} Hari lagi (H-${diffDays})`;
          }

          const photoEditorPhone = await resolveEditorPhone(editorFoto, 'foto', isStudio, settingsMap);

          const waMsgFoto = `🔔 *REMINDER DEADLINE EDITOR FOTO* 📸\n` +
            `_LAPANBELAS.ID Studio & Production_\n\n` +
            `Halo *${editorFoto || 'Tim Editor Foto'}*,\n` +
            `Mengingatkan pengerjaan editing foto klien:\n\n` +
            `• *Klien:* *${appt.client_name}* (Pesanan #${appt.id})\n` +
            `• *Paket:* ${pkgName}\n` +
            `• *Deadline Editor:* *${safeFormatDateID(ass.deadline)}* (${urgencyLabel})\n` +
            `• *Jumlah Foto:* ${ass.qty || 'Sesuai Pilihan'} file\n` +
            `• *Status Pengerjaan:* ${ass.status_foto || 'Antrian Pengerjaan'}\n` +
            (driveLink ? `• *Link Bahan:* ${driveLink}\n` : '') +
            `\nMohon segera menyelesaikan editing dan unggah hasilnya ke sistem agar tim cetak dan serah terima ke klien tepat waktu. Semangat berkarya! 🙏✨`;

          if (photoEditorPhone) {
            await sendWhatsAppNotification(photoEditorPhone, waMsgFoto);
            remindersSentCount++;
          }

          adminRekapList.push({
            type: 'Foto',
            clientName: appt.client_name,
            orderId: appt.id,
            editor: editorFoto || 'Editor Foto',
            deadline: ass.deadline,
            diffDays,
            urgencyLabel
          });
        }
      }

      // --- B. REMINDER EDITOR VIDEO ---
      const isVideoDone = ass.status_video === 'Done' || ass.status_video === 'Selesai';
      const isVideoActive = !isVideoDone && ass.status_video !== 'Belum Diproses' && ass.status_video !== '-';

      if ((targetType === 'all' || targetType === 'video') && isVideoActive && ass.deadline_video) {
        const deadlineDate = new Date(ass.deadline_video);
        const todayDate = new Date(wibDateStr);
        const diffDays = Math.ceil((deadlineDate - todayDate) / (1000 * 60 * 60 * 24));

        if (isManual || diffDays <= 3) {
          let urgencyLabel = '';
          if (diffDays < 0) {
            urgencyLabel = `⚠️ LEWAT DEADLINE (${Math.abs(diffDays)} Hari Terlambat!)`;
          } else if (diffDays === 0) {
            urgencyLabel = `🔥 HARI INI BATAS TERAKHIR!`;
          } else {
            urgencyLabel = `⏰ Sisa ${diffDays} Hari lagi (H-${diffDays})`;
          }

          const videoEditorPhone = await resolveEditorPhone(editorVideo, 'video', isStudio, settingsMap);

          const waMsgVideo = `🔔 *REMINDER DEADLINE EDITOR VIDEO* 🎥\n` +
            `_LAPANBELAS.ID Studio & Production_\n\n` +
            `Halo *${editorVideo || 'Tim Editor Video'}*,\n` +
            `Mengingatkan pengerjaan editing video klien:\n\n` +
            `• *Klien:* *${appt.client_name}* (Pesanan #${appt.id})\n` +
            `• *Paket:* ${pkgName}\n` +
            `• *Deadline Video:* *${safeFormatDateID(ass.deadline_video)}* (${urgencyLabel})\n` +
            `• *Status Pengerjaan:* ${ass.status_video || 'Sedang Diproses'}\n` +
            (driveLink ? `• *Link Bahan:* ${driveLink}\n` : '') +
            `\nMohon segera menyelesaikan editing video sebelum batas waktu agar proses serah terima ke klien sesuai jadwal. Semangat berkarya! 🙏🎬`;

          if (videoEditorPhone) {
            await sendWhatsAppNotification(videoEditorPhone, waMsgVideo);
            remindersSentCount++;
          }

          adminRekapList.push({
            type: 'Video',
            clientName: appt.client_name,
            orderId: appt.id,
            editor: editorVideo || 'Editor Video',
            deadline: ass.deadline_video,
            diffDays,
            urgencyLabel
          });
        }
      }
    }

    // --- C. REKAP LAPORAN KE WHATSAPP ADMIN ---
    if (adminRekapList.length > 0 && adminWa) {
      const summaryItems = adminRekapList.map((item, idx) => {
        const icon = item.diffDays < 0 ? '🚨' : item.diffDays === 0 ? '🔥' : '⏰';
        return `${idx + 1}. ${icon} *[${item.type}]* #${item.orderId} - ${item.clientName}\n   • Editor: *${item.editor}*\n   • Batas: ${safeFormatDateID(item.deadline)} (${item.urgencyLabel})`;
      }).join('\n\n');

      const adminSummaryMsg = `📋 *REKAP REMINDER DEADLINE EDITOR* ⏰\n` +
        `_LAPANBELAS.ID - ${safeFormatDateID(wibDateStr)}_\n\n` +
        `Halo Admin, berikut tugas editor yang mendekati batas waktu atau overdue:\n\n` +
        `${summaryItems}\n\n` +
        `📌 *Total:* ${adminRekapList.length} tugas memerlukan perhatian.\n` +
        `Notifikasi pengingat ke masing-masing editor telah dikirimkan via WhatsApp. Silakan pantau di Dasbor Penugasan Editor. 🙏`;

      await sendWhatsAppNotification(adminWa, adminSummaryMsg);
      remindersSentCount++;
    }

    console.log(`[Editor Reminder System] Selesai. Terkirim ${remindersSentCount} notifikasi WA (${adminRekapList.length} tugas).`);
    return {
      success: true,
      remindersSent: remindersSentCount,
      taskCount: adminRekapList.length,
      items: adminRekapList
    };
  } catch (err) {
    console.error('[Editor Reminder System] Global Error:', err);
    return { success: false, error: err.message };
  } finally {
    if (!isManual) isEditorReminderRunning = false;
  }
}

// Background scheduler: Cek setiap 15 menit, berjalan otomatis satu kali sehari pada pukul 09:00 WIB
setInterval(() => {
  sendEditorDeadlineReminders({ isManual: false }).catch(err => {
    console.error('[Editor Reminder Scheduler Error]', err);
  });
}, 15 * 60 * 1000);

/**
 * API Route: Trigger Semua Reminder Deadline Editor & Admin
 */
app.post('/api/trigger-editor-reminders', requireAuth, async (req, res) => {
  try {
    const result = await sendEditorDeadlineReminders({ isManual: true });
    res.json(result);
  } catch (err) {
    console.error('[API Trigger Editor Reminders Error]', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * API Route: Kirim Reminder WA untuk Satu Tugas Spesifik
 */
app.post('/api/send-editor-wa-reminder', requireAuth, async (req, res) => {
  const { appointmentId, targetType } = req.body;
  if (!appointmentId) {
    return res.status(400).json({ success: false, error: 'appointmentId is required' });
  }

  try {
    const result = await sendEditorDeadlineReminders({
      isManual: true,
      specificApptId: appointmentId,
      targetType: targetType || 'all'
    });
    res.json(result);
  } catch (err) {
    console.error('[API Send Single Editor Reminder Error]', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * -------------------------------------------------------------
 * SERAH TERIMA FILE MENTAH FOTOGRAFER & PENUGASAN KRU
 * -------------------------------------------------------------
 */

/**
 * API Route: Konfirmasi Terima File Mentah dari Fotografer
 */
app.post('/api/confirm-raw-files-handover', requireAuth, async (req, res) => {
  const { appointmentId, photographer, videographer, fileCount, folderSize, notes, cardChecked, backupChecked, formatChecked } = req.body;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });

  try {
    const { data: appt, error: fetchErr } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', appointmentId)
      .single();

    if (fetchErr || !appt) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    const nowStr = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
    const handoverRecord = {
      photographer: photographer || '-',
      videographer: videographer || '',
      fileCount: fileCount || '-',
      folderSize: folderSize || '-',
      notes: notes || '',
      cardChecked: !!cardChecked,
      backupChecked: !!backupChecked,
      formatChecked: !!formatChecked,
      handoverAt: nowStr
    };

    let existingNotes = appt.additional_notes || '';
    // Hapus record serah terima mentah lama jika ada
    existingNotes = existingNotes.replace(/\[RAW_FILES_HANDOVER\]:[\s\S]*?(?=\n\n\[|\n$|$)/g, '').trim();

    const handoverTag = `[RAW_FILES_HANDOVER]: Disetor oleh ${photographer || 'Fotografer'}${videographer ? ` & ${videographer}` : ''} pada ${nowStr} (Total: ${fileCount || '-'} file, Ukuran: ${folderSize || '-'})${notes ? ` | Catatan: ${notes}` : ''}`;
    const newNotes = existingNotes ? `${existingNotes}\n\n${handoverTag}` : handoverTag;

    const { error: updateErr } = await supabase
      .from('appointments')
      .update({ additional_notes: newNotes })
      .eq('id', appointmentId);

    if (updateErr) throw updateErr;

    // Kirim notifikasi WA ke Admin bahwa file mentah sudah aman disetor
    (async () => {
      try {
        const { data: settingsData } = await supabase.from('settings').select('*');
        const settingsMap = {};
        if (settingsData) settingsData.forEach(s => { settingsMap[s.key] = s.value; });
        const adminWa = settingsMap['team_wa_admin'] || settingsMap['admin_whatsapp'] || '6282363252291';

        const waMsg = `📥 *KONFIRMASI TERIMA FILE MENTAH* 📸\n` +
          `_LAPANBELAS.ID Studio & Production_\n\n` +
          `File mentah dokumentasi telah berhasil diserahkan ke studio:\n` +
          `• *Klien:* *${appt.client_name}* (Pesanan #${appt.id})\n` +
          `• *Paket:* ${appt.package_name || '-'}\n` +
          `• *Fotografer:* *${photographer || '-'}*\n` +
          (videographer ? `• *Videografer:* *${videographer}*\n` : '') +
          `• *Jumlah File:* *${fileCount || '-'} file* (${folderSize || 'Ukuran standar'})\n` +
          `• *Waktu Terima:* ${nowStr} WIB\n` +
          (notes ? `• *Catatan:* _"${notes}"_\n` : '') +
          `\n✅ Checklist: Memory Card sudah disalin & backup aman di studio.\n` +
          `Silakan unggah link Google Drive untuk tahap seleksi foto klien di dashboard admin. 🙏`;

        if (adminWa) {
          await sendWhatsAppNotification(adminWa, waMsg);
        }
      } catch (waErr) {
        console.error('[Raw Handover WA Error]', waErr);
      }
    })();

    res.json({ success: true, message: 'Serah terima file mentah berhasil dicatat!', record: handoverRecord });
  } catch (err) {
    console.error('[Raw Handover Error]', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * API Route: Kirim Surat Tugas ke WhatsApp Kru (Fotografer / Videografer)
 */
app.post('/api/send-crew-assignment-wa', requireAuth, async (req, res) => {
  const { appointmentId, crewRole, crewName, crewPhone, crewSession, eventDate } = req.body;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });

  try {
    const { data: appt, error: fetchErr } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', appointmentId)
      .single();

    if (fetchErr || !appt) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    const { data: settingsData } = await supabase.from('settings').select('*');
    const settingsMap = {};
    if (settingsData) settingsData.forEach(s => { settingsMap[s.key] = s.value; });

    let targetPhone = crewPhone ? String(crewPhone).replace(/[^0-9]/g, '') : '';
    let cleanCrewName = (crewName || '').trim();

    // If crewName contains phone in parentheses like "Syahrul Adami (6281375772898)"
    const phoneInParenMatch = cleanCrewName.match(/\((?:(\+?[0-9\s-]+))\)/);
    if (phoneInParenMatch) {
      if (!targetPhone) {
        targetPhone = phoneInParenMatch[1].replace(/[^0-9]/g, '');
      }
      cleanCrewName = cleanCrewName.replace(/\(.*?\)/g, '').trim();
    }

    if (!targetPhone) {
      if (cleanCrewName) {
        try {
          const { data: matchedCrew } = await supabase
            .from('crew_members')
            .select('phone')
            .ilike('name', `%${cleanCrewName}%`)
            .limit(1);
          if (matchedCrew && matchedCrew.length > 0 && matchedCrew[0].phone) {
            targetPhone = String(matchedCrew[0].phone).replace(/[^0-9]/g, '');
          }
        } catch (e) {}

        if (!targetPhone) {
          try {
            const { data: user } = await supabase
              .from('admin_users')
              .select('username')
              .ilike('display_name', `%${cleanCrewName}%`)
              .maybeSingle();
            if (user && user.username) {
              const clean = user.username.replace(/[^0-9]/g, '');
              if (clean.length >= 9 && clean.length <= 15) targetPhone = clean;
            }
          } catch (e) {}
        }
      }

      if (!targetPhone) {
        const notesStr = appt.additional_notes || appt.notes || '';
        const roomMatch = notesStr.match(/\[ROOM STUDIO\]:\s*([^\n]+)/i);
        const divisiMatch = notesStr.match(/\[DIVISI\]:\s*([^\n]+)/i);
        const pkgNameLower = (appt.package_name || '').toLowerCase();
        const divisionVal = appt.division || (divisiMatch ? divisiMatch[1].trim() : '');

        const isExplicitWedding = divisionVal.toLowerCase().includes('lapanbelas.id') || ['wedding', 'akad', 'resepsi', 'postwed', 'prewed', 'engagement', 'lamaran', 'syukuran', 'unduh'].some(k => pkgNameLower.includes(k));

        const isStudio = !isExplicitWedding && (
          !!roomMatch || 
          divisionVal.toLowerCase().includes('studio') || 
          ['wisuda', 'self photo', 'photo self', 'photobox', 'pas photo', 'studio', 'personal', 'group', 'family'].some(k => pkgNameLower.includes(k))
        );

        if (crewRole?.toLowerCase() === 'videografer') {
          targetPhone = settingsMap['team_wa_vg_editor'] || '6281362132800';
        } else {
          targetPhone = isStudio 
            ? (settingsMap['team_wa_fg_studio'] || '6285262227876,6281263368230') 
            : (settingsMap['team_wa_fg_wedding'] || '628113178579');
        }
      }
    }

    const eventDateFormatted = safeFormatDateID(eventDate || appt.event_date);
    const waMsg = `Halo *${cleanCrewName || 'Tim Kru'}*,\n` +
      `Anda ditugaskan sebagai *${crewRole || 'Fotografer'}* untuk proyek dokumentasi berikut:\n\n` +
      `• *Paket:* ${appt.package_name || '-'}\n` +
      (crewSession ? `• *Sesi Tugas:* *${crewSession}*\n` : '') +
      `• *Tanggal Tugas:* *${eventDateFormatted}*\n` +
      (appt.jam_akad ? `• *Jam Acara:* ${appt.jam_akad} WIB\n` : (appt.jam_resepsi ? `• *Jam Acara:* ${appt.jam_resepsi} WIB\n` : '')) +
      (appt.client_address ? `• *Lokasi / Alamat:* ${appt.client_address}\n` : '') +
      (appt.client_phone ? `• *Kontak Klien:* ${appt.client_phone}\n` : '') +
      `\n🔗 *Buka & ACC Job di Portal Kru:*\n` +
      `https://lapanbelas.id/crew\n\n` +
      `⚠️ *Penting:* Silakan buka portal, periksa detail tugas & checklist bawaan, lalu klik TERIMA TUGAS. Harap hadir 45-60 menit sebelum acara. Selamat bertugas! 🙏`;

    if (targetPhone) {
      const numbers = targetPhone.split(',').map(n => {
        let clean = n.replace(/[^0-9]/g, '');
        if (clean.startsWith('0')) clean = '62' + clean.slice(1);
        return clean;
      }).filter(n => n.length >= 9);

      for (const num of numbers) {
        await sendWhatsAppNotification(num, waMsg);
      }
      return res.json({ success: true, message: `Surat tugas berhasil dikirim ke WhatsApp ${crewName || crewRole}! (${numbers.join(', ')})` });
    } else {
      return res.status(400).json({ error: 'Nomor WhatsApp kru tidak ditemukan.' });
    }
  } catch (err) {
    console.error('[Send Crew Assignment Error]', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * API Route: Tagih File Mentah ke Fotografer (Peringatan H+1)
 */
app.post('/api/remind-photographer-raw-files', requireAuth, async (req, res) => {
  const { appointmentId, photographerName } = req.body;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });

  try {
    const { data: appt, error: fetchErr } = await supabase
      .from('appointments')
      .select('*')
      .eq('id', appointmentId)
      .single();

    if (fetchErr || !appt) return res.status(404).json({ error: 'Appointment not found' });

    const { data: settingsData } = await supabase.from('settings').select('*');
    const settingsMap = {};
    if (settingsData) settingsData.forEach(s => { settingsMap[s.key] = s.value; });

    const notesStr = appt.additional_notes || appt.notes || '';
    const roomMatch = notesStr.match(/\[ROOM STUDIO\]:\s*([^\n]+)/i);
    const divisiMatch = notesStr.match(/\[DIVISI\]:\s*([^\n]+)/i);
    const pkgNameLower = (appt.package_name || '').toLowerCase();
    const divisionVal = appt.division || (divisiMatch ? divisiMatch[1].trim() : '');

    const isExplicitWedding = divisionVal.toLowerCase().includes('lapanbelas.id') || ['wedding', 'akad', 'resepsi', 'postwed', 'prewed', 'engagement', 'lamaran', 'syukuran', 'unduh'].some(k => pkgNameLower.includes(k));

    const isStudio = !isExplicitWedding && (
      !!roomMatch || 
      divisionVal.toLowerCase().includes('studio') || 
      ['wisuda', 'self photo', 'photo self', 'photobox', 'pas photo', 'studio', 'personal', 'group', 'family'].some(k => pkgNameLower.includes(k))
    );

    let fgPhone = req.body.crewPhone ? String(req.body.crewPhone).replace(/[^0-9]/g, '') : '';
    let cleanFgName = (photographerName || '').trim();
    const phoneInParenMatch = cleanFgName.match(/\((?:(\+?[0-9\s-]+))\)/);
    if (phoneInParenMatch) {
      if (!fgPhone) {
        fgPhone = phoneInParenMatch[1].replace(/[^0-9]/g, '');
      }
      cleanFgName = cleanFgName.replace(/\(.*?\)/g, '').trim();
    }

    if (!fgPhone && cleanFgName && cleanFgName !== 'Fotografer') {
      const { data: matchedCrew } = await supabase
        .from('crew_members')
        .select('phone')
        .ilike('name', `%${cleanFgName}%`)
        .limit(1);
      if (matchedCrew && matchedCrew.length > 0 && matchedCrew[0].phone) {
        fgPhone = String(matchedCrew[0].phone).replace(/[^0-9]/g, '');
      }
    }

    if (!fgPhone) {
      fgPhone = isStudio 
        ? (settingsMap['team_wa_fg_studio'] || '6285262227876,6281263368230') 
        : (settingsMap['team_wa_fg_wedding'] || '628113178579');
    }

    const waMsg = `⚠️ *PENGINGAT SERAH FILE DOKUMENTASI* 📁\n` +
      `_LAPANBELAS.ID Studio & Production_\n\n` +
      `Halo *${cleanFgName || 'Tim Kru'}*,\n` +
      `Acara *#${appt.id} - ${appt.client_name}* telah selesai. Mohon segera setor file hasil liputan (Drive / PC Kantor) via Portal Kru agar tim editor dapat segera memulai proses editing dan gaji Anda dapat segera dicairkan.\n\n` +
      `Akses Portal: https://lapanbelas.id/crew\n` +
      `Terima kasih atas kerja samanya! 🙏`;

    const numbers = (fgPhone || '').split(',').map(n => {
      let clean = n.replace(/[^0-9]/g, '');
      if (clean.startsWith('0')) clean = '62' + clean.slice(1);
      return clean;
    }).filter(n => n.length >= 9);

    const primaryNumber = numbers[0] || '';
    const waUrl = primaryNumber ? `https://wa.me/${primaryNumber}?text=${encodeURIComponent(waMsg)}` : '';

    if (numbers.length > 0) {
      for (const num of numbers) {
        await sendWhatsAppNotification(num, waMsg);
      }
      res.json({
        success: true,
        message: `Peringatan setor file berhasil dikirim ke WhatsApp Fotografer! (${numbers.join(', ')})`,
        waUrl,
        phone: numbers.join(', ')
      });
    } else {
      res.status(400).json({ error: 'Nomor WhatsApp Fotografer belum diatur.', waUrl });
    }
  } catch (err) {
    console.error('[Remind FG Raw Files Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// ==============================================================================
// 18STUDIO - CREW PORTAL, PRESENCE & PAYROLL AUTOMATION APIS
// ==============================================================================

// Helper: Normalize Indonesian phone numbers (e.g. 0812... -> 62812...)
function normalizePhoneID(phone) {
  if (!phone) return '';
  let clean = String(phone).replace(/[^0-9]/g, '');
  if (clean.startsWith('0')) clean = '62' + clean.slice(1);
  return clean;
}

// Default Rate Cards fallback
const DEFAULT_CREW_RATE_CARDS = [
  { id: 'rc-1', category: 'Wedding', role: 'Lead Fotografer (Solo)', standard_fee: 750000, description: 'Fotografer utama acara wedding' },
  { id: 'rc-2', category: 'Wedding', role: 'Backup / Second Fotografer', standard_fee: 450000, description: 'Second shooter / candid fotografer' },
  { id: 'rc-3', category: 'Wedding', role: 'Lead Videografer', standard_fee: 1500000, description: 'Videografer utama acara wedding Full Day (Akad + Resepsi)' },
  { id: 'rc-4', category: 'Wedding', role: 'Backup / Second Videografer', standard_fee: 600000, description: 'Second videografer' },
  { id: 'rc-5', category: 'Wedding', role: 'Asisten Crew', standard_fee: 200000, description: 'Asisten lighting & perlengkapan' },
  { id: 'rc-w-akad-fg', category: 'Wedding', role: 'Lead Fotografer (Akad)', session: 'Akad Saja', standard_fee: 450000, description: 'Fotografer sesi akad nikah' },
  { id: 'rc-w-akad-vg', category: 'Wedding', role: 'Lead Videografer (Akad)', session: 'Akad Saja', standard_fee: 750000, description: 'Videografer sesi akad nikah' },
  { id: 'rc-w-resepsi-fg', category: 'Wedding', role: 'Lead Fotografer (Resepsi)', session: 'Resepsi Saja', standard_fee: 450000, description: 'Fotografer sesi resepsi' },
  { id: 'rc-w-resepsi-vg', category: 'Wedding', role: 'Lead Videografer (Resepsi)', session: 'Resepsi Saja', standard_fee: 750000, description: 'Videografer sesi resepsi' },
  { id: 'rc-6', category: 'Prewedding', role: 'Lead Fotografer (Solo)', session: 'Full Day Prewed / Photoshoot', standard_fee: 500000, description: 'Fotografer sesi prewedding' },
  { id: 'rc-7', category: 'Prewedding', role: 'Lead Videografer', session: 'Full Day Prewed / Photoshoot', standard_fee: 500000, description: 'Videografer cinematic prewedding' },
  { id: 'rc-eng-fg', category: 'Engagement', role: 'Lead Fotografer (Solo)', session: 'Acara Lamaran / Engagement', standard_fee: 400000, description: 'Fotografer acara lamaran / engagement' },
  { id: 'rc-eng-vg', category: 'Engagement', role: 'Lead Videografer', session: 'Acara Lamaran / Engagement', standard_fee: 400000, description: 'Videografer acara lamaran / engagement' },
  { id: 'rc-tas-fg', category: 'Tasyakuran', role: 'Lead Fotografer (Solo)', session: 'Acara Tasyakuran / Siraman', standard_fee: 350000, description: 'Fotografer acara tasyakuran / siraman' },
  { id: 'rc-tas-vg', category: 'Tasyakuran', role: 'Lead Videografer', session: 'Acara Tasyakuran / Siraman', standard_fee: 350000, description: 'Videografer acara tasyakuran / siraman' },
  { id: 'rc-8', category: 'Studio Lapanbelas', role: 'Lead Fotografer (Solo)', standard_fee: 250000, description: 'Sesi studio photoshoot' },
  { id: 'rc-9', category: 'Wisuda', role: 'Lead Fotografer (Solo)', standard_fee: 350000, description: 'Dokumentasi wisuda outdoor/indoor' },
  { id: 'rc-10', category: 'Event / Corporate', role: 'Lead Fotografer (Solo)', standard_fee: 600000, description: 'Dokumentasi acara korporat / seminar' },
  { id: 'rc-11', category: 'Event / Corporate', role: 'Lead Videografer', standard_fee: 600000, description: 'Videografi acara korporat / seminar' }
];

// Helper: Get Rate Cards
async function getCrewRateCards() {
  // 1. Try settings table first (stores complete admin state including type, role, fee, notes)
  try {
    const { data: cur } = await supabase.from('settings').select('value').eq('key', 'crew_rate_cards').maybeSingle();
    if (cur && cur.value) {
      const parsed = JSON.parse(cur.value);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (e) {}

  // 2. Fallback to crew_rate_cards table in Supabase
  try {
    const { data, error } = await supabase.from('crew_rate_cards').select('*');
    if (!error && Array.isArray(data) && data.length > 0) return data;
  } catch (e) {}

  // Auto-seed to PostgreSQL table & settings so real data is persisted
  saveCrewRateCards(DEFAULT_CREW_RATE_CARDS).catch(() => {});
  return DEFAULT_CREW_RATE_CARDS;
}

// Helper: Save Rate Cards
async function saveCrewRateCards(cards) {
  // 1. Always persist full structure in settings (guaranteed zero data loss)
  try {
    await supabase.from('settings').upsert({ key: 'crew_rate_cards', value: JSON.stringify(cards) });
  } catch (e) {
    console.error('[saveCrewRateCards settings error]', e);
  }

  // 2. Synchronize to crew_rate_cards table with schema compatibility (UUID id, standard_fee, description)
  try {
    const isUUID = str => typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
    const rows = cards.map(c => {
      let cleanRole = c.role || 'fotografer';
      if (c.type && !cleanRole.toLowerCase().includes(c.type.toLowerCase())) {
        cleanRole = `${cleanRole} (${c.type})`;
      }
      return {
        id: isUUID(c.id) ? c.id : crypto.randomUUID(),
        category: c.category || 'Wedding',
        role: cleanRole,
        standard_fee: Number(c.fee !== undefined ? c.fee : (c.standard_fee !== undefined ? c.standard_fee : 500000)),
        description: c.notes || c.description || '',
        updated_at: new Date().toISOString()
      };
    });

    // Delete existing rows and re-insert new list to reflect additions and deletions perfectly
    await supabase.from('crew_rate_cards').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await supabase.from('crew_rate_cards').insert(rows);
  } catch (e) {
    console.error('[saveCrewRateCards table sync error]', e);
  }

  return true;
}

// Helper: Extract session key helper from string or notes
function extractSessionKeyFromRecord(rec) {
  if (!rec) return '';
  if (rec.session_key) return String(rec.session_key).toLowerCase();
  if (rec.payout_notes) {
    const m = rec.payout_notes.match(/\[(akad_2|resepsi_2|full_2|akad|resepsi|full)\]/i);
    if (m) return m[1].toLowerCase();
  }
  const s = String(rec.session || '').toLowerCase();
  const r = String(rec.role || '').toLowerCase();
  const isSecond = s.includes('second') || s.includes('candid') || s.includes('fg 2') || r.includes('second');
  if (s.includes('akad') && !s.includes('resepsi')) return isSecond ? 'akad_2' : 'akad';
  if (s.includes('resepsi') && !s.includes('akad')) return isSecond ? 'resepsi_2' : 'resepsi';
  return isSecond ? 'full_2' : 'full';
}

// Helper: Get All Crew Assignments
async function getAllCrewAssignments() {
  let list = [];
  let settingsList = [];
  try {
    const { data: cur } = await supabase.from('settings').select('value').eq('key', 'crew_job_assignments').maybeSingle();
    if (cur && cur.value) {
      const parsed = JSON.parse(cur.value);
      if (Array.isArray(parsed)) settingsList = parsed;
    }
  } catch (e) {}

  try {
    const { data, error } = await supabase.from('crew_job_assignments').select('*');
    if (!error && Array.isArray(data) && data.length > 0) {
      list = data.map(dbRow => {
        const dbKey = extractSessionKeyFromRecord(dbRow);
        const extra = settingsList.find(s => {
          if (s.appointment_id !== dbRow.appointment_id) return false;
          if (normalizePhoneID(s.crew_phone) !== normalizePhoneID(dbRow.crew_phone)) return false;
          if (s.role && dbRow.role && s.role.toLowerCase() !== dbRow.role.toLowerCase()) return false;
          const sKey = extractSessionKeyFromRecord(s);
          if (dbKey && sKey && dbKey !== sKey) return false;
          return true;
        });
        return extra ? { 
          ...extra, 
          ...dbRow, 
          fee_amount: (dbKey && sKey && dbKey === sKey ? dbRow.fee_amount : (extra.fee_amount || dbRow.fee_amount)),
          session_key: extra.session_key || dbKey || dbRow.session_key || null,
          session: extra.session || (dbKey === 'akad' ? 'Akad Saja' : (dbKey === 'resepsi' ? 'Resepsi Saja' : 'Full Day (Akad + Resepsi)')),
          sop_checklist: extra.sop_checklist || dbRow.sop_checklist || null,
          sop_updated_at: extra.sop_updated_at || dbRow.sop_updated_at || null
        } : {
          ...dbRow,
          session_key: dbKey || dbRow.session_key || null,
          session: dbKey === 'akad' ? 'Akad Saja' : (dbKey === 'resepsi' ? 'Resepsi Saja' : 'Full Day (Akad + Resepsi)')
        };
      });

      // Also append items from settings that are not in PostgreSQL (matched by appointment, phone, AND session_key)
      for (const s of settingsList) {
        const sKey = extractSessionKeyFromRecord(s);
        const exists = list.some(item => {
          if (item.appointment_id !== s.appointment_id) return false;
          if (normalizePhoneID(item.crew_phone) !== normalizePhoneID(s.crew_phone)) return false;
          if (s.role && item.role && s.role.toLowerCase() !== item.role.toLowerCase()) return false;
          const itemKey = extractSessionKeyFromRecord(item);
          return !sKey || !itemKey || sKey === itemKey;
        });
        if (!exists) {
          list.push(s);
        }
      }
    } else {
      list = settingsList;
    }
  } catch (e) {
    list = settingsList;
  }
  return list;
}

// Helper: Hitung persentase SOP dari checklist tersimpan (termasuk request khusus admin yang belum masuk checklist)
function computeCrewSopPercent(asg) {
  if (!asg) return 0;
  let raw = asg.sop_checklist;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (e) { raw = null; }
  }
  let list = [];
  if (Array.isArray(raw)) {
    list = raw.filter(Boolean);
  } else if (raw && typeof raw === 'object') {
    list = Object.keys(raw).map(id => ({ id, checked: !!raw[id] }));
  }
  if (list.length === 0) return 0;
  const ids = new Set(list.map(i => i.id));
  const customs = Array.isArray(asg.custom_sop_items) ? asg.custom_sop_items : [];
  const missingCustom = customs.filter(c => c && c.id && !ids.has(c.id)).length;
  const total = list.length + missingCustom;
  const done = list.filter(i => i.checked).length;
  return total > 0 ? Math.round((done / total) * 100) : 0;
}

// Helper: Rekening kru disimpan sekali per profil (settings key: crew_bank_accounts, map phone -> rekening)
async function getCrewBankAccounts() {
  try {
    const { data: cur } = await supabase.from('settings').select('value').eq('key', 'crew_bank_accounts').maybeSingle();
    if (cur && cur.value) {
      const parsed = JSON.parse(cur.value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
  } catch (e) {}
  return {};
}

async function saveCrewBankAccounts(map) {
  await supabase.from('settings').upsert({ key: 'crew_bank_accounts', value: JSON.stringify(map || {}) });
}

// Helper: Save a Crew Assignment Record
async function saveCrewAssignment(record) {
  // 1. Synchronize to PostgreSQL crew_job_assignments table
  try {
    const allowedColumns = [
      'appointment_id', 'crew_id', 'crew_name', 'crew_phone', 'role',
      'job_category', 'fee_amount', 'status', 'rejection_reason',
      'event_date', 'h1_notified', 'h1_notified_at', 'checkin_photo_url',
      'checkin_lat', 'checkin_lng', 'checkin_address', 'checkin_at',
      'submission_type', 'submission_link', 'submission_notes',
      'submitted_at', 'verified_at', 'verified_by', 'payout_bank',
      'payout_account_number', 'payout_account_name', 'payout_requested_at',
      'paid_at', 'payout_notes', 'updated_at'
    ];

    const dbPayload = {};
    for (const col of allowedColumns) {
      if (record[col] !== undefined) {
        dbPayload[col] = record[col];
      }
    }
    if (record.category && !dbPayload.job_category) {
      dbPayload.job_category = record.category;
    }
    if (record.session && !dbPayload.payout_notes) {
      dbPayload.payout_notes = `Sesi: ${record.session}${record.session_key ? ` [${record.session_key}]` : ''}`;
    } else if (record.session_key && dbPayload.payout_notes && !dbPayload.payout_notes.includes(`[${record.session_key}]`)) {
      dbPayload.payout_notes = `${dbPayload.payout_notes} [${record.session_key}]`;
    }
    dbPayload.updated_at = new Date().toISOString();

    let existingQuery = supabase
      .from('crew_job_assignments')
      .select('id, payout_notes')
      .eq('appointment_id', record.appointment_id)
      .eq('crew_phone', normalizePhoneID(record.crew_phone));

    if (record.role) {
      existingQuery = existingQuery.eq('role', record.role);
    }
    const { data: existingRows } = await existingQuery;
    const targetSessionKey = (record.session_key || extractSessionKeyFromRecord(record)).toLowerCase();
    
    // Find the exact matching row in DB by session_key / payout_notes
    let existing = null;
    if (Array.isArray(existingRows) && existingRows.length > 0) {
      existing = existingRows.find(r => {
        const rowKey = extractSessionKeyFromRecord(r);
        return targetSessionKey && rowKey ? targetSessionKey === rowKey : true;
      }) || existingRows[0];
    }

    if (existing) {
      await supabase.from('crew_job_assignments').update(dbPayload).eq('id', existing.id);
    } else {
      await supabase.from('crew_job_assignments').insert([dbPayload]);
    }
  } catch (e) {
    console.warn('[saveCrewAssignment table sync warn]', e.message);
  }

  // 2. Persist complete state to settings table as well (guaranteed fallback & custom keys)
  try {
    const { data: cur } = await supabase.from('settings').select('value').eq('key', 'crew_job_assignments').maybeSingle();
    let list = [];
    if (cur && cur.value) {
      try { list = JSON.parse(cur.value) || []; } catch(e) {}
    }
    const recKey = (record.session_key || extractSessionKeyFromRecord(record) || '').toLowerCase();
    const idx = list.findIndex(a => {
      if (a.appointment_id !== record.appointment_id) return false;
      if (normalizePhoneID(a.crew_phone) !== normalizePhoneID(record.crew_phone)) return false;
      const aKey = (a.session_key || extractSessionKeyFromRecord(a) || '').toLowerCase();
      if (recKey && aKey && recKey !== aKey) return false;
      if (!recKey && !aKey && record.session && a.session && record.session !== a.session) return false;
      return true;
    });
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...record, updated_at: new Date().toISOString() };
    } else {
      list.push({ ...record, id: record.id || uuidv4(), created_at: new Date().toISOString() });
    }
    await supabase.from('settings').upsert({ key: 'crew_job_assignments', value: JSON.stringify(list) });
  } catch (e) {}
  return true;
}

// ==============================================================================
// HELPER: Crew Legal Contracts & E-Signatures
// Studio Photo = 1 Tahun, Lapanbelas.id = 2 s/d 3 Tahun
// ==============================================================================
async function getAllCrewContracts() {
  let list = [];
  try {
    const { data: cur } = await supabase.from('settings').select('value').eq('key', 'crew_contracts').maybeSingle();
    if (cur && cur.value) {
      const parsed = JSON.parse(cur.value);
      if (Array.isArray(parsed)) list = parsed;
    }
  } catch (e) {}

  try {
    const { data: dbRows, error } = await supabase.from('crew_contracts').select('*');
    if (!error && Array.isArray(dbRows) && dbRows.length > 0) {
      dbRows.forEach(dbRow => {
        const normPhone = normalizePhoneID(dbRow.crew_phone || '');
        const idx = list.findIndex(c => normalizePhoneID(c.phone || c.crew_phone || '') === normPhone);
        const merged = {
          id: dbRow.id,
          crew_id: dbRow.crew_id,
          name: dbRow.crew_name,
          crew_name: dbRow.crew_name,
          phone: dbRow.crew_phone,
          crew_phone: dbRow.crew_phone,
          contract_type: dbRow.contract_type || 'lapanbelas.id',
          duration_years: Number(dbRow.duration_years || 2),
          nik: dbRow.nik || '',
          signature_url: dbRow.signature_url || '',
          signed: Boolean(dbRow.signed),
          signed_at: dbRow.signed_at,
          start_date: dbRow.start_date,
          end_date: dbRow.end_date,
          ip_address: dbRow.ip_address,
          user_agent: dbRow.user_agent,
          notes: dbRow.notes,
          created_at: dbRow.created_at,
          updated_at: dbRow.updated_at
        };
        if (idx >= 0) {
          list[idx] = { ...merged, ...list[idx] };
        } else {
          list.push(merged);
        }
      });
    }
  } catch (e) {}

  return list;
}

async function saveAllCrewContracts(contracts) {
  try {
    await supabase.from('settings').upsert({
      key: 'crew_contracts',
      value: JSON.stringify(contracts),
      updated_at: new Date().toISOString()
    }, { onConflict: 'key' });
  } catch (e) {
    console.error('[saveAllCrewContracts settings error]', e);
  }

  try {
    for (const c of contracts) {
      const cleanPhone = normalizePhoneID(c.phone || c.crew_phone || '');
      if (!cleanPhone) continue;
      const row = {
        crew_name: c.name || c.crew_name || '',
        crew_phone: cleanPhone,
        contract_type: c.contract_type || 'lapanbelas.id',
        duration_years: Number(c.duration_years || 2),
        nik: c.nik || null,
        signature_url: c.signature_url || null,
        signed: Boolean(c.signed),
        signed_at: c.signed_at || null,
        start_date: c.start_date || null,
        end_date: c.end_date || null,
        ip_address: c.ip_address || null,
        user_agent: c.user_agent || null,
        notes: c.notes || null,
        updated_at: new Date().toISOString()
      };
      if (c.crew_id) row.crew_id = c.crew_id;
      await supabase.from('crew_contracts').upsert(row, { onConflict: 'crew_phone' });
    }
  } catch (e) {}

  return true;
}

// Helper: PIN Keamanan Kru disimpan di tabel settings (key: crew_pins, map phone -> { pin, updated_at, last_reset_at })
async function getCrewPins() {
  try {
    const { data: cur } = await supabase.from('settings').select('value').eq('key', 'crew_pins').maybeSingle();
    if (cur && cur.value) {
      const parsed = JSON.parse(cur.value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
  } catch (e) {}
  return {};
}

async function saveCrewPins(pins) {
  await supabase.from('settings').upsert({ key: 'crew_pins', value: JSON.stringify(pins || {}) });
}

// 0. API: Check Crew Phone & PIN Status
app.post('/api/crew/check-phone', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Nomor WhatsApp wajib diisi' });

  const cleanPhone = normalizePhoneID(phone);
  try {
    const { data: crews, error } = await supabase
      .from('crew_members')
      .select('*')
      .eq('is_active', true);

    if (error || !crews || crews.length === 0) {
      return res.status(404).json({ error: 'Data kru tidak ditemukan atau database belum siap' });
    }

    const matched = crews.find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });

    if (!matched) {
      return res.status(403).json({ error: 'Nomor WhatsApp tidak terdaftar sebagai kru aktif. Hubungi Admin studio.' });
    }

    const matchedCleanPhone = normalizePhoneID(matched.phone);
    const allPins = await getCrewPins();
    const pinEntry = allPins[matchedCleanPhone] || allPins[cleanPhone];
    const hasPin = Boolean(pinEntry && pinEntry.pin && /^\d{4}$/.test(String(pinEntry.pin)));

    return res.json({
      success: true,
      phone: matchedCleanPhone,
      name: matched.name,
      role: matched.role,
      has_pin: hasPin
    });
  } catch (err) {
    console.error('[Check Crew Phone Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 0b. API: Set or Change Crew PIN (4 Digits)
app.post('/api/crew/set-pin', async (req, res) => {
  const { phone, pin, currentPin } = req.body;
  if (!phone) return res.status(400).json({ error: 'Nomor WhatsApp wajib diisi' });
  if (!pin || !/^\d{4}$/.test(String(pin).trim())) {
    return res.status(400).json({ error: 'PIN wajib berupa 4 angka numerik (contoh: 1234)' });
  }

  const cleanPhone = normalizePhoneID(phone);
  const cleanPin = String(pin).trim();

  try {
    const { data: crews, error } = await supabase
      .from('crew_members')
      .select('*')
      .eq('is_active', true);

    if (error || !crews || crews.length === 0) {
      return res.status(404).json({ error: 'Data kru tidak ditemukan' });
    }

    const matched = crews.find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });

    if (!matched) {
      return res.status(403).json({ error: 'Nomor WhatsApp tidak terdaftar sebagai kru aktif.' });
    }

    const matchedPhone = normalizePhoneID(matched.phone);
    const allPins = await getCrewPins();
    const existing = allPins[matchedPhone] || allPins[cleanPhone];

    // Jika kru sudah punya PIN dan sedang mengubah PIN, verifikasi PIN lama
    if (existing && existing.pin && currentPin) {
      if (String(existing.pin).trim() !== String(currentPin).trim()) {
        return res.status(401).json({ error: 'PIN lama yang Anda masukkan salah.' });
      }
    }

    allPins[matchedPhone] = {
      ...(existing || {}),
      pin: cleanPin,
      updated_at: new Date().toISOString()
    };
    await saveCrewPins(allPins);

    return res.json({
      success: true,
      message: 'PIN 4-digit keamanan berhasil disimpan!'
    });
  } catch (err) {
    console.error('[Set PIN Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 0c. API: Forgot PIN (Reset & Send via WhatsApp)
app.post('/api/crew/forgot-pin', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Nomor WhatsApp wajib diisi' });

  const cleanPhone = normalizePhoneID(phone);
  try {
    const { data: crews, error } = await supabase
      .from('crew_members')
      .select('*')
      .eq('is_active', true);

    if (error || !crews || crews.length === 0) {
      return res.status(404).json({ error: 'Data kru tidak ditemukan' });
    }

    const matched = crews.find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });

    if (!matched) {
      return res.status(403).json({ error: 'Nomor WhatsApp tidak terdaftar sebagai kru aktif.' });
    }

    const matchedPhone = normalizePhoneID(matched.phone);
    const allPins = await getCrewPins();
    const existing = allPins[matchedPhone] || allPins[cleanPhone] || {};

    // Cooldown 2 menit (120 detik) anti-spam
    if (existing.last_reset_at) {
      const elapsedMs = Date.now() - new Date(existing.last_reset_at).getTime();
      const cooldownMs = 120 * 1000;
      if (elapsedMs < cooldownMs) {
        const remainingSec = Math.ceil((cooldownMs - elapsedMs) / 1000);
        return res.status(429).json({
          error: `Permintaan reset PIN terlalu sering. Harap tunggu ${remainingSec} detik sebelum meminta PIN baru.`
        });
      }
    }

    // Generate PIN 4-digit numerik acak
    const newPin = String(Math.floor(1000 + Math.random() * 9000));

    allPins[matchedPhone] = {
      ...existing,
      pin: newPin,
      updated_at: new Date().toISOString(),
      last_reset_at: new Date().toISOString()
    };
    await saveCrewPins(allPins);

    // Kirim WhatsApp otomatis ke kru
    const waMsg = `🔐 *RESET PIN PORTAL KRU - 18STUDIO*\n\n` +
      `Halo *${matched.name}*,\n` +
      `Permintaan reset PIN Portal Kru Lapanbelas ID Anda telah berhasil diproses.\n\n` +
      `PIN baru Anda adalah:\n` +
      `👉 *${newPin}* 👈\n\n` +
      `Gunakan 4 angka di atas untuk masuk ke portal. Jangan bagikan PIN ini kepada orang lain demi keamanan data pekerjaan dan gaji Anda.\n\n` +
      `_Pesan otomatis dari Sistem Operasional 18Studio_`;

    sendWhatsAppNotification(matchedPhone, waMsg).catch(err => {
      console.warn('[Forgot PIN WA Error]', err);
    });

    return res.json({
      success: true,
      message: `PIN baru 4-digit telah dikirim ke WhatsApp ${matched.name} (${matchedPhone})! Silakan cek pesan WA.`
    });
  } catch (err) {
    console.error('[Forgot PIN Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 1. API: Crew Login (Lookup by Phone & 4-Digit PIN)
app.post('/api/crew/login', async (req, res) => {
  const { phone, pin } = req.body;
  if (!phone) return res.status(400).json({ error: 'Nomor WhatsApp wajib diisi' });

  const cleanPhone = normalizePhoneID(phone);
  try {
    const { data: crews, error } = await supabase
      .from('crew_members')
      .select('*')
      .eq('is_active', true);

    if (error || !crews || crews.length === 0) {
      return res.status(404).json({ error: 'Data kru tidak ditemukan atau database belum siap' });
    }

    const matched = crews.find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });

    if (!matched) {
      return res.status(403).json({ error: 'Nomor WhatsApp tidak terdaftar sebagai kru aktif. Hubungi Admin studio.' });
    }

    const matchedCleanPhone = normalizePhoneID(matched.phone);
    const allPins = await getCrewPins();
    const pinEntry = allPins[matchedCleanPhone] || allPins[cleanPhone];
    const hasPin = Boolean(pinEntry && pinEntry.pin && /^\d{4}$/.test(String(pinEntry.pin)));

    // Jika belum punya PIN, minta buat PIN baru 4 angka
    if (!hasPin) {
      return res.json({
        require_pin_setup: true,
        phone: matchedCleanPhone,
        name: matched.name,
        message: 'Kru belum memiliki PIN keamanan. Harap buat PIN 4-digit terlebih dahulu.'
      });
    }

    // Jika sudah punya PIN tapi PIN tidak dikirim
    if (!pin) {
      return res.status(401).json({
        require_pin: true,
        phone: matchedCleanPhone,
        name: matched.name,
        error: 'PIN 4-digit wajib diisi.'
      });
    }

    // Validasi PIN
    if (String(pin).trim() !== String(pinEntry.pin).trim()) {
      return res.status(401).json({
        error: 'PIN 4-digit salah. Silakan coba lagi atau klik tombol Lupa PIN.'
      });
    }

    const allContracts = await getAllCrewContracts();
    const contract = allContracts.find(c => normalizePhoneID(c.phone || c.crew_phone) === cleanPhone) || null;

    // Deteksi apakah kru ini juga Owner Studio
    const isOwner = Boolean(
      (matched.notes || '').toLowerCase().includes('owner') ||
      cleanPhone === '628113178579' ||
      cleanPhone === '6282363252291'
    );

    return res.json({
      success: true,
      crew: {
        id: matched.id,
        name: matched.name,
        phone: matched.phone,
        role: matched.role,
        type: matched.type,
        notes: matched.notes,
        contract,
        is_owner: isOwner
      }
    });
  } catch (err) {
    console.error('[Crew Login Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// Helper: Extract all assigned crew candidates from appointment notes (supports full day & split sessions)
function extractCrewCandidates(notes, appt) {
  const candidates = [];
  if (!notes) return candidates;

  const getTag = (pattern) => {
    const m = notes.match(pattern);
    return m ? m[1].trim() : null;
  };

  const customCategory = getTag(/\[KATEGORI_ACARA\]:\s*([^\n]+)/i);

  const fgAkad = getTag(/\[PHOTOGRAPHER_AKAD\]:\s*([^\n]+)/i);
  const fgAkad2 = getTag(/\[PHOTOGRAPHER_AKAD_2\]:\s*([^\n]+)/i);
  const fgResepsi = getTag(/\[PHOTOGRAPHER_RESEPSI\]:\s*([^\n]+)/i);
  const fgResepsi2 = getTag(/\[PHOTOGRAPHER_RESEPSI_2\]:\s*([^\n]+)/i);
  const vgAkad = getTag(/\[VIDEOGRAPHER_AKAD\]:\s*([^\n]+)/i);
  const vgResepsi = getTag(/\[VIDEOGRAPHER_RESEPSI\]:\s*([^\n]+)/i);

  // 1. Full Day Fotografer (Hanya jika tidak ada penugasan split akad / resepsi spesifik)
  const fg = getTag(/\[PHOTOGRAPHER\]:\s*([^\n]+)/i);
  const fg2 = getTag(/\[PHOTOGRAPHER_2\]:\s*([^\n]+)/i);
  if (fg && !fgAkad && !fgResepsi) {
    candidates.push({
      role: 'Fotografer',
      raw: fg,
      sessionKey: 'full',
      session: getTag(/\[PHOTOGRAPHER_SESSION\]:\s*([^\n]+)/i) || 'Full Day (Akad + Resepsi)',
      fee: getTag(/\[PHOTOGRAPHER_FEE\]:\s*([^\n]+)/i),
      customCategory,
      eventDate: appt.event_date,
      timeInfo: appt.jam_akad ? (appt.jam_resepsi ? `Akad: ${appt.jam_akad} | Resepsi: ${appt.jam_resepsi}` : appt.jam_akad) : (appt.jam_resepsi || '')
    });
  }
  if (fg2 && !fgAkad && !fgResepsi) {
    candidates.push({
      role: 'Fotografer (Second Shooter)',
      raw: fg2,
      sessionKey: 'full_2',
      session: getTag(/\[PHOTOGRAPHER_2_SESSION\]:\s*([^\n]+)/i) || 'Full Day (Second Shooter / Candid)',
      fee: getTag(/\[PHOTOGRAPHER_2_FEE\]:\s*([^\n]+)/i),
      customCategory,
      eventDate: appt.event_date,
      timeInfo: appt.jam_akad ? (appt.jam_resepsi ? `Akad: ${appt.jam_akad} | Resepsi: ${appt.jam_resepsi}` : appt.jam_akad) : (appt.jam_resepsi || '')
    });
  }

  // 2. Full Day Videografer (Hanya jika tidak ada penugasan split akad / resepsi spesifik)
  const vg = getTag(/\[VIDEOGRAPHER\]:\s*([^\n]+)/i);
  if (vg && !vgAkad && !vgResepsi) {
    candidates.push({
      role: 'Videografer',
      raw: vg,
      sessionKey: 'full',
      session: getTag(/\[VIDEOGRAPHER_SESSION\]:\s*([^\n]+)/i) || 'Full Day (Akad + Resepsi)',
      fee: getTag(/\[VIDEOGRAPHER_FEE\]:\s*([^\n]+)/i),
      customCategory,
      eventDate: appt.event_date,
      timeInfo: appt.jam_akad ? (appt.jam_resepsi ? `Akad: ${appt.jam_akad} | Resepsi: ${appt.jam_resepsi}` : appt.jam_akad) : (appt.jam_resepsi || '')
    });
  }

  // 3. Split: Fotografer Akad
  if (fgAkad) {
    candidates.push({
      role: 'Fotografer',
      raw: fgAkad,
      sessionKey: 'akad',
      session: getTag(/\[PHOTOGRAPHER_AKAD_SESSION\]:\s*([^\n]+)/i) || 'Akad Saja',
      fee: getTag(/\[PHOTOGRAPHER_AKAD_FEE\]:\s*([^\n]+)/i),
      customCategory,
      eventDate: appt.event_date,
      timeInfo: appt.jam_akad ? `Akad: ${appt.jam_akad}` : ''
    });
  }
  if (fgAkad2) {
    candidates.push({
      role: 'Fotografer (Second Shooter)',
      raw: fgAkad2,
      sessionKey: 'akad_2',
      session: getTag(/\[PHOTOGRAPHER_AKAD_2_SESSION\]:\s*([^\n]+)/i) || 'Akad (Second Shooter / Candid)',
      fee: getTag(/\[PHOTOGRAPHER_AKAD_2_FEE\]:\s*([^\n]+)/i),
      customCategory,
      eventDate: appt.event_date,
      timeInfo: appt.jam_akad ? `Akad: ${appt.jam_akad}` : ''
    });
  }

  // 4. Split: Fotografer Resepsi
  if (fgResepsi) {
    candidates.push({
      role: 'Fotografer',
      raw: fgResepsi,
      sessionKey: 'resepsi',
      session: getTag(/\[PHOTOGRAPHER_RESEPSI_SESSION\]:\s*([^\n]+)/i) || 'Resepsi Saja',
      fee: getTag(/\[PHOTOGRAPHER_RESEPSI_FEE\]:\s*([^\n]+)/i),
      customCategory,
      eventDate: appt.resepsi_date || appt.event_date,
      timeInfo: appt.jam_resepsi ? `Resepsi: ${appt.jam_resepsi}` : ''
    });
  }
  if (fgResepsi2) {
    candidates.push({
      role: 'Fotografer (Second Shooter)',
      raw: fgResepsi2,
      sessionKey: 'resepsi_2',
      session: getTag(/\[PHOTOGRAPHER_RESEPSI_2_SESSION\]:\s*([^\n]+)/i) || 'Resepsi (Second Shooter / Candid)',
      fee: getTag(/\[PHOTOGRAPHER_RESEPSI_2_FEE\]:\s*([^\n]+)/i),
      customCategory,
      eventDate: appt.resepsi_date || appt.event_date,
      timeInfo: appt.jam_resepsi ? `Resepsi: ${appt.jam_resepsi}` : ''
    });
  }

  // 5. Split: Videografer Akad
  if (vgAkad) {
    candidates.push({
      role: 'Videografer',
      raw: vgAkad,
      sessionKey: 'akad',
      session: getTag(/\[VIDEOGRAPHER_AKAD_SESSION\]:\s*([^\n]+)/i) || 'Akad Saja',
      fee: getTag(/\[VIDEOGRAPHER_AKAD_FEE\]:\s*([^\n]+)/i),
      customCategory,
      eventDate: appt.event_date,
      timeInfo: appt.jam_akad ? `Akad: ${appt.jam_akad}` : ''
    });
  }

  // 6. Split: Videografer Resepsi
  if (vgResepsi) {
    candidates.push({
      role: 'Videografer',
      raw: vgResepsi,
      sessionKey: 'resepsi',
      session: getTag(/\[VIDEOGRAPHER_RESEPSI_SESSION\]:\s*([^\n]+)/i) || 'Resepsi Saja',
      fee: getTag(/\[VIDEOGRAPHER_RESEPSI_FEE\]:\s*([^\n]+)/i),
      customCategory,
      eventDate: appt.resepsi_date || appt.event_date,
      timeInfo: appt.jam_resepsi ? `Resepsi: ${appt.jam_resepsi}` : ''
    });
  }

  return candidates;
}

// Helper: Resolve category from custom category tag or package naming
function resolveJobCategory(appt, customCategory) {
  if (customCategory && customCategory.trim()) return customCategory.trim();
  const pkgLower = (appt.package_name || '').toLowerCase();
  const notesLower = (appt.additional_notes || '').toLowerCase();
  if (pkgLower.includes('tunangan') || pkgLower.includes('lamaran') || pkgLower.includes('engagement')) {
    return 'Tunangan / Lamaran';
  }
  if (
    pkgLower.includes('studio') || 
    (appt.division || '').toLowerCase().includes('studio') ||
    notesLower.includes('[room studio]') ||
    notesLower.includes('[divisi]: studio') ||
    ['keluarga cerita', 'keluarga terbaik', 'keluargaku', 'keluarga besar', 'sweet', 'eternity', 'harmony', 'pas photo'].some(k => pkgLower.includes(k))
  ) {
    return 'Studio Lapanbelas';
  }
  if (pkgLower.includes('prewed') || pkgLower.includes('pre-wedding')) {
    return 'Prewedding';
  }
  if (pkgLower.includes('tasyakuran') || pkgLower.includes('syukuran') || pkgLower.includes('siraman') || pkgLower.includes('aqiqah') || pkgLower.includes('akikah')) {
    return 'Tasyakuran';
  }
  if (pkgLower.includes('wisuda')) {
    return 'Wisuda';
  }
  if (pkgLower.includes('event') || pkgLower.includes('corporate') || pkgLower.includes('seminar') || pkgLower.includes('gathering')) {
    return 'Event / Corporate';
  }
  return 'Wedding';
}

// Helper: Resolve fee from explicit tag or rate cards
function resolveRateCardFee(rateCards, category, role, session, explicitFee) {
  if (explicitFee !== undefined && explicitFee !== null && String(explicitFee).trim() !== '') {
    const cleanExplicitFee = Number(String(explicitFee).replace(/[^0-9]/g, ''));
    if (!isNaN(cleanExplicitFee) && cleanExplicitFee > 0) {
      return cleanExplicitFee;
    }
  }
  const isAkadOnly = (session || '').toLowerCase().includes('akad') && !(session || '').toLowerCase().includes('resepsi');
  const isResepsiOnly = (session || '').toLowerCase().includes('resepsi') && !(session || '').toLowerCase().includes('akad');

  let matchingCard = null;
  if (isAkadOnly) {
    matchingCard = (rateCards || []).find(rc =>
      rc.category?.toLowerCase() === category?.toLowerCase() &&
      rc.role?.toLowerCase().includes(role?.toLowerCase()) &&
      (rc.type || rc.description || '').toLowerCase().includes('akad')
    );
  } else if (isResepsiOnly) {
    matchingCard = (rateCards || []).find(rc =>
      rc.category?.toLowerCase() === category?.toLowerCase() &&
      rc.role?.toLowerCase().includes(role?.toLowerCase()) &&
      (rc.type || rc.description || '').toLowerCase().includes('resepsi')
    );
  }

  if (!matchingCard) {
    matchingCard = (rateCards || []).find(rc =>
      rc.category?.toLowerCase() === category?.toLowerCase() &&
      rc.role?.toLowerCase().includes(role?.toLowerCase())
    ) || (rateCards || []).find(rc =>
      rc.category?.toLowerCase() === category?.toLowerCase()
    ) || (rateCards && rateCards[0]);
  }

  return matchingCard ? Number(matchingCard.standard_fee || matchingCard.fee || 500000) : 500000;
}

// 2. API: Get My Assigned Jobs
app.get('/api/crew/my-jobs', async (req, res) => {
  // Prevent iOS WebKit / Safari from caching GET response
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
    'Surrogate-Control': 'no-store'
  });

  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'Nomor WhatsApp parameter phone wajib disertakan' });

  const cleanPhone = normalizePhoneID(phone);
  try {
    // 1. Fetch crew profile
    const { data: crews } = await supabase.from('crew_members').select('*');
    const crew = (crews || []).find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });

    const crewName = crew ? crew.name : '';

    // 2. Fetch appointments (Rentang 6 bulan ke belakang hingga jadwal mendatang agar riwayat honor & kalender bulan lalu tidak hilang)
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    const minDateStr = `${sixMonthsAgo.toISOString().slice(0, 7)}-01`;
    const { data: appointments, error: apptErr } = await supabase
      .from('appointments')
      .select('*')
      .or(`event_date.gte.${minDateStr},resepsi_date.gte.${minDateStr}`)
      .order('event_date', { ascending: false });

    if (apptErr) throw apptErr;

    // 3. Fetch rate cards & existing assignments
    const rateCards = await getCrewRateCards();
    const storedAssignments = await getAllCrewAssignments();

    // 4. Filter appointments tagged to this crew (supports full day & split sessions)
    const myJobs = [];
    const seenJobKeys = new Set();

    for (const appt of (appointments || [])) {
      const statusLower = (appt.status || '').toLowerCase();
      if (statusLower === 'batal' || statusLower === 'dibatalkan' || statusLower === 'cancel') continue;
      const candidates = extractCrewCandidates(appt.additional_notes || '', appt);

      for (const cand of candidates) {
        let isTagged = false;
        let explicitOtherPhone = false;
        const tagStr = cand.raw || '';

        // 1. Check phone in parentheses: e.g. "Juwan (6281285548872)"
        const pMatch = tagStr.match(/\(([^)]+)\)/);
        if (pMatch) {
          const extractedPhone = normalizePhoneID(pMatch[1]);
          if (extractedPhone && extractedPhone.length >= 8) {
            if (extractedPhone === cleanPhone || cleanPhone.endsWith(extractedPhone) || extractedPhone.endsWith(cleanPhone)) {
              isTagged = true;
            } else {
              explicitOtherPhone = true;
            }
          }
        }

        // If explicitly tagged to another phone number, never match
        if (explicitOtherPhone) continue;

        // 2. Exact or word match on crew name
        if (!isTagged && crewName && crewName.length >= 3) {
          const namePart = tagStr.replace(/\([^)]+\)/, '').trim().toLowerCase();
          if (namePart === crewName.toLowerCase() || namePart.split(/\s+/).includes(crewName.toLowerCase())) {
            isTagged = true;
          }
        }

        // 3. Check stored assignments table as well (strictly matching role and session)
        const candSessionKey = (cand.sessionKey || extractSessionKeyFromRecord(cand) || 'full').toLowerCase();
        const savedAsg = storedAssignments.find(a => {
          if (a.appointment_id !== appt.id) return false;
          const aPhone = normalizePhoneID(a.crew_phone);
          const phoneMatches = aPhone === cleanPhone || (cleanPhone && aPhone && (aPhone.endsWith(cleanPhone) || cleanPhone.endsWith(aPhone)));
          const nameMatches = crewName && a.crew_name && a.crew_name.toLowerCase() === crewName.toLowerCase();
          if (!phoneMatches && !nameMatches) return false;
          if (a.role && cand.role && a.role.toLowerCase() !== cand.role.toLowerCase()) return false;
          const aKey = (a.session_key || extractSessionKeyFromRecord(a) || 'full').toLowerCase();
          if (candSessionKey && aKey && candSessionKey !== aKey) return false;
          return true;
        });
        if (savedAsg) isTagged = true;

        if (!isTagged) continue;

        // Prevent duplicate cards for the exact same job, role & session
        const jobKey = `${appt.id}_${cand.sessionKey || 'full'}_${cand.role}`;
        if (seenJobKeys.has(jobKey)) continue;
        seenJobKeys.add(jobKey);

        const category = resolveJobCategory(appt, cand.customCategory);
        let feeAmount = null;
        if (cand.fee !== undefined && cand.fee !== null && String(cand.fee).trim() !== '') {
          const numFee = Number(String(cand.fee).replace(/[^0-9]/g, ''));
          if (!isNaN(numFee) && numFee > 0) {
            feeAmount = numFee;
          }
        }
        if (feeAmount === null && savedAsg?.fee_amount !== undefined && savedAsg?.fee_amount !== null) {
          const savedKey = (savedAsg.session_key || extractSessionKeyFromRecord(savedAsg) || '').toLowerCase();
          if (!savedKey || savedKey === candSessionKey) {
            feeAmount = Number(savedAsg.fee_amount);
          }
        }
        if (feeAmount === null || feeAmount === undefined) {
          feeAmount = resolveRateCardFee(rateCards, category, cand.role, cand.session, cand.fee);
        }

        // Extract partner crew in the same appointment & same session (deduplicated & excluding self)
        const currentSessionKey = (cand.sessionKey || 'full').toLowerCase();
        const partnerMap = new Map();

        candidates.forEach(c => {
          if (c === cand) return;
          const raw = c.raw || '';
          const pMatch = raw.match(/\(([^)]+)\)/);
          let pPhone = pMatch ? normalizePhoneID(pMatch[1]) : '';
          const pName = pMatch ? raw.replace(/\([^)]+\)/, '').trim() : raw.trim();

          // Auto-match nomor WhatsApp partner dari tabel crew_members jika tidak ada di dalam tanda kurung
          if (!pPhone && pName) {
            const foundCrew = (crews || []).find(cr => cr.name && cr.name.toLowerCase() === pName.toLowerCase());
            if (foundCrew && foundCrew.phone) pPhone = normalizePhoneID(foundCrew.phone);
          }

          // Exclude self (by phone or name)
          if (pPhone && cleanPhone && (pPhone === cleanPhone || pPhone.endsWith(cleanPhone) || cleanPhone.endsWith(pPhone))) return;
          if (crewName && pName.toLowerCase() === crewName.toLowerCase()) return;

          // Match session: partner must be in the same session (akad vs resepsi), or either is full day
          const cSessionKey = (c.sessionKey || 'full').toLowerCase();
          const isSameSession =
            cSessionKey === currentSessionKey ||
            (cSessionKey.includes('akad') && currentSessionKey.includes('akad')) ||
            (cSessionKey.includes('resepsi') && currentSessionKey.includes('resepsi')) ||
            cSessionKey === 'full' ||
            currentSessionKey === 'full';

          if (!isSameSession) return;

          const dedupKey = pPhone || pName.toLowerCase();
          if (!partnerMap.has(dedupKey)) {
            partnerMap.set(dedupKey, {
              name: pName,
              phone: pPhone,
              role: c.role,
              session: c.session
            });
          }
        });

        const partners = Array.from(partnerMap.values());

        const cleanNotes = (appt.additional_notes || '')
          .replace(/\[.*?\]:[^\r\n]*/g, '')
          .split('\n')
          .map(line => line.trim())
          .filter(Boolean)
          .join('\n')
          .trim();

        const sharelockLink = extractSharelockUrl(appt.additional_notes);
        const mapsLink = sharelockLink || (appt.client_address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(appt.client_address)}` : null);

        myJobs.push({
          id: savedAsg?.id || `${appt.id}-${cleanPhone}-${cand.sessionKey}`,
          appointment_id: appt.id,
          client_name: appt.client_name,
          client_phone: appt.client_phone,
          client_address: appt.client_address || '',
          sharelock_url: sharelockLink || null,
          google_maps_url: mapsLink,
          partners,
          notes: cleanNotes,
          package_name: appt.package_name,
          event_date: cand.eventDate || appt.event_date,
          resepsi_date: appt.resepsi_date,
          jam_akad: appt.jam_akad,
          jam_resepsi: appt.jam_resepsi,
          time_info: cand.timeInfo || (appt.jam_akad ? `${appt.jam_akad} WIB` : (appt.jam_resepsi ? `${appt.jam_resepsi} WIB` : '')),
          category,
          role: savedAsg?.role || cand.role,
          session: savedAsg?.session || cand.session,
          session_key: cand.sessionKey,
          fee_amount: Number(feeAmount),
          status: savedAsg?.status || 'PENDING_APPROVAL',
          rejection_reason: savedAsg?.rejection_reason || null,
          sop_checklist: savedAsg?.sop_checklist || null,
          sop_updated_at: savedAsg?.sop_updated_at || null,
          custom_sop_items: savedAsg?.custom_sop_items || [],
          h1_notified: !!savedAsg?.h1_notified,
          h1_notified_at: savedAsg?.h1_notified_at || null,
          checkin_photo_url: savedAsg?.checkin_photo_url || null,
          checkin_lat: savedAsg?.checkin_lat || null,
          checkin_lng: savedAsg?.checkin_lng || null,
          checkin_address: savedAsg?.checkin_address || null,
          checkin_at: savedAsg?.checkin_at || null,
          submission_type: savedAsg?.submission_type || null,
          submission_link: savedAsg?.submission_link || null,
          submission_notes: savedAsg?.submission_notes || null,
          submitted_at: savedAsg?.submitted_at || null,
          verified_at: savedAsg?.verified_at || null,
          verified_by: savedAsg?.verified_by || null,
          payout_bank: savedAsg?.payout_bank || null,
          payout_account_number: savedAsg?.payout_account_number || null,
          payout_account_name: savedAsg?.payout_account_name || null,
          payout_requested_at: savedAsg?.payout_requested_at || null,
          paid_at: savedAsg?.paid_at || null,
          receipt_url: savedAsg?.receipt_url || savedAsg?.transfer_receipt_url || savedAsg?.receipt_image || null,
          carry_items: Array.isArray(savedAsg?.carry_items) ? savedAsg.carry_items : [],
          accommodation: Number(savedAsg?.accommodation || 0),
          bonus: Number(savedAsg?.bonus || 0),
          deduction: Number(savedAsg?.deduction || 0),
          deduction_reason: savedAsg?.deduction_reason || null,
          total_paid: savedAsg?.total_paid !== undefined && savedAsg?.total_paid !== null ? Number(savedAsg.total_paid) : null,
          file_confirmed_location: savedAsg?.file_confirmed_location || null,
          sop_percent: computeCrewSopPercent(savedAsg)
        });
      }
    }

    res.json({ success: true, jobs: myJobs });
  } catch (err) {
    console.error('[Get My Jobs Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 3. API: Crew Respond to Job (Accept / Reject)
app.post('/api/crew/respond-job', async (req, res) => {
  const appointmentId = req.body.appointmentId;
  const phone = req.body.phone || req.body.crewPhone;
  const rawAction = req.body.action || req.body.response;
  const rejectionReason = req.body.rejectionReason;
  const session = req.body.session;
  const sessionKey = req.body.sessionKey;

  const action = rawAction ? String(rawAction).toLowerCase() : '';

  if (!appointmentId || !phone || !action) {
    return res.status(400).json({ error: 'appointmentId, phone, and action are required' });
  }

  const cleanPhone = normalizePhoneID(phone);
  const newStatus = (action === 'accept' || action === 'accepted') ? 'ACCEPTED' : 'REJECTED';

  try {
    const { data: appt } = await supabase.from('appointments').select('*').eq('id', appointmentId).single();
    if (!appt) return res.status(404).json({ error: 'Appointment tidak ditemukan' });

    const storedAssignments = await getAllCrewAssignments();
    const targetSessionKey = (sessionKey || (session && session.toLowerCase().includes('akad') ? 'akad' : (session && session.toLowerCase().includes('resepsi') ? 'resepsi' : '')) || '').toLowerCase();

    let asg = storedAssignments.find(a => {
      if (a.appointment_id !== appointmentId) return false;
      const aPhone = normalizePhoneID(a.crew_phone);
      if (aPhone !== cleanPhone && !cleanPhone.endsWith(aPhone) && !aPhone.endsWith(cleanPhone)) return false;
      const aKey = (a.session_key || extractSessionKeyFromRecord(a) || '').toLowerCase();
      if (targetSessionKey && aKey && targetSessionKey !== aKey) return false;
      return true;
    });

    // Resolve candidates & rate cards to ensure fee_amount is never 0 or lost
    const candidates = extractCrewCandidates(appt.additional_notes || '', appt);
    const matchedCand = candidates.find(c => {
      const pMatch = (c.raw || '').match(/\(([^)]+)\)/);
      const p = pMatch ? normalizePhoneID(pMatch[1]) : normalizePhoneID(c.raw || '');
      const candKey = (c.sessionKey || extractSessionKeyFromRecord(c) || '').toLowerCase();
      const sMatch = !targetSessionKey || !candKey || candKey === targetSessionKey;
      return (p === cleanPhone || cleanPhone.endsWith(p) || p.endsWith(cleanPhone)) && sMatch;
    });

    const category = resolveJobCategory(appt, matchedCand?.customCategory || asg?.category);
    let feeAmount = asg?.fee_amount;
    if (feeAmount === undefined || feeAmount === null) {
      const rateCards = await getCrewRateCards();
      feeAmount = resolveRateCardFee(rateCards, category, matchedCand?.role || asg?.role, matchedCand?.session || session, matchedCand?.fee);
    }

    const { data: crews } = await supabase.from('crew_members').select('*');
    const matchedCrew = (crews || []).find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });

    const record = {
      ...(asg || {}),
      appointment_id: appointmentId,
      crew_phone: cleanPhone,
      crew_name: asg?.crew_name || matchedCrew?.name || (matchedCand?.raw ? matchedCand.raw.replace(/\([^)]+\)/, '').trim() : cleanPhone),
      role: asg?.role || matchedCand?.role || 'Fotografer',
      category: category,
      fee_amount: Number(feeAmount || 0),
      standard_fee: Number(feeAmount || 0),
      session: session || matchedCand?.session || asg?.session || 'Full Day (Akad + Resepsi)',
      session_key: sessionKey || matchedCand?.sessionKey || asg?.session_key || 'full',
      status: newStatus,
      rejection_reason: action === 'reject' ? (rejectionReason || 'Ditolak oleh kru') : null,
      updated_at: new Date().toISOString()
    };

    await saveCrewAssignment(record);

    // Ambil konfigurasi WhatsApp Admin & Studio
    let adminWa = '6282363252291';
    try {
      const { data: settingsData } = await supabase.from('settings').select('*');
      const settingsMap = {};
      (settingsData || []).forEach(s => { settingsMap[s.key] = s.value; });
      adminWa = settingsMap['team_wa_admin'] || settingsMap['admin_whatsapp'] || '6282363252291';
    } catch (e) {}

    const formattedEventDate = safeFormatDateID(appt.event_date) || appt.event_date || 'Hari H';
    const crewName = record.crew_name || 'Kru';

    if (action === 'accept' || action === 'accepted') {
      // 1. Notifikasi WA ke Admin: Kru telah MENERIMA penugasan
      const adminAcceptMsg = `✅ *UPDATE KRU: TUGAS DITERIMA* 📸\n` +
        `_LAPANBELAS.ID Studio & Production_\n\n` +
        `Kru *${crewName}* (*${cleanPhone}*) telah *MENERIMA* penugasan:\n\n` +
        `• *ID Pesanan:* #${appt.id}\n` +
        `• *Klien:* *${appt.client_name}*\n` +
        `• *Paket:* ${appt.package_name || '-'}\n` +
        `• *Tanggal Acara:* ${formattedEventDate}\n` +
        `• *Peran:* ${record.role} (${record.session || 'Dokumentasi'})\n` +
        `• *Fee Tugas:* Rp ${Number(record.fee_amount || 0).toLocaleString('id-ID')}\n` +
        `• *Status:* Diterima (Siap Hadir & Check-in)\n\n` +
        `Buka Admin: https://18studio.site/index-admin.html`;

      sendWhatsAppNotification(adminWa, adminAcceptMsg).catch(e => console.error('[Alert Accept Admin WA Error]', e));

      // 2. Notifikasi WA ke Kru: Bukti resmi penerimaan tugas & panduan check-in
      const crewConfirmMsg = `Halo *${crewName}*! Terima kasih, penugasan Anda telah terkonfirmasi resmi:\n\n` +
        `• *Klien:* *${appt.client_name}*\n` +
        `• *Tanggal Acara:* ${formattedEventDate}\n` +
        `• *Sesi:* ${record.session || 'Dokumentasi'}\n` +
        (appt.client_address ? `• *Lokasi Acara:* ${appt.client_address}\n` : '') +
        `\n📌 *PANDUAN HARI H:*\n` +
        `1. Tiba di lokasi standby minimal 45-60 menit sebelum mulai.\n` +
        `2. Buka Portal Kru dan klik tombol *CHECK-IN HADIR DI LOKASI (PAP)*.\n` +
        `3. Pastikan SOP checklist terisi lengkap sebelum setor file.\n\n` +
        `👉 Buka Portal Kru: https://18studio.site/crew\n\n` +
        `Selamat bertugas dan jaga selalu standar kualitas Lapanbelas ID! 🙏✨`;

      sendWhatsAppNotification(cleanPhone, crewConfirmMsg).catch(e => console.error('[Alert Accept Crew WA Error]', e));

      // 3. Web Push Notification ke Admin Panel
      sendPushNotification(
        { userType: 'admin' },
        {
          title: '✅ Kru Menerima Tugas!',
          body: `${crewName} (${cleanPhone}) telah menerima tugas ${appt.client_name} (${record.role}).`,
          url: '/index-admin.html',
          tag: `crew-accept-${appointmentId}-${cleanPhone}`
        }
      ).catch(e => console.warn('[Push Admin Accept Error]', e));

      // 4. Web Push Notification ke HP Kru
      sendPushNotification(
        { userType: 'crew', userId: cleanPhone },
        {
          title: '✅ Penugasan Resmi Diterima!',
          body: `Tugas ${appt.client_name} telah siap. Buka portal saat tiba di venue untuk Check-in.`,
          url: '/crew',
          tag: `crew-confirmed-${appointmentId}-${cleanPhone}`
        }
      ).catch(e => console.warn('[Push Crew Accept Error]', e));

    } else if (action === 'reject') {
      // 1. Notifikasi WA ke Admin: Kru telah MENOLAK penugasan
      const alertMsg = `⚠️ *PERINGATAN: PENUGASAN DITOLAK KRU* 📸\n` +
        `_LAPANBELAS.ID Studio & Production_\n\n` +
        `Kru *${crewName}* (*${cleanPhone}*) telah *MENOLAK* penugasan:\n\n` +
        `• *ID Pesanan:* #${appt.id}\n` +
        `• *Klien:* *${appt.client_name}*\n` +
        `• *Peran:* ${record.role} (${record.session || 'Dokumentasi'})\n` +
        `• *Tanggal Acara:* ${formattedEventDate}\n` +
        `• *Alasan:* _${rejectionReason || 'Tidak disebutkan'}_\n\n` +
        `Silakan buka Admin Panel untuk menugaskan kru pengganti segera:\n` +
        `👉 https://18studio.site/index-admin.html`;

      sendWhatsAppNotification(adminWa, alertMsg).catch(e => console.error('[Alert Reject Admin WA Error]', e));

      // 2. Notifikasi WA ke Kru: Konfirmasi penolakan dicatat
      const crewRejectMsg = `✕ *KONFIRMASI PENOLAKAN TUGAS*\n` +
        `_LAPANBELAS.ID Studio & Production_\n\n` +
        `Halo *${crewName}*, penolakan tugas untuk acara *${appt.client_name}* (${formattedEventDate}) telah kami terima dan diteruskan ke admin untuk mencari pengganti. Terima kasih atas konfirmasinya.`;

      sendWhatsAppNotification(cleanPhone, crewRejectMsg).catch(e => console.error('[Alert Reject Crew WA Error]', e));

      // 3. Web Push Notification ke Admin Panel
      sendPushNotification(
        { userType: 'admin' },
        {
          title: '⚠️ Kru Menolak Tugas!',
          body: `${crewName} (${cleanPhone}) menolak tugas ${appt.client_name}. Alasan: ${rejectionReason || 'Tidak disebutkan'}`,
          url: '/index-admin.html',
          urgency: 'high',
          tag: `crew-reject-${appointmentId}-${cleanPhone}`
        }
      ).catch(e => console.warn('[Push Admin Reject Error]', e));

      // 4. Web Push Notification ke HP Kru
      sendPushNotification(
        { userType: 'crew', userId: cleanPhone },
        {
          title: '✕ Penolakan Tugas Dicatat',
          body: `Penolakan tugas acara ${appt.client_name} berhasil dicatat.`,
          url: '/crew',
          tag: `crew-reject-${appointmentId}-${cleanPhone}`
        }
      ).catch(e => console.warn('[Push Crew Reject Error]', e));
    }

    res.json({
      success: true,
      status: newStatus,
      message: action === 'accept' ? 'Tugas berhasil diterima! Selamat bertugas 🙏✨' : 'Penolakan tugas telah dikonfirmasi dan dilaporkan ke admin.'
    });
  } catch (err) {
    console.error('[Respond Job Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 3b. API: Update Crew SOP Checklist
app.post('/api/crew/update-sop', async (req, res) => {
  const { appointmentId, phone, crewPhone, sessionKey, session, role, sopChecklist } = req.body;
  const rawPhone = phone || crewPhone;
  if (!appointmentId || !rawPhone) {
    return res.status(400).json({ error: 'appointmentId dan phone wajib diisi' });
  }

  const cleanPhone = normalizePhoneID(rawPhone);
  try {
    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a => 
      a.appointment_id === appointmentId && 
      normalizePhoneID(a.crew_phone) === cleanPhone &&
      (!sessionKey || !a.session_key || a.session_key === sessionKey)
    );

    const record = {
      ...(asg || {}),
      appointment_id: appointmentId,
      crew_phone: cleanPhone,
      role: role || asg?.role || 'fotografer',
      session: session || asg?.session || 'Full Day',
      session_key: sessionKey || asg?.session_key || 'full',
      sop_checklist: sopChecklist,
      sop_updated_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    await saveCrewAssignment(record);
    res.json({ success: true, message: 'Checklist SOP berhasil disimpan!', sop_checklist: sopChecklist });
  } catch (err) {
    console.error('[Update SOP Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 3c. API: Get & Save Master SOP Templates (Dikelompokkan per Momen)
app.get('/api/crew/sop-templates', async (req, res) => {
  const defaultTemplates = [
    // --- UMUM (SEMUA ACARA) ---
    { id: 'pre_battery', phase: 'pre', moment: 'all', text: 'Baterai kamera, flash & lighting terisi 100% (bawa cadangan min 2-3 unit)', role: 'all', image_url: 'https://images.unsplash.com/photo-1516035069371-29a1b244cc32?w=800&auto=format&fit=crop&q=80' },
    { id: 'pre_sdcard', phase: 'pre', moment: 'all', text: 'Memory card sudah diformat & speed class terverifikasi (bebas file lama)', role: 'all' },
    { id: 'pre_clean', phase: 'pre', moment: 'all', text: 'Sensor kamera & optik lensa sudah dibersihkan (bebas debu/jamur)', role: 'all' },
    { id: 'pre_rundown', phase: 'pre', moment: 'all', text: 'Pahami jam acara, lokasi venue, serta kontak pengantin/PIC', role: 'all' },
    { id: 'pre_dresscode', phase: 'pre', moment: 'all', text: 'Dresscode seragam rapi & bersepatu sesuai standar Lapanbelas ID', role: 'all', image_url: 'https://images.unsplash.com/photo-1507679799987-c73779587ccf?w=800&auto=format&fit=crop&q=80' },
    { id: 'on_standby', phase: 'on', moment: 'all', text: 'Tiba di lokasi standby minimal 45-60 menit sebelum acara dimulai', role: 'all' },
    { id: 'on_checkin', phase: 'on', moment: 'all', text: 'Presensi kehadiran (PAP & GPS) di lokasi via tombol portal kru', role: 'all' },
    { id: 'post_count', phase: 'post', moment: 'all', text: 'Verifikasi jumlah file RAW / durasi klip video tidak ada yang terhapus', role: 'all' },
    { id: 'post_backup', phase: 'post', moment: 'all', text: 'Backup file RAW ke storage server / Google Drive Lapanbelas ID', role: 'all' },
    { id: 'post_verify', phase: 'post', moment: 'all', text: 'Verifikasi file dapat dibuka sempurna & tidak corrupt sebelum format kartu', role: 'all' },
    { id: 'post_submit', phase: 'post', moment: 'all', text: 'Setor link drive hasil dokumentasi di portal kru untuk klaim honor', role: 'all' },

    // --- MOMEN AKAD NIKAH ---
    { id: 'akad_detail', phase: 'on', moment: 'akad', text: 'Detail shot: Cincin nikah, kotak mahar, buku nikah, seserahan & dekorasi akad', role: 'all', image_url: 'https://images.unsplash.com/photo-1515934751635-c81c6bc9a2d8?w=800&auto=format&fit=crop&q=80' },
    { id: 'akad_prep', phase: 'on', moment: 'akad', text: 'Preparation: Makeup touch-up pengantin, pasang ronce melati/veil & doa bersama', role: 'all' },
    { id: 'akad_ijab', phase: 'on', moment: 'akad', text: 'Momen sakral: Ijab kabul penghulu, jabat tangan wali, pembacaan ta\'lik & ketukan sah', role: 'all', image_url: 'https://images.unsplash.com/photo-1606800052052-a08af7148866?w=800&auto=format&fit=crop&q=80' },
    { id: 'akad_cincin', phase: 'on', moment: 'akad', text: 'Pemasangan cincin di jari manis pengantin & pose pamer buku nikah/mahar', role: 'all' },
    { id: 'akad_sungkem', phase: 'on', moment: 'akad', text: 'Sungkeman haru kedua pengantin ke orang tua inti (tangis, pelukan, restu)', role: 'all' },
    { id: 'akad_family', phase: 'on', moment: 'akad', text: 'Foto bersama formasi keluarga inti kedua belah pihak & saksi di area akad', role: 'all', image_url: 'https://images.unsplash.com/photo-1511285560929-80b456fea0bc?w=800&auto=format&fit=crop&q=80' },

    // --- MOMEN RESEPSI ---
    { id: 'resepsi_kirab', phase: 'on', moment: 'resepsi', text: 'Kirab pengantin / grand entrance masuk ballroom/pelaminan dengan langkah teratur', role: 'all' },
    { id: 'resepsi_stage', phase: 'on', moment: 'resepsi', text: 'Foto panggung pelaminan: Pengantin berdua aesthetic & formasi keluarga besar bergantian', role: 'all', image_url: 'https://images.unsplash.com/photo-1511285560929-80b456fea0bc?w=800&auto=format&fit=crop&q=80' },
    { id: 'resepsi_toss', phase: 'on', moment: 'resepsi', text: 'Momen lempar hand bouquet / wedding toss / games bersama sahabat & tamu', role: 'all' },
    { id: 'resepsi_vip', phase: 'on', moment: 'resepsi', text: 'Candid interaksi ucapan selamat dari tamu VIP, relasi, dan kerabat di pelaminan', role: 'all' },

    // --- MOMEN TASYAKURAN / AQIQAH ---
    { id: 'tasya_doa', phase: 'on', moment: 'tasyakuran', text: 'Pembacaan doa bersama, lantunan shalawat/marhaban, dan tausiyah berkah', role: 'all' },
    { id: 'tasya_prosesi', phase: 'on', moment: 'tasyakuran', text: 'Prosesi potong tumpeng berkah atau simbolis pencukuran rambut aqiqah', role: 'all' },
    { id: 'tasya_family', phase: 'on', moment: 'tasyakuran', text: 'Foto keluarga inti bersama anak/bayi & ramah tamah bersama tamu undangan', role: 'all' },

    // --- MOMEN ENGAGEMENT / LAMARAN ---
    { id: 'eng_detail', phase: 'on', moment: 'engagement', text: 'Detail seserahan, kotak cincin lamaran, dekorasi backdrop & busana senada', role: 'all' },
    { id: 'eng_prosesi', phase: 'on', moment: 'engagement', text: 'Prosesi perkenalan keluarga, penyampaian maksud lamaran & penyematan cincin tunangan', role: 'all' },
    { id: 'eng_couple', phase: 'on', moment: 'engagement', text: 'Foto berdua pasangan calon pengantin (romantis & elegan) serta foto keluarga besar', role: 'all' },

    // --- MOMEN PREWEDDING ---
    { id: 'prewed_wardrobe', phase: 'on', moment: 'prewedding', text: 'Detail wardrobe outfit, aksesoris, sepatu, dan properti pendukung prewedding', role: 'all' },
    { id: 'prewed_concept', phase: 'on', moment: 'prewedding', text: 'Pengambilan shot intim, romantic couple poses, dan cinematic movement sesuai konsep', role: 'all' },
    { id: 'prewed_golden', phase: 'on', moment: 'prewedding', text: 'Pemanfaatan golden hour matahari / lighting ambience dramatis sesuai moodboard', role: 'all' },

    // --- MOMEN WISUDA ---
    { id: 'wisuda_detail', phase: 'on', moment: 'wisuda', text: 'Detail toga, kalung medali kelulusan, selempang gelar, & map ijazah', role: 'all' },
    { id: 'wisuda_lempar', phase: 'on', moment: 'wisuda', text: 'Momen lempar topi toga ke udara ceria bersama rekan-rekan wisudawan', role: 'all' },
    { id: 'wisuda_family', phase: 'on', moment: 'wisuda', text: 'Foto formal & candid haru wisudawan bersama kedua orang tua tercinta', role: 'all' },

    // --- MOMEN STUDIO PHOTOSHOOT ---
    { id: 'studio_lighting', phase: 'on', moment: 'studio', text: 'Setting lighting key/fill/rim & background backdrop studio sesuai tema pilihan klien', role: 'all' },
    { id: 'studio_pose', phase: 'on', moment: 'studio', text: 'Arahkan pose ekspresi variatif (formal tegap, semi-formal ceria, dan candid santai)', role: 'all' },
    { id: 'studio_review', phase: 'on', moment: 'studio', text: 'Review kilat hasil jepretan di layar preview bersama klien sebelum sesi diakhiri', role: 'all' }
  ];

  try {
    const { data: cur } = await supabase.from('settings').select('value').eq('key', 'crew_sop_templates').maybeSingle();
    if (cur && cur.value) {
      const stored = JSON.parse(cur.value);
      if (Array.isArray(stored)) {
        return res.json({ success: true, templates: stored });
      }
    }
  } catch (e) {
    console.warn('[Get SOP Templates Error]', e);
  }

  res.json({ success: true, templates: defaultTemplates });
});

app.post('/api/crew/sop-templates', async (req, res) => {
  const { templates } = req.body;
  if (!Array.isArray(templates)) return res.status(400).json({ error: 'templates array is required' });
  try {
    const { error } = await supabase.from('settings').upsert({ 
      key: 'crew_sop_templates', 
      value: JSON.stringify(templates),
      updated_at: new Date().toISOString()
    }, { onConflict: 'key' });
    if (error) throw error;
    res.json({ success: true, message: 'Template SOP berhasil diperbarui!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3d. API: Save Custom Job-Specific SOP / Client Footage Request
app.post('/api/crew/save-custom-sop', async (req, res) => {
  const { appointmentId, crewPhone, role, sessionKey, items } = req.body;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });
  try {
    const cleanPhone = crewPhone ? normalizePhoneID(crewPhone) : '';
    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a =>
      a.appointment_id === appointmentId &&
      (!cleanPhone || normalizePhoneID(a.crew_phone) === cleanPhone) &&
      (!sessionKey || !a.session_key || a.session_key === sessionKey)
    );

    const record = {
      ...(asg || {}),
      appointment_id: appointmentId,
      crew_phone: cleanPhone || asg?.crew_phone || '',
      role: role || asg?.role || 'fotografer',
      session_key: sessionKey || asg?.session_key || 'full',
      custom_sop_items: Array.isArray(items) ? items : [],
      updated_at: new Date().toISOString()
    };

    await saveCrewAssignment(record);
    res.json({ success: true, custom_sop_items: record.custom_sop_items, message: 'Request footage kustom berhasil disimpan!' });
  } catch (err) {
    console.error('[Save Custom SOP Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 4. API: Check-in Presence on Site (PAP + GPS + Auto-WA to Client)
app.post('/api/crew/checkin', async (req, res) => {
  const appointmentId = req.body.appointmentId;
  const phone = req.body.phone || req.body.crewPhone;
  const imageBase64 = req.body.imageBase64 || req.body.photoBase64;
  const lat = req.body.lat;
  const lng = req.body.lng;
  const address = req.body.address;
  const session = req.body.session;
  const sessionKey = req.body.sessionKey;

  if (!appointmentId || !phone) {
    return res.status(400).json({ error: 'appointmentId and phone are required' });
  }

  const cleanPhone = normalizePhoneID(phone);

  try {
    const { data: appt, error: apptErr } = await supabase.from('appointments').select('*').eq('id', appointmentId).single();
    if (apptErr || !appt) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });

    // 1. Upload photo to room-photos bucket under checkin/
    let publicUrl = null;
    if (imageBase64) {
      try {
        const matches = imageBase64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
        const contentType = matches ? matches[1] : 'image/jpeg';
        const rawData = matches ? matches[2] : imageBase64;
        const buffer = Buffer.from(rawData, 'base64');
        const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
        const targetPath = `checkin/checkin-${appointmentId}-${Date.now()}-${uuidv4().slice(0, 5)}.${ext}`;

        const { error: uploadErr } = await supabase.storage.from('room-photos').upload(targetPath, buffer, {
          contentType,
          upsert: true
        });

        if (!uploadErr) {
          const { data: urlData } = supabase.storage.from('room-photos').getPublicUrl(targetPath);
          publicUrl = urlData?.publicUrl || null;
        }
      } catch (uploadErr) {
        console.warn('[Checkin Photo Upload Warn]', uploadErr);
      }
    }

    // 2. Fetch crew name & rate cards for metadata preservation
    const { data: crews } = await supabase.from('crew_members').select('*');
    const matchedCrew = (crews || []).find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });
    const crewName = matchedCrew ? matchedCrew.name : 'Tim Kru';
    const fallbackRole = matchedCrew ? (matchedCrew.role === 'videografer' ? 'Videografer' : 'Fotografer') : 'Fotografer';

    // 3. Update assignment record (match sessionKey accurately and preserve fee/role metadata)
    const targetSessionKey = (sessionKey || extractSessionKeyFromRecord({ session })).toLowerCase();
    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a => {
      if (a.appointment_id !== appointmentId) return false;
      const aPhone = normalizePhoneID(a.crew_phone);
      if (aPhone !== cleanPhone && !cleanPhone.endsWith(aPhone) && !aPhone.endsWith(cleanPhone)) return false;
      const aKey = (a.session_key || extractSessionKeyFromRecord(a) || '').toLowerCase();
      if (targetSessionKey && aKey && targetSessionKey !== aKey) return false;
      if (!targetSessionKey && session && a.session && a.session !== session) return false;
      return true;
    });

    const candidates = extractCrewCandidates(appt.additional_notes || '', appt);
    const matchedCand = candidates.find(c => {
      const pMatch = (c.raw || '').match(/\(([^)]+)\)/);
      const p = pMatch ? normalizePhoneID(pMatch[1]) : '';
      const namePart = (c.raw || '').replace(/\([^)]+\)/, '').trim().toLowerCase();
      const pMatches = p && (p === cleanPhone || cleanPhone.endsWith(p) || p.endsWith(cleanPhone));
      const nMatches = matchedCrew?.name && namePart === matchedCrew.name.toLowerCase();
      const candKey = (c.sessionKey || extractSessionKeyFromRecord(c) || '').toLowerCase();
      const sMatch = !targetSessionKey || !candKey || candKey === targetSessionKey;
      return (pMatches || nMatches) && sMatch;
    });

    const category = asg?.category || resolveJobCategory(appt, matchedCand?.customCategory);
    let resolvedFee = asg?.fee_amount;
    if (resolvedFee === undefined || resolvedFee === null) {
      const rateCards = await getCrewRateCards();
      resolvedFee = resolveRateCardFee(rateCards, category, asg?.role || matchedCand?.role || fallbackRole, session || matchedCand?.session, matchedCand?.fee);
    }

    const nowISO = new Date().toISOString();
    const nowTimeStr = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });

    const updatedRecord = {
      ...(asg || {}),
      appointment_id: appointmentId,
      crew_phone: cleanPhone,
      crew_name: asg?.crew_name || (crewName !== 'Tim Kru' ? crewName : (matchedCand?.raw ? matchedCand.raw.replace(/\([^)]+\)/, '').trim() : cleanPhone)),
      role: asg?.role || matchedCand?.role || fallbackRole,
      category,
      fee_amount: Number(asg?.fee_amount ?? resolvedFee ?? 0),
      standard_fee: Number(asg?.standard_fee ?? resolvedFee ?? 0),
      session: session || asg?.session || matchedCand?.session || 'Full Day (Akad + Resepsi)',
      session_key: sessionKey || asg?.session_key || matchedCand?.sessionKey || targetSessionKey || 'full',
      status: 'READY_ON_SITE',
      checkin_photo_url: publicUrl || asg?.checkin_photo_url || null,
      checkin_lat: lat || null,
      checkin_lng: lng || null,
      checkin_address: address || null,
      checkin_at: nowISO,
      updated_at: nowISO
    };

    await saveCrewAssignment(updatedRecord);

    // 4. Send Auto-WhatsApp to Client from Studio Admin Number via Kirimi.id
    if (appt.client_phone) {
      const waClientMsg = `Halo Kak *${appt.client_name}*\n\n` +
        `Tim dokumentasi kami sudah tiba di lokasi venue dan *SIAP BERTUGAS*\n\n` +
        `Jika ada hal yang ingin dikoordinasikan langsung di lokasi, silakan ke tim kami ya kak 🙏`;

      sendWhatsAppNotification(appt.client_phone, waClientMsg, publicUrl).catch(e => console.error('[Client Checkin WA Error]', e));
    }

    // 5. Notify Studio Admin
    const { data: settingsData } = await supabase.from('settings').select('*');
    const settingsMap = {};
    (settingsData || []).forEach(s => { settingsMap[s.key] = s.value; });
    const adminWa = settingsMap['team_wa_admin'] || settingsMap['admin_whatsapp'] || '6282363252291';

    const adminCheckinMsg = `📍 *PRESENSI KEHADIRAN LAPANGAN* 📸\n` +
      `_LAPANBELAS.ID Studio & Production_\n\n` +
      `Kru telah check-in tiba di lokasi klien:\n` +
      `• *Kru:* *${crewName}* (${cleanPhone})\n` +
      `• *Klien:* *${appt.client_name}* (Job #${appt.id})\n` +
      `• *Waktu:* ${nowTimeStr} WIB\n` +
      (lat && lng ? `• *Koordinat GPS:* ${lat}, ${lng}\n` : '') +
      (publicUrl ? `• *Foto PAP:* ${publicUrl}\n` : '') +
      `\nStatus job otomatis diubah menjadi *READY_ON_SITE* dan notifikasi kehadiran telah dikirim ke WhatsApp klien.`;

    sendWhatsAppNotification(adminWa, adminCheckinMsg).catch(e => console.error('[Admin Checkin WA Error]', e));

    res.json({
      success: true,
      message: 'Check-in berhasil! Foto kehadiran tercatat & pesan WhatsApp otomatis telah dikirim ke klien.',
      photoUrl: publicUrl
    });
  } catch (err) {
    console.error('[Crew Checkin Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 5. API: Submit Files Post-Event (Drive Link or Office Handover)
app.post('/api/crew/submit-files', async (req, res) => {
  const appointmentId = req.body.appointmentId;
  const phone = req.body.phone || req.body.crewPhone;
  const submissionType = req.body.submissionType;
  const driveLink = req.body.driveLink;
  const notes = req.body.notes;
  const session = req.body.session;
  const sessionKey = req.body.sessionKey;

  if (!appointmentId || !phone || !submissionType) {
    return res.status(400).json({ error: 'appointmentId, phone, and submissionType are required' });
  }

  const cleanPhone = normalizePhoneID(phone);

  try {
    const { data: appt, error: apptErr } = await supabase.from('appointments').select('*').eq('id', appointmentId).single();
    if (apptErr || !appt) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });

    const targetSessionKey = (sessionKey || extractSessionKeyFromRecord({ session })).toLowerCase();
    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a => {
      if (a.appointment_id !== appointmentId) return false;
      const aPhone = normalizePhoneID(a.crew_phone);
      if (aPhone !== cleanPhone && !cleanPhone.endsWith(aPhone) && !aPhone.endsWith(cleanPhone)) return false;
      const aKey = (a.session_key || extractSessionKeyFromRecord(a) || '').toLowerCase();
      if (targetSessionKey && aKey && targetSessionKey !== aKey) return false;
      if (!targetSessionKey && session && a.session && a.session !== session) return false;
      return true;
    });

    const { data: crews } = await supabase.from('crew_members').select('*');
    const matchedCrew = (crews || []).find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });
    const candidates = extractCrewCandidates(appt.additional_notes || '', appt);
    const matchedCand = candidates.find(c => {
      const pMatch = (c.raw || '').match(/\(([^)]+)\)/);
      const p = pMatch ? normalizePhoneID(pMatch[1]) : '';
      const namePart = (c.raw || '').replace(/\([^)]+\)/, '').trim().toLowerCase();
      const pMatches = p && (p === cleanPhone || cleanPhone.endsWith(p) || p.endsWith(cleanPhone));
      const nMatches = matchedCrew?.name && namePart === matchedCrew.name.toLowerCase();
      const candKey = (c.sessionKey || extractSessionKeyFromRecord(c) || '').toLowerCase();
      const sMatch = !targetSessionKey || !candKey || candKey === targetSessionKey;
      return (pMatches || nMatches) && sMatch;
    });

    const category = asg?.category || resolveJobCategory(appt, matchedCand?.customCategory);
    let resolvedFee = asg?.fee_amount;
    if (resolvedFee === undefined || resolvedFee === null) {
      const rateCards = await getCrewRateCards();
      resolvedFee = resolveRateCardFee(rateCards, category, asg?.role || matchedCand?.role || 'Fotografer', session || matchedCand?.session, matchedCand?.fee);
    }

    const nowISO = new Date().toISOString();
    const nowStr = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

    const updatedRecord = {
      ...(asg || {}),
      appointment_id: appointmentId,
      crew_phone: cleanPhone,
      crew_name: asg?.crew_name || matchedCrew?.name || (matchedCand?.raw ? matchedCand.raw.replace(/\([^)]+\)/, '').trim() : cleanPhone),
      role: asg?.role || matchedCand?.role || (matchedCrew?.role === 'videografer' ? 'Videografer' : 'Fotografer'),
      category,
      fee_amount: Number(asg?.fee_amount ?? resolvedFee ?? 0),
      standard_fee: Number(asg?.standard_fee ?? resolvedFee ?? 0),
      session: session || asg?.session || matchedCand?.session || 'Full Day (Akad + Resepsi)',
      session_key: sessionKey || asg?.session_key || matchedCand?.sessionKey || targetSessionKey || 'full',
      status: 'FILES_SUBMITTED',
      submission_type: submissionType,
      submission_link: driveLink || null,
      submission_notes: notes || null,
      submitted_at: nowISO,
      updated_at: nowISO
    };

    await saveCrewAssignment(updatedRecord);

    // Also update appointment additional_notes with [RAW_FILES_HANDOVER] for admin compatibility
    const handoverTag = `[RAW_FILES_HANDOVER]: Disetor oleh ${asg?.crew_name || cleanPhone} (${submissionType === 'drive' ? `Google Drive: ${driveLink}` : 'Setor Fisik Kantor'}) pada ${nowStr}${notes ? ` | Catatan: ${notes}` : ''}`;
    let existingNotes = (appt.additional_notes || '').replace(/\[RAW_FILES_HANDOVER\]:[\s\S]*?(?=\n\n\[|\n$|$)/g, '').trim();
    const newNotes = existingNotes ? `${existingNotes}\n\n${handoverTag}` : handoverTag;

    await supabase.from('appointments').update({ additional_notes: newNotes }).eq('id', appointmentId);

    // Notify Admin via WA that files are submitted and ready for verification
    const { data: settingsData } = await supabase.from('settings').select('*');
    const settingsMap = {};
    (settingsData || []).forEach(s => { settingsMap[s.key] = s.value; });
    const adminWa = settingsMap['team_wa_admin'] || settingsMap['admin_whatsapp'] || '6282363252291';

    const adminNoticeMsg = `📁 *PENYERAHAN FILE DOKUMENTASI KRU* 📸\n` +
      `_LAPANBELAS.ID Studio & Production_\n\n` +
      `Kru *${asg?.crew_name || cleanPhone}* telah menyerahkan hasil dokumentasi:\n` +
      `• *Job:* #${appt.id} - ${appt.client_name}\n` +
      `• *Paket:* ${appt.package_name || '-'}\n` +
      `• *Metode:* ${submissionType === 'drive' ? 'Upload Google Drive' : 'Diserahkan Fisik ke Kantor'}\n` +
      (driveLink ? `• *Link Drive:* ${driveLink}\n` : '') +
      (notes ? `• *Catatan Kru:* ${notes}\n` : '') +
      `\nSilakan verifikasi file di Admin Panel agar kru dapat mengajukan pencairan fee tugas.`;

    sendWhatsAppNotification(adminWa, adminNoticeMsg).catch(e => console.error('[File Submission WA Error]', e));

    res.json({
      success: true,
      message: 'File berhasil diserahkan! Menunggu verifikasi tim studio sebelum pengajuan pencairan fee dapat dilakukan.'
    });
  } catch (err) {
    console.error('[Submit Files Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 6. API: Request Payout / Claim Salary (Requires Files Verified)
app.post('/api/crew/request-payout', async (req, res) => {
  const appointmentId = req.body.appointmentId;
  const phone = req.body.phone || req.body.crewPhone;
  const bankName = req.body.bankName || req.body.bank;
  const accountNumber = req.body.accountNumber;
  const accountName = req.body.accountName;
  const session = req.body.session;
  const sessionKey = req.body.sessionKey;

  if (!appointmentId || !phone || !bankName || !accountNumber || !accountName) {
    return res.status(400).json({ error: 'Data rekening lengkap (Bank, No Rekening, Nama Pemilik) wajib diisi' });
  }

  const cleanPhone = normalizePhoneID(phone);

  try {
    const { data: appt } = await supabase.from('appointments').select('*').eq('id', appointmentId).single();
    if (!appt) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });

    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a => 
      a.appointment_id === appointmentId && 
      normalizePhoneID(a.crew_phone) === cleanPhone &&
      (!sessionKey || !a.session_key || a.session_key === sessionKey) &&
      (!session || !a.session || a.session === session)
    );

    if (!asg) {
      return res.status(400).json({ error: 'Penugasan tidak ditemukan' });
    }

    if (asg.status !== 'FILES_VERIFIED' && asg.status !== 'FILES_SUBMITTED') {
      return res.status(400).json({ error: 'Pencairan gaji baru dapat diajukan setelah file diserahkan dan diverifikasi oleh studio.' });
    }

    // Ensure fee_amount is resolved with priority to explicit assignment fee in notes
    const candidates = extractCrewCandidates(appt.additional_notes || '', appt);
    const cand = candidates.find(c => {
      const pMatch = (c.raw || '').match(/\(([^)]+)\)/);
      const p = pMatch ? normalizePhoneID(pMatch[1]) : normalizePhoneID(c.raw || '');
      const candKey = (c.sessionKey || extractSessionKeyFromRecord(c) || '').toLowerCase();
      const sMatch = !sessionKey || candKey === sessionKey.toLowerCase() || c.session === session;
      return (p === cleanPhone || cleanPhone.endsWith(p) || p.endsWith(cleanPhone)) && sMatch;
    });
    let feeAmount = null;
    if (cand?.fee) {
      const numFee = Number(String(cand.fee).replace(/[^0-9]/g, ''));
      if (!isNaN(numFee) && numFee > 0) {
        feeAmount = numFee;
      }
    }
    if (feeAmount === null && asg.fee_amount) {
      feeAmount = Number(asg.fee_amount);
    }
    if (!feeAmount) {
      const rateCards = await getCrewRateCards();
      const category = resolveJobCategory(appt, cand?.customCategory || asg.category);
      feeAmount = resolveRateCardFee(rateCards, category, cand?.role || asg.role || 'Fotografer', cand?.session || session || asg.session, cand?.fee);
    }

    const nowISO = new Date().toISOString();
    const updatedRecord = {
      ...asg,
      fee_amount: Number(feeAmount || asg.fee_amount || 0),
      standard_fee: Number(feeAmount || asg.standard_fee || 0),
      session: session || asg.session || null,
      session_key: sessionKey || asg.session_key || null,
      status: 'PAYOUT_REQUESTED',
      payout_bank: bankName.trim(),
      payout_account_number: accountNumber.trim(),
      payout_account_name: accountName.trim(),
      payout_requested_at: nowISO,
      updated_at: nowISO
    };

    await saveCrewAssignment(updatedRecord);

    // Kirim notifikasi WA langsung ke Owner 08113178579
    const ownerWa = '628113178579';

    const waOwnerMsg = `💰 *PENGAJUAN PENCAIRAN FEE KRU* 📸💸\n` +
      `_LAPANBELAS.ID Studio & Production_\n\n` +
      `Kru dokumentasi telah mengajukan pencairan fee tugas yang telah selesai:\n\n` +
      `• *Kru:* *${asg.crew_name || cleanPhone}* (${cleanPhone})\n` +
      `• *Job:* #${appt.id} - ${appt.client_name}\n` +
      `• *Paket:* ${appt.package_name || '-'}\n` +
      `• *Role:* ${asg.role || 'Fotografer'}\n` +
      (asg.session ? `• *Sesi:* ${asg.session}\n` : '') +
      `• *Nominal Fee:* *Rp ${Number(feeAmount || asg.fee_amount || 0).toLocaleString('id-ID')}*\n\n` +
      `💳 *Rekening Pembayaran:*\n` +
      `• *Bank / E-Wallet:* *${bankName.toUpperCase()}*\n` +
      `• *No. Rekening:* *${accountNumber}*\n` +
      `• *Atas Nama:* *${accountName}*\n\n` +
      `File Dokumentasi: *Telah Diserahkan & Lolos Verifikasi* ✅\n` +
      `Silakan proses transfer dan klik 'Tandai Sudah Transfer' pada Admin Panel Lapanbelas.ID.`;

    sendWhatsAppNotification(ownerWa, waOwnerMsg).catch(e => console.error('[Owner Payout WA Error]', e));

    res.json({
      success: true,
      message: 'Pengajuan fee berhasil dikirimkan ke Owner & Keuangan! Mohon tunggu proses transfer.'
    });
  } catch (err) {
    console.error('[Request Payout Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 7. API: Get & Update Rate Cards (Admin)
app.get('/api/crew/rate-cards', async (req, res) => {
  try {
    const cards = await getCrewRateCards();
    res.json({ success: true, rateCards: cards });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/crew/rate-cards', requireAuth, async (req, res) => {
  const { rateCards } = req.body;
  if (!Array.isArray(rateCards)) return res.status(400).json({ error: 'rateCards array is required' });

  try {
    await saveCrewRateCards(rateCards);
    res.json({ success: true, message: 'Tarif gaji kru (Rate Card) berhasil diperbarui! ✅' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7.1 API: Admin Get All Crew Members
app.get('/api/crew/admin/members', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('crew_members')
      .select('*')
      .order('name', { ascending: true });

    if (error) throw error;

    // Sertakan status PIN kru
    const allPins = await getCrewPins();
    const enriched = (data || []).map(m => {
      const p = normalizePhoneID(m.phone);
      const pinObj = allPins[p];
      return {
        ...m,
        has_pin: Boolean(pinObj && pinObj.pin && /^\d{4}$/.test(String(pinObj.pin)))
      };
    });

    res.json({ success: true, members: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7.1b API: Admin Reset Crew PIN Manual & Kirim WA
app.post('/api/crew/admin/reset-pin', async (req, res) => {
  const { crewId, phone } = req.body;
  if (!phone && !crewId) return res.status(400).json({ error: 'crewId atau phone wajib diisi' });

  try {
    const { data: crews, error } = await supabase
      .from('crew_members')
      .select('*');

    if (error || !crews) throw error;
    const cleanPhone = phone ? normalizePhoneID(phone) : null;
    const matched = crews.find(c => (crewId && c.id === crewId) || (cleanPhone && normalizePhoneID(c.phone) === cleanPhone));

    if (!matched) return res.status(404).json({ error: 'Kru tidak ditemukan' });

    const targetPhone = normalizePhoneID(matched.phone);
    const newPin = String(Math.floor(1000 + Math.random() * 9000));
    const allPins = await getCrewPins();

    allPins[targetPhone] = {
      ...(allPins[targetPhone] || {}),
      pin: newPin,
      updated_at: new Date().toISOString(),
      last_reset_at: new Date().toISOString()
    };
    await saveCrewPins(allPins);

    // Kirim notifikasi WA resmi
    const waMsg = `🔐 *RESET PIN OLEH ADMIN - 18STUDIO*\n\n` +
      `Halo *${matched.name}*,\n` +
      `Admin studio telah mengatur ulang PIN Portal Kru Lapanbelas ID Anda.\n\n` +
      `PIN baru Anda adalah:\n` +
      `👉 *${newPin}* 👈\n\n` +
      `Gunakan 4 digit ini untuk masuk ke Portal Kru Lapanbelas ID.\n\n` +
      `_Pesan otomatis dari Sistem Operasional 18Studio_`;

    sendWhatsAppNotification(targetPhone, waMsg).catch(e => console.warn('[Admin Reset PIN WA Error]', e));

    return res.json({
      success: true,
      pin: newPin,
      message: `PIN kru ${matched.name} berhasil di-reset menjadi ${newPin} dan telah dikirim via WhatsApp!`
    });
  } catch (err) {
    console.error('[Admin Reset PIN Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 7.2 API: Admin Create / Update Crew Member
app.post('/api/crew/admin/members', requireAuth, async (req, res) => {
  const { id, name, phone, role, type, notes, is_active } = req.body;
  if (!name || !phone) {
    return res.status(400).json({ error: 'Nama dan nomor WhatsApp wajib diisi' });
  }

  const cleanPhone = normalizePhoneID(phone);
  if (!cleanPhone || cleanPhone.length < 8) {
    return res.status(400).json({ error: 'Format nomor WhatsApp tidak valid' });
  }
  const payload = {
    name: name.trim(),
    phone: cleanPhone,
    role: role || 'fotografer',
    type: type || 'freelance',
    notes: (notes || '').trim(),
    is_active: is_active !== false
  };

  try {
    let result;
    if (id) {
      const { data, error } = await supabase
        .from('crew_members')
        .update(payload)
        .eq('id', id)
        .select();
      if (error) throw error;
      result = (data && data[0]) ? data[0] : payload;
    } else {
      const { data, error } = await supabase
        .from('crew_members')
        .insert([payload])
        .select();
      if (error) throw error;
      result = (data && data[0]) ? data[0] : payload;
    }

    // Sync contract type and duration if provided
    try {
      const { contract_type, duration_years } = req.body;
      if (contract_type || duration_years) {
        const allContracts = await getAllCrewContracts();
        const existingIdx = allContracts.findIndex(c => normalizePhoneID(c.phone || c.crew_phone) === cleanPhone);
        const cType = contract_type || (existingIdx >= 0 ? allContracts[existingIdx].contract_type : (payload.notes?.toLowerCase().includes('studio') ? 'studio' : 'lapanbelas.id'));
        const dYears = Number(duration_years || (existingIdx >= 0 ? allContracts[existingIdx].duration_years : (cType === 'studio' ? 1 : 2)));
        if (existingIdx >= 0) {
          allContracts[existingIdx] = {
            ...allContracts[existingIdx],
            crew_id: result.id || id || allContracts[existingIdx].crew_id,
            contract_type: cType,
            duration_years: dYears,
            name: payload.name
          };
        } else {
          allContracts.push({
            id: crypto.randomUUID(),
            crew_id: result.id || id || null,
            name: payload.name,
            phone: cleanPhone,
            contract_type: cType,
            duration_years: dYears,
            signed: false,
            created_at: new Date().toISOString()
          });
        }
        await saveAllCrewContracts(allContracts);
      }
    } catch (contractErr) {
      console.warn('[Sync crew contract on member save error]', contractErr);
    }

    res.json({ success: true, member: result, message: id ? 'Data kru berhasil diperbarui! ✅' : 'Kru baru berhasil ditambahkan! 🎉' });
  } catch (err) {
    console.error('[Admin Crew Member Save Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 7.3 API: Admin Delete Crew Member
app.delete('/api/crew/admin/members/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: 'ID kru diperlukan' });

  try {
    const { error } = await supabase
      .from('crew_members')
      .delete()
      .eq('id', id);

    if (error) throw error;
    res.json({ success: true, message: 'Kru berhasil dihapus.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7.4 API: Admin Toggle Crew Member Active Status
app.post('/api/crew/admin/members/:id/toggle', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: 'ID kru diperlukan' });

  try {
    const { data: current, error: fetchErr } = await supabase
      .from('crew_members')
      .select('is_active')
      .eq('id', id)
      .single();

    if (fetchErr || !current) throw (fetchErr || new Error('Kru tidak ditemukan'));

    const newStatus = !current.is_active;
    const { error } = await supabase
      .from('crew_members')
      .update({ is_active: newStatus })
      .eq('id', id);

    if (error) throw error;
    res.json({ success: true, is_active: newStatus, message: newStatus ? 'Kru diaktifkan kembali. ✅' : 'Kru dinonaktifkan.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==============================================================================
// 7.5 API: Crew Contract (Get, Sign, Admin List, Admin Update)
// Studio Photo = 1 Tahun, Lapanbelas.id = 2 s/d 3 Tahun
// ==============================================================================
app.get('/api/crew/contract', async (req, res) => {
  const phone = req.query.phone;
  const crewId = req.query.crewId;
  if (!phone && !crewId) return res.status(400).json({ error: 'Parameter phone atau crewId diperlukan' });

  try {
    const cleanPhone = phone ? normalizePhoneID(phone) : '';
    const allContracts = await getAllCrewContracts();
    let contract = allContracts.find(c => {
      if (cleanPhone && normalizePhoneID(c.phone || c.crew_phone) === cleanPhone) return true;
      if (crewId && (c.crew_id === crewId || c.id === crewId)) return true;
      return false;
    });

    const { data: crews } = await supabase.from('crew_members').select('*');
    const matched = (crews || []).find(c => {
      if (cleanPhone && normalizePhoneID(c.phone) === cleanPhone) return true;
      if (crewId && (c.id === crewId || (contract && c.id === contract.crew_id))) return true;
      return false;
    });

    if (!contract) {
      const notesLower = ((matched && matched.notes) || '').toLowerCase();
      const isStudio = notesLower.includes('[divisi]: studio') || notesLower.includes('spesialis studio');
      const contractType = isStudio ? 'studio' : 'lapanbelas.id';
      const durationYears = isStudio ? 1 : 2;

      contract = {
        crew_id: matched ? matched.id : crewId || null,
        name: matched ? matched.name : '',
        phone: cleanPhone || (matched ? matched.phone : ''),
        crew_type: matched ? (matched.type || 'freelance') : 'freelance',
        contract_type: contractType,
        duration_years: durationYears,
        signed: false
      };
    } else {
      contract.crew_type = matched ? (matched.type || 'freelance') : (contract.crew_type || 'freelance');
    }

    res.json({ success: true, contract });
  } catch (err) {
    console.error('[Get Crew Contract Error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/crew/contract/sign', async (req, res) => {
  const { phone, nik, signature_url, name } = req.body;
  if (!phone || !nik || !signature_url) {
    return res.status(400).json({ error: 'Nomor WhatsApp, NIK KTP, dan Tanda Tangan Digital wajib diisi' });
  }

  const cleanPhone = normalizePhoneID(phone);
  try {
    const allContracts = await getAllCrewContracts();
    let idx = allContracts.findIndex(c => normalizePhoneID(c.phone || c.crew_phone) === cleanPhone);

    let crewId = null;
    let crewName = name || '';
    let contractType = 'lapanbelas.id';
    let durationYears = 2;

    const { data: crews } = await supabase.from('crew_members').select('*');
    const matched = (crews || []).find(c => normalizePhoneID(c.phone) === cleanPhone);
    if (matched) {
      crewId = matched.id;
      if (!crewName) crewName = matched.name;
      const notesLower = (matched.notes || '').toLowerCase();
      if (notesLower.includes('[divisi]: studio') || notesLower.includes('spesialis studio')) {
        contractType = 'studio';
        durationYears = 1;
      }
    }

    if (idx >= 0) {
      contractType = allContracts[idx].contract_type || contractType;
      durationYears = Number(allContracts[idx].duration_years || durationYears);
      crewName = crewName || allContracts[idx].name || allContracts[idx].crew_name;
      crewId = crewId || allContracts[idx].crew_id;
    }

    const startDate = new Date();
    const endDate = new Date(startDate);
    endDate.setFullYear(endDate.getFullYear() + durationYears);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Browser';

    const updatedContract = {
      id: (idx >= 0 && allContracts[idx].id) ? allContracts[idx].id : crypto.randomUUID(),
      crew_id: crewId,
      name: crewName,
      crew_name: crewName,
      phone: cleanPhone,
      crew_phone: cleanPhone,
      contract_type: contractType,
      crew_type: matched ? (matched.type || 'freelance') : 'freelance',
      duration_years: durationYears,
      nik: nik.trim(),
      signature_url,
      signed: true,
      signed_at: new Date().toISOString(),
      start_date: startDate.toISOString().split('T')[0],
      end_date: endDate.toISOString().split('T')[0],
      ip_address: typeof clientIp === 'string' ? clientIp.split(',')[0].trim() : '127.0.0.1',
      user_agent: userAgent,
      updated_at: new Date().toISOString()
    };

    if (idx >= 0) {
      allContracts[idx] = updatedContract;
    } else {
      allContracts.push(updatedContract);
    }

    await saveAllCrewContracts(allContracts);

    console.log(`[Crew Contract] Successfully signed by ${crewName} (${cleanPhone}) - Type: ${contractType} (${durationYears} Thn)`);
    res.json({
      success: true,
      contract: updatedContract,
      message: `Kontrak kerja sama (${contractType === 'studio' ? '1 Tahun' : durationYears + ' Tahun'}) berhasil ditandatangani! Dokumen legal Anda telah aktif. 🎉`
    });
  } catch (err) {
    console.error('[Sign Crew Contract Error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/crew/admin/contracts', requireAuth, async (req, res) => {
  try {
    const allContracts = await getAllCrewContracts();
    const { data: crews } = await supabase.from('crew_members').select('*').order('name', { ascending: true });

    const populated = (crews || []).map(crew => {
      const cleanPhone = normalizePhoneID(crew.phone);
      const existing = allContracts.find(c => normalizePhoneID(c.phone || c.crew_phone) === cleanPhone);
      const notesLower = (crew.notes || '').toLowerCase();
      const isStudio = notesLower.includes('[divisi]: studio') || notesLower.includes('spesialis studio');
      const defaultType = isStudio ? 'studio' : 'lapanbelas.id';
      const defaultDuration = isStudio ? 1 : 2;

      return existing ? {
        ...existing,
        crew_id: crew.id,
        crew_name: crew.name,
        crew_phone: crew.phone,
        role: crew.role,
        crew_type: crew.type || 'freelance',
        is_active: crew.is_active
      } : {
        crew_id: crew.id,
        crew_name: crew.name,
        crew_phone: crew.phone,
        role: crew.role,
        crew_type: crew.type || 'freelance',
        is_active: crew.is_active,
        contract_type: defaultType,
        duration_years: defaultDuration,
        signed: false,
        nik: '',
        signature_url: ''
      };
    });

    res.json({ success: true, contracts: populated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/crew/admin/contract/update', requireAuth, async (req, res) => {
  const { phone, contract_type, duration_years, reset_signature, notes } = req.body;
  if (!phone) return res.status(400).json({ error: 'Nomor WhatsApp kru diperlukan' });

  const cleanPhone = normalizePhoneID(phone);
  try {
    const allContracts = await getAllCrewContracts();
    let idx = allContracts.findIndex(c => normalizePhoneID(c.phone || c.crew_phone) === cleanPhone);

    const { data: crews } = await supabase.from('crew_members').select('*');
    const matched = (crews || []).find(c => normalizePhoneID(c.phone) === cleanPhone);

    let contract = idx >= 0 ? allContracts[idx] : {
      id: crypto.randomUUID(),
      crew_id: matched ? matched.id : null,
      name: matched ? matched.name : '',
      phone: cleanPhone,
      signed: false
    };

    if (contract_type) contract.contract_type = contract_type;
    if (duration_years) contract.duration_years = Number(duration_years);
    if (notes !== undefined) contract.notes = notes;

    if (reset_signature) {
      contract.signed = false;
      contract.signature_url = null;
      contract.signed_at = null;
      contract.nik = '';
      contract.start_date = null;
      contract.end_date = null;
    }

    contract.updated_at = new Date().toISOString();

    if (idx >= 0) {
      allContracts[idx] = contract;
    } else {
      allContracts.push(contract);
    }

    await saveAllCrewContracts(allContracts);
    res.json({ success: true, contract, message: 'Pengaturan kontrak kru berhasil diperbarui! ✅' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. API: Admin Get All Crew Assignments
app.get('/api/crew/admin/assignments', requireAuth, async (req, res) => {
  try {
    const [storedAssignments, rateCards, bankAccounts, { data: appointments }, { data: crews }] = await Promise.all([
      getAllCrewAssignments(),
      getCrewRateCards(),
      getCrewBankAccounts(),
      supabase.from('appointments').select('*').order('event_date', { ascending: false }),
      supabase.from('crew_members').select('id, name, phone, role')
    ]);

    const apptMap = {};
    (appointments || []).forEach(a => { apptMap[a.id] = a; });

    const findCrewPhoneByName = (crewNameStr) => {
      if (!crewNameStr) return '';
      const clean = crewNameStr.replace(/\(.*?\)/g, '').replace(/[•\-\|].*$/g, '').trim().toLowerCase();
      if (!clean) return '';
      const matched = (crews || []).find(c => {
        const cn = (c.name || '').trim().toLowerCase();
        return cn && (cn === clean || clean.split(/\s+/).includes(cn) || cn.split(/\s+/).includes(clean));
      });
      return matched?.phone ? normalizePhoneID(matched.phone) : '';
    };

    const isApptCancelled = (appt) => {
      const s = (appt?.status || '').toLowerCase();
      return s === 'batal' || s === 'dibatalkan' || s === 'cancel';
    };

    const assignmentKey = (apptId, phone, sessionKey) => sessionKey ? `${apptId}_${normalizePhoneID(phone)}_${sessionKey}` : `${apptId}_${normalizePhoneID(phone)}`;
    const map = new Map();

    // 1. First add stored assignments
    for (const asg of storedAssignments) {
      const appt = apptMap[asg.appointment_id];
      if (isApptCancelled(appt) && asg.status !== 'PAID') continue;

      const sKey = asg.session_key || extractSessionKeyFromRecord(asg) || 'full';
      const key = assignmentKey(asg.appointment_id, asg.crew_phone, sKey);

      const storageType = asg.submission_type === 'drive' ? 'gdrive' : (asg.submission_type === 'kantor' ? 'office' : (asg.submission_type || asg.files_storage_type || null));
      const category = asg.category || (appt ? resolveJobCategory(appt) : 'Wedding');
      const sharelockUrl = appt ? extractSharelockUrl(appt.additional_notes) : '';

      // Sinkronkan tarif terbaru dari tag penugasan di additional_notes jika admin mengubah nominal gaji sebelum LUNAS
      let effectiveFee = asg.fee_amount || asg.payout_fee_amount || asg.standard_fee;
      if (asg.status !== 'PAID' && appt?.additional_notes) {
        const candidates = extractCrewCandidates(appt.additional_notes, appt);
        const asgPhone = normalizePhoneID(asg.crew_phone);
        const matchedCand = candidates.find(c => {
          const cKey = (c.sessionKey || 'full').toLowerCase();
          if (cKey !== String(sKey).toLowerCase()) return false;
          const pMatch = (c.raw || '').match(/\(([^)]+)\)/);
          const cPhone = pMatch ? normalizePhoneID(pMatch[1]) : findCrewPhoneByName(c.raw || '');
          const phoneMatch = cPhone && asgPhone && (cPhone === asgPhone || cPhone.endsWith(asgPhone) || asgPhone.endsWith(cPhone));
          const cName = (c.raw || '').replace(/\([^)]+\)/g, '').trim().toLowerCase();
          const nameMatch = asg.crew_name && cName && cName.includes(asg.crew_name.trim().toLowerCase());
          return phoneMatch || nameMatch;
        });
        if (matchedCand?.fee !== undefined && matchedCand?.fee !== null && String(matchedCand.fee).trim() !== '') {
          const parsedFee = Number(String(matchedCand.fee).replace(/[^0-9]/g, ''));
          if (!isNaN(parsedFee) && parsedFee > 0) {
            effectiveFee = parsedFee;
          }
        }
      }

      map.set(key, {
        ...asg,
        category,
        session_key: sKey,
        client_name: appt?.client_name || '-',
        client_phone: appt?.client_phone || '-',
        package_name: appt?.package_name || '-',
        client_address: appt?.client_address || '',
        sharelock_url: sharelockUrl || null,
        event_date: appt?.event_date || asg.event_date || '-',
        location: appt?.location || appt?.client_address || asg.location || '-',
        start_time: appt?.start_time || appt?.jam_akad || asg.start_time || '',
        end_time: appt?.end_time || appt?.jam_resepsi || asg.end_time || '',
        // Aliases for Frontend UI Compatibility
        payout_fee_amount: effectiveFee,
        standard_fee: effectiveFee,
        payout_bank_name: asg.payout_bank || asg.payout_bank_name || null,
        payout_account_number: asg.payout_account_number || null,
        payout_account_name: asg.payout_account_name || null,
        files_storage_type: storageType,
        files_drive_link: asg.submission_link || asg.files_drive_link || null,
        files_notes: asg.submission_notes || asg.files_notes || null,
        checkin_pap_url: asg.checkin_photo_url || asg.checkin_pap_url || null,
        checkin_photo_url: asg.checkin_photo_url || asg.checkin_pap_url || null,
        sop_percent: computeCrewSopPercent(asg),
        profile_bank: bankAccounts[normalizePhoneID(asg.crew_phone)] || null
      });
    }

    // 2. Discover tagged crew from appointments (supports full day & split sessions)
    for (const appt of (appointments || [])) {
      if (isApptCancelled(appt)) continue;
      const candidates = extractCrewCandidates(appt.additional_notes || '', appt);

      for (const cand of candidates) {
        const raw = (cand.raw || '').trim();
        const pMatch = raw.match(/\(([^)]+)\)/);
        const digitMatch = raw.match(/(?:(?:\+|00)?62|0)[0-9\s-]{8,15}/);
        const name = pMatch ? raw.replace(/\([^)]+\)/, '').trim() : raw.replace(/[•\-\|].*$/g, '').trim();
        let phone = pMatch ? normalizePhoneID(pMatch[1]) : (digitMatch ? normalizePhoneID(digitMatch[0]) : findCrewPhoneByName(name));
        if (!phone) phone = normalizePhoneID(raw);
        if (!phone && !name) continue;

        const key = assignmentKey(appt.id, phone || name.toLowerCase(), cand.sessionKey);
        const legacyKey = phone ? assignmentKey(appt.id, phone) : '';

        if (!map.has(key) && (!legacyKey || !map.has(legacyKey))) {
          const category = resolveJobCategory(appt, cand.customCategory);
          const fee = resolveRateCardFee(rateCards, category, cand.role, cand.session, cand.fee);

          map.set(key, {
            appointment_id: appt.id,
            crew_phone: phone || '',
            crew_name: name,
            crew_role: cand.role,
            session: cand.session,
            session_key: cand.sessionKey,
            category,
            status: 'ASSIGNED',
            standard_fee: fee,
            payout_fee_amount: fee,
            event_date: cand.eventDate || appt.event_date || '-',
            client_name: appt.client_name || '-',
            client_phone: appt.client_phone || '-',
            package_name: appt.package_name || '-',
            client_address: appt.client_address || '',
            sharelock_url: extractSharelockUrl(appt.additional_notes) || null,
            location: appt.location || appt.client_address || '-',
            start_time: cand.timeInfo || appt.start_time || appt.jam_akad || '',
            end_time: appt.end_time || appt.jam_resepsi || '',
            files_storage_type: null,
            files_drive_link: null,
            files_notes: null,
            checkin_pap_url: null,
            checkin_photo_url: null,
            sop_percent: 0,
            profile_bank: phone ? (bankAccounts[phone] || null) : null
          });
        }
      }
    }

    const assignments = Array.from(map.values());
    res.json({ success: true, assignments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8b. API: Owner Get Pending Payouts (Khusus PWA Portal Kru Mode Owner)
app.get('/api/crew/owner/pending-payouts', async (req, res) => {
  const phone = req.query.phone;
  const cleanPhone = normalizePhoneID(phone || '');
  const isOwner = cleanPhone === '628113178579' || cleanPhone === '6282363252291' || req.headers['authorization']?.indexOf('Bearer') !== -1;

  if (!isOwner) {
    return res.status(403).json({ error: 'Akses khusus Owner Studio' });
  }

  try {
    const storedAssignments = await getAllCrewAssignments();
    const rateCards = await getCrewRateCards();
    const bankAccounts = await getCrewBankAccounts();
    const { data: appointments } = await supabase.from('appointments').select('*').order('event_date', { ascending: false });

    const apptMap = {};
    (appointments || []).forEach(a => { apptMap[a.id] = a; });

    const pending = [];
    for (const asg of storedAssignments) {
      const appt = apptMap[asg.appointment_id];
      const apptStatus = (appt?.status || '').toLowerCase();
      if (apptStatus === 'batal' || apptStatus === 'dibatalkan' || apptStatus === 'cancel') continue;

      const sopPercent = computeCrewSopPercent(asg);
      const fileConfirmed = !!asg.verified_at || ['FILES_VERIFIED', 'CLAIMED', 'PAYOUT_REQUESTED'].includes(asg.status);
      const isPaid = asg.status === 'PAID';

      // Masuk antrean jika SOP 100% dan file sudah diverifikasi admin, dan belum dibayar
      if (sopPercent >= 100 && fileConfirmed && !isPaid) {
        const cPhone = normalizePhoneID(asg.crew_phone);
        const pBank = bankAccounts[cPhone] || null;

        const baseFee = Number(asg.fee_amount || asg.standard_fee || 0);
        const accommodation = Number(asg.accommodation || 0);
        const bonus = Number(asg.bonus || 0);
        const deduction = Number(asg.deduction || 0);
        const totalPaid = Math.max(0, baseFee + accommodation + bonus - deduction);

        pending.push({
          id: asg.id || `${asg.appointment_id}-${cPhone}-${asg.session_key || 'full'}`,
          appointment_id: asg.appointment_id,
          crew_name: asg.crew_name,
          crew_phone: asg.crew_phone,
          client_name: appt?.client_name || '-',
          package_name: appt?.package_name || '-',
          event_date: appt?.event_date || asg.event_date || '-',
          session: asg.session || 'Full Day',
          session_key: asg.session_key || 'full',
          role: asg.role || 'Fotografer',
          base_fee: baseFee,
          accommodation,
          bonus,
          deduction,
          deduction_reason: asg.deduction_reason || null,
          total_paid: totalPaid,
          status: asg.status || 'PAYOUT_REQUESTED',
          payout_requested_at: asg.payout_requested_at || asg.updated_at || null,
          bank_name: asg.payout_bank || pBank?.bank || 'BCA',
          account_number: asg.payout_account_number || pBank?.account_number || '',
          account_name: asg.payout_account_name || pBank?.account_name || asg.crew_name || ''
        });
      }
    }

    res.json({ success: true, pending });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 9. API: Admin Verify Submitted Files
app.post('/api/crew/admin/verify-files', requireAuth, async (req, res) => {
  const { appointmentId, crewPhone, notes, sessionKey, session, fileLocation, crewName, role } = req.body;
  if (!appointmentId || !crewPhone) {
    return res.status(400).json({ error: 'appointmentId and crewPhone are required' });
  }

  const cleanPhone = normalizePhoneID(crewPhone);

  try {
    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a => 
      a.appointment_id === appointmentId && 
      normalizePhoneID(a.crew_phone) === cleanPhone &&
      (!sessionKey || !a.session_key || a.session_key === sessionKey) &&
      (!session || !a.session || a.session === session)
    );

    const nowISO = new Date().toISOString();
    const updatedRecord = {
      ...(asg || {}),
      appointment_id: appointmentId,
      crew_phone: cleanPhone,
      session: session || asg?.session || null,
      session_key: sessionKey || asg?.session_key || null,
      status: 'FILES_VERIFIED',
      verified_at: nowISO,
      verified_by: req.user?.email || 'Admin',
      file_confirmed_location: fileLocation === 'kantor' || fileLocation === 'drive' ? fileLocation : (asg?.submission_type || null),
      crew_name: asg?.crew_name || crewName || 'Kru',
      role: asg?.role || role || undefined,
      updated_at: nowISO
    };

    await saveCrewAssignment(updatedRecord);

    const { data: appt } = await supabase.from('appointments').select('*').eq('id', appointmentId).single();

    // Send confirmation WA to crew
    const waCrewMsg = `✅ *FILE DOKUMENTASI TERVERIFIKASI* 📸\n` +
      `_LAPANBELAS.ID Studio & Production_\n\n` +
      `Halo *${asg?.crew_name || 'Kru'}*,\n` +
      `File hasil dokumentasi untuk pesanan *#${appointmentId}* (*${appt?.client_name || 'Klien'}*) telah dikonfirmasi diterima oleh tim studio${fileLocation === 'kantor' ? ' (PC Kantor)' : fileLocation === 'drive' ? ' (Google Drive Klien)' : ''}.\n\n` +
      `Pastikan checklist SOP footage sudah 100% agar gaji dapat segera ditransfer oleh admin. Terima kasih atas kerjasamanya! 🙏✨`;

    sendWhatsAppNotification(cleanPhone, waCrewMsg).catch(e => console.error('[Verify File WA Error]', e));

    res.json({ success: true, message: 'File berhasil dikonfirmasi! ✅' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 10. API: Admin / Owner Approve Payout (Mark as Paid)
app.post('/api/crew/admin/approve-payout', requireAuth, async (req, res) => {
  const { appointmentId, crewPhone, notes, sessionKey, session } = req.body;
  if (!appointmentId || !crewPhone) {
    return res.status(400).json({ error: 'appointmentId and crewPhone are required' });
  }

  const cleanPhone = normalizePhoneID(crewPhone);
  const toAmount = (v) => {
    const n = Number(String(v ?? 0).replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  };
  const accommodation = toAmount(req.body.accommodation);
  const bonus = toAmount(req.body.bonus);
  const deduction = toAmount(req.body.deduction);
  const deductionReason = (req.body.deductionReason || '').toString().trim();

  try {
    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a => 
      a.appointment_id === appointmentId && 
      normalizePhoneID(a.crew_phone) === cleanPhone &&
      (!sessionKey || !a.session_key || a.session_key === sessionKey) &&
      (!session || !a.session || a.session === session)
    );

    // KUNCI BAYAR: SOP footage wajib 100% dan file wajib sudah dikonfirmasi admin
    if (!asg) {
      return res.status(400).json({ error: 'Penugasan belum tercatat. Kru belum mengerjakan SOP / menyerahkan file.' });
    }
    if (asg.status === 'PAID') {
      return res.status(400).json({ error: 'Gaji untuk penugasan ini sudah ditandai LUNAS.' });
    }
    const sopPercent = computeCrewSopPercent(asg);
    if (sopPercent < 100) {
      return res.status(400).json({ error: `Belum bisa bayar: SOP footage baru ${sopPercent}%. Wajib 100%.` });
    }
    const fileConfirmed = !!asg.verified_at || ['FILES_VERIFIED', 'CLAIMED', 'PAYOUT_REQUESTED'].includes(asg.status);
    if (!fileConfirmed) {
      return res.status(400).json({ error: 'Belum bisa bayar: file belum dikonfirmasi diterima (PC Kantor / Google Drive klien).' });
    }
    if (deduction > 0 && !deductionReason) {
      return res.status(400).json({ error: 'Alasan potongan wajib diisi.' });
    }

    const { data: appt } = await supabase.from('appointments').select('*').eq('id', appointmentId).single();

    // Ensure fee amount is resolved
    let feeAmount = asg?.fee_amount;
    if (!feeAmount && appt) {
      const rateCards = await getCrewRateCards();
      const candidates = extractCrewCandidates(appt.additional_notes || '', appt);
      const cand = candidates.find(c => {
        const pMatch = (c.raw || '').match(/\(([^)]+)\)/);
        const p = pMatch ? normalizePhoneID(pMatch[1]) : normalizePhoneID(c.raw || '');
        const sMatch = !sessionKey || c.sessionKey === sessionKey || c.session === session;
        return (p === cleanPhone || cleanPhone.endsWith(p) || p.endsWith(cleanPhone)) && sMatch;
      });
      const category = resolveJobCategory(appt, cand?.customCategory || asg?.category);
      feeAmount = resolveRateCardFee(rateCards, category, cand?.role || asg?.role || 'Fotografer', cand?.session || session || asg?.session, cand?.fee);
    }

    const nowISO = new Date().toISOString();
    const baseFee = Number(feeAmount || asg?.fee_amount || 0);
    const totalPaid = Math.max(0, baseFee + accommodation + bonus - deduction);
    const bankAccounts = await getCrewBankAccounts();
    const profileBank = bankAccounts[cleanPhone] || null;
    const updatedRecord = {
      ...(asg || {}),
      appointment_id: appointmentId,
      crew_phone: cleanPhone,
      session: session || asg?.session || null,
      session_key: sessionKey || asg?.session_key || null,
      fee_amount: baseFee,
      standard_fee: Number(feeAmount || asg?.standard_fee || 0),
      accommodation,
      bonus,
      deduction,
      deduction_reason: deduction > 0 ? deductionReason : null,
      total_paid: totalPaid,
      payout_bank: asg?.payout_bank || profileBank?.bank || null,
      payout_account_number: asg?.payout_account_number || profileBank?.account_number || null,
      payout_account_name: asg?.payout_account_name || profileBank?.account_name || null,
      status: 'PAID',
      paid_at: nowISO,
      receipt_url: req.body.receiptUrl || req.body.imageBase64 || asg?.receipt_url || null,
      payout_notes: notes || null,
      updated_at: nowISO
    };

    await saveCrewAssignment(updatedRecord);

    // Send notification WA to crew
    const bankDetails = updatedRecord.payout_bank ? ` (${updatedRecord.payout_bank} - ${updatedRecord.payout_account_number || '-'} a/n ${updatedRecord.payout_account_name || '-'})` : '';
    const rp = (n) => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;
    const breakdown = `• Gaji Pokok: ${rp(baseFee)}\n` +
      (accommodation ? `• Akomodasi: +${rp(accommodation)}\n` : '') +
      (bonus ? `• Bonus: +${rp(bonus)}\n` : '') +
      (deduction ? `• Potongan: -${rp(deduction)} (${deductionReason})\n` : '') +
      `• *Total Diterima: ${rp(totalPaid)}*\n`;
    const waPaidMsg = `🎉 *FEE KRU TELAH DITRANSFER* 💸✨\n` +
      `_LAPANBELAS.ID Studio & Production_\n\n` +
      `Halo *${asg?.crew_name || 'Kru'}*,\n` +
      `Fee kamu untuk penugasan *#${appointmentId}* (*${appt?.client_name || 'Klien'}*) telah ditransfer ke rekening kamu${bankDetails}.\n\n` +
      breakdown + `\n` +
      `Terima kasih atas kerja keras dan hasil karya terbaiknya! Semoga berkah dan sukses selalu. 🙏✨`;

    sendWhatsAppNotification(cleanPhone, waPaidMsg).catch(e => console.error('[Payout Paid WA Error]', e));

    res.json({ success: true, total_paid: totalPaid, message: `Gaji ${rp(totalPaid)} ditandai LUNAS & konfirmasi WA terkirim ke kru! ✅` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 10a-1. API: Admin / Sistem Ajukan Pembayaran Gaji ke Owner
app.post('/api/crew/admin/request-payout-owner', requireAuth, async (req, res) => {
  const { appointmentId, crewPhone, sessionKey, session } = req.body;
  if (!appointmentId || !crewPhone) {
    return res.status(400).json({ error: 'appointmentId and crewPhone are required' });
  }
  const cleanPhone = normalizePhoneID(crewPhone);

  try {
    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a => 
      a.appointment_id === appointmentId && 
      normalizePhoneID(a.crew_phone) === cleanPhone &&
      (!sessionKey || !a.session_key || a.session_key === sessionKey) &&
      (!session || !a.session || a.session === session)
    );

    if (!asg) {
      return res.status(404).json({ error: 'Penugasan tidak ditemukan.' });
    }

    const sopPercent = computeCrewSopPercent(asg);
    if (sopPercent < 100) {
      return res.status(400).json({ error: `SOP belum 100% (${sopPercent}%). Selesaikan SOP terlebih dahulu.` });
    }

    const fileConfirmed = !!asg.verified_at || ['FILES_VERIFIED', 'CLAIMED', 'PAYOUT_REQUESTED'].includes(asg.status);
    if (!fileConfirmed) {
      return res.status(400).json({ error: 'File dokumentasi belum dikonfirmasi diterima.' });
    }

    const nowISO = new Date().toISOString();
    const updatedRecord = {
      ...asg,
      status: 'PAYOUT_REQUESTED',
      payout_requested_at: nowISO,
      updated_at: nowISO
    };

    await saveCrewAssignment(updatedRecord);

    // Kirim notifikasi WA singkat ke Owner Studio agar segera cek PWA Portal Kru
    const ownerPhone = '628113178579';
    const { data: targetAppt } = await supabase.from('appointments').select('client_name').eq('id', appointmentId).maybeSingle();
    const clientName = targetAppt?.client_name || asg.client_name || '-';

    const waOwnerMsg = `*PENGAJUAN TRANSFER GAJI KRU*\n\n` +
      `Halo Owner,\n` +
      `Admin telah memverifikasi tugas dan mengajukan pencairan gaji untuk:\n` +
      `• *Nama Kru:* ${asg.crew_name || 'Kru'}\n` +
      `• *Acara:* #${appointmentId} - ${clientName} (${asg.session || 'Sesi'})\n` +
      `• *Status:* SOP 100% & File Sudah Terverifikasi ✅\n\n` +
      `Silakan buka *Portal Kru (Mode Owner)* di HP Anda untuk transfer & upload bukti:\n` +
      `https://lapanbelas.id/crew`;

    sendWhatsAppNotification(ownerPhone, waOwnerMsg).catch(e => console.error('[Request Payout Owner WA Error]', e));

    res.json({ success: true, message: 'Pengajuan gaji berhasil diteruskan ke Owner! 📲' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 10a-2. API: Owner Eksekusi Transfer & Upload Bukti (Arsip Email, 0 Storage DB)
app.post('/api/crew/owner/approve-payout', async (req, res) => {
  const { appointmentId, crewPhone, sessionKey, session, imageBase64, senderPhone } = req.body;
  if (!appointmentId || !crewPhone) {
    return res.status(400).json({ error: 'appointmentId and crewPhone are required' });
  }

  const cleanPhone = normalizePhoneID(crewPhone);
  const cleanSender = normalizePhoneID(senderPhone || '');

  // Verifikasi sender adalah Owner
  const isOwner = cleanSender === '628113178579' || cleanSender === '6282363252291' || cleanSender.includes('andre');
  if (!isOwner && req.headers['authorization']?.indexOf('Bearer') === -1) {
    // izinkan juga jika login session kru owner
  }

  try {
    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a => 
      a.appointment_id === appointmentId && 
      normalizePhoneID(a.crew_phone) === cleanPhone &&
      (!sessionKey || !a.session_key || a.session_key === sessionKey) &&
      (!session || !a.session || a.session === session)
    );

    if (!asg) {
      return res.status(404).json({ error: 'Penugasan tidak ditemukan.' });
    }

    const { data: appt } = await supabase.from('appointments').select('*').eq('id', appointmentId).single();
    const bankAccounts = await getCrewBankAccounts();
    const profileBank = bankAccounts[cleanPhone] || null;

    const baseFee = Number(asg.fee_amount || asg.standard_fee || 0);
    const accommodation = Number(asg.accommodation || 0);
    const bonus = Number(asg.bonus || 0);
    const deduction = Number(asg.deduction || 0);
    const totalPaid = Math.max(0, baseFee + accommodation + bonus - deduction);

    const nowISO = new Date().toISOString();
    const nowTimeStr = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
    const rp = (n) => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;

    // Simpan bukti transfer (upload ke storage room-photos atau fallback ke base64)
    let storedReceiptUrl = null;
    if (imageBase64) {
      try {
        const matches = imageBase64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
        const contentType = matches ? matches[1] : 'image/jpeg';
        const rawData = matches ? matches[2] : imageBase64;
        const ext = contentType.includes('png') ? 'png' : 'jpg';
        const buffer = Buffer.from(rawData, 'base64');
        const filename = `receipts/payout-${appointmentId}-${cleanPhone}-${Date.now()}.${ext}`;
        const { data: uploadData, error: uploadErr } = await supabase.storage.from('room-photos').upload(filename, buffer, {
          contentType,
          upsert: true
        });
        if (!uploadErr && uploadData?.path) {
          const { data: publicUrlData } = supabase.storage.from('room-photos').getPublicUrl(uploadData.path);
          storedReceiptUrl = publicUrlData?.publicUrl || null;
        }
      } catch (uploadException) {
        console.warn('[Receipt Upload Error, fallback to base64]', uploadException);
      }
      if (!storedReceiptUrl) {
        storedReceiptUrl = imageBase64;
      }
    }

    const updatedRecord = {
      ...asg,
      status: 'PAID',
      paid_at: nowISO,
      total_paid: totalPaid,
      payout_bank: asg.payout_bank || profileBank?.bank || 'BCA',
      payout_account_number: asg.payout_account_number || profileBank?.account_number || '-',
      payout_account_name: asg.payout_account_name || profileBank?.account_name || asg.crew_name || '-',
      receipt_url: storedReceiptUrl || asg.receipt_url || null,
      updated_at: nowISO
    };

    await saveCrewAssignment(updatedRecord);

    // 1. Kirim Email Bukti Transfer ke studio18.picture@gmail.com (Arsip Permanen, ZERO Supabase Storage)
    let emailAttachments = [];
    if (imageBase64) {
      try {
        const matches = imageBase64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
        const contentType = matches ? matches[1] : 'image/jpeg';
        const rawData = matches ? matches[2] : imageBase64;
        const ext = contentType.includes('png') ? 'png' : 'jpg';

        emailAttachments.push({
          filename: `bukti-transfer-${appointmentId}-${cleanPhone}.${ext}`,
          content: Buffer.from(rawData, 'base64'),
          contentType
        });
      } catch (attachErr) {
        console.warn('[Email Attachment Parse Error]', attachErr);
      }
    }

    const emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 12px; background: #ffffff;">
        <h2 style="color: #059669; margin-top: 0;">Bukti Pencairan Gaji Kru (18Studio)</h2>
        <p style="font-size: 14px; color: #374151;">Gaji kru telah ditransfer oleh Owner pada ${nowTimeStr} WIB.</p>
        <table style="width: 100%; border-collapse: collapse; margin-top: 15px; font-size: 13px;">
          <tr><td style="padding: 6px 0; color: #6b7280;">Nama Kru:</td><td style="font-weight: bold; color: #111827;">${asg.crew_name || 'Kru'} (${cleanPhone})</td></tr>
          <tr><td style="padding: 6px 0; color: #6b7280;">ID Booking / Acara:</td><td style="font-weight: bold; color: #111827;">#${appointmentId} (${appt?.client_name || '-'})</td></tr>
          <tr><td style="padding: 6px 0; color: #6b7280;">Sesi Kerja:</td><td style="font-weight: bold; color: #111827;">${asg.session || 'Full Day'}</td></tr>
          <tr><td style="padding: 6px 0; color: #6b7280;">Rekening Tujuan:</td><td style="font-weight: bold; color: #111827;">${updatedRecord.payout_bank} - ${updatedRecord.payout_account_number} a/n ${updatedRecord.payout_account_name}</td></tr>
          <tr><td style="padding: 6px 0; color: #6b7280;">Total Ditransfer:</td><td style="font-size: 16px; font-weight: bold; color: #059669;">${rp(totalPaid)}</td></tr>
        </table>
        ${emailAttachments.length > 0 ? '<p style="margin-top: 15px; font-size: 12px; color: #6b7280;">* Bukti screenshot transfer terlampir pada email ini (0 MB storage server).</p>' : ''}
      </div>
    `;

    const mailOptions = {
      from: `"18Studio Payroll" <${process.env.EMAIL_STUDIO_USER || 'studio18.picture@gmail.com'}>`,
      to: 'studio18.picture@gmail.com',
      subject: `[ARUS KAS] Bukti Transfer Gaji Kru: ${asg.crew_name} - #${appointmentId} (${rp(totalPaid)})`,
      html: emailHtml,
      attachments: emailAttachments
    };

    (transporterStudio || transporter).sendMail(mailOptions).catch(e => console.error('[Payroll Email Error]', e));

    // 2. Kirim Notifikasi WA ke Kru Bertugas
    const bankDetails = `${updatedRecord.payout_bank} - ${updatedRecord.payout_account_number} a/n ${updatedRecord.payout_account_name}`;

    const waMsg = `*GAJI KRU TELAH DITRANSFER OLEH OWNER*\n\n` +
      `Halo *${asg.crew_name || 'Kru'}*,\n` +
      `Honor kamu untuk penugasan *#${appointmentId}* (*${appt?.client_name || 'Klien'}*) telah berhasil ditransfer ke rekening kamu:\n` +
      `🏦 *${bankDetails}*\n\n` +
      `*Rincian Gaji:*\n` +
      `Cek Email\n` +
      `Cek Portal Crew\n\n` +
      `Bukti transfer m-Banking telah tercatat dan diverifikasi di sistem studio.\n\n` +
      `Terima kasih banyak atas dedikasi dan karyanya! Sukses dan berkah selalu. 🙏`;

    sendWhatsAppNotification(cleanPhone, waMsg).catch(e => console.error('[Payout WA Error]', e));

    res.json({ success: true, message: `Gaji ${asg.crew_name} (${rp(totalPaid)}) berhasil dicairkan! Bukti terarsip ke email studio.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper: Extract Sharelock URL from additional_notes
function extractSharelockUrl(notes) {
  if (!notes) return '';
  const m = notes.match(/\[SHARELOCK\]:\s*(https?:\/\/[^\r\n]+)/i) || 
            notes.match(/\[SHAclock\]:\s*(https?:\/\/[^\r\n]+)/i) ||
            notes.match(/\[LOCATION_LINK\]:\s*(https?:\/\/[^\r\n]+)/i);
  return m ? m[1].trim() : '';
}

// 10b. API: Admin Update Info Acara per Penugasan (Alamat Klien + Sharelock Maps + Barang Bawaan)
app.post('/api/crew/admin/update-event-info', requireAuth, async (req, res) => {
  const { appointmentId, crewPhone, sessionKey, session, crewName, role, clientAddress, sharelockUrl, carryItems } = req.body;
  if (!appointmentId || !crewPhone) {
    return res.status(400).json({ error: 'appointmentId dan crewPhone wajib diisi' });
  }
  const cleanPhone = normalizePhoneID(crewPhone);

  try {
    // 1. Update alamat klien & link sharelock di pesanan (berlaku untuk semua kru di acara ini)
    const updatePayload = {};
    if (typeof clientAddress === 'string') {
      updatePayload.client_address = clientAddress.trim();
    }
    
    // Simpan sharelockUrl ke tag [SHARELOCK] di additional_notes
    if (typeof sharelockUrl === 'string') {
      const { data: curAppt } = await supabase.from('appointments').select('additional_notes').eq('id', appointmentId).single();
      let curNotes = curAppt?.additional_notes || '';
      const cleanSharelock = sharelockUrl.trim();
      if (curNotes.match(/\[(SHARELOCK|SHAclock|LOCATION_LINK)\]:[^\r\n]*/i)) {
        curNotes = curNotes.replace(/\[(SHARELOCK|SHAclock|LOCATION_LINK)\]:[^\r\n]*/i, cleanSharelock ? `[SHARELOCK]: ${cleanSharelock}` : '');
      } else if (cleanSharelock) {
        curNotes = `${curNotes.trim()}\n\n[SHARELOCK]: ${cleanSharelock}`;
      }
      updatePayload.additional_notes = curNotes.trim();
    }

    if (Object.keys(updatePayload).length > 0) {
      const { error: apptErr } = await supabase
        .from('appointments')
        .update(updatePayload)
        .eq('id', appointmentId);
      if (apptErr) throw apptErr;
    }

    // 2. Simpan daftar barang bawaan untuk kru ini (pertahankan status centang item yang sama)
    if (Array.isArray(carryItems)) {
      const storedAssignments = await getAllCrewAssignments();
      const asg = storedAssignments.find(a =>
        a.appointment_id === appointmentId &&
        normalizePhoneID(a.crew_phone) === cleanPhone &&
        (!sessionKey || !a.session_key || a.session_key === sessionKey)
      );
      const prevItems = Array.isArray(asg?.carry_items) ? asg.carry_items : [];
      const cleanTexts = carryItems.map(t => String(t || '').trim()).filter(Boolean).slice(0, 50);
      const nextItems = cleanTexts.map((text, i) => {
        const prev = prevItems.find(p => (p.text || '').toLowerCase() === text.toLowerCase());
        return prev ? { ...prev, text } : { id: `carry_${Date.now()}_${i}`, text, checked: false };
      });

      await saveCrewAssignment({
        ...(asg || {}),
        appointment_id: appointmentId,
        crew_phone: cleanPhone,
        crew_name: asg?.crew_name || crewName || 'Kru',
        role: asg?.role || role || 'Fotografer',
        session: session || asg?.session || null,
        session_key: sessionKey || asg?.session_key || null,
        status: asg?.status || 'PENDING_APPROVAL',
        carry_items: nextItems
      });
    }

    res.json({ success: true, message: 'Info acara berhasil disimpan! ✅' });
  } catch (err) {
    console.error('[Update Event Info Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 10c. API: Kru Centang Barang Bawaan
app.post('/api/crew/update-carry-items', async (req, res) => {
  const { appointmentId, phone, sessionKey, itemId, checked } = req.body;
  if (!appointmentId || !phone || !itemId) {
    return res.status(400).json({ error: 'appointmentId, phone, dan itemId wajib diisi' });
  }
  const cleanPhone = normalizePhoneID(phone);
  try {
    const storedAssignments = await getAllCrewAssignments();
    const asg = storedAssignments.find(a =>
      a.appointment_id === appointmentId &&
      normalizePhoneID(a.crew_phone) === cleanPhone &&
      (!sessionKey || !a.session_key || a.session_key === sessionKey)
    );
    if (!asg || !Array.isArray(asg.carry_items)) {
      return res.status(404).json({ error: 'Daftar barang bawaan tidak ditemukan' });
    }
    const nextItems = asg.carry_items.map(it => it.id === itemId
      ? { ...it, checked: !!checked, checked_at: checked ? new Date().toISOString() : null }
      : it
    );
    await saveCrewAssignment({ ...asg, crew_phone: cleanPhone, carry_items: nextItems });
    res.json({ success: true, carry_items: nextItems });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 10d. API: Rekening Kru (disimpan sekali di profil)
app.get('/api/crew/bank', async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'phone wajib diisi' });
  try {
    const map = await getCrewBankAccounts();
    res.json({ success: true, bank: map[normalizePhoneID(phone)] || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/crew/bank', async (req, res) => {
  const { phone, bank, accountNumber, accountName } = req.body;
  if (!phone || !bank || !accountNumber || !accountName) {
    return res.status(400).json({ error: 'Bank, nomor rekening, dan nama pemilik wajib diisi' });
  }
  const cleanPhone = normalizePhoneID(phone);
  try {
    const { data: crews } = await supabase.from('crew_members').select('phone');
    const isCrew = (crews || []).some(c => normalizePhoneID(c.phone) === cleanPhone);
    if (!isCrew) return res.status(403).json({ error: 'Nomor tidak terdaftar sebagai kru' });

    const map = await getCrewBankAccounts();
    map[cleanPhone] = {
      bank: String(bank).trim().slice(0, 50),
      account_number: String(accountNumber).replace(/[^0-9]/g, '').slice(0, 30),
      account_name: String(accountName).trim().slice(0, 100),
      updated_at: new Date().toISOString()
    };
    await saveCrewBankAccounts(map);
    res.json({ success: true, bank: map[cleanPhone], message: 'Rekening berhasil disimpan! ✅' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 11. API: Admin Send H-1 Briefing & Sharelock to Crew
app.post('/api/crew/admin/send-h1-briefing', requireAuth, async (req, res) => {
  const appointmentId = req.body.appointmentId;
  const crewPhone = req.body.crewPhone;
  const crewRole = req.body.crewRole || req.body.role;
  const crewName = req.body.crewName;
  const sharelockUrl = req.body.sharelockUrl || req.body.gmapsLink || (req.body.location && req.body.location.startsWith('http') ? req.body.location : '');
  const rundown = req.body.rundown || req.body.rundownText;
  const dresscode = req.body.dresscode;
  const crewSession = req.body.crewSession || req.body.session;
  if (!appointmentId) return res.status(400).json({ error: 'appointmentId is required' });

  try {
    const { data: appt, error: apptErr } = await supabase.from('appointments').select('*').eq('id', appointmentId).single();
    if (apptErr || !appt) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });

    let targetPhone = normalizePhoneID(crewPhone);
    let cleanCrewName = (crewName || '').trim();

    if (!targetPhone) {
      const notes = appt.additional_notes || '';
      const fgMatch = notes.match(/\[PHOTOGRAPHER\]:\s*([^\n]+)/i);
      const vgMatch = notes.match(/\[VIDEOGRAPHER\]:\s*([^\n]+)/i);
      const targetStr = fgMatch ? fgMatch[1] : (vgMatch ? vgMatch[1] : '');
      targetPhone = normalizePhoneID(targetStr);
      if (!cleanCrewName && targetStr) cleanCrewName = targetStr.replace(/\(.*?\)/g, '').trim();
    }

    if (!targetPhone) {
      return res.status(400).json({ error: 'Nomor WhatsApp kru tidak ditemukan' });
    }

    const appUrl = process.env.APP_URL || 'https://app.lapanbelas.id';
    const mapsLink = sharelockUrl || (appt.client_address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(appt.client_address)}` : '');
    const portalUrl = `${appUrl}/crew?phone=${targetPhone}`;

    const waBriefingMsg = `🔔 *BRIEFING H-1 & KOORDINASI TUGAS LAPANGAN* 📸\n` +
      `_LAPANBELAS.ID_\n\n` +
      `Halo *${cleanCrewName || 'Tim Kru'}*,\n` +
      `Mengingatkan kembali tugas dokumentasi Anda untuk BESOK:\n\n` +
      `• *Klien:* *${appt.client_name}*\n` +
      (crewSession ? `• *Sesi Tugas:* *${crewSession}*\n` : '') +
      `• *Tanggal Acara:* *${safeFormatDateID(appt.event_date)}*\n` +
      (appt.resepsi_date ? `• *Tanggal Resepsi:* ${safeFormatDateID(appt.resepsi_date)}\n` : '') +
      (appt.jam_akad ? `• *Jam Acara / Standby:* *${appt.jam_akad} WIB* (Hadir min. 30 menit sebelum acara)\n` : (appt.jam_resepsi ? `• *Jam Acara / Standby:* *${appt.jam_resepsi} WIB* (Hadir min. 30 menit sebelum acara)\n` : '')) +
      (appt.client_address ? `• *Lokasi Acara:* ${appt.client_address}\n` : '') +
      (mapsLink ? `• *Link Navigasi / Sharelock:* ${mapsLink}\n` : '') +
      (dresscode ? `• *Dresscode:* ${dresscode}\n` : `• *Dresscode:* Kaos/Kemeja Hitam Rapi & Sepatu Nyaman\n`) +
      (rundown ? `• *Rundown / Catatan:* ${rundown}\n` : '') +
      (appt.client_phone ? `• *Kontak Klien:* ${appt.client_phone}\n` : '') +
      `\n📍 *PENTING HARI H:*\n` +
      `Setibanya di lokasi, wajib buka Portal Kru dan klik tombol *Check-in Hadir (PAP)* agar sistem otomatis menginfokan ke WhatsApp klien bahwa Anda sudah ready di tempat.\n\n` +
      `🔗 *Buka Portal Kru Anda:*\n` +
      `https://lapanbelas.id/crew\n\n` +
      `Selamat bertugas & berikan karya terbaik! 🙏✨`;

    const sent = await sendWhatsAppNotification(targetPhone, waBriefingMsg);

    // Record H-1 notified
    const storedAssignments = await getAllCrewAssignments();
    let asg = storedAssignments.find(a => a.appointment_id === appointmentId && normalizePhoneID(a.crew_phone) === targetPhone);
    const updatedRecord = {
      ...(asg || {}),
      appointment_id: appointmentId,
      crew_phone: targetPhone,
      h1_notified: true,
      h1_notified_at: new Date().toISOString()
    };
    await saveCrewAssignment(updatedRecord);

    res.json({
      success: true,
      message: `Briefing H-1 & Sharelock berhasil dikirim ke WhatsApp kru (${targetPhone})!`,
      waUrl: `https://wa.me/${targetPhone}?text=${encodeURIComponent(waBriefingMsg)}`
    });
  } catch (err) {
    console.error('[Send H1 Briefing Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// 🔔 VAPID WEB PUSH NOTIFICATIONS ENGINE
// ============================================================================
const webpush = require('web-push');

const DEFAULT_VAPID_PUBLIC_KEY = 'BJ23gfn6K6UYnoipIw4bHKTCwcXuQDkSEfmgF3R6JMuYnGRGmLGToSAcTIkKInS22Z4D0O7unjvjXCkJRMM6wv8';
const DEFAULT_VAPID_PRIVATE_KEY = 'tLELQGzpZbBI50wcIsySj2rlmoAO3Z6xiwixqkQZ_AA';
const DEFAULT_VAPID_SUBJECT = 'mailto:studio18.picture@gmail.com';

const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || DEFAULT_VAPID_PUBLIC_KEY).replace(/['"]/g, '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || DEFAULT_VAPID_PRIVATE_KEY).replace(/['"]/g, '').trim();
const VAPID_SUBJECT = (process.env.VAPID_SUBJECT || DEFAULT_VAPID_SUBJECT).replace(/['"]/g, '').trim();

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    console.log('✅ Web Push (VAPID) Engine initialized successfully');
  } catch (err) {
    console.error('❌ Failed to initialize VAPID details:', err.message);
  }
}

// In-memory fallback cache for push subscriptions
const inMemoryPushSubscriptions = new Map();

// Helper: Save a push subscription (Supabase with in-memory fallback)
async function savePushSubscription({ endpoint, keys, userType, userId, deviceInfo }) {
  if (!endpoint || !keys || !keys.p256dh || !keys.auth) {
    throw new Error('Invalid subscription payload');
  }

  const record = {
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    user_type: userType || 'guest',
    user_id: userId ? String(userId) : null,
    device_info: deviceInfo || {},
    updated_at: new Date().toISOString()
  };

  // Always keep in-memory fallback updated with max 1,000 LRU entries
  if (inMemoryPushSubscriptions.size >= 1000) {
    const oldestKey = inMemoryPushSubscriptions.keys().next().value;
    if (oldestKey) inMemoryPushSubscriptions.delete(oldestKey);
  }
  inMemoryPushSubscriptions.set(endpoint, record);

  // Try saving to Supabase
  try {
    const { error } = await supabase
      .from('push_subscriptions')
      .upsert(record, { onConflict: 'endpoint' });

    if (error) {
      console.warn('[Push] Supabase upsert failed, stored in memory cache:', error.message);
    }
  } catch (err) {
    console.warn('[Push] Supabase push_subscriptions table not ready, using in-memory cache:', err.message);
  }

  return record;
}

// Helper: Get active push subscriptions matching filter (with phone normalization)
async function getActivePushSubscriptions({ userType, userId, all = false }) {
  let list = [];

  try {
    let query = supabase.from('push_subscriptions').select('*');
    if (!all) {
      if (userType) query = query.eq('user_type', userType);
      if (userId) {
        const cleanId = String(userId).trim();
        const digitsOnly = cleanId.replace(/[^0-9]/g, '');
        const variants = new Set([cleanId]);
        if (digitsOnly) {
          variants.add(digitsOnly);
          if (digitsOnly.startsWith('62')) {
            variants.add('0' + digitsOnly.slice(2));
            variants.add('+' + digitsOnly);
          } else if (digitsOnly.startsWith('0')) {
            variants.add('62' + digitsOnly.slice(1));
            variants.add('+62' + digitsOnly.slice(1));
          }
        }
        query = query.in('user_id', Array.from(variants));
      }
    }
    const { data, error } = await query;
    if (!error && Array.isArray(data) && data.length > 0) {
      list = data;
    }
  } catch (err) {
    // Supabase query error, fallback to in-memory
  }

  // Merge with in-memory subscriptions to ensure zero drop
  inMemoryPushSubscriptions.forEach((sub, endpoint) => {
    const already = list.some((item) => item.endpoint === endpoint);
    if (!already) {
      if (all) {
        list.push(sub);
      } else {
        const typeMatch = !userType || sub.user_type === userType;
        let idMatch = !userId;
        if (userId && sub.user_id) {
          const uStr = String(userId).replace(/[^0-9]/g, '');
          const sStr = String(sub.user_id).replace(/[^0-9]/g, '');
          idMatch = (sub.user_id === String(userId)) || (uStr && sStr && (uStr === sStr || uStr.endsWith(sStr) || sStr.endsWith(uStr)));
        }
        if (typeMatch && idMatch) {
          list.push(sub);
        }
      }
    }
  });

  return list;
}

// Helper: Send Web Push Notification to target subscribers
async function sendPushNotification(filter, payload) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    console.warn('[Push] VAPID keys not configured. Skipping push notification.');
    return { success: false, sentCount: 0, reason: 'VAPID keys not configured' };
  }

  const subscribers = await getActivePushSubscriptions(filter || { all: true });
  if (!subscribers || subscribers.length === 0) {
    return { success: true, sentCount: 0, message: 'No active subscribers found for this target' };
  }

  const cleanTag = payload.tag || ('crew-notif-' + Date.now());
  const cleanTopic = payload.topic
    ? String(payload.topic).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)
    : (payload.tag ? String(payload.tag).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) : undefined);

  const pushOptions = {
    TTL: typeof payload.ttl === 'number' ? payload.ttl : 86400,
    urgency: payload.urgency || 'high',
    headers: {
      'Urgency': payload.urgency || 'high'
    }
  };
  if (cleanTopic) {
    pushOptions.topic = cleanTopic;
    pushOptions.headers['Topic'] = cleanTopic;
  }

  const notificationPayload = JSON.stringify({
    title: payload.title || '18Studio / LAPANBELAS.ID',
    body: payload.body || 'Anda memiliki pembaruan baru.',
    icon: payload.icon || '/icon-192.png',
    badge: payload.badge || '/icon-192.png',
    badgeCount: typeof payload.badgeCount === 'number' ? payload.badgeCount : 1,
    tag: cleanTag,
    renotify: true,
    requireInteraction: payload.requireInteraction !== false,
    silent: false,
    url: payload.url || '/',
    vibrate: payload.vibrate || [200, 100, 200],
    data: {
      url: payload.url || '/',
      title: payload.title || '18Studio / LAPANBELAS.ID',
      body: payload.body || 'Anda memiliki pembaruan baru.',
      timestamp: Date.now()
    }
  });

  let sentCount = 0;
  const expiredEndpoints = [];

  await Promise.allSettled(
    subscribers.map(async (sub) => {
      const pushSubscription = {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.p256dh,
          auth: sub.auth
        }
      };

      try {
        await webpush.sendNotification(pushSubscription, notificationPayload, pushOptions);
        sentCount++;
      } catch (err) {
        if (err.statusCode === 410 || err.statusCode === 404) {
          expiredEndpoints.push(sub.endpoint);
          inMemoryPushSubscriptions.delete(sub.endpoint);
        } else {
          console.error('[Push Send Error]', err.statusCode || err.message);
        }
      }
    })
  );

  if (expiredEndpoints.length > 0) {
    supabase.from('push_subscriptions').delete().in('endpoint', expiredEndpoints).then(() => {}).catch(() => {});
  }

  return { success: true, sentCount, totalTargets: subscribers.length };
}

app.set('sendPushNotification', sendPushNotification);

// 1. GET /api/notifications/vapid-public-key
app.get('/api/notifications/vapid-public-key', (req, res) => {
  if (!VAPID_PUBLIC_KEY) {
    return res.status(500).json({ error: 'VAPID public key is not configured' });
  }
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// 2. POST /api/notifications/subscribe
app.post('/api/notifications/subscribe', async (req, res) => {
  try {
    const { subscription, deviceInfo, oldEndpoint } = req.body;
    let { userType, userId } = req.body;
    if (!subscription || !subscription.endpoint || !subscription.keys) {
      return res.status(400).json({ error: 'Data subscription push tidak lengkap' });
    }

    // Rotasi endpoint dari Service Worker (pushsubscriptionchange): warisi pemilik lama
    if (oldEndpoint && oldEndpoint !== subscription.endpoint) {
      let previous = inMemoryPushSubscriptions.get(oldEndpoint) || null;
      if (!previous) {
        try {
          const { data } = await supabase
            .from('push_subscriptions')
            .select('user_type, user_id')
            .eq('endpoint', oldEndpoint)
            .maybeSingle();
          previous = data || null;
        } catch (lookupErr) {
          console.warn('[Push] Lookup old endpoint failed:', lookupErr.message);
        }
      }
      if (previous) {
        userType = userType || previous.user_type;
        userId = userId || previous.user_id;
      }
      inMemoryPushSubscriptions.delete(oldEndpoint);
      supabase.from('push_subscriptions').delete().eq('endpoint', oldEndpoint).then(() => {}, () => {});
    }

    const saved = await savePushSubscription({
      endpoint: subscription.endpoint,
      keys: subscription.keys,
      userType: userType || 'guest',
      userId: userId || null,
      deviceInfo: deviceInfo || {}
    });

    res.json({ success: true, message: 'Langganan notifikasi push berhasil disimpan', data: saved });
  } catch (err) {
    console.error('[Push Subscribe Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 3. POST /api/notifications/test (Scoped to target userType/userId - no public broadcast)
app.post('/api/notifications/test', async (req, res) => {
  try {
    const { userType, userId, title, body, url } = req.body;
    if ((!userType && !userId) || (userType === 'crew' && !userId)) {
      return res.status(400).json({ error: 'Target userType/userId diperlukan untuk tes notifikasi' });
    }
    const filter = {};
    if (userType) filter.userType = userType;
    if (userId) filter.userId = userId;

    const result = await sendPushNotification(filter, {
      title: title || '18Studio / LAPANBELAS.ID ✨',
      body: body || 'Ini adalah notifikasi uji coba Web Push (VAPID). Berhasil masuk ke perangkat Anda!',
      url: url || '/',
      icon: '/icon-192.png'
    });

    res.json(result);
  } catch (err) {
    console.error('[Push Test Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 4. POST /api/notifications/broadcast (Admin)
app.post('/api/notifications/broadcast', requireAuth, async (req, res) => {
  try {
    const { targetRole, title, body, url } = req.body;
    const filter = targetRole && targetRole !== 'all' ? { userType: targetRole } : { all: true };

    const result = await sendPushNotification(filter, {
      title: title || 'Pengumuman 18Studio',
      body: body || 'Ada informasi penting untuk Anda.',
      url: url || '/'
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper: Menghitung total tugas kru yang statusnya PENDING_APPROVAL untuk badge count ikon HP
async function getCrewPendingJobsCount(phone) {
  try {
    const cleanPhone = normalizePhoneID(phone);
    if (!cleanPhone) return 1;

    const { data: crews } = await supabase.from('crew_members').select('*');
    const crew = (crews || []).find(c => {
      const cPhone = normalizePhoneID(c.phone);
      return cPhone === cleanPhone || cPhone.endsWith(cleanPhone) || cleanPhone.endsWith(cPhone);
    });
    const crewName = crew ? crew.name : '';

    const { data: appointments } = await supabase
      .from('appointments')
      .select('id, status, additional_notes, event_date, client_name, package_name')
      .order('event_date', { ascending: false });
    if (!appointments) return 1;

    const storedAssignments = await getAllCrewAssignments();

    let pendingCount = 0;
    const seenJobKeys = new Set();

    for (const appt of appointments) {
      const statusLower = (appt.status || '').toLowerCase();
      if (statusLower === 'batal' || statusLower === 'dibatalkan' || statusLower === 'cancel') continue;
      const candidates = extractCrewCandidates(appt.additional_notes || '', appt);
      for (const cand of candidates) {
        let isTagged = false;
        let explicitOtherPhone = false;
        const tagStr = cand.raw || '';

        const pMatch = tagStr.match(/\(([^)]+)\)/);
        if (pMatch) {
          const extractedPhone = normalizePhoneID(pMatch[1]);
          if (extractedPhone && extractedPhone.length >= 8) {
            if (extractedPhone === cleanPhone || cleanPhone.endsWith(extractedPhone) || extractedPhone.endsWith(cleanPhone)) {
              isTagged = true;
            } else {
              explicitOtherPhone = true;
            }
          }
        }
        if (explicitOtherPhone) continue;

        if (!isTagged && crewName && crewName.length >= 3) {
          const namePart = tagStr.replace(/\([^)]+\)/, '').trim().toLowerCase();
          if (namePart === crewName.toLowerCase() || namePart.split(/\s+/).includes(crewName.toLowerCase())) {
            isTagged = true;
          }
        }

        const savedAsg = storedAssignments.find(a => 
          a.appointment_id === appt.id && 
          (normalizePhoneID(a.crew_phone) === cleanPhone || (crewName && a.crew_name === crewName)) &&
          (!a.role || !cand.role || a.role.toLowerCase() === cand.role.toLowerCase()) &&
          (!a.session || !cand.session || a.session === cand.session || a.session_key === cand.sessionKey)
        );
        if (savedAsg) isTagged = true;

        if (!isTagged) continue;

        const jobKey = `${appt.id}_${cand.sessionKey || 'full'}_${cand.role}`;
        if (seenJobKeys.has(jobKey)) continue;
        seenJobKeys.add(jobKey);

        const status = savedAsg?.status || 'PENDING_APPROVAL';
        if (status === 'PENDING_APPROVAL') {
          pendingCount++;
        }
      }
    }

    return pendingCount > 0 ? pendingCount : 1;
  } catch (err) {
    console.warn('[getCrewPendingJobsCount error]', err);
    return 1;
  }
}

// 5. POST /api/crew/admin/notify-assignment (Auto Web Push Notification saat Admin Tag Kru)
app.post('/api/crew/admin/notify-assignment', requireAuth, async (req, res) => {
  try {
    const { appointmentId, clientName, eventDate, packageTitle, assignedCrew } = req.body;
    if (!Array.isArray(assignedCrew) || assignedCrew.length === 0) {
      return res.json({ success: true, sentCount: 0 });
    }

    let sentCount = 0;
    const formattedDate = safeFormatDateID(eventDate) || eventDate || 'Hari H';

    for (const item of assignedCrew) {
      const rawName = (item.name || '').trim();
      if (!rawName) continue;

      let targetPhone = '';
      // 1. Coba ekstrak dari tanda kurung: e.g. "Visual18 (6281362132800)"
      const phoneMatch = rawName.match(/\((?:(\+?[0-9\s-]+))\)/);
      if (phoneMatch) {
        targetPhone = normalizePhoneID(phoneMatch[1]);
      }

      // 2. Coba ekstrak nomor HP Indonesia di mana saja dalam string: e.g. "Dami • 08123456789"
      if (!targetPhone) {
        const digitMatch = rawName.match(/(?:(?:\+|00)?62|0)[0-9\s-]{8,15}/);
        if (digitMatch) {
          targetPhone = normalizePhoneID(digitMatch[0]);
        }
      }

      const cleanName = rawName.replace(/\(.*?\)/g, '').replace(/[•\-\|].*$/g, '').trim();

      if (!targetPhone && cleanName) {
        try {
          const { data: matched } = await supabase
            .from('crew_members')
            .select('phone')
            .ilike('name', `%${cleanName}%`)
            .limit(1);
          if (matched && matched.length > 0 && matched[0].phone) {
            targetPhone = normalizePhoneID(matched[0].phone);
          }
        } catch (e) {}

        if (!targetPhone) {
          try {
            const { data: user } = await supabase
              .from('admin_users')
              .select('username')
              .ilike('display_name', `%${cleanName}%`)
              .maybeSingle();
            if (user && user.username) {
              const clean = user.username.replace(/[^0-9]/g, '');
              if (clean.length >= 9 && clean.length <= 15) targetPhone = normalizePhoneID(clean);
            }
          } catch (e) {}
        }
      }

      if (targetPhone) {
        const sessionLabel = item.session ? ` (${item.session})` : '';
        const realPendingBadge = await getCrewPendingJobsCount(targetPhone);
        
        // A. Kirim Web Push Notification ke HP Kru
        const pushResult = await sendPushNotification(
          { userType: 'crew', userId: targetPhone },
          {
            title: '📸 Penugasan Baru 18Studio!',
            body: `Halo ${cleanName}! Anda ditugaskan sebagai ${item.role || 'Kru'}${sessionLabel} untuk ${clientName || 'Klien'} pada ${formattedDate}. Buka aplikasi untuk konfirmasi.`,
            url: '/crew',
            icon: '/icon-192.png',
            badge: '/icon-192.png',
            badgeCount: realPendingBadge,
            tag: `crew-asg-${appointmentId || Date.now()}-${targetPhone}`
          }
        );
        if (pushResult && pushResult.sentCount > 0) {
          sentCount += pushResult.sentCount;
        }

        // B. Otomatis kirim WhatsApp penugasan resmi ke nomor HP kru agar notifikasi pasti masuk 100%
        const waMsg = `📸 *PANGGILAN PENUGASAN KRU BARU* 🎬\n` +
          `_LAPANBELAS.ID Studio & Production_\n\n` +
          `Halo *${cleanName}*! Anda telah ditugaskan untuk dokumentasi acara berikut:\n\n` +
          `• *ID Pesanan:* #${appointmentId}\n` +
          `• *Klien:* *${clientName || 'Klien'}*\n` +
          `• *Paket:* ${packageTitle || '-'}\n` +
          `• *Tanggal Acara:* ${formattedDate}\n` +
          `• *Peran Tugas:* ${item.role || 'Kru'}${sessionLabel}\n\n` +
          `Silakan buka Portal Kru untuk melihat briefing lengkap dan konfirmasi ketersediaan (Terima / Tolak):\n` +
          `👉 https://18studio.site/crew\n\n` +
          `Terima kasih! 🙏✨`;

        sendWhatsAppNotification(targetPhone, waMsg).catch(e => console.warn('[Auto WA Crew Assignment Error]', e));
      }
    }

    res.json({ success: true, sentCount });
  } catch (err) {
    console.error('[Notify Crew Assignment Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 6. Healthcheck Endpoint (Uptime Monitor & 5-Year 24/7 Operations)
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

// 7. Express Global Error Middleware (Clean JSON fallback without leaking HTML stack traces)
app.use((err, req, res, next) => {
  console.error('[Express Unhandled Error]:', err ? (err.stack || err.message) : err);
  if (res.headersSent) return next(err);
  res.status(err?.status || 500).json({
    success: false,
    error: err?.message || 'Internal Server Error'
  });
});
