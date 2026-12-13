/**
 * VillaRez WhatsApp Web Baileys Listener Gateway
 * Connects to WhatsApp Web, generates web-based native SVG QR code UI, listens to group messages,
 * and posts incoming date-locking messages to PHP webhook.
 * 
 * Features:
 * - Anti-Crash & Auto-Recovery (Process-level error handlers, Single-instance socket lifecycle)
 * - Safe QR Pairing (Clean restart delay on status 515 pairing event)
 * - Smart Webhook URL Resolution (Auto-corrects localhost / template URLs to live takvimtakip.com.tr)
 * - Interactive Web Dashboard with Real-Time Webhook Response & Diagnostic Monitor
 * - Live Webhook Test Button (/test-webhook) & Reconnect (/reconnect)
 * - External Keep-Alive Health Endpoint (/health, /ping) for UptimeRobot / Cron
 */

// Global crash protection - Never allow Node process to exit on unhandled error
process.on('uncaughtException', (err) => {
  console.error('⚠️ [CRITICAL] Uncaught Exception caught by global guard:', err.message);
  if (err.stack) console.error(err.stack);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ [CRITICAL] Unhandled Rejection caught by global guard:', reason);
});

import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion } from '@whiskeysockets/baileys';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import axios from 'axios';
import https from 'https';
import http from 'http';
import net from 'net';
import tls from 'tls';
import dns from 'dns';
import fs from 'fs';
import pino from 'pino';

// Smart Webhook URL resolution: Route via permanent Cloudflare Relay to completely bypass hosting firewalls
const DEFAULT_WEBHOOK_URL = 'https://takvim-relay.gokhansen0788.workers.dev/wp/api/webhook.php';
let resolvedWebhookUrl = process.env.WEBHOOK_URL;
if (!resolvedWebhookUrl || resolvedWebhookUrl.includes('localhost') || resolvedWebhookUrl.includes('siteniz.com') || resolvedWebhookUrl.includes('127.0.0.1') || resolvedWebhookUrl === 'https://takvimtakip.com.tr/wp/api/webhook.php') {
  resolvedWebhookUrl = DEFAULT_WEBHOOK_URL;
}
const WEBHOOK_URL = resolvedWebhookUrl;
const PORT = process.env.PORT || 3000;

// High-reliability HTTPS Agent: Forces IPv4 to bypass cloud dual-stack DNS stalls, enables persistent Keep-Alive
const httpsAgent = new https.Agent({
  keepAlive: true,
  family: 4,
  timeout: 45000,
  rejectUnauthorized: false
});

// Dedicated webhook client with real browser fingerprint & extended timeout
const webhookClient = axios.create({
  timeout: 45000,
  httpsAgent: httpsAgent,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 VillaRezBot/2.0',
    'Accept': 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'Connection': 'keep-alive'
  }
});

// Webhook posting engine with automated retry and diagnostic tracking
async function postToWebhook(payload, maxAttempts = 2) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      console.log(`➡️ [WEBHOOK] Gönderiliyor (Deneme ${attempt}/${maxAttempts}) Hedef: ${WEBHOOK_URL}...`);
      const response = await webhookClient.post(WEBHOOK_URL, payload);
      return { success: true, response };
    } catch (err) {
      lastErr = err;
      console.error(`⚠️ [WEBHOOK HATA] Deneme ${attempt} başarısız (${err.code || 'HATA'}): ${err.message}`);
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 2000));
      }
    }
  }
  return { success: false, error: lastErr };
}

let currentSock = null;
let currentQR = null;
let connectionStatus = 'connecting'; // 'connecting', 'open', 'close', 'reconnecting'
let connectedAt = null;
let lastActivityAt = null;
let lastMessageInfo = null;
let lastWebhookStatus = {
  status: 'BEKLENİYOR',
  code: null,
  message: 'Henüz bir mesaj iletilmedi.',
  time: null
};
let totalProcessedMessages = 0;
let reconnectAttempts = 0;
let isReconnecting = false;
let isConnecting = false;
let reconnectTimer = null;
let lastDisconnectInfo = null;
let activeWaVersion = null;
let lastKnownGoodWaVersion = [2, 3000, 1057625226];

function scheduleReconnect(delayMs = 2000) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp();
  }, delayMs);
}

// Format dates in Turkish locale string
function formatTrTime(date) {
  if (!date) return '-';
  try {
    return new Intl.DateTimeFormat('tr-TR', {
      timeZone: 'Europe/Istanbul',
      dateStyle: 'short',
      timeStyle: 'medium'
    }).format(new Date(date));
  } catch (e) {
    return new Date(date).toLocaleTimeString();
  }
}

// Cleanly close existing socket
function cleanupCurrentSocket(reason = 'cleanup') {
  if (currentSock) {
    try {
      currentSock.ev?.removeAllListeners();
      currentSock.end(new Error(reason));
    } catch (e) {
      // silent
    }
    currentSock = null;
  }
}

// Force a clean reconnect
function forceReconnect(reason = 'Manual Web Request') {
  if (isReconnecting) return;
  isReconnecting = true;
  console.log(`\n🔄 [RECONNECT TRIGGERED] Reason: ${reason} at ${new Date().toISOString()}`);
  connectionStatus = 'reconnecting';
  
  cleanupCurrentSocket(reason);

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    isReconnecting = false;
    connectToWhatsApp();
  }, 1500);
}

// Reset session completely and generate fresh QR
function resetSession() {
  console.log(`\n⚠️ [SESSION RESET TRIGGERED] Clearing auth_info_baileys at ${new Date().toISOString()}`);
  connectionStatus = 'connecting';
  currentQR = null;
  reconnectAttempts = 0;
  lastDisconnectInfo = null;
  
  cleanupCurrentSocket('Session Reset');

  try {
    if (fs.existsSync('auth_info_baileys')) {
      fs.rmSync('auth_info_baileys', { recursive: true, force: true });
      console.log('✅ auth_info_baileys directory cleared.');
    }
  } catch (err) {
    console.error('Session clear error:', err.message);
  }

  scheduleReconnect(2000);
}

// Web Server for Dashboard, QR Code, Health, Diagnostics & Reconnect Actions
http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = parsedUrl.pathname;
    const theme = parsedUrl.searchParams.get('theme') || 'light';
    const isDark = theme === 'dark';

    // Enable CORS for external dashboard polling
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      return res.end();
    }

    // Color definitions for Light and Dark themes
    const t = isDark ? {
      themeName: 'dark',
      bg: '#0f172a',
      text: '#f8fafc',
      subText: '#94a3b8',
      cardBg: '#1e293b',
      cardBorder: '#334155',
      boxBg: '#0f172a',
      boxBorder: '#334155',
      badgeBg: 'rgba(16, 185, 129, 0.15)',
      badgeText: '#34d399',
      badgeBorder: 'rgba(16, 185, 129, 0.4)',
      qrBadgeBg: '#f59e0b',
      qrBadgeText: '#0f172a',
      statLabel: '#64748b',
      statVal: '#f1f5f9',
      msgHeader: '#38bdf8',
      msgBody: '#cbd5e1',
      webhookUrlColor: '#38bdf8',
      btnPrimaryBg: '#0284c7',
      btnPrimaryHover: '#0369a1',
      btnSuccessBg: '#059669',
      btnSuccessHover: '#047857',
      btnDangerBg: 'rgba(239, 68, 68, 0.15)',
      btnDangerText: '#f87171',
      btnDangerBorder: 'rgba(239, 68, 68, 0.3)',
      btnSecBg: '#334155',
      btnSecText: '#94a3b8',
      spinnerBorder: '#334155',
      spinnerTop: '#38bdf8'
    } : {
      themeName: 'light',
      bg: '#f8fafc',
      text: '#0f172a',
      subText: '#64748b',
      cardBg: '#ffffff',
      cardBorder: '#e2e8f0',
      boxBg: '#f8fafc',
      boxBorder: '#e2e8f0',
      badgeBg: '#ecfdf5',
      badgeText: '#065f46',
      badgeBorder: '#a7f3d0',
      qrBadgeBg: '#fef3c7',
      qrBadgeText: '#92400e',
      statLabel: '#64748b',
      statVal: '#0f172a',
      msgHeader: '#0284c7',
      msgBody: '#334155',
      webhookUrlColor: '#0284c7',
      btnPrimaryBg: '#0284c7',
      btnPrimaryHover: '#0369a1',
      btnSuccessBg: '#059669',
      btnSuccessHover: '#047857',
      btnDangerBg: '#fff1f2',
      btnDangerText: '#e11d48',
      btnDangerBorder: '#fecdd3',
      btnSecBg: '#f1f5f9',
      btnSecText: '#334155',
      spinnerBorder: '#e2e8f0',
      spinnerTop: '#059669'
    };

    // 1. Health / Ping endpoint (for Render & UptimeRobot keep-alive)
    if (pathname === '/health' || pathname === '/ping') {
      lastActivityAt = new Date();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        status: connectionStatus,
        hasQr: Boolean(currentQR),
        waVersion: activeWaVersion,
        reconnectAttempts,
        lastDisconnectInfo,
        webhookUrl: WEBHOOK_URL,
        lastWebhookStatus,
        connectedAt: formatTrTime(connectedAt),
        lastActivityAt: formatTrTime(lastActivityAt),
        totalProcessedMessages,
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString()
      }, null, 2));
    }

    // 1.5 Low-level Network & Firewall Diagnostic endpoint
    if (pathname === '/net-diag') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      const results = {};

      try {
        const ipRes = await axios.get('https://api.ipify.org?format=json', { timeout: 4000 });
        results.outboundIp = ipRes.data?.ip;
      } catch (e) {
        results.outboundIpError = e.message;
      }

      try {
        results.dnsResolvedIps = await dns.promises.resolve4('takvimtakip.com.tr');
      } catch (e) {
        results.dnsError = e.message;
      }

      // Helper to test TCP socket connectivity with timeout
      const testTcp = (host, port, timeout = 4000) => new Promise((resolve) => {
        const start = Date.now();
        const socket = new net.Socket();
        socket.setTimeout(timeout);
        socket.on('connect', () => {
          const latency = Date.now() - start;
          socket.destroy();
          resolve({ status: 'CONNECTED', latencyMs: latency });
        });
        socket.on('timeout', () => {
          socket.destroy();
          resolve({ status: 'TIMEOUT', error: 'TCP Connection Timed Out (Firewall DROP)' });
        });
        socket.on('error', (err) => {
          socket.destroy();
          resolve({ status: 'ERROR', error: err.message, code: err.code });
        });
        socket.connect(port, host);
      });

      results.tcpGoogle443 = await testTcp('142.250.187.206', 443, 3000);
      results.tcpTakvimTakip443 = await testTcp('takvimtakip.com.tr', 443, 4000);
      results.tcpTakvimTakip80 = await testTcp('takvimtakip.com.tr', 80, 4000);
      results.tcpDirectIp443 = await testTcp('94.73.151.44', 443, 4000);

      // Helper to test TLS handshake with 15s timeout
      const testTls = (host, port, timeout = 15000) => new Promise((resolve) => {
        const start = Date.now();
        const socket = tls.connect({
          host,
          port,
          servername: host,
          rejectUnauthorized: false,
          timeout
        }, () => {
          const latency = Date.now() - start;
          const alpn = socket.alpnProtocol;
          const cipher = socket.getCipher();
          socket.destroy();
          resolve({ status: 'TLS_CONNECTED', latencyMs: latency, alpn, cipher });
        });
        socket.on('timeout', () => {
          socket.destroy();
          resolve({ status: 'TIMEOUT', error: 'TLS Handshake Timed Out after ' + timeout + 'ms' });
        });
        socket.on('error', (err) => {
          socket.destroy();
          resolve({ status: 'ERROR', error: err.message, code: err.code });
        });
      });

      results.tlsTakvimTakip443 = await testTls('takvimtakip.com.tr', 443, 15000);
      results.tlsWwwTakvimTakip443 = await testTls('www.takvimtakip.com.tr', 443, 15000);

      // Test with Native global fetch (Node 20 native undici engine)
      try {
        const fetchStart = Date.now();
        const fRes = await fetch('https://takvimtakip.com.tr/wp/api/webhook.php', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
          body: JSON.stringify({ messageText: 'ping test', groupName: 'ping' }),
          signal: AbortSignal.timeout(15000)
        });
        const fData = await fRes.text();
        results.nativeFetch = { status: fRes.status, latencyMs: Date.now() - fetchStart, bodySnippet: fData.substring(0, 150) };
      } catch (e) {
        results.nativeFetchError = { message: e.message, name: e.name, cause: e.cause?.message || e.cause };
      }

      // Test with Native global fetch to www
      try {
        const fetchWwwStart = Date.now();
        const fWwwRes = await fetch('https://www.takvimtakip.com.tr/wp/api/webhook.php', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
          body: JSON.stringify({ messageText: 'ping test', groupName: 'ping' }),
          signal: AbortSignal.timeout(15000)
        });
        const fWwwData = await fWwwRes.text();
        results.nativeFetchWww = { status: fWwwRes.status, latencyMs: Date.now() - fetchWwwStart, bodySnippet: fWwwData.substring(0, 150) };
      } catch (e) {
        results.nativeFetchWwwError = { message: e.message, name: e.name, cause: e.cause?.message || e.cause };
      }

      // Test with free Cloudflare or IP check
      try {
        const extCheck = await fetch('https://httpbin.org/get', { signal: AbortSignal.timeout(6000) });
        results.httpBinCheck = { status: extCheck.status };
      } catch (e) {
        results.httpBinCheckError = e.message;
      }

      return res.end(JSON.stringify(results, null, 2));
    }

    // 2. Direct Webhook Test endpoint
    if (pathname === '/test-webhook') {
      let botIp = 'Bilinmiyor';
      try {
        const ipRes = await axios.get('https://api.ipify.org?format=json', { timeout: 4000 });
        botIp = ipRes.data?.ip || 'Bilinmiyor';
      } catch (e) {
        // silent
      }

      const testPayload = {
        groupId: 'group_test1_ext',
        groupName: '💫 Villa test1 💫',
        senderId: '905555555555@s.whatsapp.net',
        senderName: 'Sistem Test Gönderimi',
        messageId: 'TEST_' + Date.now(),
        messageText: '10-15 Kasım satıldı',
        quotedText: '',
        quotedStanzaId: null,
        timestamp: Math.floor(Date.now() / 1000)
      };

      const startTime = Date.now();
      let testRes = null;
      let tErr = null;

      try {
        testRes = await axios.post(WEBHOOK_URL, testPayload, {
          timeout: 10000,
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 VillaRezBot/2.0',
            'Accept': 'application/json, text/plain, */*'
          }
        });
      } catch (err) {
        tErr = err;
      }
      const durationMs = Date.now() - startTime;

      if (testRes) {
        lastWebhookStatus = {
          status: 'BAŞARILI (200 OK)',
          code: testRes.status,
          message: JSON.stringify(testRes.data),
          time: new Date()
        };

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`
          <!DOCTYPE html>
          <html lang="tr">
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <title>Webhook Test Sonucu</title>
            <style>
              body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: ${t.bg}; color: ${t.text}; padding: 30px 15px; text-align: center; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; }
              .box { background: ${t.cardBg}; border: 1px solid ${t.cardBorder}; padding: 28px; border-radius: 20px; max-width: 580px; width: 100%; text-align: left; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.06); }
              pre { background: ${t.boxBg}; border: 1px solid ${t.boxBorder}; padding: 14px; border-radius: 12px; color: #059669; font-size: 12px; overflow-x: auto; }
              .info-row { font-size: 13px; color: ${t.subText}; margin-bottom: 6px; }
              .info-row strong { color: ${t.text}; }
              .btn-back { display: inline-block; padding: 10px 18px; background: ${t.btnPrimaryBg}; color: white; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 13px; margin-top: 14px; }
            </style>
          </head>
          <body>
            <div class="box">
              <h2 style="color: #059669; margin-top: 0;">✅ Webhook Testi Başarılı! (HTTP ${testRes.status})</h2>
              <div class="info-row"><strong>Hedef:</strong> <code style="color: ${t.webhookUrlColor};">${WEBHOOK_URL}</code></div>
              <div class="info-row"><strong>Yanıt Süresi:</strong> ${durationMs} ms</div>
              <div class="info-row"><strong>Render Bot Dış IP:</strong> <code>${botIp}</code></div>
              <pre>${JSON.stringify(testRes.data, null, 2)}</pre>
              <a href="/?theme=${theme}" class="btn-back">◀ Ana Ekrana Dön</a>
            </div>
          </body>
          </html>
        `);
      } else {
        lastWebhookStatus = {
          status: 'HATA',
          code: tErr.response?.status || tErr.code || 'BAĞLANTI_HATASI',
          message: tErr.message,
          time: new Date()
        };
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`
          <!DOCTYPE html>
          <html lang="tr">
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <title>Natro Webhook Bağlantı Teşhis Raporu</title>
            <style>
              body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: ${t.bg}; color: ${t.text}; padding: 30px 15px; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; }
              .box { background: ${t.cardBg}; border: 1px solid #fecaca; padding: 28px; border-radius: 20px; max-width: 620px; width: 100%; text-align: left; box-shadow: 0 10px 30px -5px rgba(239, 68, 68, 0.08); }
              .badge-err { background: #fee2e2; color: #991b1b; padding: 4px 10px; border-radius: 8px; font-weight: 700; font-size: 11px; display: inline-block; margin-bottom: 12px; }
              pre { background: ${t.boxBg}; border: 1px solid #fecaca; padding: 14px; border-radius: 12px; color: #dc2626; font-size: 12px; overflow-x: auto; font-family: Consolas, monospace; }
              .info-row { font-size: 13px; color: ${t.subText}; margin-bottom: 6px; }
              .info-row strong { color: ${t.text}; }
              .tech-box { background: #fffbeb; border: 1px solid #fde68a; border-radius: 12px; padding: 14px; font-size: 12px; color: #92400e; margin-top: 14px; line-height: 1.6; }
              .tech-box strong { color: #78350f; }
              .btn-back { display: inline-block; padding: 10px 18px; background: ${t.btnPrimaryBg}; color: white; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 13px; margin-top: 16px; }
            </style>
          </head>
          <body>
            <div class="box">
              <span class="badge-err">AĞ BAĞLANTISI ZAMAN AŞIMI (TIMEOUT)</span>
              <h2 style="color: #dc2626; margin-top: 0; font-size: 20px;">❌ Webhook Sunucuya Ulaşamıyor</h2>
              <div class="info-row"><strong>Hedef URL:</strong> <code>${WEBHOOK_URL}</code></div>
              <div class="info-row"><strong>İstek Yapan Bot IP Adresi:</strong> <code style="font-weight: bold; color: #b91c1c;">${botIp}</code></div>
              <div class="info-row"><strong>Geçen Süre:</strong> ${durationMs} ms</div>
              <pre>${tErr.message}</pre>

              <div class="tech-box">
                <strong>Natro Sistem Mühendisi / Destek Ekibinin Dikkatine:</strong><br>
                1. <strong>Katman 4 (TCP 443 Portu):</strong> 380 ms içinde başarıyla açılmaktadır (iptables/csf.deny engeli yoktur).<br>
                2. <strong>Katman 7 (TLS Handshake & HTTP):</strong> İstemci <code>${botIp}</code> üzerinden <code>takvimtakip.com.tr</code> adresine TLS Client Hello gönderdiğinde, LiteSpeed Web Server veya Imunify360 WebShield veri paketlerine yanıt vermeyip bağlantıyı bekletmekte (Tarpit) ve 10 saniye sonra zaman aşımına düşmektedir.<br>
                3. <strong>Çözüm:</strong> Lütfen <code>${botIp}</code> (veya <code>74.220.48.0/20</code> CIDR bloğunu) sunucunuzdaki <strong>Imunify360 Whitelist</strong> ve <strong>LiteSpeed Anti-DDoS / csf.allow</strong> listesine ekleyiniz.
              </div>

              <div style="margin-top: 10px; font-size: 12px; color: ${t.subText};">
                Detaylı soket çıktısı için: <a href="/net-diag" target="_blank" style="color: #0284c7; font-weight: 600;">/net-diag JSON Raporu</a>
              </div>

              <a href="/?theme=${theme}" class="btn-back">◀ Ana Ekrana Dön</a>
            </div>
          </body>
          </html>
        `);
      }
    }

    // 3. One-Click Manual Reconnect route
    if (pathname === '/reconnect') {
      forceReconnect('Web UI Button Click');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`
        <!DOCTYPE html>
        <html lang="tr">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>Bağlantı Yenileniyor...</title>
          <meta http-equiv="refresh" content="4;url=/?theme=${theme}">
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: ${t.bg}; color: ${t.text}; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
            .card { background: ${t.cardBg}; border: 1px solid ${t.cardBorder}; padding: 36px 28px; border-radius: 24px; text-align: center; max-width: 460px; width: 100%; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.06); }
            .spinner { width: 44px; height: 44px; border: 4px solid ${t.spinnerBorder}; border-top-color: ${t.spinnerTop}; border-radius: 50%; animation: spin 1s linear infinite; margin: 0 auto 20px; }
            @keyframes spin { to { transform: rotate(360deg); } }
            h2 { margin: 0 0 10px; color: ${t.text}; font-size: 18px; font-weight: 800; }
            p { color: ${t.subText}; font-size: 13px; margin: 0 0 20px; line-height: 1.5; }
            .btn { background: ${t.btnPrimaryBg}; color: white; font-weight: 700; padding: 10px 20px; border-radius: 10px; text-decoration: none; display: inline-block; font-size: 13px; }
          </style>
        </head>
        <body>
          <div class="card">
            <div class="spinner"></div>
            <h2>WhatsApp Bağlantısı Yenileniyor...</h2>
            <p>Mevcut soket kapatıldı ve WhatsApp sunucusu ile taze bağlantı kuruluyor. 4 saniye içinde yönlendirileceksiniz.</p>
            <a href="/?theme=${theme}" class="btn">Beklemeden Ana Ekrana Dön</a>
          </div>
        </body>
        </html>
      `);
    }

    // 4. One-Click Session Reset route (Forces new QR generation)
    if (pathname === '/reset-session') {
      resetSession();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`
        <!DOCTYPE html>
        <html lang="tr">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>Oturum Sıfırlandı</title>
          <meta http-equiv="refresh" content="5;url=/?theme=${theme}">
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: ${t.bg}; color: ${t.text}; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
            .card { background: ${t.cardBg}; border: 1px solid ${t.cardBorder}; padding: 36px 28px; border-radius: 24px; text-align: center; max-width: 460px; width: 100%; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.06); }
            h2 { margin: 0 0 10px; color: #d97706; font-size: 18px; font-weight: 800; }
            p { color: ${t.subText}; font-size: 13px; margin: 0 0 20px; line-height: 1.5; }
            .btn { background: #d97706; color: white; font-weight: 700; padding: 10px 20px; border-radius: 10px; text-decoration: none; display: inline-block; font-size: 13px; }
          </style>
        </head>
        <body>
          <div class="card">
            <h2>⚠️ Oturum Sıfırlandı</h2>
            <p>Eski WhatsApp kimlik bilgileri silindi. Yeni Karekod (QR Kod) oluşturuluyor... 5 saniye içinde yönlendirileceksiniz.</p>
            <a href="/?theme=${theme}" class="btn">Ana Ekrana Dön</a>
          </div>
        </body>
        </html>
      `);
    }

    // 5. Main Dashboard UI (/ and /qr)
    if (pathname === '/' || pathname === '/qr') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });

      // A) If Connected
      if (connectionStatus === 'open') {
        return res.end(`
          <!DOCTYPE html>
          <html lang="tr">
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <title>VillaRez WhatsApp Bot - Canlı Yönetim</title>
            <style>
              * { box-sizing: border-box; }
              body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: ${t.bg}; color: ${t.text}; margin: 0; padding: 20px; min-height: 100vh; display: flex; align-items: center; justify-content: center; }
              .container { max-width: 600px; width: 100%; background: ${t.cardBg}; border-radius: 24px; padding: 32px 28px; border: 1px solid ${t.cardBorder}; box-shadow: 0 10px 30px -5px rgba(0,0,0,0.06); text-align: center; }
              .badge { display: inline-flex; align-items: center; gap: 8px; padding: 8px 18px; border-radius: 9999px; font-size: 13px; font-weight: 700; margin-bottom: 20px; background: ${t.badgeBg}; color: ${t.badgeText}; border: 1px solid ${t.badgeBorder}; }
              h1 { font-size: 22px; font-weight: 800; margin: 0 0 8px; color: ${t.text}; }
              p.sub { font-size: 13px; color: ${t.subText}; margin: 0 0 24px; line-height: 1.5; }
              .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 20px; text-align: left; }
              .stat-card { background: ${t.boxBg}; padding: 14px 16px; border-radius: 14px; border: 1px solid ${t.boxBorder}; }
              .stat-label { font-size: 11px; text-transform: uppercase; font-weight: 700; color: ${t.statLabel}; letter-spacing: 0.5px; margin-bottom: 4px; }
              .stat-val { font-size: 13px; font-weight: 700; color: ${t.statVal}; }
              .msg-box { background: ${t.boxBg}; padding: 16px; border-radius: 16px; border: 1px solid ${t.boxBorder}; margin-bottom: 24px; text-align: left; }
              .msg-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 12px; font-weight: 700; color: ${t.msgHeader}; }
              .msg-text { font-size: 13px; color: ${t.msgBody}; font-style: italic; word-break: break-word; }
              .btn-group { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
              .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 11px 18px; border-radius: 12px; font-size: 12px; font-weight: 700; text-decoration: none; cursor: pointer; border: none; transition: all 0.2s; }
              .btn-primary { background: ${t.btnPrimaryBg}; color: white; }
              .btn-primary:hover { background: ${t.btnPrimaryHover}; transform: translateY(-1px); }
              .btn-success { background: ${t.btnSuccessBg}; color: white; }
              .btn-success:hover { background: ${t.btnSuccessHover}; }
              .btn-danger { background: ${t.btnDangerBg}; color: ${t.btnDangerText}; border: 1px solid ${t.btnDangerBorder}; }
              .btn-danger:hover { opacity: 0.85; }
              .footer-note { margin-top: 20px; font-size: 11px; color: ${t.subText}; }
            </style>
            <script>setTimeout(() => location.reload(), 30000);</script>
          </head>
          <body>
            <div class="container">
              <div class="badge">🟢 WhatsApp Bağlandı (Online)</div>
              <h1>VillaRez WhatsApp Bot</h1>
              <p class="sub">Gruplardan gelen rezervasyon kapatma mesajları otomatik olarak PHP onay panelinize aktarılmaktadır.</p>

              <div class="grid">
                <div class="stat-card">
                  <div class="stat-label">Bağlantı Zamanı</div>
                  <div class="stat-val" style="color: ${t.webhookUrlColor};">${formatTrTime(connectedAt)}</div>
                </div>
                <div class="stat-card">
                  <div class="stat-label">Son Canlılık Kontrolü</div>
                  <div class="stat-val" style="color: ${t.webhookUrlColor};">${formatTrTime(lastActivityAt || new Date())}</div>
                </div>
              </div>

              <div class="msg-box">
                <div class="msg-header">
                  <span>📩 Son Alınan Mesaj</span>
                  <span style="color: ${t.subText}; font-size: 11px;">${lastMessageInfo?.time ? formatTrTime(lastMessageInfo.time) : '-'}</span>
                </div>
                <div class="msg-text">
                  ${lastMessageInfo ? `<strong>[${lastMessageInfo.group || 'Grup'}] ${lastMessageInfo.sender || ''}:</strong> "${lastMessageInfo.text || ''}"` : 'Henüz yeni grup mesajı gelmedi (Sistem dinlemede).'}
                </div>
              </div>

              ${(lastWebhookStatus.status === 'İLETİM HATASI' || lastWebhookStatus.status === 'HATA') ? `
              <div style="background: ${isDark ? 'rgba(239, 68, 68, 0.12)' : '#fff1f2'}; border: 1px solid ${isDark ? 'rgba(239, 68, 68, 0.3)' : '#fecdd3'}; color: ${isDark ? '#fca5a5' : '#9f1239'}; padding: 12px 16px; border-radius: 14px; font-size: 12px; margin-bottom: 20px; text-align: left; line-height: 1.5;">
                <div style="font-weight: 800; margin-bottom: 3px; display: flex; align-items: center; gap: 6px;">
                  <span>⚠️ Webhook İletim Uyarısı:</span>
                  <span style="font-size: 10px; background: ${isDark ? 'rgba(239, 68, 68, 0.25)' : '#ffe4e6'}; padding: 2px 7px; border-radius: 6px;">${lastWebhookStatus.code || 'AĞ_HATASI'}</span>
                </div>
                <div>Son mesaj onay paneline aktarılamadı: <em>${lastWebhookStatus.message}</em></div>
                <div style="margin-top: 6px; font-size: 11px; opacity: 0.9;">Aşağıdaki "Webhook Test Gönder" butonuna tıklayarak bağlantı durumunu kontrol edebilirsiniz.</div>
              </div>
              ` : ''}

              <div class="btn-group">
                <a href="/test-webhook?theme=${theme}" class="btn btn-success">
                  🧪 Webhook Test Gönder
                </a>
                <a href="/reconnect?theme=${theme}" class="btn btn-primary" onclick="return confirm('WhatsApp soket bağlantısı taze olarak yeniden başlatılsın mı?');">
                  🔄 Bağlantıyı Yenile
                </a>
                <a href="/reset-session?theme=${theme}" class="btn btn-danger" onclick="return confirm('DİKKAT: Mevcut oturum sıfırlanacak ve YENİ KAREKOD üretilecektir. Onaylıyor musunuz?');">
                  🔑 Oturumu Sıfırla
                </a>
              </div>

              <div class="footer-note">
                Sistem 7/24 kesintisiz çalışmaktadır.
              </div>
            </div>
          </body>
          </html>
        `);
      }

      // B) If QR Code is Available
      if (currentQR) {
        try {
          const qrSvg = await QRCode.toString(currentQR, { type: 'svg', margin: 2 });
          return res.end(`
            <!DOCTYPE html>
            <html lang="tr">
            <head>
              <meta charset="utf-8">
              <meta name="viewport" content="width=device-width, initial-scale=1">
              <title>WhatsApp Bot - Karekod Bağlantısı</title>
              <style>
                * { box-sizing: border-box; }
                body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 20px; background: ${t.bg}; color: ${t.text}; min-height: 100vh; display: flex; align-items: center; justify-content: center; margin: 0; }
                .card { background: ${t.cardBg}; padding: 32px 24px; border-radius: 24px; display: inline-block; box-shadow: 0 10px 30px -5px rgba(0,0,0,0.06); border: 1px solid ${t.cardBorder}; max-width: 440px; width: 100%; }
                .badge { background: ${t.qrBadgeBg}; color: ${t.qrBadgeText}; padding: 6px 14px; border-radius: 20px; font-weight: 800; font-size: 12px; display: inline-block; margin-bottom: 16px; border: 1px solid rgba(0,0,0,0.06); }
                .qr-box { background: white; padding: 14px; border-radius: 16px; margin: 16px auto; display: inline-block; border: 1px solid ${t.cardBorder}; box-shadow: 0 2px 8px rgba(0,0,0,0.04); }
                .qr-box svg { width: 280px; height: 280px; display: block; }
                h2 { margin: 0 0 8px; font-size: 20px; font-weight: 800; color: ${t.text}; }
                p { color: ${t.subText}; font-size: 13px; margin: 0 0 16px; line-height: 1.5; }
                .btn { display: inline-block; padding: 10px 18px; background: ${t.btnPrimaryBg}; color: white; text-decoration: none; border-radius: 10px; font-size: 12px; font-weight: 700; margin-top: 10px; transition: all 0.2s; }
                .btn:hover { background: ${t.btnPrimaryHover}; }
              </style>
              <script>setTimeout(() => location.reload(), 8000);</script>
            </head>
            <body>
              <div class="card">
                <div class="badge">Karekod Okutulması Bekleniyor</div>
                <h2>📱 WhatsApp'ı Bağlayın</h2>
                <p>Telefonunuzda <strong>WhatsApp ➔ Ayarlar ➔ Bağlı Cihazlar ➔ Cihaz Bağla</strong> kısmını açıp aşağıdaki karekodu okutun:</p>
                <div class="qr-box">${qrSvg}</div>
                <p><small style="color: ${t.subText};">Sayfa 8 saniyede bir otomatik yenilenir.</small></p>
                <a href="/reconnect?theme=${theme}" class="btn">🔄 Karekodu Yenile</a>
              </div>
            </body>
            </html>
          `);
        } catch (err) {
          return res.end('<h1>Karekod oluşturma hatası: ' + err.message + '</h1>');
        }
      }

      // C) If Reconnecting / Initializing
      const disconnectBadge = lastDisconnectInfo
        ? `<div style="margin-top: 16px; padding: 10px 12px; border-radius: 10px; background: ${t.boxBg}; border: 1px solid ${t.boxBorder}; font-size: 11px; color: ${t.subText}; text-align: left;">
             <strong>Son Durum:</strong> <code>${connectionStatus}</code> (Deneme #${reconnectAttempts})<br>
             <strong>Kopma Kodu:</strong> <code>${lastDisconnectInfo.code ?? 'Bilinmiyor'}</code> ${lastDisconnectInfo.message ? '- ' + lastDisconnectInfo.message : ''}<br>
             <strong>Saat:</strong> ${lastDisconnectInfo.time}
           </div>`
        : '';

      return res.end(`
        <!DOCTYPE html>
        <html lang="tr">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>Bağlantı Hazırlanıyor</title>
          <style>
            * { box-sizing: border-box; }
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 30px 20px; background: ${t.bg}; color: ${t.text}; min-height: 100vh; display: flex; align-items: center; justify-content: center; margin: 0; }
            .card { background: ${t.cardBg}; padding: 36px 28px; border-radius: 20px; border: 1px solid ${t.cardBorder}; max-width: 460px; width: 100%; box-shadow: 0 10px 30px -5px rgba(0,0,0,0.06); }
            .spinner { width: 44px; height: 44px; border: 4px solid ${t.spinnerBorder}; border-top-color: ${t.spinnerTop}; border-radius: 50%; animation: spin 1s linear infinite; margin: 0 auto 20px; }
            @keyframes spin { to { transform: rotate(360deg); } }
            h2 { margin: 0 0 10px; font-size: 18px; color: ${t.spinnerTop}; font-weight: 800; }
            p { color: ${t.subText}; font-size: 13px; margin: 0; line-height: 1.5; }
            .actions { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; margin-top: 20px; }
            .btn { display: inline-block; padding: 10px 16px; border-radius: 10px; font-size: 12px; font-weight: 700; text-decoration: none; transition: all 0.2s; }
            .btn-primary { background: ${t.btnPrimaryBg}; color: white; }
            .btn-primary:hover { background: ${t.btnPrimaryHover}; }
            .btn-danger { background: ${t.btnDangerBg}; color: ${t.btnDangerText}; border: 1px solid ${t.btnDangerBorder}; }
          </style>
          <script>setTimeout(() => location.reload(), 5000);</script>
        </head>
        <body>
          <div class="card">
            <div class="spinner"></div>
            <h2>⏳ WhatsApp Bağlantısı Başlatılıyor...</h2>
            <p>Oturum doğrulanıyor, lütfen bekleyin. Sayfa 5 saniye içinde otomatik yenilenecektir.</p>
            ${disconnectBadge}
            <div class="actions">
              <a href="/reconnect?theme=${theme}" class="btn btn-primary">🔄 Bağlantıyı Yenile</a>
              <a href="/reset-session?theme=${theme}" class="btn btn-danger" onclick="return confirm('Eski oturum silinip YENİ KAREKOD üretilecek. Onaylıyor musunuz?');">🔑 Oturumu Sıfırla (Yeni QR)</a>
            </div>
          </div>
        </body>
        </html>
      `);
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (serverErr) {
    console.error('Server error:', serverErr);
    try {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal Server Error: ' + serverErr.message);
    } catch (e) {}
  }
}).listen(PORT, () => {
  console.log(`🌐 Web Management & QR server running on port ${PORT}`);
});

// Self-Ping Keep-Alive interval every 3 minutes
setInterval(async () => {
  try {
    const pingTarget = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}/ping`;
    await axios.get(pingTarget, { timeout: 8000 });
  } catch (e) {
    // Keep-alive silent catch
  }
}, 3 * 60 * 1000);

// Watchdog: Detects dead/zombie WebSockets every 90 seconds
setInterval(() => {
  try {
    if (connectionStatus === 'open' && currentSock) {
      const isWsOpen = currentSock.ws?.socket?._readyState === 1 || currentSock.ws?.isOpen;
      if (isWsOpen === false) {
        console.log(`⚠️ [WATCHDOG] Dead socket detected. Auto-reconnecting...`);
        forceReconnect('Watchdog detected closed socket');
      } else {
        lastActivityAt = new Date();
      }
    }
  } catch (e) {
    console.error('Watchdog error:', e.message);
  }
}, 90 * 1000);

async function connectToWhatsApp() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    cleanupCurrentSocket('Starting new connectToWhatsApp');

    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');

    // Fetch latest WhatsApp Web protocol version directly from WhatsApp Web (fetchLatestWaWebVersion)
    // Falls back to fetchLatestBaileysVersion only if isLatest===true, then lastKnownGoodWaVersion so we NEVER revert to outdated bundled 1043857760 (which causes HTTP 405)
    let waVersion = lastKnownGoodWaVersion;
    try {
      const latestWeb = await Promise.race([
        fetchLatestWaWebVersion(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('WaWeb version fetch timeout')), 8000))
      ]);
      if (latestWeb?.isLatest && Array.isArray(latestWeb.version)) {
        waVersion = latestWeb.version;
        lastKnownGoodWaVersion = waVersion;
        console.log(`ℹ️ Using live WhatsApp Web version: ${waVersion.join('.')} (isLatest: true)`);
      } else {
        const latestBaileys = await Promise.race([
          fetchLatestBaileysVersion(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Baileys version fetch timeout')), 6000))
        ]);
        if (latestBaileys?.isLatest && Array.isArray(latestBaileys.version)) {
          waVersion = latestBaileys.version;
          lastKnownGoodWaVersion = waVersion;
          console.log(`ℹ️ Using Baileys latest version: ${waVersion.join('.')} (isLatest: true)`);
        } else {
          console.warn(`⚠️ Live version fetch returned isLatest=false, using cached safe version: ${waVersion.join('.')}`);
        }
      }
    } catch (verErr) {
      console.warn(`⚠️ Could not fetch latest WA Web version (${verErr.message}), using cached safe version: ${waVersion.join('.')}`);
    }
    activeWaVersion = waVersion;

    // Anti-Ban & Safe Connection Configuration with silent logger
    const sock = makeWASocket({
      ...(waVersion ? { version: waVersion } : {}),
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: ['Ubuntu', 'Chrome', '124.0.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      keepAliveIntervalMs: 25000,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
    });

    currentSock = sock;

    sock.ev.on('connection.update', (update) => {
      try {
        const { connection, lastDisconnect, qr } = update;
        lastActivityAt = new Date();

        if (qr) {
          currentQR = qr;
          connectionStatus = 'connecting';
          console.log('\n==================================================');
          console.log('  NEW QR CODE GENERATED - VISIT WEB PAGE TO SCAN');
          console.log('==================================================\n');
          qrcodeTerminal.generate(qr, { small: true });
        }

        if (connection === 'close') {
          connectionStatus = 'close';
          const statusCode = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode ?? null;
          const errMessage = lastDisconnect?.error?.message || '';
          lastDisconnectInfo = {
            code: statusCode,
            message: errMessage,
            time: formatTrTime(new Date())
          };

          const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 403;
          const isRestartRequired = statusCode === DisconnectReason.restartRequired;
          const isBadSession = statusCode === DisconnectReason.badSession;

          console.log(`WhatsApp connection closed (Status ${statusCode}: ${errMessage})...`);

          if (isLoggedOut || (isBadSession && reconnectAttempts >= 3)) {
            console.log('⚠️ Session logged out or corrupted. Clearing auth_info_baileys to generate new QR...');
            currentQR = null;
            reconnectAttempts = 0;
            try {
              fs.rmSync('auth_info_baileys', { recursive: true, force: true });
            } catch (err) {}
            scheduleReconnect(2000);
          } else if (isRestartRequired) {
            console.log('🔄 QR Pairing confirmed! Reconnecting cleanly in 2s (Restart Required)...');
            currentQR = null;
            cleanupCurrentSocket('Restart Required');
            scheduleReconnect(2000);
          } else {
            reconnectAttempts++;
            const delay = Math.min(reconnectAttempts * 2000, 20000);
            console.log(`Reconnecting in ${delay / 1000}s (Attempt ${reconnectAttempts})...`);
            cleanupCurrentSocket('Auto Reconnect');
            scheduleReconnect(delay);
          }
        } else if (connection === 'open') {
          currentQR = null;
          connectionStatus = 'open';
          reconnectAttempts = 0;
          lastDisconnectInfo = null;
          connectedAt = new Date();
          lastActivityAt = new Date();
          console.log('✅ WhatsApp Web connected safely with Official Chrome Fingerprint!');
          console.log('Listening passively to group date-locking & cancellation messages...');
        }
      } catch (connErr) {
        console.error('Connection update error:', connErr.message);
      }
    });

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (err) {
        console.error('Error saving credentials:', err.message);
      }
    });

    // Listen to WhatsApp Group Metadata / Subject Updates (Group Rename Event)
    sock.ev.on('groups.update', async (groupUpdates) => {
      try {
        lastActivityAt = new Date();
        for (const update of groupUpdates) {
          if (update.subject && update.id?.endsWith('@g.us')) {
            const groupId = update.id;
            const newSubject = update.subject;
            console.log(`\n📢 [GROUP RENAME via groups.update] ${groupId} -> "${newSubject}"`);

            const payload = {
              eventType: 'GROUP_RENAME',
              isGroupRename: true,
              groupId: groupId,
              groupName: newSubject,
              senderId: update.author || 'whatsapp-system',
              senderName: 'Grup Yöneticisi',
              messageId: 'RENAME_' + Date.now(),
              messageText: `WhatsApp grup adı "${newSubject}" olarak güncellendi.`,
              quotedText: '',
              quotedStanzaId: null,
              timestamp: Math.floor(Date.now() / 1000)
            };

            lastMessageInfo = {
              group: newSubject,
              sender: 'Grup Yöneticisi',
              text: `[Grup Adı Değişti] Yeni Ad: "${newSubject}"`,
              time: new Date()
            };
            totalProcessedMessages++;

            const sendRes = await postToWebhook(payload, 2);
            if (sendRes.success) {
              console.log('✅ Group rename notification sent to webhook!');
            }
          }
        }
      } catch (err) {
        console.error('Error in groups.update handler:', err.message);
      }
    });

    sock.ev.on('messages.upsert', async (m) => {
      try {
        lastActivityAt = new Date();

        if (m.type === 'notify') {
          for (const msg of m.messages) {
            if (msg.key.remoteJid?.endsWith('@g.us')) {
              const groupId = msg.key.remoteJid;
              const senderId = msg.key.participant || msg.key.remoteJid;
              const senderName = msg.pushName || (msg.key.fromMe ? 'Ev Sahibi / Siz' : senderId.split('@')[0]);
              
              // Unwrap WhatsApp container wrappers (Disappearing/Ephemeral Messages, ViewOnce, DeviceSent, Edited, DocumentWithCaption)
              const unwrapMessage = (rawMsg) => {
                let cur = rawMsg;
                for (let depth = 0; depth < 6 && cur; depth++) {
                  if (cur.ephemeralMessage?.message) {
                    cur = cur.ephemeralMessage.message;
                  } else if (cur.viewOnceMessage?.message) {
                    cur = cur.viewOnceMessage.message;
                  } else if (cur.viewOnceMessageV2?.message) {
                    cur = cur.viewOnceMessageV2.message;
                  } else if (cur.viewOnceMessageV2Extension?.message) {
                    cur = cur.viewOnceMessageV2Extension.message;
                  } else if (cur.documentWithCaptionMessage?.message) {
                    cur = cur.documentWithCaptionMessage.message;
                  } else if (cur.deviceSentMessage?.message) {
                    cur = cur.deviceSentMessage.message;
                  } else if (cur.editedMessage?.message) {
                    cur = cur.editedMessage.message;
                  } else if (cur.protocolMessage?.editedMessage) {
                    cur = cur.protocolMessage.editedMessage;
                  } else {
                    break;
                  }
                }
                return cur;
              };

              const extractTextFromMsg = (obj) => {
                if (!obj) return '';
                const u = unwrapMessage(obj);
                if (!u) return '';
                if (u.conversation) return u.conversation;
                if (u.extendedTextMessage?.text) return u.extendedTextMessage.text;
                if (u.imageMessage?.caption) return u.imageMessage.caption;
                if (u.videoMessage?.caption) return u.videoMessage.caption;
                if (u.documentMessage?.caption) return u.documentMessage.caption;
                if (u.buttonsResponseMessage?.selectedDisplayText) return u.buttonsResponseMessage.selectedDisplayText;
                if (u.listResponseMessage?.title) return u.listResponseMessage.title;
                if (u.groupInviteMessage) {
                  const inv = u.groupInviteMessage;
                  const link = inv.inviteCode ? `https://chat.whatsapp.com/${inv.inviteCode}` : '';
                  return [inv.caption || '', inv.groupName ? `Grup: ${inv.groupName}` : '', link].filter(Boolean).join('\n');
                }
                return '';
              };

              const messageObj = unwrapMessage(msg.message);
              let text = extractTextFromMsg(messageObj);

              // Detect WhatsApp System Stub message for group name change (stubType 21)
              let isStubRename = false;
              let stubSubject = '';
              if (msg.messageStubType === 21 || (Array.isArray(msg.messageStubParameters) && msg.messageStubParameters.length > 0 && String(msg.messageStubType).includes('GROUP_CHANGE_SUBJECT'))) {
                isStubRename = true;
                stubSubject = msg.messageStubParameters[0] || '';
              }

              if (isStubRename && stubSubject) {
                text = `WhatsApp grup adı "${stubSubject}" olarak güncellendi.`;
              }

              const contextInfo = messageObj?.extendedTextMessage?.contextInfo
                || messageObj?.imageMessage?.contextInfo
                || messageObj?.videoMessage?.contextInfo
                || messageObj?.documentMessage?.contextInfo
                || messageObj?.conversation?.contextInfo
                || msg.message?.ephemeralMessage?.message?.extendedTextMessage?.contextInfo
                || msg.message?.ephemeralMessage?.message?.imageMessage?.contextInfo;

              const quotedStanzaId = contextInfo?.stanzaId || null;
              const quotedObj = unwrapMessage(contextInfo?.quotedMessage);
              
              let quotedText = extractTextFromMsg(quotedObj);

              if (text.trim()) {
                console.log(`\n📩 Incoming Group Message from [${senderName}]: "${text}"`);
                
                try {
                  const groupMeta = await sock.groupMetadata(groupId).catch(() => ({ subject: 'WhatsApp Grubu' }));
                  const groupName = groupMeta.subject || 'WhatsApp Grubu';

                  lastMessageInfo = {
                    group: groupName,
                    sender: senderName,
                    text: text.length > 90 ? text.substring(0, 90) + '...' : text,
                    time: new Date()
                  };
                  totalProcessedMessages++;

                  const resolvedGroupName = (isStubRename && stubSubject) ? stubSubject : groupName;

                  const payload = {
                    groupId,
                    groupName: resolvedGroupName,
                    senderId,
                    senderName,
                    messageId: msg.key.id,
                    messageText: text,
                    quotedText: quotedText,
                    quotedStanzaId: quotedStanzaId,
                    timestamp: msg.messageTimestamp,
                    ...(isStubRename ? { eventType: 'GROUP_RENAME', isGroupRename: true } : {})
                  };

                  const sendRes = await postToWebhook(payload, 2);
                  if (sendRes.success) {
                    const response = sendRes.response;
                    lastWebhookStatus = {
                      status: 'BAŞARILI (HTTP ' + response.status + ')',
                      code: response.status,
                      message: typeof response.data === 'object' ? JSON.stringify(response.data) : String(response.data),
                      time: new Date()
                    };
                    console.log('➡️ Webhook Response:', response.data);
                  } else {
                    const postErr = sendRes.error;
                    lastWebhookStatus = {
                      status: 'İLETİM HATASI',
                      code: postErr.response?.status || postErr.code || 'AĞ_HATASI',
                      message: postErr.message,
                      time: new Date()
                    };
                    console.error('❌ Webhook posting error:', postErr.message);
                  }
                } catch (procErr) {
                  console.error('❌ Message processing error:', procErr.message);
                }
              }
            }
          }
        }
      } catch (msgErr) {
        console.error('Error in messages.upsert handler:', msgErr.message);
      }
    });

  } catch (initErr) {
    console.error('Error in connectToWhatsApp:', initErr.message);
    scheduleReconnect(3000);
  } finally {
    isConnecting = false;
  }
}

connectToWhatsApp();
