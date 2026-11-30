/**
 * Cloudflare Worker for Multi-User Telegram to Google Drive Mirror Bot
 * - Normal Roboto (native Telegram UI text) for prose, labels, and names
 * - Monospace (<code> / <pre>) for filenames, metrics, commands, and system telemetry
 * - Native <blockquote> cards, <pre><code> blocks, and colored InlineKeyboardButtons
 */

export class StateDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.ready = false;
  }

  ensureSchema() {
    if (this.ready) return;
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS leech_del (job_id TEXT PRIMARY KEY, payload TEXT NOT NULL, exp INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS chat_msgs (chat_id TEXT NOT NULL, msg_id INTEGER NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (chat_id, msg_id))');
    this.ready = true;
  }

  async rescheduleAlarm() {
    const rows = [...this.sql.exec('SELECT MIN(exp) AS next_exp FROM leech_del')];
    const nextExp = rows[0]?.next_exp;
    if (nextExp && Number(nextExp) > 0) {
      await this.state.storage.setAlarm(Number(nextExp));
    } else {
      await this.state.storage.deleteAlarm();
    }
  }

  async purgeLeechRecord(rec) {
    if (!rec?.chatId || !this.env?.TELEGRAM_BOT_TOKEN) return;
    const tok = this.env.TELEGRAM_BOT_TOKEN;
    const ids = Array.isArray(rec.fileMsgIds) ? rec.fileMsgIds.filter(Boolean) : [];
    for (const mid of ids) {
      await fetch(`https://api.telegram.org/bot${tok}/deleteMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: rec.chatId, message_id: mid })
      }).catch(() => {});
    }
    if (rec.noticeMsgId) {
      await fetch(`https://api.telegram.org/bot${tok}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: rec.chatId,
          message_id: rec.noticeMsgId,
          text: `<blockquote><b>⌛ Auto-Deleted (30 Minutes)</b></blockquote>\n\n<i>Leeched file(s) have been automatically deleted after 30 minutes. Please forward files immediately next time to keep them safe.</i>`,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: { inline_keyboard: [] }
        })
      }).catch(() => {});
    }
  }

  async alarm() {
    this.ensureSchema();
    const now = Date.now();
    const due = [...this.sql.exec('SELECT job_id, payload FROM leech_del WHERE exp <= ?', now)];
    for (const row of due) {
      try {
        const rec = JSON.parse(row.payload);
        await this.purgeLeechRecord(rec);
      } catch (_) {}
      this.sql.exec('DELETE FROM leech_del WHERE job_id = ?', row.job_id);
      this.sql.exec('DELETE FROM kv WHERE k = ?', `leech_del:${row.job_id}`);
    }
    await this.rescheduleAlarm();
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);
    const now = Date.now();
    if (url.pathname === '/leech-schedule') {
      if (request.method === 'POST') {
        const rec = await request.json();
        if (rec?.jobId && rec?.expiresAt) {
          this.sql.exec(
            'INSERT OR REPLACE INTO leech_del (job_id, payload, exp) VALUES (?, ?, ?)',
            String(rec.jobId),
            JSON.stringify(rec),
            Number(rec.expiresAt)
          );
          await this.rescheduleAlarm();
        }
        return Response.json({ ok: true });
      }
      if (request.method === 'DELETE') {
        const jobId = url.searchParams.get('job_id') || '';
        if (jobId) {
          this.sql.exec('DELETE FROM leech_del WHERE job_id = ?', jobId);
          await this.rescheduleAlarm();
        }
        return Response.json({ ok: true });
      }
    }
    if (url.pathname === '/chat-msg') {
      const cutoff = now - 48 * 3600 * 1000;
      if (request.method === 'GET') {
        const cid = url.searchParams.get('chat_id') || '';
        if (!cid) return Response.json({ msgIds: [] });
        const rows = [...this.sql.exec('SELECT msg_id FROM chat_msgs WHERE chat_id = ? AND ts >= ? ORDER BY msg_id DESC', cid, cutoff)];
        return Response.json({ msgIds: rows.map(r => Number(r.msg_id)) });
      }
      if (request.method === 'POST') {
        const body = await request.json();
        const cid = body?.chatId ? String(body.chatId) : '';
        const ids = Array.isArray(body?.msgIds) ? body.msgIds : [];
        if (cid && ids.length) {
          for (const rawId of ids) {
            const mid = Number(rawId);
            if (Number.isInteger(mid) && mid > 0) {
              this.sql.exec('INSERT OR REPLACE INTO chat_msgs (chat_id, msg_id, ts) VALUES (?, ?, ?)', cid, mid, now);
            }
          }
          if (Math.random() < 0.02) {
            this.sql.exec('DELETE FROM chat_msgs WHERE ts < ?', cutoff);
          }
        }
        return Response.json({ ok: true });
      }
      if (request.method === 'DELETE') {
        const cid = url.searchParams.get('chat_id') || '';
        const maxId = Number(url.searchParams.get('max_id') || 0);
        if (cid) {
          if (maxId > 0) {
            this.sql.exec('DELETE FROM chat_msgs WHERE chat_id = ? AND msg_id <= ?', cid, maxId);
          } else {
            this.sql.exec('DELETE FROM chat_msgs WHERE chat_id = ?', cid);
          }
        }
        return Response.json({ ok: true });
      }
    }
    if (request.method === 'GET') {
      const k = url.searchParams.get('k') || '';
      const rows = [...this.sql.exec('SELECT v, exp FROM kv WHERE k = ?', k)];
      if (!rows.length) return new Response(null, { status: 404 });
      const row = rows[0];
      if (row.exp && row.exp <= now) {
        this.sql.exec('DELETE FROM kv WHERE k = ?', k);
        return new Response(null, { status: 404 });
      }
      return Response.json({ v: row.v });
    }
    if (request.method === 'POST') {
      const { k, v, ttlSec } = await request.json();
      const exp = ttlSec ? now + Number(ttlSec) * 1000 : null;
      this.sql.exec('INSERT OR REPLACE INTO kv (k, v, exp) VALUES (?, ?, ?)', k, v, exp);
      if (Math.random() < 0.02) {
        this.sql.exec('DELETE FROM kv WHERE exp IS NOT NULL AND exp <= ?', now);
      }
      return Response.json({ ok: true });
    }
    if (request.method === 'DELETE') {
      const k = url.searchParams.get('k') || '';
      this.sql.exec('DELETE FROM kv WHERE k = ?', k);
      return Response.json({ ok: true });
    }
    return new Response('Method Not Allowed', { status: 405 });
  }
}

function getStore(env) {
  if (!env.STATE_DO) return env.SETTINGS_KV;
  const stub = env.STATE_DO.get(env.STATE_DO.idFromName('global'));
  const persistentKey = (k) =>
    k.startsWith('user:') ||
    k.startsWith('history:') ||
    k.startsWith('folder:') ||
    k.startsWith('auth:') ||
    k.startsWith('gc_') ||
    k.startsWith('stats:') ||
    k.startsWith('user_index:');
  return {
    async get(k) {
      const res = await stub.fetch(`https://state.do/kv?k=${encodeURIComponent(k)}`);
      if (res.ok) {
        const data = await res.json();
        return data.v;
      }
      if (env.SETTINGS_KV && persistentKey(k)) {
        const legacy = await env.SETTINGS_KV.get(k);
        if (legacy !== null) {
          await stub.fetch('https://state.do/kv', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ k, v: legacy, ttlSec: null })
          }).catch(() => {});
          return legacy;
        }
      }
      return null;
    },
    async put(k, v, opts) {
      const res = await stub.fetch('https://state.do/kv', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ k, v: String(v), ttlSec: opts?.expirationTtl || null })
      });
      if (!res.ok) {
        throw new Error(`StateDO put failed (${res.status})`);
      }
    },
    async delete(k) {
      await stub.fetch(`https://state.do/kv?k=${encodeURIComponent(k)}`, { method: 'DELETE' });
      if (env.SETTINGS_KV && persistentKey(k)) {
        await env.SETTINGS_KV.delete(k).catch(() => {});
      }
    }
  };
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const RUNNER_LIMIT_BYTES = 112 * 1024 * 1024 * 1024;
const MAX_BATCH_URLS = 50;
const MAX_HISTORY_ITEMS = 15;
const OWNER_ID = '8138661911';
const TG_BOT_MAX_BYTES = 2000 * 1024 * 1024;
const GC_TEMP_FOLDER_NAME = 'GC_Temp_5Days';
const GC_PERM_FOLDER_NAME = 'gcusrfiles';
const GC_TEMP_TTL_MS = 5 * 24 * 60 * 60 * 1000;
const PERM_REQ_MAX_BYTES = 50 * 1024 * 1024 * 1024;
const GC_TEMP_NOTICE_HTML =
  `⚠ <b>Temporary Group Storage (5 Days):</b> File(s) will be deleted after <b>5 days</b>. ` +
  `Use /login with your personal Google Drive for permanent storage, or contact the Owner.`;
const GOFILE_NOTICE_HTML =
  `⚠ <b>Temporary Storage (Gofile):</b> Files are deleted after <b>100 GB download quota</b> or <b>10 days of inactivity</b>. ` +
  `Re-mirror from the original source to renew, or /login with your personal Google Drive for permanent storage.`;

const YT_QUALITY_LABELS = {
  best: 'Best Video',
  '2160': '4K (2160p)',
  '1440': '2K (1440p)',
  '1080': '1080p',
  '720': '720p',
  '480': '480p',
  '240': '240p',
  '360': '360p',
  mp3: 'Normal (320kbps MP3)',
  flac: 'FLAC (Lossless)',
  m4a: 'Audio M4A',
  opus: 'Audio Opus'
};
const YT_AUDIO_QUALITIES = new Set(['mp3', 'm4a', 'opus', 'flac']);
const YT_CONTAINERS = ['mp4', 'mkv', 'auto'];
const MEDIA_DOMAINS = new Set([
  'youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be',
  'instagram.com', 'instagr.am', 'tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com', 'tiktokv.com',
  'twitter.com', 'x.com', 'reddit.com', 'v.redd.it',
  'twitch.tv', 'clips.twitch.tv', 'vimeo.com', 'dailymotion.com',
  'soundcloud.com', 'facebook.com', 'fb.watch', 'bilibili.com',
  'rumble.com', 'odysee.com', 'kick.com', 'streamable.com'
]);

function ytQualityLabel(q) {
  return YT_QUALITY_LABELS[q] || 'Best Video';
}

function fmtDurationCompact(seconds) {
  const s = Math.max(0, parseInt(seconds || 0, 10) || 0);
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m ${sec}s`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

function shortProbeSize(sizeBytes, approx = false) {
  if (!sizeBytes || sizeBytes <= 0) return '';
  const pre = approx ? '~' : '';
  if (sizeBytes >= 1024 ** 3) return `${pre}${(sizeBytes / (1024 ** 3)).toFixed(2)}GB`;
  if (sizeBytes >= 1024 ** 2) {
    const mb = sizeBytes / (1024 ** 2);
    return `${pre}${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)}MB`;
  }
  if (sizeBytes >= 1024) return `${pre}${(sizeBytes / 1024).toFixed(0)}KB`;
  return `${pre}${sizeBytes}B`;
}

function fitTelegramCaption(htmlText, limit = 1024) {
  const src = String(htmlText || '');
  if (src.length <= limit) return src;
  // Trim plain text cleanly and close any open tags to preserve valid Telegram HTML
  const plain = src.replace(/<[^>]+>/g, '');
  const sliceLen = Math.max(40, limit - 24);
  return escapeHtml(plain.slice(0, sliceLen)) + '…';
}

function ytContainerLabel(c) {
  if (c === 'mkv') return 'MKV';
  if (c === 'auto') return 'Auto';
  return 'MP4';
}

function isMediaSiteUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    if (MEDIA_DOMAINS.has(host)) return true;
    for (const d of MEDIA_DOMAINS) {
      if (host.endsWith('.' + d)) return true;
    }
  } catch (_) {}
  return false;
}

function isYoutubeRegularUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
    const isYtHost =
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube.com') ||
      host.endsWith('.youtube-nocookie.com');
    if (!isYtHost) return false;
    return !/^\/shorts(\/|$)/i.test(u.pathname || '');
  } catch (_) {
    return false;
  }
}

function isPlaylistUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.pathname.includes('/playlist') || u.pathname.includes('/sets/') || u.pathname.includes('/album/');
  } catch (_) {
    return false;
  }
}

async function fetchMediaOEmbed(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    let oembedUrl = '';
    if (host.includes('youtube.com') || host === 'youtu.be') {
      oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(rawUrl)}&format=json`;
    } else if (host === 'vimeo.com') {
      oembedUrl = `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(rawUrl)}`;
    } else if (host === 'soundcloud.com') {
      oembedUrl = `https://soundcloud.com/oembed?url=${encodeURIComponent(rawUrl)}&format=json`;
    }
    if (!oembedUrl) return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    const res = await fetch(oembedUrl, { signal: ac.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.title ? { title: String(data.title), author: String(data.author_name || '') } : null;
  } catch (_) {
    return null;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/oauth/callback') {
      return await handleOAuthCallback(url, env);
    }

    if (request.method === 'POST' && url.pathname.startsWith('/internal/')) {
      return await handleInternalRunner(request, url.pathname, env);
    }

    if (request.method !== 'POST') {
      return new Response('Mirror Bot Webhook Active.', { status: 200 });
    }

    try {
      const update = await request.json();
      await handleTelegramUpdate(update, env);
      return new Response('OK', { status: 200 });
    } catch (err) {
      console.error('Webhook error:', err);
      return new Response('OK', { status: 200 });
    }
  },

  async scheduled(event, env, ctx) {
    const tasks = [];
    if (!event?.cron || event.cron === '0 */6 * * *') {
      tasks.push(runGcExpiryCleanup(env));
    }
    if (!event?.cron || event.cron === '30 18 * * *') {
      tasks.push(cleanupGithubWorkflowRuns(env));
    }
    ctx.waitUntil(Promise.allSettled(tasks));
  }
};

// ============================================================================
// GOOGLE OAUTH2 & DRIVE API HELPERS
// ============================================================================

function getWorkerBaseUrl(env) {
  return (env.WORKER_URL || 'https://telegram-gdrive-bot.yashdaive.workers.dev').replace(/\/$/, '');
}

async function createOAuthUrl(chatId, userId, username, env) {
  const state = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  await getStore(env).put(
    `oauth_state:${state}`,
    JSON.stringify({ chatId, userId, username, createdAt: Date.now() }),
    { expirationTtl: 1800 }
  );

  const redirectUri = `${getWorkerBaseUrl(env)}/oauth/callback`;
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/userinfo.email',
    access_type: 'offline',
    prompt: 'consent',
    state
  });

  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function handleOAuthCallback(url, env) {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const error = url.searchParams.get('error');

  if (error) {
    return htmlResponse('Authorization Cancelled', `Google returned: ${escapeHtml(error)}. You can close this window.`);
  }
  if (!code || !state) {
    return htmlResponse('Invalid Request', 'Missing OAuth code or state parameter.');
  }

  const stateRaw = await getStore(env).get(`oauth_state:${state}`);
  if (!stateRaw) {
    return htmlResponse('Session Expired', 'This authorization link has expired. Run /login again in Telegram.');
  }
  await getStore(env).delete(`oauth_state:${state}`);
  const stateData = JSON.parse(stateRaw);

  const redirectUri = `${getWorkerBaseUrl(env)}/oauth/callback`;
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    })
  });

  const tokenData = await tokenRes.json();
  if (!tokenRes.ok || !tokenData.access_token) {
    return htmlResponse('Authorization Failed', 'Could not exchange authorization code. Please try /login again.');
  }

  const accessToken = tokenData.access_token;
  const refreshToken = tokenData.refresh_token;

  let email = 'Connected Account';
  const aboutRes = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName),storageQuota', {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (aboutRes.ok) {
    const aboutData = await aboutRes.json();
    email = aboutData?.user?.emailAddress || aboutData?.user?.displayName || email;
  }

  const existing = await getUserProfile(stateData.userId, env);
  const finalRefresh = refreshToken || existing?.refreshToken;

  const userProfile = {
    userId: stateData.userId,
    chatId: stateData.chatId,
    username: stateData.username || '',
    email,
    refreshToken: finalRefresh,
    accessToken,
    tokenExpiry: Date.now() + ((tokenData.expires_in || 3500) - 120) * 1000,
    folderId: existing?.folderId || 'root',
    folderName: existing?.folderName || 'My Drive',
    defaultDest: 'gdrive',
    buttonMode: existing?.buttonMode !== undefined ? existing.buttonMode : true,
    autoShare: !!existing?.autoShare,
    conflict: existing?.conflict || 'rename',
    ytQuality: existing?.ytQuality || 'best',
    ytContainer: existing?.ytContainer || 'mp4'
  };

  await saveUserProfile(stateData.userId, userProfile, env);

  await sendMessage(
    stateData.chatId,
    `<blockquote><b>Drive Connected</b>\n\n<code>${escapeHtml(email)}</code></blockquote>\n\n` +
      `Select your default upload directory below:`,
    env
  );
  await openFolderBrowser(stateData.chatId, stateData.userId, 'root', null, null, env);

  return htmlResponse(
    'Google Drive Linked',
    `Connected as <b>${escapeHtml(email)}</b>.<br><br>Return to Telegram to choose your target folder.`
  );
}

async function getValidTokenInfo(userId, env, forceRefresh = false) {
  const profile = await getUserProfile(userId, env);
  if (!profile || !profile.refreshToken) return null;

  if (!forceRefresh && profile.accessToken && profile.tokenExpiry && Date.now() < profile.tokenExpiry) {
    return { accessToken: profile.accessToken, tokenExpiry: profile.tokenExpiry };
  }

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: profile.refreshToken,
      grant_type: 'refresh_token'
    })
  });

  if (!res.ok) return null;
  const data = await res.json();
  if (!data.access_token) return null;

  profile.accessToken = data.access_token;
  profile.tokenExpiry = Date.now() + ((data.expires_in || 3500) - 120) * 1000;
  await saveUserProfile(userId, profile, env);
  return { accessToken: profile.accessToken, tokenExpiry: profile.tokenExpiry };
}

async function getValidAccessToken(userId, env, forceRefresh = false) {
  const info = await getValidTokenInfo(userId, env, forceRefresh);
  return info ? info.accessToken : null;
}

async function getDriveQuota(accessToken) {
  const res = await fetch('https://www.googleapis.com/drive/v3/about?fields=storageQuota,user(emailAddress)', {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!res.ok) return null;
  const data = await res.json();
  const q = data.storageQuota || {};
  const limit = q.limit ? parseInt(q.limit, 10) : null;
  const usage = q.usage ? parseInt(q.usage, 10) : 0;
  const free = limit !== null ? Math.max(0, limit - usage) : Infinity;
  return { limit, usage, free, email: data?.user?.emailAddress };
}

async function getUserProfile(userId, env) {
  const raw = await getStore(env).get(`user:${userId}`);
  return raw ? JSON.parse(raw) : null;
}

function hasDriveAuth(profile) {
  return !!(profile && profile.refreshToken);
}

function hasGithubAuth(profile) {
  return !!(profile && profile.ghPat && profile.ghUser);
}

function getEffectiveProfile(userId, stored) {
  const base = stored || {};
  const hasDrive = hasDriveAuth(base);
  const hasGithub = hasGithubAuth(base);
  const allowedDests = new Set(['gofile', 'telegram']);
  if (hasDrive) allowedDests.add('gdrive');
  if (hasGithub) allowedDests.add('ghrelease');
  const defaultDest = allowedDests.has(base.defaultDest)
    ? base.defaultDest
    : (hasDrive ? 'gdrive' : 'gofile');
  return {
    userId,
    email: base.email || '',
    refreshToken: base.refreshToken || '',
    accessToken: base.accessToken || '',
    tokenExpiry: base.tokenExpiry || 0,
    folderId: base.folderId || 'root',
    folderName: base.folderName || 'My Drive',
    ghPat: base.ghPat || '',
    ghUser: base.ghUser || '',
    ghScopes: base.ghScopes || '',
    ghRepo: base.ghRepo || '',
    defaultDest,
    leechAsDoc: !!base.leechAsDoc,
    buttonMode: base.buttonMode !== false,
    autoShare: !!base.autoShare,
    conflict: base.conflict || 'rename',
    ytQuality: base.ytQuality || 'best',
    ytContainer: base.ytContainer || 'mp4'
  };
}

async function saveUserProfile(userId, profile, env) {
  await getStore(env).put(`user:${userId}`, JSON.stringify(profile));
}

function friendlyDriveError(text) {
  const t = (text || '').toLowerCase();
  if (t.includes('storagequotaexceeded') || t.includes('storage quota') || t.includes('quota for this drive')) {
    return 'Google Drive storage is full. Free up space and try again.';
  }
  if (
    t.includes('uploadlimit') ||
    t.includes('upload limit') ||
    t.includes('userratelimitexceeded') ||
    t.includes('user rate limit exceeded') ||
    t.includes('maxuploadedbytes')
  ) {
    return "Google Drive's daily upload limit (~750 GB / 24h) was reached. Try again later.";
  }
  if (t.includes('downloadquotaexceeded') || t.includes('download quota') || t.includes('dailylimitexceeded')) {
    return "The source file's Drive download quota is exhausted. Try again in ~24h.";
  }
  if (t.includes('cannotcopyfile') || t.includes('copyrequireswriterpermission') || t.includes('cannotdownloadfile')) {
    return 'The file owner has disabled copying / downloading for this file.';
  }
  if (t.includes('filenotfound') || t.includes('notfound') || t.includes('file not found')) {
    return 'Drive file not found, or it is not shared with your Google account.';
  }
  if (t.includes('insufficientfilepermissions') || t.includes('insufficientpermissions')) {
    return 'Your Google account has no permission to access this file.';
  }
  if (t.includes('invalid credentials') || t.includes('unauthenticated') || t.includes('token expired')) {
    return 'Google Drive authorization failed. Run /login again.';
  }
  return null;
}

function extractDriveApiError(errData, fallback) {
  const err = errData?.error || {};
  const reasons = (err.errors || []).map(e => e.reason || '').join(' ');
  const msg = err.message || '';
  return friendlyDriveError(`${reasons} ${msg}`) || (msg ? `${fallback}: ${msg}` : fallback);
}

function qEscape(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function findDriveExisting(accessToken, parentId, name) {
  const parent = parentId || 'root';
  const q = `'${parent}' in parents and name = '${qEscape(name)}' and trashed = false`;
  const params = new URLSearchParams({
    q,
    fields: 'files(id,name,mimeType,webViewLink,size)',
    pageSize: '10',
    orderBy: 'modifiedTime desc',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true'
  });
  const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.files || [];
}

function splitFileName(name, isDir = false) {
  if (isDir) return [name, ''];
  const compound = ['.tar.gz', '.tar.bz2', '.tar.xz', '.tar.zst'];
  const low = name.toLowerCase();
  for (const suf of compound) {
    if (low.endsWith(suf) && name.length > suf.length) {
      return [name.slice(0, -suf.length), name.slice(-suf.length)];
    }
  }
  const dot = name.lastIndexOf('.');
  if (dot > 0 && name.length - dot <= 10) {
    return [name.slice(0, dot), name.slice(dot)];
  }
  return [name, ''];
}

async function findFreeDriveName(accessToken, parentId, name, isDir = false) {
  const [base, ext] = splitFileName(name, isDir);
  for (let n = 1; n < 50; n++) {
    const cand = `${base} (${n})${ext}`;
    const found = await findDriveExisting(accessToken, parentId, cand);
    if (!found.length) return cand;
  }
  return `${base} (${Math.floor(Date.now() / 1000)})${ext}`;
}

async function makeDrivePublic(accessToken, fileId) {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?fields=id&supportsAllDrives=true`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ role: 'reader', type: 'anyone' })
    }
  );
  return res.ok;
}

// ============================================================================
// INTERACTIVE GOOGLE DRIVE FOLDER BROWSER (/setdldir)
// ============================================================================

async function openFolderBrowser(chatId, userId, folderId, editMsgId = null, returnTaskId = null, env, page = 0, threadId = null) {
  const accessToken = await getValidAccessToken(userId, env);
  if (!accessToken) {
    const authUrl = await createOAuthUrl(chatId, userId, String(userId), env);
    const text =
      `<blockquote><b>Google Drive Not Connected</b></blockquote>\n\n` +
      `Connect (or re-authorize) your Google Drive account to browse folders:`;
    const rows = [[{ text: '▸ Connect Google Drive', url: authUrl, style: 'primary' }]];
    if (returnTaskId) {
      rows.push([{ text: '⛔ Cancel', callback_data: `tm_back:${returnTaskId}`, style: 'danger' }]);
    } else if (editMsgId) {
      rows.push([{ text: '↩ Back', callback_data: 'cfg_back', style: 'primary' }]);
    }
    await editOrSendMessage(chatId, editMsgId, text, env, { inline_keyboard: rows }, null, threadId);
    return;
  }

  const targetId = folderId || 'root';
  let folderName = 'My Drive';
  let parentId = null;

  if (targetId !== 'root') {
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(targetId)}?fields=id,name,parents`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (metaRes.ok) {
      const meta = await metaRes.json();
      folderName = meta.name || 'Folder';
      parentId = (meta.parents && meta.parents[0]) ? meta.parents[0] : 'root';
    }
  }

  const q = `'${targetId}' in parents and trashed = false`;
  const rawFiles = [];
  let pageToken = '';
  for (let round = 0; round < 5; round++) {
    const listParams = new URLSearchParams({
      q,
      fields: 'nextPageToken,files(id,name,mimeType,size)',
      orderBy: 'folder,name',
      pageSize: '200'
    });
    if (pageToken) listParams.set('pageToken', pageToken);

    const listRes = await fetch(`https://www.googleapis.com/drive/v3/files?${listParams.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!listRes.ok) break;
    const listData = await listRes.json();
    if (Array.isArray(listData.files)) rawFiles.push(...listData.files);
    if (!listData.nextPageToken) break;
    pageToken = listData.nextPageToken;
  }

  const items = rawFiles.map(f => ({
    id: f.id,
    name: f.name,
    isFolder: f.mimeType === FOLDER_MIME,
    size: f.size ? parseInt(f.size, 10) : 0
  }));

  const browserState = {
    currentId: targetId,
    currentName: folderName,
    parentId,
    page: 0,
    returnTaskId: returnTaskId || null,
    threadId: threadId || null,
    items
  };
  await renderFolderBrowserPage(chatId, userId, browserState, page, editMsgId, env);
}

async function renderFolderBrowserPage(chatId, userId, browserState, page, editMsgId, env) {
  const items = browserState.items || [];
  const pageSize = 8;
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  browserState.page = safePage;
  await getStore(env).put(`browser:${userId}`, JSON.stringify(browserState), { expirationTtl: 3600 });

  const pageItems = items.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const rows = [];

  for (let i = 0; i < pageItems.length; i++) {
    const idx = safePage * pageSize + i;
    const item = pageItems[i];
    const prefix = item.isFolder ? '▸ ' : '• ';
    const label = `${prefix}${truncate(item.name, 34)}`;
    rows.push([{ text: label, callback_data: item.isFolder ? `fb_open:${idx}` : `fb_file:${idx}` }]);
  }

  if (totalPages > 1) {
    const navRow = [];
    if (safePage > 0) navRow.push({ text: '‹ Prev', callback_data: `fb_page:${safePage - 1}`, style: 'primary' });
    navRow.push({ text: `${safePage + 1} / ${totalPages}`, callback_data: 'fb_noop' });
    if (safePage < totalPages - 1) navRow.push({ text: 'Next ›', callback_data: `fb_page:${safePage + 1}`, style: 'primary' });
    rows.push(navRow);
  }

  if (browserState.currentId !== 'root') {
    rows.push([{ text: '↑ Parent Directory', callback_data: 'fb_up', style: 'primary' }]);
  }

  rows.push([
    { text: '✓ Select Folder', callback_data: 'fb_sel', style: 'success' },
    { text: '+ New Folder', callback_data: 'fb_mkdir', style: 'primary' }
  ]);

  if (browserState.returnTaskId) {
    rows.push([{ text: '↩ Back to Task', callback_data: `fb_back:${browserState.returnTaskId}`, style: 'primary' }]);
  } else {
    rows.push([{ text: 'Close', callback_data: 'fb_close', style: 'danger' }]);
  }

  const folderCount = items.filter(x => x.isFolder).length;
  const fileCount = items.length - folderCount;
  const headerText =
    `<blockquote><b>Directory Browser</b>\n\n` +
    `${escapeHtml(browserState.currentName)}</blockquote>\n\n` +
    `Folders  ·  <code>${folderCount}</code>    Files  ·  <code>${fileCount}</code>\n\n` +
    `<i>Tap a subfolder to open it or confirm this location.</i>`;

  const markup = { inline_keyboard: rows };
  if (editMsgId) {
    await editMessage(chatId, editMsgId, headerText, env, markup);
  } else {
    await sendMessage(chatId, headerText, env, markup, null, browserState.threadId || null);
  }
}

// ============================================================================
// GITHUB AUTH, REPO BROWSER & RELEASE WIZARD (/ghlogin)
// ============================================================================

function ghHeaders(pat) {
  return {
    Authorization: `Bearer ${pat}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'waguri-mirror-bot'
  };
}

async function fetchUserWritableRepos(pat, maxPages = 2) {
  const repos = [];
  for (let page = 1; page <= maxPages; page++) {
    const res = await fetch(
      `https://api.github.com/user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100&page=${page}`,
      { headers: ghHeaders(pat) }
    );
    if (!res.ok) {
      if (page === 1) throw new Error(`GitHub repos API returned HTTP ${res.status}`);
      break;
    }
    const batch = await res.json();
    if (!Array.isArray(batch) || !batch.length) break;
    for (const r of batch) {
      if (r.archived) continue;
      if (r.permissions && (r.permissions.push || r.permissions.maintain || r.permissions.admin)) {
        repos.push({
          fullName: r.full_name,
          isPrivate: !!r.private,
          defaultBranch: r.default_branch || 'main'
        });
      }
    }
    if (batch.length < 100) break;
  }
  return repos;
}

async function verifyGithubPat(rawPat) {
  const pat = String(rawPat || '').trim();
  if (!pat || /\s/.test(pat)) {
    return { ok: false, error: 'Invalid token format. Paste a single GitHub Personal Access Token with no spaces.' };
  }
  const userRes = await fetch('https://api.github.com/user', { headers: ghHeaders(pat) });
  if (!userRes.ok) {
    return { ok: false, error: `GitHub rejected this PAT (HTTP ${userRes.status}). Check that the token is active and not expired.` };
  }
  const userData = await userRes.json();
  if (!userData?.login) {
    return { ok: false, error: 'Could not read GitHub account login from token.' };
  }

  const scopesHdr = userRes.headers.get('X-OAuth-Scopes');
  let scopeList = [];
  let tokenKind = 'fine-grained';
  if (scopesHdr !== null && scopesHdr.trim() !== '') {
    tokenKind = 'classic';
    scopeList = scopesHdr.split(',').map(s => s.trim()).filter(Boolean);
    const hasRepoScope = scopeList.includes('repo') || scopeList.includes('public_repo');
    if (!hasRepoScope) {
      return {
        ok: false,
        error:
          `Missing required Classic PAT permissions.\n` +
          `Detected scopes: <code>${escapeHtml(scopeList.join(', ') || 'none')}</code>\n` +
          `Required: <code>repo</code> (public + private repos) or <code>public_repo</code> (public repos only).`
      };
    }
  }

  let repos = [];
  try {
    repos = await fetchUserWritableRepos(pat, 2);
  } catch (err) {
    return { ok: false, error: err?.message || 'Failed to list writable repositories.' };
  }

  if (!repos.length) {
    return {
      ok: false,
      error:
        `No writable repositories found for <b>@${escapeHtml(userData.login)}</b>.\n` +
        `Make sure your PAT has access to at least one repository with <b>Contents: Read &amp; Write</b> (or Classic <code>repo</code> scope).`
    };
  }

  if (tokenKind === 'fine-grained') {
    const probe = await fetch(
      `https://api.github.com/repos/${repos[0].fullName}/releases?per_page=1`,
      { headers: ghHeaders(pat) }
    );
    if (probe.status === 403) {
      return {
        ok: false,
        error:
          `Token cannot access Releases on <code>${escapeHtml(repos[0].fullName)}</code> (HTTP 403).\n` +
          `Grant <b>Repository permissions → Contents: Read and write</b> and try again.`
      };
    }
  }

  return {
    ok: true,
    user: userData.login,
    scopes: tokenKind === 'classic' ? scopeList.join(', ') : 'fine-grained (Contents R/W)',
    repos
  };
}

async function openGhRepoBrowser(chatId, userId, editMsgId = null, returnTaskId = null, env, page = 0, threadId = null) {
  const profile = await getUserProfile(userId, env);
  if (!hasGithubAuth(profile)) {
    await sendGhLoginScreen(chatId, userId, env, { editMsgId, threadId });
    return;
  }

  let repos = [];
  try {
    repos = await fetchUserWritableRepos(profile.ghPat, 2);
  } catch (_) {
    repos = [];
  }

  if (!repos.length) {
    const msg =
      `<blockquote><b>No Writable Repositories Found</b></blockquote>\n\n` +
      `Could not list writable repos for <code>@${escapeHtml(profile.ghUser)}</code>.\n` +
      `Reconnect via /ghlogin if your token expired or lacks permissions.`;
    if (editMsgId) {
      await editMessage(chatId, editMsgId, msg, env, returnTaskId ? {
        inline_keyboard: [[{ text: '↩ Back to Task', callback_data: `tm_back:${returnTaskId}`, style: 'primary' }]]
      } : null);
    } else {
      await sendMessage(chatId, msg, env, null, null, threadId);
    }
    return;
  }

  const browserState = {
    page,
    returnTaskId: returnTaskId || null,
    threadId: threadId || null,
    selectedRepo: profile.ghRepo || '',
    repos
  };
  await renderGhRepoBrowserPage(chatId, userId, browserState, page, editMsgId, env);
}

async function renderGhRepoBrowserPage(chatId, userId, browserState, page, editMsgId, env) {
  const repos = browserState.repos || [];
  const pageSize = 8;
  const totalPages = Math.max(1, Math.ceil(repos.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  browserState.page = safePage;
  await getStore(env).put(`ghbrowser:${userId}`, JSON.stringify(browserState), { expirationTtl: 3600 });

  const pageItems = repos.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const rows = [];
  for (let i = 0; i < pageItems.length; i++) {
    const idx = safePage * pageSize + i;
    const repo = pageItems[i];
    const isSel = browserState.selectedRepo && browserState.selectedRepo === repo.fullName;
    const visIcon = repo.isPrivate ? '🔒' : '🌐';
    const mark = isSel ? '✓ ' : '';
    rows.push([{
      text: `${mark}${visIcon} ${truncate(repo.fullName, 36)}`,
      callback_data: `ghr_sel:${idx}`,
      style: isSel ? 'success' : undefined
    }]);
  }

  if (totalPages > 1) {
    const navRow = [];
    if (safePage > 0) navRow.push({ text: '‹ Prev', callback_data: `ghr_page:${safePage - 1}`, style: 'primary' });
    navRow.push({ text: `${safePage + 1} / ${totalPages}`, callback_data: 'ghr_noop' });
    if (safePage < totalPages - 1) navRow.push({ text: 'Next ›', callback_data: `ghr_page:${safePage + 1}`, style: 'primary' });
    rows.push(navRow);
  }

  rows.push([{ text: '⌨️ Type owner/repo Manually', callback_data: 'ghr_manual', style: 'primary' }]);
  if (browserState.returnTaskId) {
    rows.push([{ text: '↩ Back to Task', callback_data: `ghr_back:${browserState.returnTaskId}`, style: 'primary' }]);
  } else {
    rows.push([{ text: 'Close', callback_data: 'ghr_close', style: 'danger' }]);
  }

  const headerText =
    `<blockquote><b>Select GitHub Repository</b>\n\n` +
    `${browserState.selectedRepo ? `Current  ·  <code>${escapeHtml(browserState.selectedRepo)}</code>` : 'No repository selected yet'}</blockquote>\n\n` +
    `Writable Repos  ·  <code>${repos.length}</code>\n\n` +
    `<i>Tap a repository below to upload GitHub Releases to it.</i>`;

  const markup = { inline_keyboard: rows };
  if (editMsgId) {
    await editMessage(chatId, editMsgId, headerText, env, markup);
  } else {
    await sendMessage(chatId, headerText, env, markup, null, browserState.threadId || null);
  }
}

async function sendGhLoginScreen(chatId, userId, env, opts = {}) {
  const {
    editMsgId = null,
    replyToMsgId = null,
    threadId = null,
    isGroup = false,
    returnTaskId = null,
    backCallback = null,
    errorText = ''
  } = opts;
  const stored = await getUserProfile(userId, env);
  const connected = hasGithubAuth(stored);

  const errBlock = errorText ? `\n\n⚠️ ${errorText}` : '';
  const permText =
    `<blockquote><b>GitHub Release Authentication</b></blockquote>\n\n` +
    (connected
      ? `Connected Account  ·  <b>@${escapeHtml(stored.ghUser)}</b>\n` +
        `Permissions  ·  <code>${escapeHtml(stored.ghScopes || 'verified')}</code>\n` +
        `Default Repo  ·  <code>${escapeHtml(stored.ghRepo || 'Not selected')}</code>\n\n` +
        `<i>Paste a new GitHub PAT below to replace your token, or manage your repo below:</i>`
      : `Connect your GitHub account with a Personal Access Token (PAT) so releases publish under your own account.\n\n` +
        `<b>Required Token Permissions:</b>\n` +
        `• <b>Classic PAT:</b> check <code>repo</code> (public &amp; private) or <code>public_repo</code> (public only)\n` +
        `• <b>Fine-grained PAT:</b> select repo(s) → <b>Contents: Read &amp; Write</b> + <b>Metadata: Read</b>\n\n` +
        `<b>Send/paste your GitHub PAT below:</b>` +
        (isGroup ? `\n<i>Your PAT message will be deleted immediately after verification. DM is recommended for privacy.</i>` : '')) +
    errBlock;

  const kbRows = [
    [
      { text: '🔑 Create Classic PAT', url: 'https://github.com/settings/tokens/new?scopes=repo&description=Mirror+Bot+Releases', style: 'primary' },
      { text: '🛡 Fine-grained PAT', url: 'https://github.com/settings/personal-access-tokens/new', style: 'primary' }
    ]
  ];
  if (connected) {
    kbRows.push([
      { text: '📦 Select Default Repo', callback_data: 'gh_login_repo', style: 'success' },
      { text: '🔌 Disconnect GitHub', callback_data: 'gh_login_disconnect', style: 'danger' }
    ]);
  }
  if (returnTaskId && backCallback) {
    kbRows.push([
      { text: '↩ Back', callback_data: backCallback, style: 'primary' },
      { text: '⛔ Cancel', callback_data: `tm_back:${returnTaskId}`, style: 'danger' }
    ]);
  } else if (returnTaskId) {
    kbRows.push([{ text: '⛔ Cancel', callback_data: `tm_back:${returnTaskId}`, style: 'danger' }]);
  } else if (backCallback) {
    kbRows.push([{ text: '↩ Back', callback_data: backCallback, style: 'primary' }]);
  } else {
    kbRows.push([{ text: '⛔ Cancel', callback_data: 'gh_login_cancel', style: 'danger' }]);
  }
  const kb = { inline_keyboard: kbRows };

  const out = await editOrSendMessage(chatId, editMsgId, permText, env, kb, replyToMsgId, threadId);
  const targetMsgId = out.msgId;

  await getStore(env).put(
    promptKey(chatId, userId),
    JSON.stringify({ type: 'gh_pat', menuMsgId: targetMsgId, threadId, returnTaskId, backCallback }),
    { expirationTtl: 600 }
  );
}

function defaultGhAutoTag() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `v${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
}

async function openGhReleaseWizard(task, step, env, editMsgIdOverride = null) {
  const tid = task.taskId;
  const chatId = task.chatId;
  const userId = task.userId;
  const msgId = editMsgIdOverride || task.menuMsgId;
  const pKey = promptKey(chatId, userId);
  const autoTag = task.ghTag || defaultGhAutoTag();
  const defTitle = task.ghTitle || task.customName || task.detectedName || autoTag;

  if (step === 'tag') {
    await getStore(env).put(
      pKey,
      JSON.stringify({ type: 'gh_rel_tag', taskId: tid, menuMsgId: msgId, threadId: task.threadId || null }),
      { expirationTtl: 1800 }
    );
    const text =
      `<blockquote><b>GitHub Release Setup · Step 1/3</b>\n\n` +
      `Repo  ·  <code>${escapeHtml(task.ghRepo)}</code>\n` +
      `File  ·  <code>${escapeHtml(truncate(task.customName || task.detectedName || 'Upload', 48))}</code></blockquote>\n\n` +
      `Send the <b>Release Tag</b> now (e.g. <code>v1.0.0</code>, <code>nightly</code>), or tap below to use an auto tag:\n\n` +
      `<i>Auto tag:</i> <code>${escapeHtml(autoTag)}</code>`;
    const kb = {
      inline_keyboard: [
        [{ text: `⚡ Use Auto Tag (${autoTag})`, callback_data: `ghrel_auto:${tid}:tag`, style: 'success' }],
        [{ text: '⛔ Cancel', callback_data: `tm_back:${tid}`, style: 'danger' }]
      ]
    };
    await editMessage(chatId, msgId, text, env, kb);
    return;
  }

  if (step === 'title') {
    await getStore(env).put(
      pKey,
      JSON.stringify({ type: 'gh_rel_title', taskId: tid, menuMsgId: msgId, threadId: task.threadId || null }),
      { expirationTtl: 1800 }
    );
    const text =
      `<blockquote><b>GitHub Release Setup · Step 2/3</b>\n\n` +
      `Repo  ·  <code>${escapeHtml(task.ghRepo)}</code>\n` +
      `Tag  ·  <code>${escapeHtml(task.ghTag || autoTag)}</code></blockquote>\n\n` +
      `Send the <b>Release Title</b> now, or tap below to use the default title:\n\n` +
      `<i>Default:</i> <code>${escapeHtml(truncate(defTitle, 64))}</code>`;
    const kb = {
      inline_keyboard: [
        [{ text: '⚡ Use Default Title', callback_data: `ghrel_auto:${tid}:title`, style: 'success' }],
        [
          { text: '↩ Back to Tag', callback_data: `ghrel_step:${tid}:tag`, style: 'primary' },
          { text: '⛔ Cancel', callback_data: `tm_back:${tid}`, style: 'danger' }
        ]
      ]
    };
    await editMessage(chatId, msgId, text, env, kb);
    return;
  }

  if (step === 'notes') {
    await getStore(env).put(
      pKey,
      JSON.stringify({ type: 'gh_rel_notes', taskId: tid, menuMsgId: msgId, threadId: task.threadId || null }),
      { expirationTtl: 1800 }
    );
    const text =
      `<blockquote><b>GitHub Release Setup · Step 3/3</b>\n\n` +
      `Repo  ·  <code>${escapeHtml(task.ghRepo)}</code>\n` +
      `Tag  ·  <code>${escapeHtml(task.ghTag || autoTag)}</code>\n` +
      `Title  ·  <code>${escapeHtml(truncate(task.ghTitle || defTitle, 56))}</code></blockquote>\n\n` +
      `Send the <b>Release Description / Notes</b> (Markdown supported), or choose an option below:`;
    const kb = {
      inline_keyboard: [
        [
          { text: '⏭ Skip Description', callback_data: `ghrel_auto:${tid}:skipnotes`, style: 'primary' },
          { text: '✨ Auto-Generate Notes', callback_data: `ghrel_auto:${tid}:gennotes`, style: 'primary' }
        ],
        [
          { text: '↩ Back to Title', callback_data: `ghrel_step:${tid}:title`, style: 'primary' },
          { text: '⛔ Cancel', callback_data: `tm_back:${tid}`, style: 'danger' }
        ]
      ]
    };
    await editMessage(chatId, msgId, text, env, kb);
    return;
  }

  // Confirm step
  await getStore(env).delete(pKey);
  const tagVal = task.ghTag || autoTag;
  const titleVal = task.ghTitle || defTitle;
  const notesPreview = task.ghGenerateNotes
    ? 'Auto-generated by GitHub'
    : (task.ghNotes ? truncate(task.ghNotes.replace(/\s+/g, ' '), 90) : 'None');

  const confirmText =
    `<blockquote><b>Ready to Publish GitHub Release</b>\n\n` +
    `Repo  ·  <code>${escapeHtml(task.ghRepo)}</code>\n` +
    `Account  ·  <code>@${escapeHtml(task.ghUser || 'github')}</code></blockquote>\n\n` +
    `🏷 <b>Tag:</b> <code>${escapeHtml(tagVal)}</code>\n` +
    `📝 <b>Title:</b> <code>${escapeHtml(truncate(titleVal, 72))}</code>\n` +
    `📄 <b>Notes:</b> <code>${escapeHtml(notesPreview)}</code>\n` +
    `🧪 <b>Pre-release:</b> ${task.ghPrerelease ? 'Yes' : 'No'}    📋 <b>Draft:</b> ${task.ghDraft ? 'Yes' : 'No'}\n\n` +
    `<i>Click the button below to start downloading and uploading the release asset(s) via GitHub CLI.</i>`;

  const kb = {
    inline_keyboard: [
      [{ text: '🚀 Publish GitHub Release', callback_data: `ghrel_launch:${tid}`, style: 'success' }],
      [
        { text: `🧪 Pre-release: ${task.ghPrerelease ? 'ON' : 'OFF'}`, callback_data: `ghrel_pre:${tid}` },
        { text: `📋 Draft: ${task.ghDraft ? 'ON' : 'OFF'}`, callback_data: `ghrel_draft:${tid}` }
      ],
      [
        { text: '✏️ Tag', callback_data: `ghrel_step:${tid}:tag` },
        { text: '✏️ Title', callback_data: `ghrel_step:${tid}:title` },
        { text: '✏️ Notes', callback_data: `ghrel_step:${tid}:notes` }
      ],
      [{ text: '↩ Back to Task Options', callback_data: `tm_back:${tid}`, style: 'primary' }]
    ]
  };
  await editMessage(chatId, msgId, confirmText, env, kb);
}

// ============================================================================
// TASK OPTIONS MENU
// ============================================================================

function conflictLabel(policy) {
  if (policy === 'overwrite') return 'Overwrite';
  if (policy === 'skip') return 'Skip';
  return 'Rename';
}

function buildTaskMenuMessage(task) {
  const isGofile = task.dest === 'gofile';
  const isLeech = task.dest === 'telegram';
  const isGhRelease = task.dest === 'ghrelease';
  let extras = '';
  if (task.batch) {
    extras += `\n✓ <b>Batch:</b> <code>${task.items.length} links</code>`;
    const gfCount = task.items.filter(i => i.type === 'gofile').length;
    if (gfCount > 0) {
      extras += `\n✓ <b>Gofile:</b> <code>${gfCount} link(s)</code>`;
    }
    const pdCount = task.items.filter(i => i.type === 'pixeldrain').length;
    if (pdCount > 0) {
      extras += `\n✓ <b>Pixeldrain:</b> <code>${pdCount} link(s)</code>`;
    }
    const mgCount = task.items.filter(i => i.type === 'mega').length;
    if (mgCount > 0) {
      extras += `\n✓ <b>Mega.nz:</b> <code>${mgCount} link(s)</code>`;
    }
  } else if (task.isYtdl) {
    extras += `\n✓ <b>Title:</b> <code>${escapeHtml(truncate(task.detectedName || 'Media Link', 64))}</code>`;
    const metaParts = [];
    if (task.mediaAuthor) metaParts.push(escapeHtml(truncate(task.mediaAuthor, 28)));
    if (task.mediaIsLive) {
      metaParts.push('<code>LIVE</code>');
    } else if (task.mediaDuration > 0) {
      metaParts.push(`<code>${fmtDurationCompact(task.mediaDuration)}</code>`);
    }
    if (metaParts.length) {
      extras += `\n✓ <b>Channel:</b> ${metaParts.join(' · ')}`;
    }
    if (task.mediaDuration > 18000 && !task.mediaIsLive) {
      extras += `\n⚡ <b>Long Stream:</b> <code>&gt;5h · Auto 5h-slice + merge</code>`;
    }
    if (task.mediaPlaylistCount > 1) {
      extras += `\n✓ <b>Playlist:</b> <code>${task.mediaPlaylistCount} items</code>`;
    }
    if (task.mediaDesc) {
      extras += `\n📝 <i>${escapeHtml(truncate(task.mediaDesc, 150))}</i>`;
    }
  } else if (task.isTgMedia) {
    extras += `\n✓ <b>File:</b> <code>${escapeHtml(truncate(task.detectedName || 'Telegram Media', 56))}</code>`;
    if (task.fileSize > 0) {
      extras += `\n✓ <b>Size:</b> <code>${fmtBytes(task.fileSize)}</code>`;
    }
    extras += `\n✓ <b>Source:</b> Telegram MTProto (Kurigram)`;
  } else if (task.isDrive) {
    extras += `\n✓ <b>Source:</b> ${task.isFolder ? 'Google Drive Folder' : ((isGofile || isLeech || isGhRelease) ? 'Google Drive' : 'Google Drive (Server-Side)')}`;
  } else if (task.isGofileSource) {
    extras += `\n✓ <b>Source:</b> Gofile ${task.isFolder ? 'Folder' : 'File'}`;
    if (task.detectedName) {
      extras += `\n✓ <b>Name:</b> <code>${escapeHtml(truncate(task.detectedName, 56))}</code>`;
    }
    if (task.fileSize > 0) {
      extras += `\n✓ <b>Size:</b> <code>${fmtBytes(task.fileSize)}</code>`;
    }
    if (task.isFolder && task.gofileChildrenCount > 0) {
      extras += `\n✓ <b>Items:</b> <code>${task.gofileChildrenCount}</code>`;
    }
  } else if (task.isPixeldrainSource) {
    extras += `\n✓ <b>Source:</b> Pixeldrain ${task.isFolder ? (task.pdKind === 'list' ? 'List' : 'Folder') : 'File'}`;
    if (task.detectedName) {
      extras += `\n✓ <b>Name:</b> <code>${escapeHtml(truncate(task.detectedName, 56))}</code>`;
    }
    if (task.fileSize > 0) {
      extras += `\n✓ <b>Size:</b> <code>${fmtBytes(task.fileSize)}</code>`;
    }
    if (task.isFolder && task.pdChildrenCount > 0) {
      extras += `\n✓ <b>Items:</b> <code>${task.pdChildrenCount}</code>`;
    }
  } else if (task.isMegaSource) {
    extras += `\n✓ <b>Source:</b> Mega.nz ${task.isFolder ? 'Folder' : 'File'}`;
    if (task.detectedName) {
      extras += `\n✓ <b>Name:</b> <code>${escapeHtml(truncate(task.detectedName, 56))}</code>`;
    }
    if (task.fileSize > 0) {
      extras += `\n✓ <b>Size:</b> <code>${fmtBytes(task.fileSize)}</code>`;
    }
    if (task.isFolder && task.megaChildrenCount > 0) {
      extras += `\n✓ <b>Items:</b> <code>${task.megaChildrenCount}</code>`;
    }
  } else if (task.resolvedVia) {
    extras += `\n✓ <b>Extracted:</b> ${escapeHtml(task.resolvedVia)}`;
  }
  if (task.isYtdl) {
    const q = task.ytQuality || 'best';
    const isAud = YT_AUDIO_QUALITIES.has(q);
    let qDisp = ytQualityLabel(q);
    if (task.ytFormatId && task.ytFormatLabel) {
      qDisp = task.ytFormatLabel;
    } else if (q === 'best' && task.ytBestSize > 0) {
      qDisp = `Best Video (${shortProbeSize(task.ytBestSize, task.ytBestApprox !== false)})`;
    } else if ((q === 'flac' || q === 'mp3') && task.ytAudioOptions?.[q]?.label) {
      qDisp = task.ytAudioOptions[q].label;
    }
    extras += `\n✓ <b>Quality:</b> <code>${escapeHtml(qDisp)}${isAud ? '' : ` · ${ytContainerLabel(task.ytContainer || 'mp4')}`}</code>`;
    if (task.ytSubs && !isAud) extras += `\n✓ <b>Subtitles:</b> <code>${escapeHtml(task.ytSubLang || 'en')}</code>`;
    if (task.ytMeta === false) extras += `\n✓ <b>Metadata:</b> Off`;
    if (task.ytSponsorBlock) extras += `\n✓ <b>SponsorBlock:</b> Remove segments`;
    if (task.ytPlaylist === 'all') {
      extras += `\n✓ <b>Playlist:</b> All${task.ytPlaylistItems ? ` (<code>${escapeHtml(task.ytPlaylistItems)}</code>)` : ''}`;
    }
    if (task.ytTrim) extras += `\n✓ <b>Trim:</b> <code>${escapeHtml(task.ytTrim)}</code>`;
  }
  if (task.customName) {
    extras += `\n✓ <b>Rename:</b> <code>${escapeHtml(task.customName)}</code>`;
  }
  if (task.mode === 'extract') {
    extras += `\n✓ <b>Mode:</b> Extract`;
  } else if (task.mode === 'zip') {
    extras += `\n✓ <b>Mode:</b> Create ZIP`;
  }
  if (task.selectFilter) {
    extras += `\n✓ <b>Select:</b> <code>${escapeHtml(task.selectFilter)}</code>`;
  }
  if (task.archivePassword) {
    extras += `\n✓ <b>Password:</b> <code>Set (hidden)</code>`;
  }
  if (isLeech) {
    extras += `\n✓ <b>Upload As:</b> ${task.leechAsDoc ? 'Document (Original File)' : 'Media (Stream Video / Audio)'}`;
  }
  if (isGhRelease) {
    extras += `\n✓ <b>GitHub Account:</b> <code>@${escapeHtml(task.ghUser || 'connected')}</code>`;
    extras += `\n✓ <b>Repository:</b> ${task.ghRepo ? `<code>${escapeHtml(task.ghRepo)}</code>` : '<i>Tap Select Repo below</i>'}`;
  }
  if (!isGofile && !isLeech && !isGhRelease) {
    if (task.share) {
      extras += `\n✓ <b>Share:</b> Anyone with link`;
    }
    const conf = task.conflict || 'rename';
    if (conf !== 'rename' || task.duplicateExists) {
      extras += `\n✓ <b>On Duplicate:</b> ${conflictLabel(conf)}`;
    }
    if (task.duplicateExists && !task.batch && task.mode === 'normal') {
      extras += `\n⚠ <b>Duplicate:</b> Already exists in folder`;
    }
  }

  const destLine = isGhRelease
    ? `✓ <b>Destination:</b> GitHub Release`
    : isLeech
      ? `✓ <b>Destination:</b> Telegram (Leech to Chat)`
      : isGofile
        ? `✓ <b>Destination:</b> Gofile (New Guest Account)`
        : task.isSharedGcTemp
          ? `✓ <b>Destination:</b> Shared Group Drive (5-Day Temp)`
          : `✓ <b>Custom Upload:</b> ${escapeHtml(task.folderName || 'My Drive')}`;
  const leechWarnLines = [
    (!task.batch && task.fileSize >= TG_BOT_MAX_BYTES)
      ? `📤 <b>Telegram Leech (&gt; 2 GB):</b> Automatically splits into <code>1.95 GB</code> 7z parts before uploading to Telegram.`
      : `📤 <b>Telegram Leech:</b> Uploads directly to this chat (files &gt; <code>2.00 GB</code> auto-split into <code>1.95 GB</code> parts).`,
    `⚠️ <b>Copyright Warning:</b> Do not leech copyrighted content — it could get the group and bot both flagged or banned.${task.chatType === 'private' ? ' Files auto-delete in <b>30 min</b> in DM.' : ''}`
  ];
  const leechNoticeHtml = leechWarnLines.join('\n\n');
  const ghNoticeHtml =
    `🐙 <b>GitHub Release:</b> Clicking Start will ask for your release Tag, Title &amp; Description before uploading via <code>gh</code> CLI (assets ≥ <code>2.00 GiB</code> auto-split into <code>1.95 GiB</code> volumes).`;
  const warnBlock = isGhRelease
    ? `\n\n<blockquote>${ghNoticeHtml}</blockquote>`
    : isLeech
      ? `\n\n<blockquote>${leechNoticeHtml}</blockquote>`
      : isGofile
        ? `\n\n<blockquote>${GOFILE_NOTICE_HTML}</blockquote>`
        : task.isSharedGcTemp
          ? `\n\n<blockquote>${GC_TEMP_NOTICE_HTML}</blockquote>`
          : '';

  return (
    `📌 <b>Choose option for your task?</b>\n\n` +
    `${destLine}${extras}${warnBlock}\n\n` +
    `⏰ <b>Timeout:</b> <code>${task.warmRunner ? '10m' : '2m40s'}</code>`
  );
}

function buildTaskMenuKeyboard(task) {
  const tid = task.taskId;
  const isGofile = task.dest === 'gofile';
  const isLeech = task.dest === 'telegram';
  const isGhRelease = task.dest === 'ghrelease';
  const extLabel = task.mode === 'extract' ? '✓ Extract' : 'Extract';
  const zipLabel = task.mode === 'zip' ? '✓ Create ZIP' : 'Create ZIP';
  const renLabel = task.batch && task.mode === 'zip'
    ? (task.customName ? '✓ ZIP Name' : 'ZIP Name')
    : (task.customName ? '✓ Rename' : 'Rename');
  const selLabel = task.selectFilter ? '✓ Select' : 'Select';
  const passLabel = task.archivePassword ? '✓ Password' : 'Password';
  const shareLabel = task.share ? '✓ Share Link' : 'Share Link';
  const confText = `Duplicate: ${conflictLabel(task.conflict || 'rename')}`;
  const folderShort = truncate(task.driveFolderName || task.folderName || 'My Drive', 14);
  const repoShort = truncate(task.ghRepo || 'Select Repo', 18);
  const destBtnText = isGhRelease
    ? '🐙 Dest: GitHub Release'
    : isLeech
      ? '📤 Dest: Telegram (Leech)'
      : isGofile
        ? '☁️ Dest: Gofile (Temp)'
        : task.isSharedGcTemp
          ? '☁️ Dest: GC Drive (5d)'
          : '☁️ Dest: Google Drive';

  const startBtnText = isGhRelease
    ? '▶️ START GH RELEASE'
    : (isLeech ? '▶️ START LEECH' : '▶️ START MIRROR');

  const rows = [
    [{ text: startBtnText, callback_data: `tm_start:${tid}`, style: 'success' }]
  ];

  const canRename = !task.batch || task.mode === 'zip';
  if (isGhRelease) {
    rows.push([{ text: destBtnText, callback_data: `tm_dest:${tid}`, style: 'primary' }]);
    if (canRename) {
      rows.push([
        { text: renLabel, callback_data: `tm_ren:${tid}` },
        { text: `📦 Repo: ${repoShort}`, callback_data: `tm_ghrepo:${tid}`, style: task.ghRepo ? 'success' : 'primary' }
      ]);
    } else {
      rows.push([{ text: `📦 Repo: ${repoShort}`, callback_data: `tm_ghrepo:${tid}`, style: task.ghRepo ? 'success' : 'primary' }]);
    }
  } else if (isLeech || isGofile || task.isSharedGcTemp) {
    if (canRename) {
      rows.push([
        { text: renLabel, callback_data: `tm_ren:${tid}` },
        { text: destBtnText, callback_data: `tm_dest:${tid}`, style: 'primary' }
      ]);
    } else {
      rows.push([{ text: destBtnText, callback_data: `tm_dest:${tid}`, style: 'primary' }]);
    }
  } else {
    rows.push([{ text: destBtnText, callback_data: `tm_dest:${tid}`, style: 'primary' }]);
    if (canRename) {
      if (task.hasDrive) {
        rows.push([
          { text: renLabel, callback_data: `tm_ren:${tid}` },
          { text: `Upload: ${folderShort}`, callback_data: `tm_dir:${tid}` }
        ]);
      } else {
        rows.push([{ text: renLabel, callback_data: `tm_ren:${tid}` }]);
      }
    } else if (task.hasDrive) {
      rows.push([{ text: `Upload: ${folderShort}`, callback_data: `tm_dir:${tid}` }]);
    }
  }

  if (isLeech) {
    const typeBtn = {
      text: task.leechAsDoc ? '📄 Upload As: Document' : '🎬 Upload As: Media (Auto)',
      callback_data: `tm_asdoc:${tid}`,
      style: 'primary'
    };
    rows.push([typeBtn]);
  }

  if (task.isYtdl) {
    const q = task.ytQuality || 'best';
    const isAud = YT_AUDIO_QUALITIES.has(q);
    let qBtnLabel = ytQualityLabel(q);
    if (task.ytFormatId && task.ytFormatLabel) {
      qBtnLabel = task.ytFormatLabel;
    } else if (q === 'best' && task.ytBestSize > 0) {
      qBtnLabel = `Best (${shortProbeSize(task.ytBestSize, task.ytBestApprox !== false)})`;
    } else if (q === 'mp3') {
      qBtnLabel = task.ytAudioOptions?.mp3?.label || '320kbps MP3';
    } else if (q === 'flac') {
      qBtnLabel = task.ytAudioOptions?.flac?.label || 'FLAC Lossless';
    }
    const qualRow = [{ text: `🎞 Quality: ${truncate(qBtnLabel, 24)}`, callback_data: `tm_ytqual:${tid}`, style: 'primary' }];
    if (!isAud) {
      qualRow.push({ text: `Format: ${ytContainerLabel(task.ytContainer || 'mp4')}`, callback_data: `tm_ytcont:${tid}` });
    }
    rows.push(qualRow);

    if (!isAud) {
      const subRow = [{ text: task.ytSubs ? '✓ Subtitles' : 'Subtitles', callback_data: `tm_ytsubs:${tid}` }];
      if (task.ytSubs) {
        subRow.push({ text: `Lang: ${task.ytSubLang || 'en'}`, callback_data: `tm_ytslang:${tid}` });
      } else {
        subRow.push({ text: task.ytTrim ? `✓ Trim: ${task.ytTrim}` : '✂️ Trim', callback_data: `tm_yttrim:${tid}` });
      }
      rows.push(subRow);
      if (task.ytSubs) {
        rows.push([{ text: task.ytTrim ? `✓ Trim: ${task.ytTrim}` : '✂️ Trim Range', callback_data: `tm_yttrim:${tid}` }]);
      }
    } else {
      rows.push([{ text: task.ytTrim ? `✓ Trim: ${task.ytTrim}` : '✂️ Trim Range', callback_data: `tm_yttrim:${tid}` }]);
    }

    rows.push([
      { text: task.ytMeta !== false ? '✓ Meta & Thumb' : 'Meta & Thumb', callback_data: `tm_ytmeta:${tid}` },
      { text: task.ytSponsorBlock ? '✓ SponsorBlock' : 'SponsorBlock', callback_data: `tm_ytsb:${tid}` }
    ]);

    const plRow = [
      { text: task.ytPlaylist === 'all' ? '✓ Playlist: All' : 'Playlist: Single', callback_data: `tm_ytpl:${tid}` }
    ];
    if (task.ytPlaylist === 'all') {
      plRow.push({ text: task.ytPlaylistItems ? `✓ Items: ${task.ytPlaylistItems}` : 'Playlist Range', callback_data: `tm_ytplitems:${tid}` });
    } else {
      plRow.push({ text: zipLabel, callback_data: `tm_zip:${tid}` });
    }
    rows.push(plRow);

    if (task.ytPlaylist === 'all') {
      const zipRow = [{ text: zipLabel, callback_data: `tm_zip:${tid}` }];
      if (task.mode === 'zip') zipRow.push({ text: passLabel, callback_data: `tm_pass:${tid}` });
      rows.push(zipRow);
    } else if (task.mode === 'zip') {
      rows.push([{ text: passLabel, callback_data: `tm_pass:${tid}` }]);
    }
  } else {
    rows.push([
      { text: extLabel, callback_data: `tm_ext:${tid}` },
      { text: zipLabel, callback_data: `tm_zip:${tid}` }
    ]);

    if (task.mode === 'extract') {
      rows.push([
        { text: selLabel, callback_data: `tm_sel:${tid}` },
        { text: passLabel, callback_data: `tm_pass:${tid}` }
      ]);
    } else if (task.mode === 'zip') {
      rows.push(
        task.batch
          ? [{ text: passLabel, callback_data: `tm_pass:${tid}` }]
          : [
              { text: passLabel, callback_data: `tm_pass:${tid}` },
              { text: 'File Info', callback_data: `tm_info:${tid}` }
            ]
      );
    } else if (!task.batch) {
      rows.push([{ text: 'File Info', callback_data: `tm_info:${tid}` }]);
    }
  }

  if (!isGofile && !isLeech && !isGhRelease) {
    if (task.isSharedGcTemp) {
      rows.push([{ text: confText, callback_data: `tm_confmenu:${tid}` }]);
    } else {
      rows.push([
        { text: shareLabel, callback_data: `tm_share:${tid}` },
        { text: confText, callback_data: `tm_confmenu:${tid}` }
      ]);
    }
  }

  rows.push([
    { text: '↩️ Back', callback_data: `tm_back:${tid}`, style: 'primary' },
    { text: '⛔ Cancel', callback_data: `tm_cancel:${tid}`, style: 'danger' }
  ]);

  rows.push([{ text: '🚫 Disable ButtonMode', callback_data: `tm_nobtn:${tid}`, style: 'danger' }]);

  return { inline_keyboard: rows };
}

function buildYtdlQualityMenu(task) {
  const tid = task.taskId;
  const cur = task.ytQuality || 'best';
  const curFmtId = String(task.ytFormatId || '');
  const variants = Array.isArray(task.ytVariants) ? task.ytVariants : [];
  const audioOpts = task.ytAudioOptions || {};

  const bestSz = task.ytBestSize > 0 ? ` · ${shortProbeSize(task.ytBestSize, task.ytBestApprox !== false)}` : '';
  const bestSelected = !curFmtId && cur === 'best';
  const rows = [
    [{
      text: `${bestSelected ? '✓ ' : ''}Best Video${bestSz}`,
      callback_data: `tm_ytqset:${tid}:best`,
      style: bestSelected ? 'success' : 'primary'
    }]
  ];

  if (variants.length > 0) {
    for (let i = 0; i < variants.length; i += 2) {
      const pair = variants.slice(i, i + 2).map((v, offset) => {
        const idx = i + offset;
        const selected = curFmtId && curFmtId === String(v.formatId || '');
        const lbl = truncate(v.btnLabel || `${v.tier}p`, 30);
        return {
          text: selected ? `✓ ${lbl}` : lbl,
          callback_data: `tm_ytv:${tid}:${idx}`,
          style: selected ? 'success' : undefined
        };
      });
      rows.push(pair);
    }
  } else {
    const presetBtn = (val, label) => {
      const selected = !curFmtId && cur === val;
      return {
        text: selected ? `✓ ${label}` : label,
        callback_data: `tm_ytqset:${tid}:${val}`,
        style: selected ? 'success' : undefined
      };
    };
    rows.push([presetBtn('2160', '4K (2160p)'), presetBtn('1440', '2K (1440p)')]);
    rows.push([presetBtn('1080', '1080p'), presetBtn('720', '720p')]);
    rows.push([presetBtn('480', '480p'), presetBtn('240', '240p')]);
  }

  const flacLbl = truncate(audioOpts.flac?.label || 'FLAC (Lossless)', 28);
  const mp3Lbl = truncate(audioOpts.mp3?.label || 'Normal (320kbps MP3)', 28);
  const flacSel = cur === 'flac';
  const mp3Sel = cur === 'mp3';
  rows.push([
    {
      text: flacSel ? `✓ 🎵 ${flacLbl}` : `🎵 ${flacLbl}`,
      callback_data: `tm_ytqset:${tid}:flac`,
      style: flacSel ? 'success' : undefined
    },
    {
      text: mp3Sel ? `✓ 🎵 ${mp3Lbl}` : `🎵 ${mp3Lbl}`,
      callback_data: `tm_ytqset:${tid}:mp3`,
      style: mp3Sel ? 'success' : undefined
    }
  ]);

  rows.push([{ text: '↩ Back', callback_data: `tm_back:${tid}`, style: 'primary' }]);

  const text =
    `<blockquote><b>Media Quality &amp; Format</b></blockquote>\n\n` +
    (variants.length > 0
      ? `Live formats fetched (<b>4K · 2K · 1080p · 720p · 480p · 240p</b> + Audio).\n` +
        `<i>Tap a variant below or keep <b>Best Video</b> selected.</i>`
      : `Select video resolution or audio extraction preset.\n` +
        `<i>Supported tiers: 4K, 2K, 1080p, 720p, 480p, 240p + Audio.</i>`);
  return { text, kb: { inline_keyboard: rows } };
}

function buildConflictMenu(task) {
  const tid = task.taskId;
  const cur = task.conflict || 'rename';
  const mark = (val, label) => (cur === val ? `✓ ${label}` : label);
  const text =
    `<blockquote><b>Duplicate Handling</b></blockquote>\n\n` +
    `Choose what happens if a file or folder with the same name already exists in <b>${escapeHtml(task.folderName || 'My Drive')}</b>:\n\n` +
    `• <b>Rename</b> — Keep both by adding <code>(1)</code>, <code>(2)</code>, …\n` +
    `• <b>Overwrite</b> — Replace the existing file / folder\n` +
    `• <b>Skip</b> — Leave existing intact and return its link`;
  const kb = {
    inline_keyboard: [
      [
        { text: mark('rename', 'Rename (Keep Both)'), callback_data: `tm_confset:${tid}:rename`, style: cur === 'rename' ? 'success' : undefined },
        { text: mark('overwrite', 'Overwrite'), callback_data: `tm_confset:${tid}:overwrite`, style: cur === 'overwrite' ? 'success' : undefined }
      ],
      [
        { text: mark('skip', 'Skip'), callback_data: `tm_confset:${tid}:skip`, style: cur === 'skip' ? 'success' : undefined },
        { text: '↩ Back', callback_data: `tm_back:${tid}`, style: 'primary' }
      ]
    ]
  };
  return { text, kb };
}

function destDisplayLabel(dest, isSharedGc = false) {
  if (dest === 'ghrelease') return 'GitHub Release';
  if (dest === 'telegram') return 'Telegram (Leech)';
  if (dest === 'gofile') return 'Gofile (Temp)';
  return isSharedGc ? 'GC Shared Drive (5d)' : 'Google Drive';
}

function buildDestMenuView({
  currentDest,
  hasDrive,
  canUseSharedGc = false,
  driveFolderName = 'My Drive',
  hasGh,
  ghUser = '',
  ghRepo = '',
  onSelectPrefix,
  backCallback,
  title = 'Choose Destination'
}) {
  const mark = (d, label) => (currentDest === d ? `✓ ${label}` : label);
  const driveLabel = hasDrive
    ? '☁️ Google Drive'
    : canUseSharedGc
      ? '☁️ GC Drive (5d)'
      : '☁️ Google Drive (Login)';
  const ghLabel = hasGh ? '🐙 GitHub Release' : '🐙 GitHub (Login)';

  const driveSummary = hasDrive
    ? `Folder: <code>${escapeHtml(driveFolderName || 'My Drive')}</code>`
    : canUseSharedGc
      ? `Shared 5-day temp: <code>${escapeHtml(driveFolderName || GC_TEMP_FOLDER_NAME)}</code>`
      : '<i>Connect via /login</i>';
  const ghSummary = hasGh
    ? `<code>@${escapeHtml(ghUser || 'connected')}</code> · ${ghRepo ? `<code>${escapeHtml(ghRepo)}</code>` : '<i>no repo selected</i>'}`
    : '<i>Connect via /ghlogin</i>';

  const curLabel = destDisplayLabel(currentDest, !hasDrive && canUseSharedGc && currentDest === 'gdrive');
  const text =
    `<blockquote><b>${escapeHtml(title)}</b></blockquote>\n\n` +
    `Current  ·  <b>${escapeHtml(curLabel)}</b>\n\n` +
    `• <b>Google Drive</b> — ${driveSummary}\n` +
    `• <b>Telegram (Leech)</b> — Direct to chat (auto-split ≥ 2 GB)\n` +
    `• <b>Gofile (Temp)</b> — Guest link (no login needed)\n` +
    `• <b>GitHub Release</b> — ${ghSummary}`;

  const kb = {
    inline_keyboard: [
      [
        {
          text: mark('gdrive', driveLabel),
          callback_data: `${onSelectPrefix}gdrive`,
          style: currentDest === 'gdrive' ? 'success' : 'primary'
        },
        {
          text: mark('telegram', '📤 Telegram (Leech)'),
          callback_data: `${onSelectPrefix}telegram`,
          style: currentDest === 'telegram' ? 'success' : 'primary'
        }
      ],
      [
        {
          text: mark('gofile', '☁️ Gofile (Temp)'),
          callback_data: `${onSelectPrefix}gofile`,
          style: currentDest === 'gofile' ? 'success' : 'primary'
        },
        {
          text: mark('ghrelease', ghLabel),
          callback_data: `${onSelectPrefix}ghrelease`,
          style: currentDest === 'ghrelease' ? 'success' : 'primary'
        }
      ],
      [{ text: '↩ Back', callback_data: backCallback, style: 'primary' }]
    ]
  };
  return { text, kb };
}

function buildGdriveConfirmView({
  folderName,
  duplicateExists = false,
  isSharedGcTemp = false,
  isSettings = false,
  authUrl = '',
  confirmCallback,
  changeCallback,
  backCallback
}) {
  const cleanFolder = escapeHtml(folderName || 'My Drive');
  const rows = [];
  let body;
  if (isSharedGcTemp) {
    body =
      `<blockquote><b>Shared Group Drive Selected</b></blockquote>\n\n` +
      `Selected Folder  ·  📁 <b>${cleanFolder}</b> <i>(5-Day Temp)</i>\n\n` +
      `Upload to this shared group folder, or connect your personal Google Drive?`;
    rows.push([{ text: '✅ Use Shared GC Folder', callback_data: confirmCallback, style: 'success' }]);
    if (authUrl) {
      rows.push([{ text: '▸ Connect Personal Drive', url: authUrl, style: 'primary' }]);
    }
  } else {
    const promptLine = isSettings
      ? `Is <b>${cleanFolder}</b> the default folder you want to use?`
      : `Is <b>${cleanFolder}</b> the folder you want to upload to?`;
    const dupLine = !isSettings && duplicateExists
      ? `\n\n⚠ <i>A file with the same name already exists in this folder.</i>`
      : '';
    body =
      `<blockquote><b>Google Drive Destination</b></blockquote>\n\n` +
      `Selected Folder  ·  📁 <b>${cleanFolder}</b>\n\n` +
      `${promptLine}${dupLine}`;
    rows.push([{ text: '✅ Yes, Use This Folder', callback_data: confirmCallback, style: 'success' }]);
    rows.push([{ text: '📂 Change Folder', callback_data: changeCallback, style: 'primary' }]);
  }
  rows.push([{ text: '↩ Back to Destinations', callback_data: backCallback }]);
  return { text: body, kb: { inline_keyboard: rows } };
}

function buildGhReleaseConfirmView({
  ghUser,
  ghRepo,
  isSettings = false,
  confirmCallback,
  changeCallback,
  backCallback
}) {
  const hasRepo = Boolean(ghRepo);
  const rows = [];
  let text;
  if (hasRepo) {
    const promptLine = isSettings
      ? `Is <code>${escapeHtml(ghRepo)}</code> the default repository you want to use?`
      : `Is <code>${escapeHtml(ghRepo)}</code> the repository you want to publish this release to?`;
    text =
      `<blockquote><b>GitHub Release Destination</b></blockquote>\n\n` +
      `Account  ·  <code>@${escapeHtml(ghUser || 'connected')}</code>\n` +
      `Selected Repo  ·  📦 <code>${escapeHtml(ghRepo)}</code>\n\n` +
      promptLine;
    rows.push([{ text: '✅ Yes, Use This Repo', callback_data: confirmCallback, style: 'success' }]);
    rows.push([{ text: '📦 Change Repo', callback_data: changeCallback, style: 'primary' }]);
  } else {
    text =
      `<blockquote><b>GitHub Release Destination</b></blockquote>\n\n` +
      `Account  ·  <code>@${escapeHtml(ghUser || 'connected')}</code>\n` +
      `Selected Repo  ·  <i>None selected yet</i>\n\n` +
      `Select a repository below before continuing:`;
    rows.push([{ text: '📦 Select Repository', callback_data: changeCallback, style: 'success' }]);
  }
  rows.push([{ text: '↩ Back to Destinations', callback_data: backCallback }]);
  return { text, kb: { inline_keyboard: rows } };
}

// ============================================================================
// OWNER, ADMIN & GROUP/CHANNEL AUTHORIZATION + 5-DAY GC STORAGE HELPERS
// ============================================================================

function getOwnerId(env) {
  return String(env.OWNER_ID || OWNER_ID);
}

function isOwner(userId, env) {
  return userId != null && String(userId) === getOwnerId(env);
}

function getRepoUrl(env) {
  if (env.GITHUB_OWNER && env.GITHUB_REPO) {
    return `https://github.com/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  }
  return '';
}

function getActionsUrl(env) {
  const repo = getRepoUrl(env);
  return repo ? `${repo}/actions` : '';
}

function parseCommand(text) {
  const m = String(text || '').trim().match(/^(\/[a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), bot: m[2] || '', args: (m[3] || '').trim() };
}

function promptKey(chatId, userId) {
  return `prompt:${chatId}:${userId}`;
}

async function clearMatchingPrompt(chatId, userId, env, matchFn = null) {
  const pKey = promptKey(chatId, userId);
  if (!matchFn) {
    await getStore(env).delete(pKey);
    return;
  }
  const raw = await getStore(env).get(pKey);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    if (matchFn(parsed)) await getStore(env).delete(pKey);
  } catch (_) {
    await getStore(env).delete(pKey);
  }
}

const TASK_PROMPT_ACTIONS = {
  tm_ren: { type: 'rename', toast: 'Send new file name' },
  tm_sel: { type: 'select_filter', toast: 'Send extension filter' },
  tm_pass: { type: 'archive_password', toast: 'Send archive password' },
  tm_ytslang: { type: 'yt_sublang', toast: 'Send subtitle language' },
  tm_ytplitems: { type: 'yt_plitems', toast: 'Send playlist range' },
  tm_yttrim: { type: 'yt_trim', toast: 'Send trim range' }
};

const TASK_PROMPT_TYPES = new Set(Object.values(TASK_PROMPT_ACTIONS).map(v => v.type));

function buildTaskPromptView(type, task, errorText = '') {
  const tid = task.taskId;
  let title = '';
  let currentLine = '';
  let body = '';

  if (type === 'rename') {
    title = task.batch && task.mode === 'zip' ? 'ZIP Filename' : 'Rename File';
    currentLine = `<code>${escapeHtml(task.customName || task.detectedName)}</code>`;
    body = `Send the new filename (including extension) below:`;
  } else if (type === 'select_filter') {
    title = 'Archive Extension Filter';
    currentLine = task.selectFilter ? `Current  ·  <code>${escapeHtml(task.selectFilter)}</code>` : '';
    body = `Send comma-separated extensions to keep when extracting (e.g. <code>.mkv, .mp4, .srt</code>) or send <code>all</code>:`;
  } else if (type === 'archive_password') {
    title = 'Archive Password';
    currentLine = task.archivePassword ? `Status  ·  <code>Set (hidden)</code>` : '';
    body =
      `Send the password to ${task.mode === 'zip' ? 'encrypt the ZIP' : 'extract the archive'}, or send <code>clear</code> to remove.\n\n` +
      `<i>Your password message will be deleted immediately after saving.</i>`;
  } else if (type === 'yt_sublang') {
    title = 'Subtitle Language';
    currentLine = `Current  ·  <code>${escapeHtml(task.ytSubLang || 'en')}</code>`;
    body = `Send language code(s) (e.g. <code>en</code>, <code>en,hi</code>, <code>all</code>):`;
  } else if (type === 'yt_plitems') {
    title = 'Playlist Items';
    currentLine = task.ytPlaylistItems ? `Current  ·  <code>${escapeHtml(task.ytPlaylistItems)}</code>` : '';
    body = `Send item indices/ranges (e.g. <code>1-5</code> or <code>1,3,7-10</code>), or send <code>clear</code> for all:`;
  } else if (type === 'yt_trim') {
    title = 'Trim / Clip Section';
    currentLine = task.ytTrim ? `Current  ·  <code>${escapeHtml(task.ytTrim)}</code>` : '';
    body = `Send start and end timestamps (e.g. <code>00:30-02:15</code> or <code>1:05:00-1:10:00</code>), or send <code>clear</code> to remove:`;
  }

  const header = currentLine
    ? `<blockquote><b>${title}</b>\n\n${currentLine}</blockquote>`
    : `<blockquote><b>${title}</b></blockquote>`;
  const errBlock = errorText ? `\n\n⚠️ ${errorText}` : '';
  return {
    text: `${header}\n\n${body}${errBlock}`,
    kb: { inline_keyboard: [[{ text: '⛔ Cancel', callback_data: `tm_back:${tid}`, style: 'danger' }]] }
  };
}

function buildMkdirPromptView(parentName, returnTaskId, errorText = '') {
  const errBlock = errorText ? `\n\n⚠️ ${errorText}` : '';
  const rows = [];
  if (returnTaskId) {
    rows.push([{ text: '↩ Back to Folders', callback_data: 'fb_mkdir_cancel', style: 'primary' }]);
    rows.push([{ text: '⛔ Cancel', callback_data: `fb_back:${returnTaskId}`, style: 'danger' }]);
  } else {
    rows.push([{ text: '⛔ Cancel', callback_data: 'fb_mkdir_cancel', style: 'danger' }]);
  }
  return {
    text:
      `<blockquote><b>New Folder</b>\n\nParent  ·  <code>${escapeHtml(parentName || 'My Drive')}</code></blockquote>\n\n` +
      `Send the folder name below:${errBlock}`,
    kb: { inline_keyboard: rows }
  };
}

function buildGhRepoManualView(returnTaskId, errorText = '') {
  const errBlock = errorText ? `\n\n⚠️ ${errorText}` : '';
  const rows = [];
  if (returnTaskId) {
    rows.push([{ text: '↩ Back to Repos', callback_data: 'ghr_manual_cancel', style: 'primary' }]);
    rows.push([{ text: '⛔ Cancel', callback_data: `ghr_back:${returnTaskId}`, style: 'danger' }]);
  } else {
    rows.push([{ text: '⛔ Cancel', callback_data: 'ghr_manual_cancel', style: 'danger' }]);
  }
  return {
    text:
      `<blockquote><b>Enter GitHub Repository</b></blockquote>\n\n` +
      `Send <code>owner/repo</code> (e.g. <code>Another-yashu-2/releases</code>) below:${errBlock}`,
    kb: { inline_keyboard: rows }
  };
}

async function restoreTaskMenuScreen(chatId, taskId, fallbackMsgId, threadId, env) {
  const tRaw = await getStore(env).get(`task:${taskId}`);
  if (!tRaw) {
    await editOrSendMessage(chatId, fallbackMsgId, `<blockquote><b>Task Session Expired</b></blockquote>`, env, null, null, threadId);
    return null;
  }
  const task = JSON.parse(tRaw);
  const out = await editOrSendMessage(
    chatId,
    task.menuMsgId || fallbackMsgId,
    buildTaskMenuMessage(task),
    env,
    buildTaskMenuKeyboard(task),
    null,
    task.threadId || threadId
  );
  if (!out.edited && out.msgId) {
    task.menuMsgId = out.msgId;
    await getStore(env).put(`task:${task.taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
  }
  return task;
}

async function restorePromptScreen(chatId, userId, pState, env, fallbackThreadId = null) {
  if (!pState) {
    await sendMessage(chatId, `<i>Input cancelled.</i>`, env, null, null, fallbackThreadId);
    return;
  }
  const threadId = pState.threadId || fallbackThreadId || null;
  if (TASK_PROMPT_TYPES.has(pState.type) || String(pState.type || '').startsWith('gh_rel_')) {
    await restoreTaskMenuScreen(chatId, pState.taskId, pState.menuMsgId, threadId, env);
    return;
  }
  if (pState.type === 'mkdir') {
    const bRaw = await getStore(env).get(`browser:${userId}`);
    if (bRaw && pState.browserMsgId) {
      const bState = JSON.parse(bRaw);
      await renderFolderBrowserPage(chatId, userId, bState, bState.page || 0, pState.browserMsgId, env);
      return;
    }
    if (pState.returnTaskId) {
      await restoreTaskMenuScreen(chatId, pState.returnTaskId, pState.browserMsgId, threadId, env);
      return;
    }
  }
  if (pState.type === 'gh_repo_manual') {
    const gRaw = await getStore(env).get(`ghbrowser:${userId}`);
    if (gRaw && pState.browserMsgId) {
      const gState = JSON.parse(gRaw);
      await renderGhRepoBrowserPage(chatId, userId, gState, gState.page || 0, pState.browserMsgId, env);
      return;
    }
    if (pState.returnTaskId) {
      await restoreTaskMenuScreen(chatId, pState.returnTaskId, pState.browserMsgId, threadId, env);
      return;
    }
  }
  if (pState.type === 'gh_pat') {
    if (pState.returnTaskId) {
      await restoreTaskMenuScreen(chatId, pState.returnTaskId, pState.menuMsgId, threadId, env);
      return;
    }
    if (pState.backCallback === 'cfg_back' && pState.menuMsgId) {
      const stored = await getUserProfile(userId, env);
      await sendSettingsMenu(chatId, userId, getEffectiveProfile(userId, stored), pState.menuMsgId, env, threadId);
      return;
    }
    if (pState.menuMsgId) {
      await editMessage(chatId, pState.menuMsgId, `<blockquote><b>GitHub Authentication Cancelled</b></blockquote>\n\nRun /ghlogin anytime to connect.`, env);
      return;
    }
  }
  if (pState.type === 'add_admin_id' && pState.menuMsgId) {
    const panel = await buildOwnerAdminPanel('admins', env);
    await editMessage(chatId, pState.menuMsgId, panel.text, env, panel.kb);
    return;
  }
  if (pState.type === 'status_user' && pState.menuMsgId) {
    const ov = await buildOwnerStatusOverview(env);
    await editMessage(chatId, pState.menuMsgId, ov.text, env, ov.kb);
    return;
  }
  await sendMessage(chatId, `<i>Input cancelled.</i>`, env, null, null, threadId);
}

async function getAdminsMap(env) {
  const raw = await getStore(env).get('auth:admins');
  if (!raw) return {};
  try {
    return JSON.parse(raw) || {};
  } catch (_) {
    return {};
  }
}

async function saveAdminsMap(map, env) {
  await getStore(env).put('auth:admins', JSON.stringify(map || {}));
}

async function isAdmin(userId, env) {
  if (userId == null) return false;
  if (isOwner(userId, env)) return true;
  const admins = await getAdminsMap(env);
  return !!admins[String(userId)];
}

async function getUserRoleTag(userId, isChannel, env) {
  if (isChannel) return 'Channel';
  if (isOwner(userId, env)) return 'Owner';
  if (await isAdmin(userId, env)) return 'Admin';
  return 'User';
}

async function getPendingAdminsMap(env) {
  const raw = await getStore(env).get('auth:pending_admins');
  if (!raw) return {};
  try {
    return JSON.parse(raw) || {};
  } catch (_) {
    return {};
  }
}

async function savePendingAdminsMap(map, env) {
  await getStore(env).put('auth:pending_admins', JSON.stringify(map || {}));
}

async function indexTelegramUser(user, env) {
  if (!user || user.is_bot || !user.id || !user.username) return;
  const unameLow = String(user.username).toLowerCase();
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username;
  const idxKey = `user_index:${unameLow}`;
  const curRaw = await getStore(env).get(idxKey);
  if (curRaw) {
    try {
      const cur = JSON.parse(curRaw);
      if (String(cur.userId) === String(user.id) && cur.username === user.username && cur.firstName === fullName) {
        return;
      }
    } catch (_) {}
  }
  await getStore(env).put(idxKey, JSON.stringify({
    userId: String(user.id),
    username: user.username,
    firstName: fullName,
    updatedAt: Date.now()
  }));
}

async function resolvePendingAdminOnSeen(user, env) {
  if (!user || user.is_bot || !user.id || !user.username) return false;
  const unameLow = String(user.username).toLowerCase();
  const pending = await getPendingAdminsMap(env);
  if (!pending[unameLow]) return false;

  const uid = String(user.id);
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username;
  const admins = await getAdminsMap(env);
  admins[uid] = {
    userId: uid,
    username: user.username,
    firstName: fullName,
    addedAt: pending[unameLow].addedAt || Date.now(),
    addedBy: pending[unameLow].addedBy || getOwnerId(env)
  };
  await saveAdminsMap(admins, env);
  delete pending[unameLow];
  await savePendingAdminsMap(pending, env);
  await getStore(env).delete(`req:admin:${uid}`);
  return true;
}

async function addAdminByInput(rawInput, forwardFrom, env) {
  if (forwardFrom && !forwardFrom.is_bot && forwardFrom.id) {
    const uid = String(forwardFrom.id);
    const fullName = [forwardFrom.first_name, forwardFrom.last_name].filter(Boolean).join(' ') || `User ${uid}`;
    const admins = await getAdminsMap(env);
    admins[uid] = {
      userId: uid,
      username: forwardFrom.username || '',
      firstName: fullName,
      addedAt: Date.now(),
      addedBy: getOwnerId(env)
    };
    await saveAdminsMap(admins, env);
    await getStore(env).delete(`req:admin:${uid}`);
    if (forwardFrom.username) {
      const pending = await getPendingAdminsMap(env);
      if (pending[forwardFrom.username.toLowerCase()]) {
        delete pending[forwardFrom.username.toLowerCase()];
        await savePendingAdminsMap(pending, env);
      }
    }
    return { ok: true, mode: 'id', userId: uid, label: forwardFrom.username ? `@${forwardFrom.username}` : fullName };
  }

  const token = String(rawInput || '').trim().split(/\s+/)[0];
  if (!token) {
    return { ok: false, error: 'Send a <code>@username</code>, numeric User ID, or forward a message from the user.' };
  }

  if (/^\d{5,}$/.test(token)) {
    const admins = await getAdminsMap(env);
    admins[token] = admins[token] || {
      userId: token,
      username: '',
      firstName: `User ${token}`,
      addedAt: Date.now(),
      addedBy: getOwnerId(env)
    };
    await saveAdminsMap(admins, env);
    await getStore(env).delete(`req:admin:${token}`);
    return { ok: true, mode: 'id', userId: token, label: `ID ${token}` };
  }

  const cleanUname = token.replace(/^@/, '').trim();
  if (!/^[a-zA-Z0-9_]{4,32}$/.test(cleanUname)) {
    return { ok: false, error: 'Invalid input. Send a valid <code>@username</code>, numeric User ID, or forward a message from the user.' };
  }

  const unameLow = cleanUname.toLowerCase();
  const idxRaw = await getStore(env).get(`user_index:${unameLow}`);
  if (idxRaw) {
    try {
      const idx = JSON.parse(idxRaw);
      if (idx?.userId) {
        const admins = await getAdminsMap(env);
        admins[idx.userId] = {
          userId: idx.userId,
          username: idx.username || cleanUname,
          firstName: idx.firstName || cleanUname,
          addedAt: Date.now(),
          addedBy: getOwnerId(env)
        };
        await saveAdminsMap(admins, env);
        await getStore(env).delete(`req:admin:${idx.userId}`);
        return { ok: true, mode: 'id', userId: idx.userId, label: `@${idx.username || cleanUname}` };
      }
    } catch (_) {}
  }

  // Try Telegram getChat(@username) in case Bot API knows this user
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChat?chat_id=${encodeURIComponent('@' + cleanUname)}`);
    const data = await res.json();
    if (data?.ok && data.result?.type === 'private' && data.result.id) {
      const uid = String(data.result.id);
      const fullName = [data.result.first_name, data.result.last_name].filter(Boolean).join(' ') || cleanUname;
      const admins = await getAdminsMap(env);
      admins[uid] = {
        userId: uid,
        username: data.result.username || cleanUname,
        firstName: fullName,
        addedAt: Date.now(),
        addedBy: getOwnerId(env)
      };
      await saveAdminsMap(admins, env);
      await getStore(env).delete(`req:admin:${uid}`);
      return { ok: true, mode: 'id', userId: uid, label: `@${data.result.username || cleanUname}` };
    }
  } catch (_) {}

  // User hasn't interacted with the bot yet — pre-authorize username so they auto-promote on first message
  const pending = await getPendingAdminsMap(env);
  pending[unameLow] = {
    username: cleanUname,
    addedAt: Date.now(),
    addedBy: getOwnerId(env)
  };
  await savePendingAdminsMap(pending, env);
  return { ok: true, mode: 'pending', username: cleanUname, label: `@${cleanUname}` };
}

async function removeAdminByInput(rawInput, env) {
  const token = String(rawInput || '').trim().split(/\s+/)[0];
  if (!token) return false;
  if (/^\d{5,}$/.test(token)) {
    const admins = await getAdminsMap(env);
    if (admins[token]) {
      delete admins[token];
      await saveAdminsMap(admins, env);
      return true;
    }
    return false;
  }
  const cleanUname = token.replace(/^@/, '').toLowerCase();
  const pending = await getPendingAdminsMap(env);
  let removed = false;
  if (pending[cleanUname]) {
    delete pending[cleanUname];
    await savePendingAdminsMap(pending, env);
    removed = true;
  }
  const admins = await getAdminsMap(env);
  for (const [uid, a] of Object.entries(admins)) {
    if ((a.username || '').toLowerCase() === cleanUname) {
      delete admins[uid];
      removed = true;
    }
  }
  if (removed) await saveAdminsMap(admins, env);
  return removed;
}

async function getChatsMap(env) {
  const raw = await getStore(env).get('auth:chats');
  if (!raw) return {};
  try {
    return JSON.parse(raw) || {};
  } catch (_) {
    return {};
  }
}

async function saveChatsMap(map, env) {
  await getStore(env).put('auth:chats', JSON.stringify(map || {}));
}

async function getUserStats(userId, env) {
  const uid = String(userId || '').trim();
  const empty = {
    userId: uid,
    username: '',
    firstName: '',
    dmStarted: false,
    firstSeenAt: 0,
    lastSeenAt: 0,
    lastDmAt: 0,
    tried: 0,
    succeeded: 0,
    notDirect: 0,
    cancelled: 0,
    failed: 0
  };
  if (!uid) return empty;
  const raw = await getStore(env).get(`stats:${uid}`);
  if (!raw) return empty;
  try {
    return { ...empty, ...JSON.parse(raw), userId: uid };
  } catch (_) {
    return empty;
  }
}

async function bumpUserStats(userId, increments = {}, meta = {}, env) {
  const uid = String(userId || '').trim();
  if (!uid || !env) return;
  const cur = await getUserStats(uid, env);
  const now = Date.now();
  if (!cur.firstSeenAt) cur.firstSeenAt = now;
  cur.lastSeenAt = now;
  if (meta.dmStarted) {
    cur.dmStarted = true;
    cur.lastDmAt = meta.lastDmAt || now;
  }
  if (meta.username) cur.username = String(meta.username).replace(/^@/, '');
  if (meta.firstName) cur.firstName = String(meta.firstName);

  for (const field of ['tried', 'succeeded', 'notDirect', 'cancelled', 'failed']) {
    const delta = Number(increments[field] || 0);
    if (delta > 0) {
      cur[field] = (Number(cur[field]) || 0) + delta;
    }
  }
  await getStore(env).put(`stats:${uid}`, JSON.stringify(cur));
}

async function fetchTelegramPrivateChat(chatRef, env) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChat?chat_id=${encodeURIComponent(chatRef)}`);
    const data = await res.json();
    if (data?.ok && data.result?.id && (!data.result.type || data.result.type === 'private')) {
      return data.result;
    }
  } catch (_) {}
  return null;
}

async function buildUserStatusReport(rawInput, actorObj, env) {
  let userId = '';
  let username = '';
  let firstName = '';

  const admins = await getAdminsMap(env);
  const pending = await getPendingAdminsMap(env);

  if (actorObj && actorObj.id) {
    userId = String(actorObj.id);
    username = actorObj.username || '';
    firstName = [actorObj.first_name, actorObj.last_name].filter(Boolean).join(' ') || username || '';
  } else {
    const token = String(rawInput || '').trim().split(/\s+/)[0];
    if (!token) {
      return { ok: false, error: 'Send a valid <code>@username</code>, numeric User ID, or forward a message from the user.' };
    }
    if (/^\d{5,}$/.test(token)) {
      userId = token;
    } else {
      const cleanUname = token.replace(/^@/, '');
      if (!/^[a-zA-Z0-9_]{3,64}$/.test(cleanUname)) {
        return { ok: false, error: 'Invalid input. Send a valid <code>@username</code>, numeric User ID, or forward a message from the user.' };
      }
      username = cleanUname;
      const unameLow = cleanUname.toLowerCase();
      const idxRaw = await getStore(env).get(`user_index:${unameLow}`);
      if (idxRaw) {
        try {
          const idx = JSON.parse(idxRaw);
          if (idx?.userId) {
            userId = String(idx.userId);
            username = idx.username || username;
            firstName = idx.firstName || '';
          }
        } catch (_) {}
      }
      if (!userId) {
        for (const [uid, a] of Object.entries(admins)) {
          if ((a.username || '').toLowerCase() === unameLow) {
            userId = String(uid);
            username = a.username || username;
            firstName = a.firstName || '';
            break;
          }
        }
      }
      if (!userId) {
        const tgChat = await fetchTelegramPrivateChat(`@${cleanUname}`, env);
        if (tgChat) {
          userId = String(tgChat.id);
          username = tgChat.username || username;
          firstName = [tgChat.first_name, tgChat.last_name].filter(Boolean).join(' ') || '';
        }
      }
    }
  }

  if (userId && (!username || !firstName)) {
    const admRec = admins[userId];
    if (admRec) {
      username = username || admRec.username || '';
      firstName = firstName || admRec.firstName || '';
    }
  }

  const stats = userId ? await getUserStats(userId, env) : await getUserStats('', env);
  username = username || stats.username || '';
  firstName = firstName || stats.firstName || '';

  if (userId && !firstName && !username) {
    const tgChat = await fetchTelegramPrivateChat(userId, env);
    if (tgChat) {
      username = tgChat.username || '';
      firstName = [tgChat.first_name, tgChat.last_name].filter(Boolean).join(' ') || '';
    }
  }

  const unameLow = (username || '').toLowerCase();
  let adminStatus = '❌ Not an Admin';
  if (userId && isOwner(userId, env)) {
    adminStatus = '👑 Owner';
  } else if (userId && admins[userId]) {
    adminStatus = '✅ Admin';
  } else if (unameLow && pending[unameLow]) {
    adminStatus = '⏳ Pending Admin (auto-activates on first bot DM)';
  }

  let dmStartedText = '❌ No (has not started bot in DM)';
  if (stats.dmStarted) {
    const ago = stats.lastDmAt ? ` · Last active ${new Date(stats.lastDmAt).toISOString().slice(0, 10)}` : '';
    dmStartedText = `✅ Yes${escapeHtml(ago)}`;
  } else if (!userId) {
    dmStartedText = '❌ No (never interacted with bot)';
  }

  const profile = userId ? await getUserProfile(userId, env) : null;
  const gdriveText = hasDriveAuth(profile)
    ? `✅ Connected (${escapeHtml(profile.email || 'Linked')})`
    : '— Not linked';

  const displayTitle = username
    ? `@${username}${firstName && firstName.toLowerCase() !== username.toLowerCase() ? ` (${firstName})` : ''}`
    : (firstName || `User ${userId}`);
  const idLine = userId ? `<code>${escapeHtml(userId)}</code>` : '<i>Unknown (never interacted yet)</i>';

  const text =
    `<blockquote><b>User Status Report</b>\n\n` +
    `${escapeHtml(displayTitle)}</blockquote>\n\n` +
    `User ID  ·  ${idLine}\n` +
    `Admin Status  ·  ${adminStatus}\n` +
    `Bot Started (DM)  ·  ${dmStartedText}\n` +
    `Google Drive  ·  ${gdriveText}\n\n` +
    `<b>Mirror Statistics</b>\n\n` +
    `Tried to Mirror  ·  <code>${stats.tried}</code>\n` +
    `Succeeded  ·  <code>${stats.succeeded}</code>\n` +
    `Not Direct Link  ·  <code>${stats.notDirect}</code>\n` +
    `Cancelled  ·  <code>${stats.cancelled}</code>\n` +
    `Failed  ·  <code>${stats.failed}</code>`;

  return { ok: true, text };
}

async function buildOwnerStatusOverview(env) {
  const admins = await getAdminsMap(env);
  const pending = await getPendingAdminsMap(env);
  const adminCount = Object.keys(admins).length;
  const pendingCount = Object.keys(pending).length;

  const text =
    `<blockquote><b>Owner Status Center</b></blockquote>\n\n` +
    `Approved Admins  ·  <code>${adminCount}</code>\n` +
    `Pending Admins  ·  <code>${pendingCount}</code>\n\n` +
    `Send <code>/status @username</code> or <code>/status &lt;user_id&gt;</code> (or reply to a user's message with <code>/status</code>) to inspect Admin status, bot start state, and mirror statistics.`;

  const kb = {
    inline_keyboard: [
      [{ text: '🔍 Check User Status (@username / ID)', callback_data: 'st_user_prompt', style: 'primary' }],
      [{ text: '📋 View Active Tasks', callback_data: 'st_active_tasks' }]
    ]
  };
  return { text, kb };
}

async function sendOwnerStatusOverview(chatId, env, replyToMsgId = null, threadId = null) {
  const { text, kb } = await buildOwnerStatusOverview(env);
  await sendMessage(chatId, text, env, kb, replyToMsgId, threadId);
}

async function getApprovedChat(chatId, env) {
  const chats = await getChatsMap(env);
  return chats[String(chatId)] || null;
}

async function ensureOwnerDriveFolder(accessToken, storeKey, folderName, env) {
  const cachedRaw = await getStore(env).get(storeKey);
  if (cachedRaw) {
    try {
      const cached = JSON.parse(cachedRaw);
      if (cached?.folderId) {
        const chk = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cached.folderId)}?fields=id,name,trashed`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (chk.ok) {
          const meta = await chk.json();
          if (meta?.id && !meta.trashed) {
            return { folderId: meta.id, folderName: meta.name || folderName };
          }
        }
      }
    } catch (_) {}
  }

  const found = await findDriveExisting(accessToken, 'root', folderName);
  const existingFolder = found.find(f => f.mimeType === FOLDER_MIME);
  if (existingFolder?.id) {
    const out = { folderId: existingFolder.id, folderName: existingFolder.name || folderName };
    await getStore(env).put(storeKey, JSON.stringify(out));
    return out;
  }

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: FOLDER_MIME,
      parents: ['root']
    })
  });
  if (!createRes.ok) return null;
  const created = await createRes.json();
  if (!created?.id) return null;
  const out = { folderId: created.id, folderName: created.name || folderName };
  await getStore(env).put(storeKey, JSON.stringify(out));
  return out;
}

async function resolveMirrorContext(chatType, chatId, actorUserId, chatRecord, env) {
  const isPrivate = chatType === 'private';
  const isChannel = chatType === 'channel';
  const storedUser = (!isChannel && actorUserId) ? await getUserProfile(actorUserId, env) : null;
  const userHasGh = hasGithubAuth(storedUser);
  const userGhUser = storedUser?.ghUser || '';
  const userGhRepo = storedUser?.ghRepo || '';

  if (isPrivate || hasDriveAuth(storedUser)) {
    const uid = actorUserId || getOwnerId(env);
    const profile = getEffectiveProfile(uid, storedUser);
    const hasDrive = hasDriveAuth(storedUser);
    const dest = profile.defaultDest === 'telegram'
      ? 'telegram'
      : (profile.defaultDest === 'ghrelease' && userHasGh)
        ? 'ghrelease'
        : (hasDrive ? (profile.defaultDest === 'gofile' ? 'gofile' : 'gdrive') : 'gofile');
    return {
      credUserId: String(uid),
      profile,
      hasDrive,
      hasGithub: userHasGh,
      ghUser: userGhUser,
      ghRepo: userGhRepo,
      dest,
      isSharedGcTemp: false,
      folderId: (dest === 'gdrive') ? (profile.folderId || 'root') : '',
      folderName: dest === 'ghrelease'
        ? (userGhRepo || 'GitHub Release')
        : (dest === 'telegram' ? 'Telegram (Leech)' : (dest === 'gofile' ? 'Gofile (Guest)' : (profile.folderName || 'My Drive'))),
      driveFolderId: profile.folderId || 'root',
      driveFolderName: profile.folderName || 'My Drive',
      share: (dest === 'telegram' || dest === 'ghrelease') ? false : !!profile.autoShare
    };
  }

  // Group/Channel user without personal /login (unless user chose Telegram Leech or GitHub Release default)
  const credOwnerId = String(chatRecord?.credOwnerId || getOwnerId(env));
  const ownerToken = await getValidAccessToken(credOwnerId, env);
  const userEff = getEffectiveProfile(actorUserId || credOwnerId, storedUser);
  if (!isChannel && (storedUser?.defaultDest === 'telegram' || (storedUser?.defaultDest === 'ghrelease' && userHasGh))) {
    const chosenDest = storedUser.defaultDest;
    let driveFolderId = '';
    let driveFolderName = '';
    if (ownerToken) {
      const tf = await ensureOwnerDriveFolder(ownerToken, 'gc_temp_folder', GC_TEMP_FOLDER_NAME, env);
      if (tf?.folderId) {
        driveFolderId = tf.folderId;
        driveFolderName = tf.folderName;
      }
    }
    return {
      credUserId: credOwnerId,
      profile: { ...userEff, defaultDest: chosenDest },
      hasDrive: false,
      hasGithub: userHasGh,
      ghUser: userGhUser,
      ghRepo: userGhRepo,
      dest: chosenDest,
      isSharedGcTemp: false,
      folderId: '',
      folderName: chosenDest === 'ghrelease' ? (userGhRepo || 'GitHub Release') : 'Telegram (Leech)',
      driveFolderId,
      driveFolderName,
      share: false
    };
  }

  if (ownerToken) {
    const tempFolder = await ensureOwnerDriveFolder(ownerToken, 'gc_temp_folder', GC_TEMP_FOLDER_NAME, env);
    if (tempFolder?.folderId) {
      return {
        credUserId: credOwnerId,
        profile: { ...userEff, defaultDest: 'gdrive' },
        hasDrive: false,
        hasGithub: userHasGh,
        ghUser: userGhUser,
        ghRepo: userGhRepo,
        dest: 'gdrive',
        isSharedGcTemp: true,
        folderId: tempFolder.folderId,
        folderName: tempFolder.folderName,
        driveFolderId: tempFolder.folderId,
        driveFolderName: tempFolder.folderName,
        share: true
      };
    }
  }

  // Fallback to Gofile if Owner has not linked Google Drive yet
  const fallbackProfile = getEffectiveProfile(actorUserId || credOwnerId, storedUser);
  return {
    credUserId: String(actorUserId || credOwnerId),
    profile: fallbackProfile,
    hasDrive: false,
    hasGithub: userHasGh,
    ghUser: userGhUser,
    ghRepo: userGhRepo,
    dest: 'gofile',
    isSharedGcTemp: false,
    folderId: '',
    folderName: 'Gofile (Guest)',
    driveFolderId: 'root',
    driveFolderName: 'My Drive',
    share: false
  };
}

async function getGcExpIndex(env) {
  const raw = await getStore(env).get('gc_exp_index');
  if (!raw) return [];
  try {
    return JSON.parse(raw) || [];
  } catch (_) {
    return [];
  }
}

async function saveGcExpIndex(ids, env) {
  await getStore(env).put('gc_exp_index', JSON.stringify(ids || []));
}

async function registerGcTempExpiry(record, env) {
  if (!record?.jobId || !Array.isArray(record.files) || !record.files.length) return;
  await getStore(env).put(`gc_exp:${record.jobId}`, JSON.stringify(record));
  const idx = await getGcExpIndex(env);
  if (!idx.includes(record.jobId)) {
    idx.push(record.jobId);
    await saveGcExpIndex(idx, env);
  }
}

function stripPermReqFromRows(rows, permFolderUrl = '') {
  if (!Array.isArray(rows) || !rows.length) return null;
  const cleaned = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const nextRow = row
      .filter(btn => !(btn?.callback_data && String(btn.callback_data).startsWith('perm_req:')))
      .map(btn => {
        if (permFolderUrl && btn?.url && /Open Folder/i.test(btn.text || '')) {
          return { ...btn, url: permFolderUrl };
        }
        return btn;
      });
    if (nextRow.length) cleaned.push(nextRow);
  }
  return { inline_keyboard: cleaned };
}

async function updateGcMirrorPermMessage(rec, statusNoticeHtml, env, opts = {}) {
  if (!rec?.chatId || !rec?.msgId) return;
  const oldNoticeBlock = `<blockquote>${GC_TEMP_NOTICE_HTML}</blockquote>`;
  const newNoticeBlock = `<blockquote>${statusNoticeHtml}</blockquote>`;
  let htmlText = rec.mirrorHtml ? String(rec.mirrorHtml) : '';
  if (htmlText) {
    if (opts.approved) {
      htmlText = htmlText.replace(/GC Shared \(5-Day Temp\)/g, `${escapeHtml(GC_PERM_FOLDER_NAME)} (Permanent)`);
    }
    if (htmlText.includes(oldNoticeBlock)) {
      htmlText = htmlText.replace(oldNoticeBlock, newNoticeBlock);
    } else if (/<blockquote>[\s\S]*Temporary Group Storage[\s\S]*<\/blockquote>/i.test(htmlText)) {
      htmlText = htmlText.replace(/<blockquote>[\s\S]*Temporary Group Storage[\s\S]*<\/blockquote>/i, newNoticeBlock);
    } else if (/<blockquote>⏳ <b>Permanent Storage Requested<\/b>[\s\S]*<\/blockquote>/i.test(htmlText)) {
      htmlText = htmlText.replace(/<blockquote>⏳ <b>Permanent Storage Requested<\/b>[\s\S]*<\/blockquote>/i, newNoticeBlock);
    } else {
      htmlText += `\n\n${newNoticeBlock}`;
    }
  } else {
    const fileLines = (rec.files || []).slice(0, 6).map(f =>
      `• <a href="${escapeHtml(f.link || 'https://drive.google.com')}">${escapeHtml(truncate(f.name || 'File', 48))}</a>  <code>${fmtBytes(f.size || 0)}</code>`
    ).join('\n');
    const folderLabel = opts.approved ? `${GC_PERM_FOLDER_NAME} (Permanent)` : 'GC Shared (5-Day Temp)';
    htmlText =
      `<blockquote><b>Transfer Complete</b></blockquote>\n\n` +
      `${fileLines || `<code>${escapeHtml(rec.jobId || 'File')}</code>`}\n\n` +
      `Folder  ·  ${escapeHtml(folderLabel)}\n\n` +
      `${newNoticeBlock}`;
  }

  const kb = stripPermReqFromRows(rec.mirrorKbRows, opts.permFolderUrl || '');
  await editMessage(rec.chatId, rec.msgId, htmlText, env, kb).catch(() => {});
}

async function deleteDriveItemPermanently(accessToken, fileId) {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` }
    }
  );
  return res.ok || res.status === 404 || res.status === 410;
}

async function moveDriveItemToFolder(accessToken, fileId, targetFolderId) {
  const metaRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,parents&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!metaRes.ok) return false;
  const meta = await metaRes.json();
  const prevParents = Array.isArray(meta.parents) ? meta.parents.join(',') : '';
  const params = new URLSearchParams({
    addParents: targetFolderId,
    supportsAllDrives: 'true',
    fields: 'id,parents'
  });
  if (prevParents) params.set('removeParents', prevParents);
  const patchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`,
    {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${accessToken}` }
    }
  );
  return patchRes.ok;
}

async function cleanupGithubWorkflowRuns(env) {
  if (!env.GITHUB_OWNER || !env.GITHUB_REPO || !env.GITHUB_PAT) return;
  const baseUrl = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/runs`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${env.GITHUB_PAT}`,
    'User-Agent': 'Telegram-GDrive-Worker'
  };
  try {
    // Keep total subrequests <= 46 per invocation (safe under Cloudflare Free tier 50 limit)
    const listRes = await fetch(`${baseUrl}?status=completed&per_page=45`, { headers });
    if (!listRes.ok) return;
    const data = await listRes.json();
    const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
    const targets = runs.filter(r => r && (r.status === 'completed' || r.conclusion === 'cancelled'));
    for (let i = 0; i < targets.length; i += 5) {
      const batch = targets.slice(i, i + 5);
      await Promise.allSettled(
        batch.map(r => fetch(`${baseUrl}/${r.id}`, { method: 'DELETE', headers }))
      );
    }
  } catch (err) {
    console.error('Workflow cleanup error:', err);
  }
}

async function runGcExpiryCleanup(env) {
  const idx = await getGcExpIndex(env);
  if (!idx.length) return;
  const now = Date.now();
  const kept = [];
  const tokenCache = {};

  for (const jobId of idx) {
    const raw = await getStore(env).get(`gc_exp:${jobId}`);
    if (!raw) continue;
    let rec;
    try {
      rec = JSON.parse(raw);
    } catch (_) {
      await getStore(env).delete(`gc_exp:${jobId}`);
      continue;
    }
    if (rec.permApproved) {
      await getStore(env).delete(`gc_exp:${jobId}`);
      continue;
    }
    if (!rec.expiresAt || now < rec.expiresAt) {
      kept.push(jobId);
      continue;
    }

    const credUid = String(rec.credUserId || getOwnerId(env));
    if (!tokenCache[credUid]) {
      tokenCache[credUid] = await getValidAccessToken(credUid, env);
    }
    const token = tokenCache[credUid];
    if (!token) {
      kept.push(jobId);
      continue;
    }

    let allCleaned = true;
    for (const f of rec.files || []) {
      if (f?.id) {
        const ok = await deleteDriveItemPermanently(token, f.id);
        if (!ok) allCleaned = false;
      }
    }

    if (allCleaned) {
      await getStore(env).delete(`gc_exp:${jobId}`);
    } else {
      kept.push(jobId);
    }
  }

  if (kept.length !== idx.length) {
    await saveGcExpIndex(kept, env);
  }
}

async function sendAdminRequestNotification(user, env) {
  const uid = String(user.id);
  const reqKey = `req:admin:${uid}`;
  const existing = await getStore(env).get(reqKey);
  if (existing) return { alreadyPending: true };

  const uname = user.username ? `@${user.username}` : 'No username';
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ') || 'User';
  const rec = {
    userId: uid,
    username: user.username || '',
    firstName: fullName,
    requestedAt: Date.now()
  };
  await getStore(env).put(reqKey, JSON.stringify(rec), { expirationTtl: 604800 });

  await sendMessage(
    getOwnerId(env),
    `<blockquote><b>Admin Access Request</b></blockquote>\n\n` +
      `Name  ·  ${escapeHtml(fullName)}\n` +
      `Username  ·  <code>${escapeHtml(uname)}</code>\n` +
      `User ID  ·  <code>${escapeHtml(uid)}</code>\n\n` +
      `<i>This user wants to use the bot in DMs.</i>`,
    env,
    {
      inline_keyboard: [[
        { text: '✅ Approve Admin', callback_data: `adm_req:approve:${uid}`, style: 'success' },
        { text: '❌ Deny', callback_data: `adm_req:deny:${uid}`, style: 'danger' }
      ]]
    }
  );
  return { alreadyPending: false };
}

async function requestChatApproval(chat, actor, env) {
  const cid = String(chat.id);
  const chats = await getChatsMap(env);
  if (chats[cid]) return { alreadyApproved: true };

  const reqKey = `req:chat:${cid}`;
  const existing = await getStore(env).get(reqKey);
  if (existing) return { alreadyPending: true };

  const title = chat.title || chat.username || cid;
  const chatType = chat.type || 'group';
  const uname = chat.username ? `@${chat.username}` : 'Private';
  const actorStr = actor
    ? `${escapeHtml([actor.first_name, actor.last_name].filter(Boolean).join(' ') || 'User')} (${actor.username ? '@' + escapeHtml(actor.username) + ' · ' : ''}<code>${actor.id}</code>)`
    : 'Unknown / Channel';

  const rec = {
    chatId: cid,
    title,
    type: chatType,
    username: chat.username || '',
    requestedByUserId: actor?.id ? String(actor.id) : '',
    requestedByName: actor?.username || actor?.first_name || 'User',
    requestedAt: Date.now()
  };
  await getStore(env).put(reqKey, JSON.stringify(rec), { expirationTtl: 604800 });

  await sendMessage(
    getOwnerId(env),
    `<blockquote><b>Group / Channel Approval Request</b></blockquote>\n\n` +
      `Title  ·  <b>${escapeHtml(title)}</b>\n` +
      `Type  ·  <code>${escapeHtml(chatType)}</code>    Handle  ·  <code>${escapeHtml(uname)}</code>\n` +
      `Chat ID  ·  <code>${escapeHtml(cid)}</code>\n` +
      `Requested By  ·  ${actorStr}\n\n` +
      `<i>Approve to allow members in this chat to use the bot?</i>`,
    env,
    {
      inline_keyboard: [[
        { text: '✅ Approve Chat', callback_data: `grp_req:approve:${cid}`, style: 'success' },
        { text: '❌ Deny & Leave', callback_data: `grp_req:deny:${cid}`, style: 'danger' }
      ]]
    }
  );
  return { alreadyPending: false };
}

async function handleMyChatMember(mcm, env) {
  if (!mcm || !mcm.chat || !mcm.new_chat_member) return;
  const chat = mcm.chat;
  const chatType = chat.type;
  if (chatType === 'private') return;

  const cid = String(chat.id);
  const newStatus = mcm.new_chat_member.status;
  const fromUser = mcm.from;

  if (newStatus === 'left' || newStatus === 'kicked') {
    const chats = await getChatsMap(env);
    if (chats[cid]) {
      delete chats[cid];
      await saveChatsMap(chats, env);
    }
    await getStore(env).delete(`req:chat:${cid}`);
    return;
  }

  if (newStatus === 'member' || newStatus === 'administrator') {
    const chats = await getChatsMap(env);
    if (chats[cid]) return;

    if (fromUser && isOwner(fromUser.id, env)) {
      chats[cid] = {
        chatId: cid,
        title: chat.title || cid,
        type: chatType,
        username: chat.username || '',
        approvedBy: getOwnerId(env),
        addedByUserId: String(fromUser.id),
        credOwnerId: getOwnerId(env),
        approvedAt: Date.now()
      };
      await saveChatsMap(chats, env);
      await getStore(env).delete(`req:chat:${cid}`);
      if (chatType !== 'channel') {
        await sendMessage(
          chat.id,
          `<blockquote><b>Bot Authorized</b></blockquote>\n\n` +
            `Approved by Owner. Members can now use <code>/m</code>, <code>/yt</code>, <code>/login</code>, and <code>/help</code>.`,
          env
        ).catch(() => {});
      }
      return;
    }

    await requestChatApproval(chat, fromUser, env);
  }
}

async function buildOwnerAdminPanel(tab = 'main', env) {
  const admins = await getAdminsMap(env);
  const pendingAdmins = await getPendingAdminsMap(env);
  const chats = await getChatsMap(env);
  const adminList = Object.values(admins);
  const pendingList = Object.values(pendingAdmins);
  const chatList = Object.values(chats);

  if (tab === 'admins') {
    let body = '';
    const rows = [[{ text: '➕ Add Admin (@username / ID)', callback_data: 'adm_add', style: 'primary' }]];
    if (!adminList.length && !pendingList.length) {
      body = '<i>No extra admins added yet.</i>';
    } else {
      for (const a of adminList) {
        const label = a.username ? `@${a.username}` : (a.firstName || a.userId);
        body += `• <b>${escapeHtml(label)}</b> — <code>${escapeHtml(a.userId)}</code>\n`;
        rows.push([{ text: `🗑 Remove ${truncate(label, 22)}`, callback_data: `adm_del:${a.userId}`, style: 'danger' }]);
      }
      for (const p of pendingList) {
        body += `• <b>@${escapeHtml(p.username)}</b> — <i>pending first DM</i>\n`;
        rows.push([{ text: `🗑 Remove @${truncate(p.username, 20)}`, callback_data: `adm_pdel:${p.username.toLowerCase()}`, style: 'danger' }]);
      }
    }
    rows.push([{ text: '↩ Back', callback_data: 'adm_panel:main', style: 'primary' }]);
    return {
      text: `<blockquote><b>Manage Admins (${adminList.length + pendingList.length})</b></blockquote>\n\n${body}\n\n<i>Tip: Quick commands </i><code>/auth @username</code><i>, </i><code>/auth &lt;id&gt;</code><i>, and </i><code>/unauth &lt;@user_or_id&gt;</code><i> also work.</i>`,
      kb: { inline_keyboard: rows }
    };
  }

  if (tab === 'chats') {
    let body = '';
    const rows = [];
    if (!chatList.length) {
      body = '<i>No groups or channels authorized yet.</i>';
    } else {
      for (const c of chatList) {
        const label = c.title || c.username || c.chatId;
        body += `• <b>${escapeHtml(label)}</b> (<code>${escapeHtml(c.type || 'group')}</code>) — <code>${escapeHtml(c.chatId)}</code>\n`;
        rows.push([
          { text: `🔌 Revoke ${truncate(label, 14)}`, callback_data: `grp_del:${c.chatId}`, style: 'primary' },
          { text: '🚪 Leave', callback_data: `grp_leave:${c.chatId}`, style: 'danger' }
        ]);
      }
    }
    rows.push([{ text: '↩ Back', callback_data: 'adm_panel:main', style: 'primary' }]);
    return {
      text: `<blockquote><b>Authorized Groups & Channels (${chatList.length})</b></blockquote>\n\n${body}`,
      kb: { inline_keyboard: rows }
    };
  }

  return {
    text:
      `<blockquote><b>Owner Control Panel</b></blockquote>\n\n` +
      `Owner ID  ·  <code>${escapeHtml(getOwnerId(env))}</code>\n` +
      `Admins  ·  <code>${adminList.length}${pendingList.length ? ` (+${pendingList.length} pending)` : ''}</code>\n` +
      `Authorized Chats  ·  <code>${chatList.length}</code>\n\n` +
      `Quick Commands:\n` +
      `<code>/auth @username</code> or <code>/auth &lt;id&gt;</code> — Authorize admin/group\n` +
      `<code>/unauth @username</code> or <code>/unauth &lt;id&gt;</code> — Revoke admin/group`,
    kb: {
      inline_keyboard: [
        [
          { text: `👥 Admins (${adminList.length + pendingList.length})`, callback_data: 'adm_panel:admins', style: 'primary' },
          { text: `💬 Chats (${chatList.length})`, callback_data: 'adm_panel:chats', style: 'primary' }
        ],
        [{ text: 'Close', callback_data: 'adm_close', style: 'danger' }]
      ]
    }
  };
}

// ============================================================================
// TELEGRAM UPDATE DISPATCHER
// ============================================================================

async function handleTelegramUpdate(update, env) {
  if (update.my_chat_member) {
    await handleMyChatMember(update.my_chat_member, env);
    return;
  }

  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query, env);
    return;
  }

  const isChannelPost = !!update.channel_post;
  const msg = update.message || update.channel_post;
  if (!msg) return;

  await trackChatMessages(msg.chat.id, [msg.message_id], env);

  const chatId = msg.chat.id;
  const chatType = msg.chat.type || (isChannelPost ? 'channel' : 'private');
  const isPrivate = chatType === 'private';
  const isGroup = chatType === 'group' || chatType === 'supergroup';
  const isChannel = chatType === 'channel' || isChannelPost;
  const threadId = msg.is_topic_message && msg.message_thread_id ? msg.message_thread_id : (msg.message_thread_id || null);

  const hasActor = !!(msg.from && !msg.from.is_bot);
  if (hasActor) {
    await indexTelegramUser(msg.from, env);
    await resolvePendingAdminOnSeen(msg.from, env);
    if (isPrivate) {
      const fullName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ');
      await bumpUserStats(msg.from.id, {}, { dmStarted: true, lastDmAt: Date.now(), username: msg.from.username || '', firstName: fullName }, env);
    }
  }
  const userId = hasActor ? msg.from.id : (isChannel ? getOwnerId(env) : (msg.from?.id || getOwnerId(env)));
  const username = hasActor
    ? (msg.from.username || msg.from.first_name || 'User')
    : (msg.author_signature || msg.sender_chat?.title || msg.chat.title || 'Channel');

  const rawText = msg.text || msg.caption || '';
  const text = rawText.trim();
  const parsedCmd = parseCommand(text);
  const cmd = parsedCmd ? parsedCmd.cmd : '';
  const cmdArgs = parsedCmd ? parsedCmd.args : '';
  const directMedia = extractTelegramMedia(msg);

  // 1) DM Access Control: Owner & Admins only
  if (isPrivate) {
    const allowedDm = await isAdmin(userId, env);
    if (!allowedDm) {
      if (cmd === '/request' || cmd === '/request_admin') {
        const res = await sendAdminRequestNotification(msg.from, env);
        await sendMessage(
          chatId,
          res.alreadyPending
            ? `<i>Your admin request is already pending Owner approval.</i>`
            : `<blockquote><b>Request Sent</b>\n\nYour request for Admin access has been sent to the Owner. You will be notified once reviewed.</blockquote>`,
          env
        );
        return;
      }
      const reqKb = {
        inline_keyboard: [[{ text: '📩 Request Admin Access', callback_data: 'req_admin', style: 'primary' }]]
      };
      await sendMessage(
        chatId,
        `<blockquote><b>Private Bot — Access Restricted</b></blockquote>\n\n` +
          `This bot is restricted to the <b>Owner</b> and approved <b>Admins</b> in DMs.\n\n` +
          `Tap the button below to request Admin access from the Owner:`,
        env,
        reqKb,
        msg.message_id
      );
      return;
    }
  }

  // 2) Group & Channel Access Control
  let chatRecord = null;
  if (isGroup || isChannel) {
    if ((cmd === '/authorize' || cmd === '/approve') && hasActor && isOwner(msg.from.id, env)) {
      const chats = await getChatsMap(env);
      const cid = String(chatId);
      chats[cid] = {
        chatId: cid,
        title: msg.chat.title || cid,
        type: chatType,
        username: msg.chat.username || '',
        approvedBy: getOwnerId(env),
        addedByUserId: String(msg.from.id),
        credOwnerId: getOwnerId(env),
        approvedAt: Date.now()
      };
      await saveChatsMap(chats, env);
      await getStore(env).delete(`req:chat:${cid}`);
      await sendMessage(
        chatId,
        `<blockquote><b>Chat Authorized</b></blockquote>\n\n` +
          `All members here can now use <code>/m</code>, <code>/yt</code>, <code>/login</code>, and <code>/help</code>.`,
        env,
        null,
        msg.message_id,
        threadId
      );
      return;
    }

    if ((cmd === '/leave' || cmd === '/leavegroup') && hasActor && (await isAdmin(userId, env))) {
      await handleLeaveGroupCommand(chatId, userId, cmdArgs, msg, { isPrivate: false, isGroup, isChannel, threadId }, env);
      return;
    }

    chatRecord = await getApprovedChat(chatId, env);
    if (!chatRecord) {
      const explicitTrigger = isChannel || ['/start', '/help', '/m', '/mirror', '/l', '/leech', '/yt', '/ytdl', '/login', '/ghlogin', '/request', '/reqgroup'].includes(cmd);
      if (explicitTrigger) {
        const res = await requestChatApproval(msg.chat, hasActor ? msg.from : null, env);
        if (isGroup) {
          await sendMessage(
            chatId,
            res.alreadyPending
              ? `<i>This group is awaiting Owner approval.</i>`
              : `<blockquote><b>Approval Requested</b>\n\nThis group is not authorized yet. An approval request has been sent to the Owner.</blockquote>`,
            env,
            null,
            msg.message_id,
            threadId
          );
        }
      }
      return;
    }
  }

  // 3) Active prompt input (Rename / Filter / Password / mkdir / Admin Add / GH PAT / Release Setup)
  const pKey = promptKey(chatId, userId);
  const promptRaw = await getStore(env).get(pKey);
  if (promptRaw && !directMedia && (text || msg.forward_from)) {
    if (cmd === '/cancel') {
      let pState = null;
      try { pState = JSON.parse(promptRaw); } catch (_) {}
      await getStore(env).delete(pKey);
      await deleteMessage(chatId, msg.message_id, env).catch(() => {});
      await restorePromptScreen(chatId, userId, pState, env, threadId);
      return;
    }
    if (cmd && ['/start', '/help', '/login', '/logout', '/ghlogin', '/ghlogout', '/settings', '/clear', '/setdldir', '/status', '/admin', '/admins', '/leave', '/leavegroup', '/tasks', '/history'].includes(cmd)) {
      await getStore(env).delete(pKey);
    } else {
      const promptState = JSON.parse(promptRaw);
      await getStore(env).delete(pKey);
      await handleUserPromptInput(chatId, userId, text, promptState, msg.message_id, env, threadId, msg);
      return;
    }
  }

  // 4) Direct media handling
  // In Groups: ignore plain chat media unless captioned with /m, /mirror, /l, or /leech (or ask if caption has URLs)
  if (directMedia) {
    const hasMirrorCmdCaption = cmd === '/m' || cmd === '/mirror';
    const hasLeechCmdCaption = cmd === '/l' || cmd === '/leech';
    if (isGroup && !hasMirrorCmdCaption && !hasLeechCmdCaption) {
      const captionUrls = hasActor && text ? extractUrls(text, msg.caption_entities) : [];
      if (captionUrls.length) {
        await sendGcLinkPrompt(chatId, userId, msg, captionUrls, env, threadId, chatType);
      }
      return;
    }
    const isSmallTxt =
      msg.document &&
      ((msg.document.file_name || '').toLowerCase().endsWith('.txt') ||
        (msg.document.mime_type || '').toLowerCase() === 'text/plain') &&
      (!msg.document.file_size || msg.document.file_size <= 512 * 1024) &&
      !hasMirrorCmdCaption && !hasLeechCmdCaption;
    if (isSmallTxt) {
      const handledTxt = await handleDocumentMessage(msg, env, { chatType, chatRecord, threadId, actorUserId: userId, displayUser: username });
      if (handledTxt) return;
    }
    await startTaskFromTelegramMedia(msg, directMedia, env, {
      chatType,
      chatRecord,
      threadId,
      actorUserId: userId,
      displayUser: username,
      forceLeech: hasLeechCmdCaption
    });
    return;
  }

  if (!text) return;

  // 5) Commands
  if (cmd === '/start') {
    await sendStartScreen(chatId, userId, username, env, { isGroup, isChannel, threadId, replyToMsgId: msg.message_id });
    return;
  }

  if (cmd === '/help') {
    await sendHelpScreen(chatId, userId, env, { isGroup, isChannel, threadId, replyToMsgId: msg.message_id });
    return;
  }

  if (cmd === '/admin' || cmd === '/admins') {
    if (!isOwner(userId, env)) {
      await sendMessage(chatId, `<i>Owner-only command.</i>`, env, null, msg.message_id, threadId);
      return;
    }
    const panel = await buildOwnerAdminPanel('main', env);
    await sendMessage(chatId, panel.text, env, panel.kb, msg.message_id, threadId);
    return;
  }

  if (cmd === '/leave' || cmd === '/leavegroup') {
    if (!hasActor || !(await isAdmin(userId, env))) {
      await sendMessage(chatId, `<i>Admin-only command.</i>`, env, null, msg.message_id, threadId);
      return;
    }
    await handleLeaveGroupCommand(chatId, userId, cmdArgs, msg, { isPrivate, isGroup, isChannel, threadId }, env);
    return;
  }

  if (cmd === '/auth' || cmd === '/unauth') {
    if (!isOwner(userId, env)) {
      await sendMessage(chatId, `<i>Owner-only command.</i>`, env, null, msg.message_id, threadId);
      return;
    }
    const targetId = cmdArgs.split(/\s+/)[0];
    if (!targetId) {
      await sendMessage(chatId, `Usage  ·  <code>${cmd} @username</code> or <code>${cmd} &lt;user_or_chat_id&gt;</code>`, env, null, msg.message_id, threadId);
      return;
    }
    if (/^-\d+$/.test(targetId)) {
      const chats = await getChatsMap(env);
      if (cmd === '/auth') {
        chats[targetId] = chats[targetId] || {
          chatId: targetId,
          title: `Chat ${targetId}`,
          type: targetId.startsWith('-100') ? 'supergroup' : 'group',
          username: '',
          approvedBy: getOwnerId(env),
          credOwnerId: getOwnerId(env),
          approvedAt: Date.now()
        };
        await saveChatsMap(chats, env);
        await getStore(env).delete(`req:chat:${targetId}`);
        await sendMessage(chatId, `✓ Chat <code>${escapeHtml(targetId)}</code> authorized.`, env, null, msg.message_id, threadId);
      } else {
        delete chats[targetId];
        await saveChatsMap(chats, env);
        await sendMessage(chatId, `✓ Chat <code>${escapeHtml(targetId)}</code> revoked.`, env, null, msg.message_id, threadId);
      }
    } else if (cmd === '/auth') {
      const res = await addAdminByInput(targetId, msg.reply_to_message?.from || null, env);
      if (!res.ok) {
        await sendMessage(chatId, res.error, env, null, msg.message_id, threadId);
        return;
      }
      if (res.mode === 'id') {
        await sendMessage(chatId, `✓ Admin <b>${escapeHtml(res.label)}</b> (<code>${escapeHtml(res.userId)}</code>) added.`, env, null, msg.message_id, threadId);
        await sendMessage(res.userId, `<blockquote><b>Admin Access Granted</b>\n\nYou are now an Admin. Send /start to use the bot.</blockquote>`, env).catch(() => {});
      } else {
        await sendMessage(
          chatId,
          `✓ Pre-approved Admin <b>${escapeHtml(res.label)}</b>.\n\n<i>They will automatically get Admin access as soon as they message the bot.</i>`,
          env,
          null,
          msg.message_id,
          threadId
        );
      }
    } else {
      const removed = await removeAdminByInput(targetId, env);
      await sendMessage(
        chatId,
        removed ? `✓ Admin <code>${escapeHtml(targetId)}</code> removed.` : `<i>No matching admin found for <code>${escapeHtml(targetId)}</code>.</i>`,
        env,
        null,
        msg.message_id,
        threadId
      );
    }
    return;
  }

  if (cmd === '/reqgroup') {
    if (!isPrivate) {
      if (isGroup && !chatRecord) {
        await requestChatApproval(msg.chat, hasActor ? msg.from : null, env);
        await sendMessage(chatId, `<i>Approval request sent to the Owner.</i>`, env, null, msg.message_id, threadId);
      }
      return;
    }
    if (!cmdArgs) {
      await getStore(env).put(pKey, JSON.stringify({ type: 'req_group' }), { expirationTtl: 600 });
      await sendMessage(
        chatId,
        `<blockquote><b>Request Group / Channel Access</b></blockquote>\n\n` +
          `Send the group/channel link (<code>https://t.me/...</code>), <code>@username</code>, or numeric chat ID (<code>-100...</code>), or /cancel:`,
        env,
        null,
        msg.message_id
      );
      return;
    }
    await handleGroupLinkRequest(chatId, userId, username, cmdArgs, env);
    return;
  }

  if (cmd === '/login') {
    if (isChannel) return;
    const authUrl = await createOAuthUrl(chatId, userId, username, env);
    const gcNote = isGroup ? `\n\n<i>Account linked for ${hasActor && msg.from.username ? '@' + escapeHtml(msg.from.username) : escapeHtml(username)}. Your files will upload to your own Drive instead of shared GC storage.</i>` : '';
    await sendMessage(
      chatId,
      `<blockquote><b>Google Drive Authentication</b></blockquote>\n\n` +
        `Authorize your Google Drive account so transfers upload directly to your storage.\n\n` +
        `<i>If Google displays an unverified app prompt, select Advanced → Proceed.</i>${gcNote}`,
      env,
      { inline_keyboard: [[{ text: '▸  Connect Google Drive', url: authUrl, style: 'primary' }]] },
      msg.message_id,
      threadId
    );
    return;
  }

  if (cmd === '/logout') {
    if (isChannel) return;
    const stored = await getUserProfile(userId, env);
    if (hasGithubAuth(stored)) {
      stored.refreshToken = '';
      stored.accessToken = '';
      stored.tokenExpiry = 0;
      stored.email = '';
      stored.folderId = 'root';
      stored.folderName = 'My Drive';
      if (stored.defaultDest === 'gdrive') stored.defaultDest = 'gofile';
      await saveUserProfile(userId, stored, env);
    } else {
      await getStore(env).delete(`user:${userId}`);
    }
    await sendMessage(
      chatId,
      `<blockquote><b>Disconnected</b>\n\nYour Google Drive credentials have been removed.${isGroup ? ' Group mirrors will now use the shared 5-day storage unless you /login again.' : ' You can still mirror to Gofile or GitHub Release anytime.'}</blockquote>`,
      env,
      null,
      msg.message_id,
      threadId
    );
    return;
  }

  if (cmd === '/ghlogin') {
    if (isChannel) return;
    await sendGhLoginScreen(chatId, userId, env, { replyToMsgId: msg.message_id, threadId, isGroup });
    return;
  }

  if (cmd === '/ghlogout') {
    if (isChannel) return;
    const stored = await getUserProfile(userId, env);
    if (stored) {
      if (hasDriveAuth(stored)) {
        stored.ghPat = '';
        stored.ghUser = '';
        stored.ghScopes = '';
        stored.ghRepo = '';
        if (stored.defaultDest === 'ghrelease') stored.defaultDest = 'gdrive';
        await saveUserProfile(userId, stored, env);
      } else {
        await getStore(env).delete(`user:${userId}`);
      }
    }
    await sendMessage(
      chatId,
      `<blockquote><b>GitHub Disconnected</b>\n\nYour GitHub Personal Access Token has been removed. Use /ghlogin anytime to reconnect.</blockquote>`,
      env,
      null,
      msg.message_id,
      threadId
    );
    return;
  }

  if (cmd === '/setdldir' || cmd === '/setfolder') {
    if (isChannel) return;
    const profile = await getUserProfile(userId, env);
    if (!profile || !profile.refreshToken) {
      const authUrl = await createOAuthUrl(chatId, userId, username, env);
      await sendMessage(
        chatId,
        `Connect your Google Drive first before choosing a destination folder.`,
        env,
        { inline_keyboard: [[{ text: '▸  Connect Google Drive', url: authUrl, style: 'primary' }]] },
        msg.message_id,
        threadId
      );
      return;
    }
    await openFolderBrowser(chatId, userId, profile.folderId || 'root', null, null, env, 0, threadId);
    return;
  }

  if (cmd === '/settings') {
    if (isChannel) return;
    const stored = await getUserProfile(userId, env);
    const profile = getEffectiveProfile(userId, stored);
    if (!stored) {
      await saveUserProfile(userId, profile, env);
    }
    await sendSettingsMenu(chatId, userId, profile, null, env, threadId);
    return;
  }

  if (cmd === '/tasks' || cmd === '/status') {
    if (cmd === '/status' && isPrivate && isOwner(userId, env)) {
      const targetArg = cmdArgs.trim().split(/\s+/)[0] || '';
      const replyActor = msg.reply_to_message?.forward_from || msg.reply_to_message?.from || null;
      if (targetArg || (replyActor && !replyActor.is_bot)) {
        const rep = await buildUserStatusReport(targetArg, targetArg ? null : replyActor, env);
        await sendMessage(chatId, rep.ok ? rep.text : rep.error, env, null, msg.message_id, threadId);
      } else {
        await sendOwnerStatusOverview(chatId, env, msg.message_id, threadId);
      }
      return;
    }
    await sendActiveTasks(chatId, userId, env, isGroup || isChannel ? chatId : null, threadId);
    return;
  }

  if (cmd === '/history') {
    await sendHistory(chatId, userId, null, env, threadId);
    return;
  }

  if (cmd === '/clear') {
    if (isChannel) return;
    if (isGroup) {
      const allowedClear = (await isAdmin(userId, env)) || (await isTelegramGroupAdmin(chatId, userId, env));
      if (!allowedClear) {
        await sendMessage(chatId, `<i>Only group or bot admins can clear chat messages.</i>`, env, null, msg.message_id, threadId);
        return;
      }
    }
    const trackedIds = await getTrackedChatMessages(chatId, env);
    const lastClearRaw = await getStore(env).get(`last_clear_msg_id:${chatId}`);
    const lastClearId = Number(lastClearRaw || 0);
    const floorId = Math.max(1, lastClearId > 0 ? lastClearId + 1 : 1, msg.message_id - 249);
    await deleteChatMessagesBulk(chatId, trackedIds, msg.message_id, floorId, env);
    await clearTrackedChatMessages(chatId, msg.message_id, env);
    await getStore(env).put(`last_clear_msg_id:${chatId}`, String(msg.message_id));
    const ts = formatIstTimestamp(Date.now());
    await sendMessage(
      chatId,
      `<blockquote>🧹 <b>Chat history cleared at</b> <code>${escapeHtml(ts)}</code></blockquote>`,
      env,
      null,
      null,
      threadId
    );
    return;
  }

  if (cmd && cmd.startsWith('/cancel_')) {
    const jobId = cmd.replace('/cancel_', '').trim();
    await cancelActiveJob(chatId, userId, jobId, env, threadId);
    return;
  }

  const isYtCmd = cmd === '/yt' || cmd === '/ytdl';
  const isMCmd = cmd === '/m' || cmd === '/mirror';
  const isLCmd = cmd === '/l' || cmd === '/leech';

  let urls = extractUrls(text, msg.entities || msg.caption_entities);

  // In approved Groups: detect bare links (without a leading slash command) and prompt Download or Ignore
  if (isGroup && !isYtCmd && !isMCmd && !isLCmd) {
    if (hasActor && !cmd && urls.length) {
      await sendGcLinkPrompt(chatId, userId, msg, urls, env, threadId, chatType);
    }
    return;
  }

  if (!urls.length && (isMCmd || isYtCmd || isLCmd) && msg.reply_to_message) {
    const repliedMedia = extractTelegramMedia(msg.reply_to_message);
    if (repliedMedia && (isMCmd || isLCmd)) {
      await startTaskFromTelegramMedia(msg, repliedMedia, env, {
        chatType,
        chatRecord,
        threadId,
        actorUserId: userId,
        displayUser: username,
        forceLeech: isLCmd
      });
      return;
    }
    const repliedText = msg.reply_to_message.text || msg.reply_to_message.caption || '';
    urls = extractUrls(repliedText, msg.reply_to_message.entities || msg.reply_to_message.caption_entities);
  }

  if (!urls.length) {
    if (isYtCmd) {
      await sendMessage(chatId, `Usage  ·  <code>/yt https://youtube.com/watch?v=...</code>\n\n<i>Works with YouTube, Instagram, TikTok, X, Twitch, Vimeo, SoundCloud, and 1000+ media sites.</i>`, env, null, msg.message_id, threadId);
    } else if (isLCmd) {
      await sendMessage(chatId, `Usage  ·  <code>/leech https://example.com/file.mkv</code>  or  <code>/l https://example.com/file.mkv</code>\n\n<i>Leeches direct URLs, Drive links, Gofile, SourceForge, media sites, or reply </i><code>/leech</code><i> / </i><code>/l</code><i> to any message/file directly into Telegram (auto-splits files &gt; 2 GB).</i>`, env, null, msg.message_id, threadId);
    } else if (isMCmd) {
      await sendMessage(chatId, `Usage  ·  <code>/m https://example.com/file.mkv</code>\n\n<i>You can also forward/send any Telegram file (up to 4 GB), send a </i><code>https://t.me/...</code><i> post link, a </i><code>.txt</code><i> file of URLs, or </i><code>/yt &lt;url&gt;</code><i> / </i><code>/leech &lt;url&gt;</code><i>.</i>`, env, null, msg.message_id, threadId);
    }
    return;
  }

  await startTaskFromUrls(chatId, userId, username, msg.message_id, urls, env, {
    forceYtdl: isYtCmd,
    forceLeech: isLCmd,
    chatType,
    chatRecord,
    threadId
  });
}

function resolveChatTargetKey(rawInput) {
  const input = String(rawInput || '').trim();
  let lookupKey = '';
  let isInviteLink = false;

  if (/^-?\d{5,}$/.test(input)) {
    lookupKey = input;
  } else if (/^@[a-zA-Z0-9_]{4,}$/.test(input)) {
    lookupKey = input;
  } else {
    const mPub = input.match(/t\.me\/([a-zA-Z0-9_]{4,})(?:\/\d+)?\/?$/i);
    if (mPub && !['joinchat', 'c', 's'].includes(mPub[1].toLowerCase())) {
      lookupKey = `@${mPub[1]}`;
    } else if (/t\.me\/(?:\+|joinchat\/)/i.test(input)) {
      isInviteLink = true;
    } else {
      const mPrivC = input.match(/t\.me\/c\/(\d+)/i);
      if (mPrivC) {
        lookupKey = `-100${mPrivC[1]}`;
      }
    }
  }
  return { input, lookupKey, isInviteLink };
}

async function performLeaveTelegramChat(targetRef, fallbackLabel, env, callerChatId = null) {
  const chats = await getChatsMap(env);
  let resolvedCid = String(targetRef || '').trim();
  let label = fallbackLabel || resolvedCid;

  if (resolvedCid.startsWith('@')) {
    const unameClean = resolvedCid.slice(1).toLowerCase();
    const cached = Object.values(chats).find(c => (c.username || '').toLowerCase() === unameClean);
    if (cached) {
      resolvedCid = String(cached.chatId);
      label = cached.title || label;
    }
    try {
      const chatRes = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChat?chat_id=${encodeURIComponent(targetRef)}`
      );
      const chatData = await chatRes.json();
      if (chatData?.ok && chatData.result) {
        if (chatData.result.type === 'private') {
          return { ok: false, chatId: String(chatData.result.id), label, error: 'Target is a private user chat, not a group or channel.' };
        }
        resolvedCid = String(chatData.result.id);
        label = chatData.result.title || label;
      }
    } catch (_) {}
  } else if (/^-?\d+$/.test(resolvedCid)) {
    const saved = chats[resolvedCid];
    if (saved) {
      label = saved.title || saved.username || label;
    } else if (Number(resolvedCid) > 0) {
      return { ok: false, chatId: resolvedCid, label, error: 'Cannot leave a private user DM. Specify a group or channel ID (e.g. -100...).' };
    } else {
      try {
        const chatRes = await fetch(
          `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChat?chat_id=${encodeURIComponent(resolvedCid)}`
        );
        const chatData = await chatRes.json();
        if (chatData?.ok && chatData.result?.title) {
          label = chatData.result.title;
        }
      } catch (_) {}
    }
  }

  const savedRec = chats[resolvedCid] || null;
  if (savedRec) label = savedRec.title || label;

  if (callerChatId != null && String(resolvedCid) === String(callerChatId)) {
    await sendMessage(
      callerChatId,
      `<blockquote><b>Leaving Chat</b>\n\nLeaving <b>${escapeHtml(label)}</b> (<code>${escapeHtml(resolvedCid)}</code>)...</blockquote>`,
      env
    ).catch(() => {});
  }

  let tgOk = false;
  let tgDesc = '';
  try {
    const leaveRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/leaveChat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: resolvedCid })
    });
    const leaveData = await leaveRes.json().catch(() => null);
    tgOk = !!leaveData?.ok;
    tgDesc = String(leaveData?.description || '');
  } catch (e) {
    tgDesc = String(e?.message || e || 'Network error calling leaveChat');
  }

  const low = tgDesc.toLowerCase();
  const alreadyOut =
    !tgOk &&
    (low.includes('kicked') ||
      low.includes('not a member') ||
      low.includes('chat not found') ||
      low.includes('deactivated') ||
      low.includes('user is not in'));

  if (tgOk || (alreadyOut && savedRec)) {
    let removedAuth = false;
    if (chats[resolvedCid]) {
      delete chats[resolvedCid];
      await saveChatsMap(chats, env);
      removedAuth = true;
    }
    await getStore(env).delete(`req:chat:${resolvedCid}`).catch(() => {});
    return { ok: true, chatId: resolvedCid, label, alreadyOut, removedAuth, note: tgDesc };
  }

  return { ok: false, chatId: resolvedCid, label, error: tgDesc || 'Telegram leaveChat failed.' };
}

async function buildLeaveGroupPanel(env, noticeHtml = '') {
  const chats = await getChatsMap(env);
  const chatList = Object.values(chats);
  const rows = [];
  let listHtml = '';

  if (!chatList.length) {
    listHtml = '<i>No authorized groups or channels tracked.</i>\n\n';
  } else {
    for (const c of chatList) {
      const label = c.title || (c.username ? `@${c.username}` : c.chatId);
      listHtml += `• <b>${escapeHtml(label)}</b> (<code>${escapeHtml(c.type || 'group')}</code>) — <code>${escapeHtml(c.chatId)}</code>\n`;
      rows.push([{ text: `🚪 Leave ${truncate(label, 24)}`, callback_data: `grp_leave_dm:${c.chatId}`, style: 'danger' }]);
    }
    listHtml += '\n';
  }
  rows.push([{ text: 'Close', callback_data: 'grp_leave_close', style: 'primary' }]);

  const banner = noticeHtml ? `${noticeHtml}\n\n` : '';
  return {
    text:
      `<blockquote><b>Leave Group / Channel</b></blockquote>\n\n` +
      banner +
      listHtml +
      `<i>Tip: You can also run </i><code>/leave &lt;chat_id | @username | t.me link | group name&gt;</code><i> for any group (including unapproved ones), or run </i><code>/leave</code><i> inside the group itself.</i>`,
    kb: { inline_keyboard: rows }
  };
}

async function handleLeaveGroupCommand(chatId, userId, rawArgs, msg, opts, env) {
  const { isPrivate, threadId } = opts;
  const arg = String(rawArgs || '').trim();
  const fwdChat = msg?.reply_to_message?.forward_from_chat;

  if (!arg) {
    if (!isPrivate) {
      const res = await performLeaveTelegramChat(String(chatId), msg?.chat?.title || String(chatId), env, chatId);
      if (res.ok) {
        await sendMessage(
          userId,
          `<blockquote><b>Left Chat ✓</b>\n\n<b>${escapeHtml(res.label)}</b> (<code>${escapeHtml(res.chatId)}</code>)${res.removedAuth ? '\n<i>Removed from authorized chats.</i>' : ''}</blockquote>`,
          env
        ).catch(() => {});
      } else {
        await sendMessage(
          chatId,
          `<blockquote><b>Failed to Leave Chat</b>\n\n${escapeHtml(res.error)}</blockquote>`,
          env,
          null,
          msg?.message_id,
          threadId
        ).catch(() => {});
      }
      return;
    }

    if (fwdChat && fwdChat.type !== 'private') {
      const res = await performLeaveTelegramChat(String(fwdChat.id), fwdChat.title || fwdChat.username || String(fwdChat.id), env, chatId);
      await sendMessage(
        chatId,
        res.ok
          ? `<blockquote><b>${res.alreadyOut ? 'Cleaned Up Chat' : 'Left Chat ✓'}</b>\n\n<b>${escapeHtml(res.label)}</b> (<code>${escapeHtml(res.chatId)}</code>)${res.removedAuth ? '\n<i>Removed from authorized chats.</i>' : ''}</blockquote>`
          : `<blockquote><b>Failed to Leave Chat</b>\n\n${escapeHtml(res.error)}</blockquote>`,
        env,
        null,
        msg?.message_id,
        threadId
      );
      return;
    }

    const panel = await buildLeaveGroupPanel(env);
    await sendMessage(chatId, panel.text, env, panel.kb, msg?.message_id, threadId);
    return;
  }

  const { lookupKey } = resolveChatTargetKey(arg);
  if (lookupKey) {
    const res = await performLeaveTelegramChat(lookupKey, '', env, chatId);
    if (res.ok && String(res.chatId) === String(chatId)) {
      await sendMessage(
        userId,
        `<blockquote><b>Left Chat ✓</b>\n\n<b>${escapeHtml(res.label)}</b> (<code>${escapeHtml(res.chatId)}</code>)</blockquote>`,
        env
      ).catch(() => {});
      return;
    }
    await sendMessage(
      chatId,
      res.ok
        ? `<blockquote><b>${res.alreadyOut ? 'Cleaned Up Chat' : 'Left Chat ✓'}</b>\n\n<b>${escapeHtml(res.label)}</b> (<code>${escapeHtml(res.chatId)}</code>)${res.removedAuth ? '\n<i>Removed from authorized chats.</i>' : ''}</blockquote>`
        : `<blockquote><b>Failed to Leave Chat</b>\n\n${escapeHtml(res.error)}</blockquote>`,
      env,
      null,
      msg?.message_id,
      threadId
    );
    return;
  }

  // Name/title lookup across saved groups & channels
  const chats = await getChatsMap(env);
  const queryLow = arg.toLowerCase().replace(/^@/, '');
  const list = Object.values(chats);
  const exact = list.filter(c => (c.title || '').toLowerCase() === queryLow || (c.username || '').toLowerCase() === queryLow);
  const matches = exact.length
    ? exact
    : list.filter(c => (c.title || '').toLowerCase().includes(queryLow) || (c.username || '').toLowerCase().includes(queryLow));

  if (!matches.length) {
    await sendMessage(
      chatId,
      `<i>No authorized group found matching </i><code>${escapeHtml(arg)}</code><i>.\n\nPass its numeric ID (e.g. </i><code>/leave -1001234567890</code><i>), </i><code>@username</code><i>, or </i><code>t.me/c/...</code><i> link.</i>`,
      env,
      null,
      msg?.message_id,
      threadId
    );
    return;
  }

  if (matches.length === 1) {
    const target = matches[0];
    const res = await performLeaveTelegramChat(target.chatId, target.title || '', env, chatId);
    if (res.ok && String(res.chatId) === String(chatId)) {
      await sendMessage(
        userId,
        `<blockquote><b>Left Chat ✓</b>\n\n<b>${escapeHtml(res.label)}</b> (<code>${escapeHtml(res.chatId)}</code>)</blockquote>`,
        env
      ).catch(() => {});
      return;
    }
    await sendMessage(
      chatId,
      res.ok
        ? `<blockquote><b>${res.alreadyOut ? 'Cleaned Up Chat' : 'Left Chat ✓'}</b>\n\n<b>${escapeHtml(res.label)}</b> (<code>${escapeHtml(res.chatId)}</code>)${res.removedAuth ? '\n<i>Removed from authorized chats.</i>' : ''}</blockquote>`
        : `<blockquote><b>Failed to Leave Chat</b>\n\n${escapeHtml(res.error)}</blockquote>`,
      env,
      null,
      msg?.message_id,
      threadId
    );
    return;
  }

  const pickRows = matches.slice(0, 8).map(c => [
    { text: `🚪 Leave ${truncate(c.title || c.chatId, 24)}`, callback_data: `grp_leave_dm:${c.chatId}`, style: 'danger' }
  ]);
  pickRows.push([{ text: 'Close', callback_data: 'grp_leave_close', style: 'primary' }]);
  await sendMessage(
    chatId,
    `<blockquote><b>Multiple Groups Match "<code>${escapeHtml(arg)}</code>"</b></blockquote>\n\nSelect the group to leave:`,
    env,
    { inline_keyboard: pickRows },
    msg?.message_id,
    threadId
  );
}

async function handleGroupLinkRequest(dmChatId, userId, username, rawInput, env) {
  const { input, lookupKey, isInviteLink } = resolveChatTargetKey(rawInput);

  if (lookupKey) {
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChat?chat_id=${encodeURIComponent(lookupKey)}`
      );
      const data = await res.json();
      if (data?.ok && data.result && data.result.type !== 'private') {
        const resReq = await requestChatApproval(data.result, { id: userId, username, first_name: username }, env);
        if (resReq.alreadyApproved) {
          await sendMessage(dmChatId, `<i>That group/channel is already authorized!</i>`, env);
        } else if (resReq.alreadyPending) {
          await sendMessage(dmChatId, `<i>An approval request for that group/channel is already pending.</i>`, env);
        } else {
          await sendMessage(
            dmChatId,
            `<blockquote><b>Group Request Sent</b>\n\nSent approval request for <b>${escapeHtml(data.result.title || lookupKey)}</b> to the Owner.</blockquote>`,
            env
          );
        }
        return;
      }
    } catch (_) {}
  }

  // Fallback for private invite links or chats the bot hasn't joined yet
  const reqId = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  await getStore(env).put(
    `req:link:${reqId}`,
    JSON.stringify({ input, userId: String(userId), username, createdAt: Date.now() }),
    { expirationTtl: 604800 }
  );
  await sendMessage(
    getOwnerId(env),
    `<blockquote><b>Group / Channel Link Request</b></blockquote>\n\n` +
      `Requested By  ·  ${escapeHtml(username)} (<code>${escapeHtml(String(userId))}</code>)\n` +
      `Link / ID  ·  <code>${escapeHtml(input)}</code>\n\n` +
      (isInviteLink
        ? `<i>Note: Telegram bots cannot join invite links on their own. Add the bot to the group/channel (auto-approves if you add it), or approve if it's a chat ID.</i>`
        : `<i>The bot could not resolve this chat yet (it may need to be added to the group first).</i>`),
    env,
    /^-?\d{5,}$/.test(lookupKey)
      ? {
          inline_keyboard: [[
            { text: '✅ Pre-Approve ID', callback_data: `grp_req:preapprove:${lookupKey}`, style: 'success' },
            { text: '❌ Dismiss', callback_data: `grp_req:dismiss:${reqId}`, style: 'danger' }
          ]]
        }
      : {
          inline_keyboard: [[{ text: '❌ Dismiss', callback_data: `grp_req:dismiss:${reqId}`, style: 'danger' }]]
        }
  );
  await sendMessage(
    dmChatId,
    `<blockquote><b>Request Forwarded to Owner</b></blockquote>\n\n` +
      `Link  ·  <code>${escapeHtml(input)}</code>\n\n` +
      `<i>If this is a private group, make sure the bot is added to the group as well so the Owner can approve it.</i>`,
    env
  );
}

function extractTelegramMedia(msg) {
  if (!msg) return null;
  const media =
    msg.document ||
    msg.video ||
    msg.audio ||
    msg.animation ||
    msg.voice ||
    msg.video_note ||
    null;
  if (!media || !media.file_id) return null;

  let kind = 'document';
  let defaultExt = '.bin';
  if (msg.video) {
    kind = 'video';
    defaultExt = '.mp4';
  } else if (msg.audio) {
    kind = 'audio';
    defaultExt = '.mp3';
  } else if (msg.animation) {
    kind = 'animation';
    defaultExt = '.mp4';
  } else if (msg.voice) {
    kind = 'voice';
    defaultExt = '.ogg';
  } else if (msg.video_note) {
    kind = 'video_note';
    defaultExt = '.mp4';
  }

  const mime =
    media.mime_type ||
    (kind === 'video' || kind === 'animation' || kind === 'video_note'
      ? 'video/mp4'
      : kind === 'audio'
        ? 'audio/mpeg'
        : kind === 'voice'
          ? 'audio/ogg'
          : 'application/octet-stream');

  if (defaultExt === '.bin' && mime) {
    const lowMime = mime.toLowerCase();
    if (lowMime.includes('mp4')) defaultExt = '.mp4';
    else if (lowMime.includes('matroska') || lowMime.includes('mkv')) defaultExt = '.mkv';
    else if (lowMime.includes('webm')) defaultExt = '.webm';
    else if (lowMime.includes('zip')) defaultExt = '.zip';
    else if (lowMime.includes('rar')) defaultExt = '.rar';
    else if (lowMime.includes('7z')) defaultExt = '.7z';
    else if (lowMime.includes('pdf')) defaultExt = '.pdf';
    else if (lowMime.includes('mpeg') || lowMime.includes('mp3')) defaultExt = '.mp3';
  }

  let fileName = media.file_name || '';
  if (!fileName && msg.audio && msg.audio.title) {
    const perf = msg.audio.performer ? `${msg.audio.performer} - ` : '';
    fileName = `${perf}${msg.audio.title}${defaultExt}`;
  }
  if (!fileName) {
    fileName = `telegram_${kind}_${msg.message_id || Date.now()}${defaultExt}`;
  }
  fileName = fileName.replace(/[/\\?%*:|"<>]/g, '_').trim();

  return {
    type: 'tg_media',
    chatId: msg.chat.id,
    messageId: msg.message_id,
    fileId: media.file_id,
    name: fileName,
    size: media.file_size || 0,
    mimeType: mime,
    mediaKind: kind
  };
}

async function startTaskFromTelegramMedia(msg, tgMedia, env, ctx = {}) {
  const chatId = msg.chat.id;
  const chatType = ctx.chatType || msg.chat.type || 'private';
  const isChannel = chatType === 'channel';
  const threadId = ctx.threadId || msg.message_thread_id || null;
  const userId = ctx.actorUserId || msg.from?.id || getOwnerId(env);
  const username = ctx.displayUser || msg.from?.username || msg.from?.first_name || msg.author_signature || msg.chat?.title || 'User';
  const replyToMsgId = msg.message_id;

  const forceLeech = !!ctx.forceLeech;
  const mCtx = await resolveMirrorContext(chatType, chatId, isChannel ? null : userId, ctx.chatRecord, env);
  const profile = mCtx.profile;
  const defaultDest = forceLeech ? 'telegram' : mCtx.dest;
  const isSharedGcTemp = defaultDest === 'telegram' ? false : mCtx.isSharedGcTemp;
  if (!isChannel) {
    await bumpUserStats(userId, { tried: 1 }, { username }, env);
  }

  let duplicateExists = false;
  try {
    if (defaultDest === 'gdrive' && (mCtx.hasDrive || isSharedGcTemp) && tgMedia.name) {
      const accessToken = await getValidAccessToken(mCtx.credUserId, env);
      if (accessToken) {
        const existing = await findDriveExisting(accessToken, mCtx.folderId || 'root', tgMedia.name);
        duplicateExists = existing.length > 0;
      }
    }
  } catch (_) {}

  const userRole = await getUserRoleTag(userId, isChannel, env);
  const taskId = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const task = {
    taskId,
    userId: String(userId),
    userRole,
    credUserId: mCtx.credUserId,
    username,
    chatId,
    chatType,
    isChannel,
    isSharedGcTemp,
    threadId,
    replyToMsgId,
    menuMsgId: null,
    fileUrl: `tg://${tgMedia.chatId}/${tgMedia.messageId}`,
    items: [tgMedia],
    batch: false,
    isDrive: false,
    isFolder: false,
    isYtdl: false,
    isTgMedia: true,
    resolvedVia: 'Telegram MTProto (Kurigram)',
    detectedName: tgMedia.name,
    customName: '',
    fileSize: tgMedia.size || 0,
    contentType: tgMedia.mimeType || 'application/octet-stream',
    acceptRanges: true,
    dest: defaultDest,
    leechAsDoc: !!profile.leechAsDoc,
    hasDrive: mCtx.hasDrive,
    hasGithub: !!mCtx.hasGithub,
    ghUser: mCtx.ghUser || '',
    ghRepo: mCtx.ghRepo || '',
    ghTag: '',
    ghTitle: '',
    ghNotes: '',
    ghPrerelease: false,
    ghDraft: false,
    ghGenerateNotes: false,
    driveFolderId: mCtx.driveFolderId,
    driveFolderName: mCtx.driveFolderName,
    folderId: (defaultDest === 'telegram' || defaultDest === 'ghrelease') ? '' : mCtx.folderId,
    folderName: defaultDest === 'ghrelease'
      ? (mCtx.ghRepo || 'GitHub Release')
      : (defaultDest === 'telegram' ? 'Telegram (Leech)' : mCtx.folderName),
    mode: 'normal',
    selectFilter: '',
    archivePassword: '',
    share: (defaultDest === 'telegram' || defaultDest === 'ghrelease') ? false : mCtx.share,
    conflict: profile.conflict || 'rename',
    duplicateExists,
    createdAt: Date.now()
  };

  if (profile.buttonMode === false && defaultDest !== 'ghrelease') {
    const prep = await sendMessage(
      chatId,
      `<blockquote><b>Preparing Telegram Transfer</b>\n\n<code>${escapeHtml(tgMedia.name)}</code></blockquote>`,
      env,
      null,
      replyToMsgId,
      threadId
    );
    task.menuMsgId = prep?.result?.message_id;
    await getStore(env).put(`task:${taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
    await launchMirrorTask(task, env);
    return;
  }

  const sent = await sendMessage(chatId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task), replyToMsgId, threadId);
  task.menuMsgId = sent?.result?.message_id;
  await getStore(env).put(`task:${taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
}

async function handleDocumentMessage(msg, env, ctx = {}) {
  const doc = msg.document;
  const chatId = msg.chat.id;
  const userId = ctx.actorUserId || msg.from?.id || getOwnerId(env);
  const username = ctx.displayUser || msg.from?.username || msg.from?.first_name || msg.author_signature || msg.chat?.title || 'User';
  const fileName = (doc.file_name || '').toLowerCase();
  const mime = (doc.mime_type || '').toLowerCase();

  if (!fileName.endsWith('.txt') && mime !== 'text/plain') {
    return false;
  }

  if (doc.file_size && doc.file_size > 512 * 1024) {
    return false;
  }

  const fileRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(doc.file_id)}`);
  const fileJson = await fileRes.json();
  const filePath = fileJson?.result?.file_path;
  if (!filePath) {
    return false;
  }

  const rawRes = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`);
  if (!rawRes.ok) {
    return false;
  }

  const content = await rawRes.text();
  const cleanLines = content
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .join('\n');
  const urls = extractUrls(cleanLines);

  if (!urls.length) {
    return false;
  }

  await startTaskFromUrls(chatId, userId, username, msg.message_id, urls, env, {
    chatType: ctx.chatType,
    chatRecord: ctx.chatRecord,
    threadId: ctx.threadId
  });
  return true;
}

async function sendGcLinkPrompt(chatId, userId, msg, urls, env, threadId = null, chatType = 'group') {
  const promptId = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  await getStore(env).put(
    `gc_link:${promptId}`,
    JSON.stringify({
      urls: urls.slice(0, MAX_BATCH_URLS),
      userId: String(userId),
      chatId: String(chatId),
      chatType,
      threadId: threadId || null,
      replyToMsgId: msg?.message_id || null,
      createdAt: Date.now()
    }),
    { expirationTtl: 1800 }
  );
  const preview = urls.length === 1
    ? `🔗 <code>${escapeHtml(truncate(urls[0], 72))}</code>`
    : `🔗 <b>${urls.length} links detected</b>\n<code>${escapeHtml(truncate(urls[0], 64))}</code>`;
  const text =
    `<blockquote><b>Link${urls.length > 1 ? 's' : ''} Detected</b></blockquote>\n\n` +
    `${preview}\n\n` +
    `Do you want to download ${urls.length > 1 ? 'these links' : 'this link'}?`;
  const kb = {
    inline_keyboard: [[
      { text: '📥 Download This', callback_data: `gcl_dl:${promptId}`, style: 'success' },
      { text: '✖ Ignore', callback_data: `gcl_ign:${promptId}`, style: 'danger' }
    ]]
  };
  await sendMessage(chatId, text, env, kb, msg?.message_id || null, threadId);
}

async function startTaskFromUrls(chatId, userId, username, replyToMsgId, urls, env, opts = {}) {
  const forceYtdl = !!opts.forceYtdl;
  const forceLeech = !!opts.forceLeech;
  const editExistingMsgId = opts.editMsgId || null;
  const chatType = opts.chatType || 'private';
  const isChannel = chatType === 'channel';
  const threadId = opts.threadId || null;
  const mCtx = await resolveMirrorContext(chatType, chatId, isChannel ? null : userId, opts.chatRecord, env);
  const profile = mCtx.profile;
  const hasDrive = mCtx.hasDrive;
  const defaultDest = forceLeech ? 'telegram' : mCtx.dest;
  const isSharedGcTemp = (defaultDest === 'telegram' || defaultDest === 'ghrelease') ? false : mCtx.isSharedGcTemp;
  const taskFolderId = (defaultDest === 'telegram' || defaultDest === 'ghrelease') ? '' : mCtx.folderId;
  const taskFolderName = defaultDest === 'ghrelease'
    ? (mCtx.ghRepo || 'GitHub Release')
    : (defaultDest === 'telegram' ? 'Telegram (Leech)' : mCtx.folderName);
  const taskShare = (defaultDest === 'telegram' || defaultDest === 'ghrelease') ? false : mCtx.share;

  const hasSourceForge = urls.some(u => isSourceForgeUrl(u));
  const hasGofile = urls.some(u => isGofileUrl(u));
  const hasPixeldrain = urls.some(u => isPixeldrainUrl(u));
  const isBatchInitial = urls.length > 1;
  const allMediaInitial = forceYtdl || urls.every(u => isMediaSiteUrl(u));
  const autoNonLongInitial = !forceLeech && !isBatchInitial && allMediaInitial && !isYoutubeRegularUrl(urls[0]);
  let checkingMsgId = editExistingMsgId;
  if (!checkingMsgId) {
    const checkingMsg = await sendMessage(
      chatId,
      hasSourceForge
        ? `<blockquote><b>Generating download link...</b>\n\n<i>Fetching direct SourceForge mirror link...</i></blockquote>`
        : hasGofile
          ? `<blockquote><b>Inspecting Gofile...</b>\n\n<i>Reading file/folder metadata from the Gofile API...</i></blockquote>`
          : hasPixeldrain
            ? `<blockquote><b>Inspecting Pixeldrain...</b>\n\n<i>Reading file/list metadata from the Pixeldrain API...</i></blockquote>`
            : isBatchInitial
              ? `<blockquote><b>Preparing Batch</b>\n\n<i>Queued ${urls.length} links...</i></blockquote>`
              : autoNonLongInitial
                ? `<blockquote><b>Inspecting Media</b>\n\n<i>Starting automatic download (Leech &lt; 2 GB / Gofile ≥ 2 GB)...</i></blockquote>`
                : allMediaInitial
                  ? `<blockquote><b>Inspecting Media</b>\n\n<i>Fetching title and preparing yt-dlp options...</i></blockquote>`
                  : `<blockquote><b>Inspecting Link</b>\n\n<i>Verifying stream headers and file size...</i></blockquote>`,
      env,
      null,
      replyToMsgId,
      threadId
    );
      checkingMsgId = checkingMsg?.result?.message_id;
  } else if (allMediaInitial && !isBatchInitial) {
    await editMessage(
      chatId,
      checkingMsgId,
      autoNonLongInitial
        ? `<blockquote><b>Inspecting Media</b>\n\n<i>Starting automatic download (Leech &lt; 2 GB / Gofile ≥ 2 GB)...</i></blockquote>`
        : `<blockquote><b>Inspecting Media</b>\n\n<i>Fetching title, thumbnail, qualities &amp; preparing runner...</i></blockquote>`,
      env
    ).catch(() => {});
  }

  const userRole = await getUserRoleTag(userId, isChannel, env);
  const taskId = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  let task;

  if (!isChannel) {
    await bumpUserStats(userId, { tried: 1 }, { username }, env);
  }

  try {
  if (hasSourceForge) {
    const expanded = await expandSourceForgeInputs(urls);
    if (expanded.error) {
      if (!isChannel) {
        await bumpUserStats(userId, { notDirect: 1 }, {}, env);
      }
      const errText =
        `<blockquote><b>SourceForge Link Error</b></blockquote>\n\n` +
        `Reason  ·  <code>${escapeHtml(expanded.error)}</code>`;
      if (checkingMsgId) {
        await editMessage(chatId, checkingMsgId, errText, env);
      } else {
        await sendMessage(chatId, errText, env, null, replyToMsgId, threadId);
      }
      return;
    }
    urls = expanded.urls;
  }

  const isBatch = urls.length > 1;
  if (!isBatch) {
    const rawUrl = urls[0];
    let ytdlUrl = (forceYtdl || isMediaSiteUrl(rawUrl)) ? rawUrl : '';
    let resolved = null;
    let accessToken = null;

    if (!ytdlUrl) {
      accessToken = hasDrive ? await getValidAccessToken(mCtx.credUserId, env) : null;
      resolved = await resolveAndInspectInput(rawUrl, accessToken, env);

      if (resolved.kind === 'ytdl') {
        ytdlUrl = resolved.finalUrl || rawUrl;
      } else if (resolved.kind === 'error') {
        if (!isChannel) {
          await bumpUserStats(userId, { notDirect: 1 }, {}, env);
        }
        const errText =
          `<blockquote><b>Invalid Stream Link</b></blockquote>\n\n` +
          `Reason  ·  <code>${escapeHtml(resolved.reason)}</code>\n\n` +
          `Action  ·  Provide a direct file URL, supported host page, or try media mode (<code>/yt</code>).`;
        const retryId = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
        await getStore(env).put(
          `retry:${retryId}`,
          JSON.stringify({ url: rawUrl, userId: String(userId), replyToMsgId, chatType, isChannel, threadId }),
          { expirationTtl: 600 }
        );
        const retryKb = {
          inline_keyboard: [[{ text: '🎬 Try with yt-dlp', callback_data: `tm_try_yt:${retryId}`, style: 'primary' }]]
        };
        if (checkingMsgId) {
          await editMessage(chatId, checkingMsgId, errText, env, retryKb);
        } else {
          await sendMessage(chatId, errText, env, retryKb, replyToMsgId, threadId);
        }
        return;
      }
    }

    if (ytdlUrl) {
      const isYtLong = isYoutubeRegularUrl(ytdlUrl);
      const autoYtdlNonLong = !forceLeech && !isYtLong;
      const wantInteractive = !autoYtdlNonLong && (profile.buttonMode !== false || defaultDest === 'ghrelease');
      const defaultQ = autoYtdlNonLong ? 'best' : (profile.ytQuality || 'best');
      const defaultCont = autoYtdlNonLong ? 'mp4' : (profile.ytContainer || 'mp4');
      task = {
        taskId,
        userId: String(userId),
        userRole,
        credUserId: mCtx.credUserId,
        username,
        chatId,
        chatType,
        isChannel,
        isSharedGcTemp: false,
        threadId,
        replyToMsgId,
        menuMsgId: checkingMsgId,
        menuIsPhoto: false,
        fileUrl: ytdlUrl,
        items: [{ type: 'ytdl', url: ytdlUrl, name: guessNameFromUrl(ytdlUrl) || 'Media' }],
        batch: false,
        isDrive: false,
        isFolder: false,
        isYtdl: true,
        ytAutoDestBySize: autoYtdlNonLong,
        mediaAuthor: '',
        mediaDesc: '',
        mediaDuration: 0,
        mediaIsLive: false,
        mediaThumbUrl: '',
        mediaPlaylistCount: 0,
        ytQuality: defaultQ,
        ytFormatId: '',
        ytFormatHasAudio: false,
        ytFormatLabel: '',
        ytVariants: [],
        ytBestSize: 0,
        ytBestApprox: true,
        ytAudioOptions: {},
        ytContainer: defaultCont,
        ytSubs: false,
        ytSubLang: 'en',
        ytMeta: true,
        ytSponsorBlock: false,
        ytPlaylist: isPlaylistUrl(ytdlUrl) ? 'all' : 'single',
        ytPlaylistItems: '',
        ytTrim: '',
        detectedName: guessNameFromUrl(ytdlUrl) || 'Media',
        customName: '',
        fileSize: 0,
        contentType: 'video/mp4',
        acceptRanges: true,
        dest: 'telegram',
        leechAsDoc: autoYtdlNonLong ? false : !!profile.leechAsDoc,
        hasDrive,
        hasGithub: !!mCtx.hasGithub,
        ghUser: mCtx.ghUser || '',
        ghRepo: mCtx.ghRepo || '',
        ghTag: '',
        ghTitle: '',
        ghNotes: '',
        ghPrerelease: false,
        ghDraft: false,
        ghGenerateNotes: false,
        driveFolderId: mCtx.driveFolderId,
        driveFolderName: mCtx.driveFolderName,
        folderId: '',
        folderName: 'Telegram (Leech)',
        mode: 'normal',
        selectFilter: '',
        archivePassword: '',
        share: false,
        conflict: profile.conflict || 'rename',
        duplicateExists: false,
        warmRunner: false,
        probeStatus: '',
        createdAt: Date.now()
      };

      if (autoYtdlNonLong) {
        const oembed = await fetchMediaOEmbed(ytdlUrl).catch(() => null);
        if (oembed?.title) {
          task.detectedName = oembed.title;
          task.items = [{ type: 'ytdl', url: ytdlUrl, name: oembed.title }];
          task.mediaAuthor = oembed.author || '';
        }
        await getStore(env).put(`task:${taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
        await launchMirrorTask(task, env);
        return;
      }

      if (wantInteractive) {
        if (checkingMsgId) {
          await editMessage(
            chatId,
            checkingMsgId,
            `<blockquote><b>Inspecting Media</b>\n\n<i>Fetching title, thumbnail, live qualities &amp; warming runner (~6s)...</i></blockquote>`,
            env,
            { inline_keyboard: [[{ text: '⛔ Cancel', callback_data: `probe_cancel:${taskId}`, style: 'danger' }]] }
          ).catch(() => {});
        }
        const probeJob = {
          jobId: taskId,
          userId: String(userId),
          userRole,
          credUserId: mCtx.credUserId,
          username,
          chatId,
          chatType,
          isChannel,
          threadId,
          replyToMsgId,
          messageId: checkingMsgId,
          fileUrl: ytdlUrl,
          items: task.items,
          dest: task.dest,
          isYtdl: true,
          ytPlaylist: task.ytPlaylist,
          isInteractiveProbe: true,
          status: 'probing',
          cancelled: false,
          lastHeartbeatAt: Date.now(),
          createdAt: Date.now()
        };
        await getStore(env).put(`task:${taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
        await getStore(env).put(`job:${taskId}`, JSON.stringify(probeJob), { expirationTtl: 3600 });
        const dispatched = await triggerGithubWorkflow(taskId, env, 'ytdl_probe');
        if (dispatched) {
          task.warmRunner = true;
          task.probeStatus = 'probing';
          await getStore(env).put(`task:${taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
          return;
        }
      }

      const oembed = await fetchMediaOEmbed(ytdlUrl);
      const detectedTitle = oembed?.title || task.detectedName || 'Media';
      task.detectedName = detectedTitle;
      task.items = [{ type: 'ytdl', url: ytdlUrl, name: detectedTitle }];
      task.mediaAuthor = oembed?.author || '';
      task.probeStatus = 'fallback';
    } else {
      const verification = resolved.verification;
      const isDrive = resolved.kind === 'gdrive';
      const isTgMedia = resolved.kind === 'tg_media';
      const isSfFolder = resolved.kind === 'sf_folder';
      const isGofileSource = resolved.kind === 'gofile';
      const isPixeldrainSource = resolved.kind === 'pixeldrain';
      const isMegaSource = resolved.kind === 'mega';
      const fileUrl = resolved.finalUrl;

      let duplicateExists = false;
      try {
        if (defaultDest === 'gdrive' && (hasDrive || isSharedGcTemp) && verification.fileName) {
          const dupToken = accessToken || await getValidAccessToken(mCtx.credUserId, env);
          if (dupToken) {
            const existing = await findDriveExisting(dupToken, taskFolderId || 'root', verification.fileName);
            duplicateExists = existing.length > 0;
          }
        }
      } catch (_) {}

      const item = isDrive
        ? {
            type: 'gdrive',
            id: resolved.driveInfo.id,
            resourceKey: resolved.driveInfo.resourceKey || '',
            name: verification.fileName,
            mimeType: verification.contentType,
            size: verification.sizeBytes || 0,
            isFolder: !!verification.isFolder
          }
        : isTgMedia
          ? resolved.tgInfo
          : isSfFolder
            ? resolved.sfInfo
            : isGofileSource
              ? resolved.gofileInfo
              : isPixeldrainSource
                ? resolved.pdInfo
                : isMegaSource
                  ? resolved.megaInfo
                  : {
                      type: 'url',
                      url: fileUrl,
                      sourceUrl: resolved.sourceUrl || '',
                      resolvedVia: resolved.resolvedVia || '',
                      name: verification.fileName,
                      size: verification.sizeBytes || 0
                    };

      task = {
        taskId,
        userId: String(userId),
        userRole,
        credUserId: mCtx.credUserId,
        username,
        chatId,
        chatType,
        isChannel,
        isSharedGcTemp,
        threadId,
        replyToMsgId,
        menuMsgId: checkingMsgId,
        fileUrl,
        items: [item],
        batch: false,
        isDrive,
        isFolder: !!verification.isFolder,
        isYtdl: false,
        isTgMedia,
        isGofileSource,
        gofileChildrenCount: isGofileSource ? (resolved.gofileInfo?.childrenCount || 0) : 0,
        isPixeldrainSource,
        pdKind: isPixeldrainSource ? (resolved.pdInfo?.pdKind || 'file') : '',
        pdChildrenCount: isPixeldrainSource ? (resolved.pdInfo?.childrenCount || 0) : 0,
        isMegaSource,
        megaKind: isMegaSource ? (resolved.megaInfo?.megaKind || 'file') : '',
        megaChildrenCount: isMegaSource ? (resolved.megaInfo?.childrenCount || 0) : 0,
        resolvedVia: resolved.resolvedVia || '',
        detectedName: verification.fileName,
        customName: '',
        fileSize: verification.sizeBytes || 0,
        contentType: verification.contentType || 'application/octet-stream',
        acceptRanges: verification.acceptRanges || false,
        dest: defaultDest,
        leechAsDoc: !!profile.leechAsDoc,
        hasDrive,
        hasGithub: !!mCtx.hasGithub,
        ghUser: mCtx.ghUser || '',
        ghRepo: mCtx.ghRepo || '',
        ghTag: '',
        ghTitle: '',
        ghNotes: '',
        ghPrerelease: false,
        ghDraft: false,
        ghGenerateNotes: false,
        driveFolderId: mCtx.driveFolderId,
        driveFolderName: mCtx.driveFolderName,
        folderId: taskFolderId,
        folderName: taskFolderName,
        mode: 'normal',
        selectFilter: '',
        archivePassword: '',
        share: taskShare,
        conflict: profile.conflict || 'rename',
        duplicateExists,
        createdAt: Date.now()
      };
    }
  } else {
    const items = urls.map(u => {
      if (forceYtdl || isMediaSiteUrl(u)) {
        return { type: 'ytdl', url: u, name: guessNameFromUrl(u) };
      }
      const tg = parseTelegramPostUrl(u);
      if (tg) {
        return {
          type: 'tg_media',
          chatId: tg.chat,
          messageId: tg.messageId,
          fileId: '',
          url: u,
          name: `Telegram_${tg.isPrivate ? 'post' : tg.chat}_${tg.messageId}`
        };
      }
      const gd = parseDriveUrl(u);
      if (gd) {
        return { type: 'gdrive', id: gd.id, resourceKey: gd.resourceKey || '' };
      }
      const gf = parseGofileUrl(u);
      if (gf) {
        return { type: 'gofile', id: gf.id, url: u, name: guessNameFromUrl(u) };
      }
      const pd = parsePixeldrainUrl(u);
      if (pd) {
        return {
          type: 'pixeldrain',
          pdKind: pd.kind,
          id: pd.id,
          fsPath: pd.fsPath || '',
          url: u,
          dlUrl: pd.dlUrl,
          fallbackUrl: pd.fallbackUrl,
          name: guessNameFromUrl(u)
        };
      }
      const mg = parseMegaUrl(u);
      if (mg && mg.kind !== 'invalid_key') {
        return {
          type: 'mega',
          megaKind: mg.kind,
          id: mg.id,
          subId: mg.subId || '',
          url: mg.url,
          isFolder: mg.kind === 'folder',
          name: guessNameFromUrl(mg.url)
        };
      }
      return { type: 'url', url: u, name: guessNameFromUrl(u) };
    });

    const batchHasYtdl = items.some(i => i.type === 'ytdl');
    const batchAllYtdl = forceYtdl || items.every(i => i.type === 'ytdl');
    const batchAutoNonLong = !forceLeech && batchAllYtdl && items.every(i => !isYoutubeRegularUrl(i.url));
    const batchDest = batchAllYtdl ? 'telegram' : defaultDest;
    task = {
      taskId,
      userId: String(userId),
      userRole,
      credUserId: mCtx.credUserId,
      username,
      chatId,
      chatType,
      isChannel,
      isSharedGcTemp: batchAllYtdl ? false : isSharedGcTemp,
      threadId,
      replyToMsgId,
      menuMsgId: checkingMsgId,
      fileUrl: urls[0],
      items,
      batch: true,
      isDrive: items.every(i => i.type === 'gdrive'),
      isFolder: false,
      isYtdl: batchHasYtdl,
      ytAutoDestBySize: batchAutoNonLong,
      isGofileSource: items.some(i => i.type === 'gofile'),
      gofileChildrenCount: 0,
      isPixeldrainSource: items.some(i => i.type === 'pixeldrain'),
      pdKind: '',
      pdChildrenCount: 0,
      isMegaSource: items.some(i => i.type === 'mega'),
      megaKind: '',
      megaChildrenCount: 0,
      ytQuality: batchAutoNonLong ? 'best' : (profile.ytQuality || 'best'),
      ytContainer: batchAutoNonLong ? 'mp4' : (profile.ytContainer || 'mp4'),
      ytSubs: false,
      ytSubLang: 'en',
      ytMeta: true,
      ytSponsorBlock: false,
      ytPlaylist: 'single',
      ytPlaylistItems: '',
      ytTrim: '',
      detectedName: `Batch (${items.length} links)`,
      customName: '',
      fileSize: 0,
      contentType: 'application/octet-stream',
      acceptRanges: false,
      dest: batchDest,
      leechAsDoc: batchAutoNonLong ? false : !!profile.leechAsDoc,
      hasDrive,
      hasGithub: !!mCtx.hasGithub,
      ghUser: mCtx.ghUser || '',
      ghRepo: mCtx.ghRepo || '',
      ghTag: '',
      ghTitle: '',
      ghNotes: '',
      ghPrerelease: false,
      ghDraft: false,
      ghGenerateNotes: false,
      driveFolderId: mCtx.driveFolderId,
      driveFolderName: mCtx.driveFolderName,
      folderId: batchAllYtdl ? '' : taskFolderId,
      folderName: batchAllYtdl ? 'Telegram (Leech)' : taskFolderName,
      mode: 'normal',
      selectFilter: '',
      archivePassword: '',
      share: batchAllYtdl ? false : taskShare,
      conflict: profile.conflict || 'rename',
      duplicateExists: false,
      createdAt: Date.now()
    };
  }

  await getStore(env).put(`task:${taskId}`, JSON.stringify(task), { expirationTtl: 7200 });

  if (task.ytAutoDestBySize || (profile.buttonMode === false && defaultDest !== 'ghrelease')) {
    await launchMirrorTask(task, env);
    return;
  }

  const menuText = buildTaskMenuMessage(task);
  const menuKb = buildTaskMenuKeyboard(task);

  if (checkingMsgId) {
    await editMessage(chatId, checkingMsgId, menuText, env, menuKb);
  } else {
    const sent = await sendMessage(chatId, menuText, env, menuKb, replyToMsgId, threadId);
    task.menuMsgId = sent?.result?.message_id;
    await getStore(env).put(`task:${taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
  }
  } catch (err) {
    if (!isChannel) {
      await bumpUserStats(userId, { notDirect: 1 }, {}, env);
    }
    const failText =
      `<blockquote><b>Link Inspection Failed</b></blockquote>\n\n` +
      `Reason  ·  <code>${escapeHtml(err?.message || String(err))}</code>`;
    if (checkingMsgId) {
      await editMessage(chatId, checkingMsgId, failText, env).catch(() => {});
    } else {
      await sendMessage(chatId, failText, env, null, replyToMsgId, threadId).catch(() => {});
    }
  }
}

// ============================================================================
// HANDLE INTERACTIVE PROMPTS
// ============================================================================

async function canControlRecord(rec, userId, env) {
  if (!rec) return false;
  if (String(rec.userId) === String(userId)) return true;
  if (isOwner(userId, env)) return true;
  if (rec.isChannel && await isAdmin(userId, env)) return true;
  return false;
}

async function handleUserPromptInput(chatId, userId, text, promptState, msgId, env, threadId = null, msgObj = null) {
  if (promptState.type === 'add_admin_id') {
    if (!isOwner(userId, env)) return;
    await deleteMessage(chatId, msgId, env).catch(() => {});
    const res = await addAdminByInput(text, msgObj?.forward_from || null, env);
    if (!res.ok) {
      if (promptState.menuMsgId) {
        await getStore(env).put(promptKey(chatId, userId), JSON.stringify(promptState), { expirationTtl: 600 });
        await editOrSendMessage(
          chatId,
          promptState.menuMsgId,
          `<blockquote><b>Add Admin</b></blockquote>\n\nSend the user's <code>@username</code>, numeric User ID (e.g. <code>123456789</code>), or forward a message from them:\n\n⚠️ ${res.error}`,
          env,
          { inline_keyboard: [[{ text: '⛔ Cancel', callback_data: 'adm_panel:admins', style: 'danger' }]] },
          null,
          threadId
        );
      } else {
        await sendMessage(chatId, res.error, env, null, null, threadId);
      }
      return;
    }
    if (res.mode === 'id') {
      await sendMessage(res.userId, `<blockquote><b>Admin Access Granted</b>\n\nYou are now an Admin. Send /start to use the bot.</blockquote>`, env).catch(() => {});
    }
    const notice = res.mode === 'id'
      ? `✓ Admin <b>${escapeHtml(res.label)}</b> (<code>${escapeHtml(res.userId)}</code>) added.\n\n`
      : `✓ Pre-approved Admin <b>${escapeHtml(res.label)}</b> (<i>activates on first DM</i>).\n\n`;
    const panel = await buildOwnerAdminPanel('admins', env);
    await editOrSendMessage(chatId, promptState.menuMsgId, `${notice}${panel.text}`, env, panel.kb, null, threadId);
    return;
  }

  if (promptState.type === 'status_user') {
    if (!isOwner(userId, env)) return;
    await deleteMessage(chatId, msgId, env).catch(() => {});
    const rep = await buildUserStatusReport(text, msgObj?.forward_from || null, env);
    if (!rep.ok && promptState.menuMsgId) {
      await getStore(env).put(promptKey(chatId, userId), JSON.stringify(promptState), { expirationTtl: 600 });
      await editOrSendMessage(
        chatId,
        promptState.menuMsgId,
        `<blockquote><b>Check User Status</b></blockquote>\n\nSend the user's <code>@username</code>, numeric User ID, or forward a message from them:\n\n⚠️ ${rep.error}`,
        env,
        { inline_keyboard: [[{ text: '⛔ Cancel', callback_data: 'st_panel', style: 'danger' }]] },
        null,
        threadId
      );
      return;
    }
    await editOrSendMessage(
      chatId,
      promptState.menuMsgId,
      rep.ok ? rep.text : rep.error,
      env,
      { inline_keyboard: [[{ text: '↩ Back', callback_data: 'st_panel', style: 'primary' }]] },
      null,
      threadId
    );
    return;
  }

  if (promptState.type === 'req_group') {
    await handleGroupLinkRequest(chatId, userId, String(userId), text, env);
    return;
  }

  if (TASK_PROMPT_TYPES.has(promptState.type)) {
    await deleteMessage(chatId, msgId, env).catch(() => {});
    const raw = await getStore(env).get(`task:${promptState.taskId}`);
    if (!raw) {
      await editOrSendMessage(chatId, promptState.menuMsgId, `<blockquote><b>Task Session Expired</b></blockquote>`, env, null, null, threadId);
      return;
    }
    const task = JSON.parse(raw);
    const targetMsgId = task.menuMsgId || promptState.menuMsgId || null;
    const val = text.trim();
    const clear = val.toLowerCase() === 'clear' || val.toLowerCase() === 'none';

    const failTaskPrompt = async errMsg => {
      await getStore(env).put(
        promptKey(chatId, userId),
        JSON.stringify({ ...promptState, menuMsgId: targetMsgId }),
        { expirationTtl: 600 }
      );
      const view = buildTaskPromptView(promptState.type, task, errMsg);
      const out = await editOrSendMessage(chatId, targetMsgId, view.text, env, view.kb, null, task.threadId || threadId);
      if (!out.edited && out.msgId && out.msgId !== task.menuMsgId) {
        task.menuMsgId = out.msgId;
        await getStore(env).put(`task:${task.taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
      }
    };

    if (promptState.type === 'rename') {
      const cleanName = text.replace(/[/\\?%*:|"<>]/g, '_').trim();
      if (!cleanName) {
        await failTaskPrompt('Filename cannot be empty.');
        return;
      }
      task.customName = cleanName;
      if (!task.batch && task.customName && task.dest === 'gdrive') {
        const accessToken = await getValidAccessToken(task.credUserId || userId, env);
        if (accessToken) {
          const existing = await findDriveExisting(accessToken, task.folderId || 'root', task.customName);
          task.duplicateExists = existing.length > 0;
        }
      }
    } else if (promptState.type === 'select_filter') {
      task.selectFilter = val.toLowerCase() === 'all' ? '' : val;
    } else if (promptState.type === 'archive_password') {
      task.archivePassword = clear ? '' : text;
    } else if (promptState.type === 'yt_sublang') {
      task.ytSubLang = clear ? 'en' : val.replace(/\s+/g, '');
    } else if (promptState.type === 'yt_plitems') {
      task.ytPlaylistItems = clear ? '' : val.replace(/\s+/g, '');
    } else if (promptState.type === 'yt_trim') {
      if (clear) {
        task.ytTrim = '';
      } else if (!/^\d{1,2}(?::\d{1,2}){0,2}-\d{1,2}(?::\d{1,2}){0,2}$/.test(val)) {
        await failTaskPrompt('Invalid format. Use <code>MM:SS-MM:SS</code> or <code>HH:MM:SS-HH:MM:SS</code> (e.g. <code>00:30-02:15</code>).');
        return;
      } else {
        task.ytTrim = val;
      }
    }

    const out = await editOrSendMessage(
      chatId,
      targetMsgId,
      buildTaskMenuMessage(task),
      env,
      buildTaskMenuKeyboard(task),
      null,
      task.threadId || threadId
    );
    if (!out.edited && out.msgId) task.menuMsgId = out.msgId;
    await getStore(env).put(`task:${task.taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
    return;
  }

  if (promptState.type === 'mkdir') {
    await deleteMessage(chatId, msgId, env).catch(() => {});
    const failMkdir = async (errMsg, retryable = true) => {
      if (retryable) {
        await getStore(env).put(promptKey(chatId, userId), JSON.stringify(promptState), { expirationTtl: 600 });
      }
      const view = buildMkdirPromptView(promptState.parentName || 'My Drive', promptState.returnTaskId, errMsg);
      await editOrSendMessage(chatId, promptState.browserMsgId, view.text, env, view.kb, null, promptState.threadId || threadId);
    };

    const newFolderName = text.trim();
    if (!newFolderName) {
      await failMkdir('Folder name cannot be empty.');
      return;
    }
    const accessToken = await getValidAccessToken(userId, env);
    if (!accessToken) {
      await failMkdir('Google Drive session expired. Run /login first.', false);
      return;
    }
    const parentId = promptState.parentId || 'root';
    const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: newFolderName,
        mimeType: FOLDER_MIME,
        parents: [parentId]
      })
    });

    if (!createRes.ok) {
      await failMkdir('Could not create folder on Google Drive. Try another name.');
      return;
    }
    const created = await createRes.json();
    await openFolderBrowser(chatId, userId, created.id, promptState.browserMsgId || null, promptState.returnTaskId || null, env, 0, promptState.threadId || threadId);
    return;
  }

  if (promptState.type === 'gh_pat') {
    await deleteMessage(chatId, msgId, env).catch(() => {});
    const ver = await verifyGithubPat(text);
    if (!ver.ok) {
      await sendGhLoginScreen(chatId, userId, env, {
        editMsgId: promptState.menuMsgId || null,
        returnTaskId: promptState.returnTaskId || null,
        backCallback: promptState.backCallback || null,
        threadId: promptState.threadId || threadId,
        errorText: ver.error
      });
      return;
    }

    const stored = await getUserProfile(userId, env);
    const profile = getEffectiveProfile(userId, stored);
    profile.ghPat = text.trim();
    profile.ghUser = ver.user;
    profile.ghScopes = ver.scopes;
    if (profile.ghRepo && !ver.repos.some(r => r.fullName === profile.ghRepo)) {
      profile.ghRepo = '';
    }
    if (!profile.ghRepo && ver.repos.length === 1) {
      profile.ghRepo = ver.repos[0].fullName;
    }
    await saveUserProfile(userId, profile, env);

    if (promptState.returnTaskId) {
      const tRaw = await getStore(env).get(`task:${promptState.returnTaskId}`);
      if (tRaw) {
        const task = JSON.parse(tRaw);
        task.hasGithub = true;
        task.ghUser = profile.ghUser;
        if (!task.ghRepo) task.ghRepo = profile.ghRepo || '';
        const pickedFromDest = String(promptState.backCallback || '').startsWith('tm_dest:');
        if (pickedFromDest || task.dest === 'ghrelease') {
          task.dest = 'ghrelease';
          task.isSharedGcTemp = false;
          task.folderId = '';
          task.folderName = task.ghRepo || 'GitHub Release';
          task.share = false;
          task.duplicateExists = false;
        }
        await getStore(env).put(`task:${task.taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
        if (!task.ghRepo) {
          await openGhRepoBrowser(chatId, userId, promptState.menuMsgId || task.menuMsgId, task.taskId, env, 0, promptState.threadId || threadId);
          return;
        }
        if (pickedFromDest) {
          const view = buildGhReleaseConfirmView({
            ghUser: task.ghUser,
            ghRepo: task.ghRepo,
            confirmCallback: `tm_back:${task.taskId}`,
            changeCallback: `tm_ghrepo:${task.taskId}`,
            backCallback: `tm_dest:${task.taskId}`
          });
          await editOrSendMessage(chatId, promptState.menuMsgId || task.menuMsgId, view.text, env, view.kb, null, promptState.threadId || threadId);
          return;
        }
        await restoreTaskMenuScreen(chatId, task.taskId, promptState.menuMsgId, promptState.threadId || threadId, env);
        return;
      }
    }

    const doneText =
      `<blockquote><b>GitHub Connected ✓</b>\n\n` +
      `Account  ·  <b>@${escapeHtml(profile.ghUser)}</b></blockquote>\n\n` +
      `Permissions  ·  <code>${escapeHtml(profile.ghScopes)}</code>\n` +
      `Writable Repos  ·  <code>${ver.repos.length}</code>\n` +
      `Default Repo  ·  <code>${escapeHtml(profile.ghRepo || 'Not selected yet')}</code>\n\n` +
      `<i>You can now pick <b>GitHub Release</b> as destination when mirroring files!</i>`;
    const kbRows = [[
      { text: '📦 Select Default Repo', callback_data: 'gh_login_repo', style: 'success' },
      { text: '🔌 Disconnect', callback_data: 'gh_login_disconnect', style: 'danger' }
    ]];
    if (promptState.backCallback) {
      kbRows.push([{ text: '↩ Back', callback_data: promptState.backCallback, style: 'primary' }]);
    }
    await editOrSendMessage(chatId, promptState.menuMsgId, doneText, env, { inline_keyboard: kbRows }, null, promptState.threadId || threadId);
    return;
  }

  if (promptState.type === 'gh_repo_manual') {
    await deleteMessage(chatId, msgId, env).catch(() => {});
    const failRepo = async (errMsg, retryable = true) => {
      if (retryable) {
        await getStore(env).put(promptKey(chatId, userId), JSON.stringify(promptState), { expirationTtl: 600 });
      }
      const view = buildGhRepoManualView(promptState.returnTaskId, errMsg);
      await editOrSendMessage(chatId, promptState.browserMsgId, view.text, env, view.kb, null, promptState.threadId || threadId);
    };

    const repoInput = text.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoInput)) {
      await failRepo('Invalid format. Send <code>owner/repo</code> (e.g. <code>octocat/hello-world</code>).');
      return;
    }
    const profile = await getUserProfile(userId, env);
    if (!hasGithubAuth(profile)) {
      await failRepo('GitHub not connected. Run /ghlogin first.', false);
      return;
    }
    const rRes = await fetch(`https://api.github.com/repos/${repoInput}`, { headers: ghHeaders(profile.ghPat) });
    if (!rRes.ok) {
      await failRepo(`Could not access <code>${escapeHtml(repoInput)}</code> (HTTP ${rRes.status}). Check repo spelling &amp; token permissions.`);
      return;
    }
    const rJson = await rRes.json();
    if (!rJson.permissions || (!rJson.permissions.push && !rJson.permissions.maintain && !rJson.permissions.admin)) {
      await failRepo(`No push/release permission on <code>${escapeHtml(repoInput)}</code>.`);
      return;
    }
    profile.ghRepo = rJson.full_name || repoInput;
    await saveUserProfile(userId, profile, env);

    if (promptState.returnTaskId) {
      const tRaw = await getStore(env).get(`task:${promptState.returnTaskId}`);
      if (tRaw) {
        const task = JSON.parse(tRaw);
        task.dest = 'ghrelease';
        task.hasGithub = true;
        task.ghUser = profile.ghUser;
        task.ghRepo = profile.ghRepo;
        task.folderId = '';
        task.folderName = profile.ghRepo;
        task.share = false;
        task.duplicateExists = false;
        const out = await editOrSendMessage(
          chatId,
          promptState.browserMsgId || task.menuMsgId,
          buildTaskMenuMessage(task),
          env,
          buildTaskMenuKeyboard(task),
          null,
          task.threadId || promptState.threadId || threadId
        );
        if (!out.edited && out.msgId) task.menuMsgId = out.msgId;
        await getStore(env).put(`task:${task.taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
        return;
      }
    }
    await editOrSendMessage(
      chatId,
      promptState.browserMsgId,
      `<blockquote><b>Default GitHub Repository Updated</b></blockquote>\n\n` +
        `Repository  ·  <code>${escapeHtml(profile.ghRepo)}</code>\n\n` +
        `Change anytime  ·  /ghlogin`,
      env,
      null,
      null,
      promptState.threadId || threadId
    );
    return;
  }

  if (promptState.type === 'gh_rel_tag' || promptState.type === 'gh_rel_title' || promptState.type === 'gh_rel_notes') {
    await deleteMessage(chatId, msgId, env).catch(() => {});
    const raw = await getStore(env).get(`task:${promptState.taskId}`);
    if (!raw) {
      await editOrSendMessage(chatId, promptState.menuMsgId, `<blockquote><b>Task Session Expired</b></blockquote>`, env, null, null, threadId);
      return;
    }
    const task = JSON.parse(raw);
    const val = text.trim();
    let nextStep = 'confirm';

    if (promptState.type === 'gh_rel_tag') {
      const cleanTag = val.replace(/\s+/g, '-').slice(0, 128);
      if (!cleanTag) {
        await openGhReleaseWizard(task, 'tag', env, promptState.menuMsgId);
        return;
      }
      task.ghTag = cleanTag;
      nextStep = 'title';
    } else if (promptState.type === 'gh_rel_title') {
      task.ghTitle = val.slice(0, 200);
      nextStep = 'notes';
    } else if (promptState.type === 'gh_rel_notes') {
      const clear = val.toLowerCase() === 'skip' || val.toLowerCase() === 'none';
      task.ghNotes = clear ? '' : val.slice(0, 10000);
      task.ghGenerateNotes = false;
      nextStep = 'confirm';
    }

    await getStore(env).put(`task:${task.taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
    await openGhReleaseWizard(task, nextStep, env, promptState.menuMsgId);
    return;
  }
}

// ============================================================================
// CALLBACK QUERY HANDLER
// ============================================================================

async function handleCallbackQuery(cb, env) {
  const chatId = cb.message.chat.id;
  const msgId = cb.message.message_id;
  const chatType = cb.message.chat.type || 'private';
  const threadId = cb.message.message_thread_id || null;
  const userId = cb.from.id;
  const data = cb.data || '';
  if (cb.from && !cb.from.is_bot) {
    await indexTelegramUser(cb.from, env);
    await resolvePendingAdminOnSeen(cb.from, env);
    if (chatType === 'private') {
      const fullName = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ');
      await bumpUserStats(cb.from.id, {}, { dmStarted: true, lastDmAt: Date.now(), username: cb.from.username || '', firstName: fullName }, env);
    }
  }

  if (data === 'req_admin') {
    if (await isAdmin(userId, env)) {
      await answerCb(cb.id, 'You already have Admin access! Send /start.', true, env);
      return;
    }
    const res = await sendAdminRequestNotification(cb.from, env);
    if (res.alreadyPending) {
      await answerCb(cb.id, 'Request already sent. Waiting for Owner review.', true, env);
    } else {
      await answerCb(cb.id, 'Request sent to Owner!', false, env);
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Request Sent</b>\n\nYour Admin access request has been sent to the Owner. You will be notified once reviewed.</blockquote>`,
        env
      );
    }
    return;
  }

  if (data.startsWith('adm_req:')) {
    if (!isOwner(userId, env)) {
      await answerCb(cb.id, 'Owner only.', true, env);
      return;
    }
    const [, act, targetUid] = data.split(':');
    const reqRaw = await getStore(env).get(`req:admin:${targetUid}`);
    const reqData = reqRaw ? JSON.parse(reqRaw) : { userId: targetUid, username: '', firstName: `User ${targetUid}` };
    await getStore(env).delete(`req:admin:${targetUid}`);

    if (act === 'approve') {
      const admins = await getAdminsMap(env);
      admins[String(targetUid)] = {
        userId: String(targetUid),
        username: reqData.username || '',
        firstName: reqData.firstName || `User ${targetUid}`,
        addedAt: Date.now(),
        addedBy: getOwnerId(env)
      };
      await saveAdminsMap(admins, env);
      await answerCb(cb.id, 'Admin approved!', false, env);
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Admin Approved ✓</b>\n\n${escapeHtml(reqData.firstName || targetUid)} (<code>${escapeHtml(targetUid)}</code>) is now an Admin.</blockquote>`,
        env
      );
      await sendMessage(
        targetUid,
        `<blockquote><b>Admin Access Granted ✓</b>\n\nThe Owner approved your request! Send /start to begin mirroring.</blockquote>`,
        env
      ).catch(() => {});
    } else {
      await answerCb(cb.id, 'Request denied.', false, env);
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Admin Request Denied</b>\n\nUser <code>${escapeHtml(targetUid)}</code> was declined.</blockquote>`,
        env
      );
      await sendMessage(
        targetUid,
        `<blockquote><b>Admin Request Declined</b>\n\nYour request for Admin access was declined by the Owner.</blockquote>`,
        env
      ).catch(() => {});
    }
    return;
  }

  if (data.startsWith('grp_req:')) {
    if (!isOwner(userId, env)) {
      await answerCb(cb.id, 'Owner only.', true, env);
      return;
    }
    const [, act, targetCid] = data.split(':');
    if (act === 'dismiss') {
      await getStore(env).delete(`req:link:${targetCid}`);
      await editMessage(chatId, msgId, `<blockquote><b>Group Link Request Dismissed</b></blockquote>`, env);
      await answerCb(cb.id, 'Dismissed', false, env);
      return;
    }
    if (act === 'preapprove') {
      const chats = await getChatsMap(env);
      chats[String(targetCid)] = {
        chatId: String(targetCid),
        title: `Chat ${targetCid}`,
        type: String(targetCid).startsWith('-100') ? 'supergroup' : 'group',
        username: '',
        approvedBy: getOwnerId(env),
        credOwnerId: getOwnerId(env),
        approvedAt: Date.now()
      };
      await saveChatsMap(chats, env);
      await answerCb(cb.id, 'Chat pre-approved!', false, env);
      await editMessage(chatId, msgId, `<blockquote><b>Chat Pre-Approved ✓</b>\n\nChat ID: <code>${escapeHtml(targetCid)}</code></blockquote>`, env);
      return;
    }

    const reqRaw = await getStore(env).get(`req:chat:${targetCid}`);
    const reqData = reqRaw ? JSON.parse(reqRaw) : { chatId: targetCid, title: targetCid, type: 'group', username: '' };
    await getStore(env).delete(`req:chat:${targetCid}`);

    if (act === 'approve') {
      const chats = await getChatsMap(env);
      chats[String(targetCid)] = {
        chatId: String(targetCid),
        title: reqData.title || targetCid,
        type: reqData.type || 'group',
        username: reqData.username || '',
        approvedBy: getOwnerId(env),
        addedByUserId: reqData.requestedByUserId || getOwnerId(env),
        credOwnerId: getOwnerId(env),
        approvedAt: Date.now()
      };
      await saveChatsMap(chats, env);
      await answerCb(cb.id, 'Chat approved!', false, env);
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Chat Approved ✓</b>\n\n<b>${escapeHtml(reqData.title || targetCid)}</b> (<code>${escapeHtml(targetCid)}</code>)</blockquote>`,
        env
      );
      if (reqData.type !== 'channel') {
        await sendMessage(
          targetCid,
          `<blockquote><b>Bot Authorized ✓</b></blockquote>\n\n` +
            `Approved by Owner! All members here can now use <code>/m</code>, <code>/yt</code>, <code>/login</code>, and <code>/help</code>.`,
          env
        ).catch(() => {});
      }
      if (reqData.requestedByUserId && !isOwner(reqData.requestedByUserId, env)) {
        await sendMessage(
          reqData.requestedByUserId,
          `<blockquote><b>Group Approved ✓</b>\n\n<b>${escapeHtml(reqData.title || targetCid)}</b> has been authorized by the Owner.</blockquote>`,
          env
        ).catch(() => {});
      }
    } else {
      await answerCb(cb.id, 'Denied & leaving chat.', false, env);
      await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/leaveChat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: targetCid })
      }).catch(() => {});
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Chat Denied</b>\n\nDenied and left <b>${escapeHtml(reqData.title || targetCid)}</b> (<code>${escapeHtml(targetCid)}</code>).</blockquote>`,
        env
      );
    }
    return;
  }

  if (data === 'adm_close' || data === 'adm_add' || data.startsWith('adm_panel:') || data.startsWith('adm_del:') || data.startsWith('adm_pdel:') || data.startsWith('grp_del:') || data.startsWith('grp_leave:')) {
    if (!isOwner(userId, env)) {
      await answerCb(cb.id, 'Owner only.', true, env);
      return;
    }
    if (data === 'adm_close') {
      await clearMatchingPrompt(chatId, userId, env, p => p.type === 'add_admin_id');
      await deleteMessage(chatId, msgId, env);
      await answerCb(cb.id, 'Closed', false, env);
      return;
    }
    if (data === 'adm_add') {
      await getStore(env).put(
        promptKey(chatId, userId),
        JSON.stringify({ type: 'add_admin_id', menuMsgId: msgId, threadId: threadId || null }),
        { expirationTtl: 600 }
      );
      await answerCb(cb.id, 'Send @username or ID', false, env);
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Add Admin</b></blockquote>\n\n` +
          `Send the user's <code>@username</code>, numeric User ID (e.g. <code>123456789</code>), or forward a message from them:`,
        env,
        { inline_keyboard: [[{ text: '⛔ Cancel', callback_data: 'adm_panel:admins', style: 'danger' }]] }
      );
      return;
    }
    if (data.startsWith('adm_panel:')) {
      await clearMatchingPrompt(chatId, userId, env, p => p.type === 'add_admin_id');
      const tab = data.split(':')[1];
      const panel = await buildOwnerAdminPanel(tab, env);
      await editMessage(chatId, msgId, panel.text, env, panel.kb);
      await answerCb(cb.id, '', false, env);
      return;
    }
    if (data.startsWith('adm_del:')) {
      const targetUid = data.split(':')[1];
      const admins = await getAdminsMap(env);
      delete admins[targetUid];
      await saveAdminsMap(admins, env);
      await answerCb(cb.id, 'Admin removed', false, env);
      const panel = await buildOwnerAdminPanel('admins', env);
      await editMessage(chatId, msgId, panel.text, env, panel.kb);
      return;
    }
    if (data.startsWith('adm_pdel:')) {
      const unameLow = data.split(':')[1];
      const pending = await getPendingAdminsMap(env);
      delete pending[unameLow];
      await savePendingAdminsMap(pending, env);
      await answerCb(cb.id, 'Pending admin removed', false, env);
      const panel = await buildOwnerAdminPanel('admins', env);
      await editMessage(chatId, msgId, panel.text, env, panel.kb);
      return;
    }
    if (data.startsWith('grp_del:')) {
      const targetCid = data.split(':')[1];
      const chats = await getChatsMap(env);
      delete chats[targetCid];
      await saveChatsMap(chats, env);
      await answerCb(cb.id, 'Chat revoked', false, env);
      const panel = await buildOwnerAdminPanel('chats', env);
      await editMessage(chatId, msgId, panel.text, env, panel.kb);
      return;
    }
    if (data.startsWith('grp_leave:')) {
      const targetCid = data.slice('grp_leave:'.length);
      const res = await performLeaveTelegramChat(targetCid, '', env, chatId);
      await answerCb(
        cb.id,
        res.ok ? (res.alreadyOut ? 'Removed (not in chat)' : 'Left chat!') : truncate(res.error || 'Leave failed', 60),
        !res.ok,
        env
      );
      const panel = await buildOwnerAdminPanel('chats', env);
      await editMessage(chatId, msgId, panel.text, env, panel.kb);
      return;
    }
  }

  if (data === 'grp_leave_close' || data.startsWith('grp_leave_dm:')) {
    if (!(await isAdmin(userId, env))) {
      await answerCb(cb.id, 'Admin only.', true, env);
      return;
    }
    if (data === 'grp_leave_close') {
      await deleteMessage(chatId, msgId, env);
      await answerCb(cb.id, 'Closed', false, env);
      return;
    }
    const targetCid = data.slice('grp_leave_dm:'.length);
    const res = await performLeaveTelegramChat(targetCid, '', env, chatId);
    const notice = res.ok
      ? `✓ ${res.alreadyOut ? 'Cleaned up' : 'Left'} <b>${escapeHtml(res.label)}</b> (<code>${escapeHtml(res.chatId)}</code>).`
      : `⚠ Failed to leave <code>${escapeHtml(targetCid)}</code>: ${escapeHtml(res.error)}`;
    await answerCb(
      cb.id,
      res.ok ? (res.alreadyOut ? 'Cleaned up stale chat' : 'Left group!') : 'Failed to leave chat',
      !res.ok,
      env
    );
    const panel = await buildLeaveGroupPanel(env, notice);
    await editMessage(chatId, msgId, panel.text, env, panel.kb);
    return;
  }

  if (data === 'st_user_prompt' || data === 'st_active_tasks' || data === 'st_panel') {
    if (!isOwner(userId, env)) {
      await answerCb(cb.id, 'Owner only.', true, env);
      return;
    }
    if (data === 'st_panel') {
      await clearMatchingPrompt(chatId, userId, env, p => p.type === 'status_user');
      const ov = await buildOwnerStatusOverview(env);
      await editMessage(chatId, msgId, ov.text, env, ov.kb);
      await answerCb(cb.id, '', false, env);
      return;
    }
    if (data === 'st_user_prompt') {
      await getStore(env).put(
        promptKey(chatId, userId),
        JSON.stringify({ type: 'status_user', menuMsgId: msgId, threadId: threadId || null }),
        { expirationTtl: 600 }
      );
      await answerCb(cb.id, 'Send @username or ID', false, env);
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Check User Status</b></blockquote>\n\n` +
          `Send the user's <code>@username</code>, numeric User ID, or forward a message from them:`,
        env,
        { inline_keyboard: [[{ text: '⛔ Cancel', callback_data: 'st_panel', style: 'danger' }]] }
      );
      return;
    }
    await answerCb(cb.id, 'Loading active tasks...', false, env);
    await sendActiveTasks(chatId, userId, env, null, threadId);
    return;
  }

  if (data.startsWith('leech_del:')) {
    const jobId = data.split(':')[1];
    const raw = await getStore(env).get(`leech_del:${jobId}`);
    if (!raw) {
      await answerCb(cb.id, 'Already deleted or expired.', true, env);
      await editMessage(chatId, msgId, `<blockquote><b>🗑 File(s) Deleted ✓</b></blockquote>\n\n<i>These leeched file(s) have already been removed.</i>`, env, { inline_keyboard: [] });
      return;
    }
    const rec = JSON.parse(raw);
    const allowed =
      String(rec.userId) === String(userId) ||
      isOwner(userId, env) ||
      (chatType !== 'private' && await isAdmin(userId, env));
    if (!allowed) {
      await answerCb(cb.id, 'Only the requester or Admin/Owner can delete these files.', true, env);
      return;
    }

    const ids = Array.isArray(rec.fileMsgIds) ? rec.fileMsgIds.filter(Boolean) : [];
    for (const mid of ids) {
      await deleteMessage(rec.chatId || chatId, mid, env).catch(() => {});
    }
    await getStore(env).delete(`leech_del:${jobId}`);
    if (env.STATE_DO) {
      const stub = env.STATE_DO.get(env.STATE_DO.idFromName('global'));
      await stub.fetch(`https://state.do/leech-schedule?job_id=${encodeURIComponent(jobId)}`, { method: 'DELETE' }).catch(() => {});
    }
    await answerCb(cb.id, 'Deleted uploaded file(s)!', false, env);
    await editMessage(
      chatId,
      msgId,
      `<blockquote><b>🗑 File(s) Deleted ✓</b></blockquote>\n\n<i>All leeched file(s) from this task have been removed.</i>`,
      env,
      { inline_keyboard: [] }
    );
    return;
  }

  if (data.startsWith('perm_req:')) {
    const jobId = data.split(':')[1];
    if (chatType === 'channel' && !(await isAdmin(userId, env))) {
      await answerCb(cb.id, 'Only Admins/Owner can request this in a channel.', true, env);
      return;
    }
    const raw = await getStore(env).get(`gc_exp:${jobId}`);
    if (!raw) {
      const cleanedKb = stripPermReqFromRows(cb.message?.reply_markup?.inline_keyboard);
      if (cleanedKb) {
        await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageReplyMarkup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, message_id: msgId, reply_markup: cleanedKb })
        }).catch(() => {});
      }
      await answerCb(cb.id, 'Already processed or expired.', true, env);
      return;
    }
    const rec = JSON.parse(raw);
    if (rec.permApproved || rec.permDenied || rec.permRequested) {
      if (!rec.msgId && msgId) rec.msgId = msgId;
      if (!rec.mirrorKbRows && Array.isArray(cb.message?.reply_markup?.inline_keyboard)) {
        rec.mirrorKbRows = cb.message.reply_markup.inline_keyboard;
      }
      const alreadyMsg = rec.permApproved
        ? 'Already moved to permanent storage!'
        : rec.permDenied
          ? 'Permanent storage request was already declined.'
          : 'Permanent storage request already sent to Owner.';
      const statusHtml = rec.permApproved
        ? `✅ <b>Moved to Permanent Storage (<code>${escapeHtml(GC_PERM_FOLDER_NAME)}</code>)</b> — 5-day auto-delete cancelled.`
        : rec.permDenied
          ? `❌ <b>Permanent Storage Declined</b> — File(s) remain in 5-day temporary storage and will auto-delete after 5 days.`
          : `⏳ <b>Permanent Storage Requested</b> by ${escapeHtml(rec.permRequesterName || 'User')} — awaiting Owner review.`;
      await updateGcMirrorPermMessage(rec, statusHtml, env, { approved: !!rec.permApproved });
      await answerCb(cb.id, alreadyMsg, true, env);
      return;
    }
    if (rec.totalSize > PERM_REQ_MAX_BYTES) {
      await answerCb(cb.id, 'Files larger than 50 GB cannot be moved to permanent storage.', true, env);
      return;
    }

    rec.permRequested = true;
    rec.permDenied = false;
    rec.permRequesterId = String(userId);
    rec.permRequesterName = cb.from.username ? `@${cb.from.username}` : (cb.from.first_name || 'User');
    if (!rec.chatId) rec.chatId = String(chatId);
    if (!rec.msgId && msgId) rec.msgId = msgId;
    if (!rec.mirrorKbRows && Array.isArray(cb.message?.reply_markup?.inline_keyboard)) {
      rec.mirrorKbRows = cb.message.reply_markup.inline_keyboard;
    }
    await getStore(env).put(`gc_exp:${jobId}`, JSON.stringify(rec));

    await updateGcMirrorPermMessage(
      rec,
      `⏳ <b>Permanent Storage Requested</b> by ${escapeHtml(rec.permRequesterName)} — awaiting Owner review.`,
      env
    );

    const fileLines = (rec.files || []).slice(0, 6).map(f =>
      `• <a href="${escapeHtml(f.link || 'https://drive.google.com')}">${escapeHtml(truncate(f.name || 'File', 42))}</a> (<code>${fmtBytes(f.size || 0)}</code>)`
    ).join('\n');
    const extraLine = (rec.files || []).length > 6 ? `\n<i>…and ${rec.files.length - 6} more</i>` : '';

    await sendMessage(
      getOwnerId(env),
      `<blockquote><b>Permanent Storage Request (gcusrfiles)</b></blockquote>\n\n` +
        `Chat  ·  <b>${escapeHtml(rec.chatTitle || String(rec.chatId))}</b> (<code>${escapeHtml(String(rec.chatId))}</code>)\n` +
        `Requested By  ·  ${escapeHtml(rec.permRequesterName)} (<code>${escapeHtml(String(userId))}</code>)\n` +
        `Total Size  ·  <code>${fmtBytes(rec.totalSize || 0)}</code>\n\n` +
        `${fileLines}${extraLine}\n\n` +
        `<i>Approve to move from ${escapeHtml(GC_TEMP_FOLDER_NAME)} → ${escapeHtml(GC_PERM_FOLDER_NAME)}?</i>`,
      env,
      {
        inline_keyboard: [[
          { text: `✅ Move to ${GC_PERM_FOLDER_NAME}`, callback_data: `perm_act:approve:${jobId}`, style: 'success' },
          { text: '❌ Deny', callback_data: `perm_act:deny:${jobId}`, style: 'danger' }
        ]]
      }
    );
    await answerCb(cb.id, 'Request sent to Owner!', false, env);
    return;
  }

  if (data.startsWith('perm_act:')) {
    if (!isOwner(userId, env)) {
      await answerCb(cb.id, 'Owner only.', true, env);
      return;
    }
    const [, act, jobId] = data.split(':');
    const raw = await getStore(env).get(`gc_exp:${jobId}`);
    if (!raw) {
      await answerCb(cb.id, 'Record expired or already handled.', true, env);
      await editMessage(chatId, msgId, `<blockquote><b>Request Expired</b>\n\nThis file record is no longer pending.</blockquote>`, env);
      return;
    }
    const rec = JSON.parse(raw);

    if (rec.permApproved || rec.permDenied) {
      await answerCb(cb.id, 'Already handled.', true, env);
      await editMessage(
        chatId,
        msgId,
        rec.permApproved
          ? `<blockquote><b>Already Approved</b>\n\nMoved to <code>${escapeHtml(GC_PERM_FOLDER_NAME)}</code>.</blockquote>`
          : `<blockquote><b>Already Declined</b>\n\nFiles remain in 5-day temporary storage.</blockquote>`,
        env
      );
      return;
    }

    if (act === 'deny') {
      rec.permRequested = false;
      rec.permDenied = true;
      await getStore(env).put(`gc_exp:${jobId}`, JSON.stringify(rec));
      await answerCb(cb.id, 'Declined', false, env);
      await editMessage(chatId, msgId, `<blockquote><b>Permanent Request Declined</b>\n\nFiles will remain in 5-day temporary storage.</blockquote>`, env);
      await updateGcMirrorPermMessage(
        rec,
        `❌ <b>Permanent Storage Declined</b> — File(s) will remain in 5-day temporary storage and auto-delete after <b>5 days</b>. Use /login with your personal Google Drive for permanent storage.`,
        env
      );
      return;
    }

    const credUid = String(rec.credUserId || getOwnerId(env));
    const accessToken = await getValidAccessToken(credUid, env);
    if (!accessToken) {
      await answerCb(cb.id, 'Owner Drive token expired. Run /login.', true, env);
      return;
    }
    const permFolder = await ensureOwnerDriveFolder(accessToken, 'gc_perm_folder', GC_PERM_FOLDER_NAME, env);
    if (!permFolder?.folderId) {
      await answerCb(cb.id, 'Could not find/create gcusrfiles folder.', true, env);
      return;
    }

    let movedCount = 0;
    for (const f of rec.files || []) {
      if (f?.id) {
        const ok = await moveDriveItemToFolder(accessToken, f.id, permFolder.folderId);
        if (ok) movedCount++;
      }
    }

    if (!movedCount) {
      await answerCb(cb.id, 'Could not move files (maybe already deleted).', true, env);
      return;
    }

    rec.permApproved = true;
    await getStore(env).delete(`gc_exp:${jobId}`);
    const idx = await getGcExpIndex(env);
    if (idx.includes(jobId)) {
      await saveGcExpIndex(idx.filter(id => id !== jobId), env);
    }

    await answerCb(cb.id, `Moved ${movedCount} item(s) to ${GC_PERM_FOLDER_NAME}!`, false, env);
    await editMessage(
      chatId,
      msgId,
      `<blockquote><b>Moved to Permanent Storage ✓</b></blockquote>\n\n` +
        `Folder  ·  <code>${escapeHtml(GC_PERM_FOLDER_NAME)}</code>\n` +
        `Items Moved  ·  <code>${movedCount}</code>`,
      env
    );
    await updateGcMirrorPermMessage(
      rec,
      `✅ <b>Moved to Permanent Storage (<code>${escapeHtml(GC_PERM_FOLDER_NAME)}</code>)</b> — 5-day auto-delete cancelled.`,
      env,
      { approved: true, permFolderUrl: permFolder.folderUrl || '' }
    );
    return;
  }

  if (data.startsWith('fb_')) {
    const bRaw = await getStore(env).get(`browser:${userId}`);
    if (!bRaw && data !== 'fb_close' && !data.startsWith('fb_back:')) {
      await answerCb(cb.id, 'Session expired. Run /setdldir again.', true, env);
      return;
    }
    const bState = bRaw ? JSON.parse(bRaw) : null;

    if (data === 'fb_close') {
      await clearMatchingPrompt(chatId, userId, env, p => p.type === 'mkdir');
      await deleteMessage(chatId, msgId, env);
      await answerCb(cb.id, 'Closed', false, env);
      return;
    }
    if (data === 'fb_noop') {
      await answerCb(cb.id, '', false, env);
      return;
    }
    if (data.startsWith('fb_open:')) {
      const idx = parseInt(data.split(':')[1], 10);
      const item = bState.items[idx];
      if (!item || !item.isFolder) {
        await answerCb(cb.id, 'Not a folder', false, env);
        return;
      }
      await answerCb(cb.id, `Opening ${item.name}`, false, env);
      await openFolderBrowser(chatId, userId, item.id, msgId, bState.returnTaskId, env, 0, bState.threadId || threadId);
      return;
    }
    if (data.startsWith('fb_file:')) {
      const idx = parseInt(data.split(':')[1], 10);
      const item = bState.items[idx];
      if (item) {
        await answerCb(cb.id, `${item.name} (${fmtBytes(item.size)})`, true, env);
      }
      return;
    }
    if (data.startsWith('fb_page:')) {
      const nextPage = parseInt(data.split(':')[1], 10);
      await answerCb(cb.id, `Page ${nextPage + 1}`, false, env);
      await renderFolderBrowserPage(chatId, userId, bState, nextPage, msgId, env);
      return;
    }
    if (data === 'fb_up') {
      await answerCb(cb.id, 'Parent folder', false, env);
      await openFolderBrowser(chatId, userId, bState.parentId || 'root', msgId, bState.returnTaskId, env, 0, bState.threadId || threadId);
      return;
    }
    if (data === 'fb_mkdir') {
      await getStore(env).put(
        promptKey(chatId, userId),
        JSON.stringify({
          type: 'mkdir',
          parentId: bState.currentId,
          parentName: bState.currentName,
          browserMsgId: msgId,
          returnTaskId: bState.returnTaskId,
          threadId: bState.threadId || threadId || null
        }),
        { expirationTtl: 600 }
      );
      await answerCb(cb.id, 'Send new folder name', false, env);
      const view = buildMkdirPromptView(bState.currentName, bState.returnTaskId);
      await editMessage(chatId, msgId, view.text, env, view.kb);
      return;
    }
    if (data === 'fb_mkdir_cancel') {
      await clearMatchingPrompt(chatId, userId, env, p => p.type === 'mkdir');
      await answerCb(cb.id, 'Cancelled', false, env);
      await renderFolderBrowserPage(chatId, userId, bState, bState.page || 0, msgId, env);
      return;
    }
    if (data === 'fb_sel') {
      const profile = await getUserProfile(userId, env);
      if (profile) {
        profile.folderId = bState.currentId;
        profile.folderName = bState.currentName;
        await saveUserProfile(userId, profile, env);
      }

      if (bState.returnTaskId) {
        const tRaw = await getStore(env).get(`task:${bState.returnTaskId}`);
        if (tRaw) {
          const task = JSON.parse(tRaw);
          if (await canControlRecord(task, userId, env)) {
            task.dest = 'gdrive';
            task.hasDrive = true;
            task.driveFolderId = bState.currentId;
            task.driveFolderName = bState.currentName;
            task.folderId = bState.currentId;
            task.folderName = bState.currentName;
            if (!task.batch) {
              const accessToken = await getValidAccessToken(userId, env);
              if (accessToken) {
                const ex = await findDriveExisting(accessToken, task.folderId, task.customName || task.detectedName);
                task.duplicateExists = ex.length > 0;
              }
            }
            await getStore(env).put(`task:${task.taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
            await answerCb(cb.id, `Folder: ${bState.currentName}`, false, env);
            await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
            return;
          }
        }
      }

      await answerCb(cb.id, `Selected: ${bState.currentName}`, false, env);
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Upload Directory Updated</b></blockquote>\n\n` +
          `Destination  ·  ${escapeHtml(bState.currentName)}\n\n` +
          `Change anytime  ·  /setdldir`,
        env
      );
      return;
    }
    if (data.startsWith('fb_back:')) {
      const tid = data.split(':')[1];
      await clearMatchingPrompt(chatId, userId, env, p => p.returnTaskId === tid || p.taskId === tid || p.browserMsgId === msgId);
      const tRaw = await getStore(env).get(`task:${tid}`);
      if (tRaw) {
        const task = JSON.parse(tRaw);
        if (await canControlRecord(task, userId, env)) {
          await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
        }
      }
      await answerCb(cb.id, 'Returned to task', false, env);
      return;
    }
  }

  if (data === 'gh_login_cancel') {
    await clearMatchingPrompt(chatId, userId, env, p => p.type === 'gh_pat');
    await answerCb(cb.id, 'Cancelled', false, env);
    await editMessage(chatId, msgId, `<blockquote><b>GitHub Authentication Cancelled</b></blockquote>\n\nRun /ghlogin anytime to connect.`, env);
    return;
  }

  if (data === 'gh_login_repo') {
    await answerCb(cb.id, 'Loading repositories...', false, env);
    await getStore(env).delete(promptKey(chatId, userId));
    await openGhRepoBrowser(chatId, userId, msgId, null, env, 0, threadId);
    return;
  }

  if (data === 'gh_login_disconnect') {
    await getStore(env).delete(promptKey(chatId, userId));
    const stored = await getUserProfile(userId, env);
    if (stored) {
      if (hasDriveAuth(stored)) {
        stored.ghPat = '';
        stored.ghUser = '';
        stored.ghScopes = '';
        stored.ghRepo = '';
        if (stored.defaultDest === 'ghrelease') stored.defaultDest = 'gdrive';
        await saveUserProfile(userId, stored, env);
      } else {
        await getStore(env).delete(`user:${userId}`);
      }
    }
    await answerCb(cb.id, 'GitHub disconnected', false, env);
    await editMessage(chatId, msgId, `<blockquote><b>GitHub Disconnected</b>\n\nYour PAT has been removed. Use /ghlogin anytime to reconnect.</blockquote>`, env);
    return;
  }

  if (data.startsWith('ghr_')) {
    const raw = await getStore(env).get(`ghbrowser:${userId}`);
    if (!raw && data !== 'ghr_close' && !data.startsWith('ghr_back:')) {
      await answerCb(cb.id, 'Repository picker expired. Open Select Repo again.', true, env);
      return;
    }
    const gState = raw ? JSON.parse(raw) : null;

    if (data === 'ghr_noop') {
      await answerCb(cb.id, '', false, env);
      return;
    }
    if (data === 'ghr_close') {
      await clearMatchingPrompt(chatId, userId, env, p => p.type === 'gh_repo_manual');
      await getStore(env).delete(`ghbrowser:${userId}`);
      await deleteMessage(chatId, msgId, env);
      await answerCb(cb.id, 'Closed', false, env);
      return;
    }
    if (data.startsWith('ghr_page:')) {
      const nextPage = parseInt(data.split(':')[1], 10);
      await answerCb(cb.id, `Page ${nextPage + 1}`, false, env);
      await renderGhRepoBrowserPage(chatId, userId, gState, nextPage, msgId, env);
      return;
    }
    if (data === 'ghr_manual') {
      await getStore(env).put(
        promptKey(chatId, userId),
        JSON.stringify({
          type: 'gh_repo_manual',
          browserMsgId: msgId,
          returnTaskId: gState.returnTaskId,
          threadId: gState.threadId || threadId || null
        }),
        { expirationTtl: 600 }
      );
      await answerCb(cb.id, 'Send owner/repo', false, env);
      const view = buildGhRepoManualView(gState.returnTaskId);
      await editMessage(chatId, msgId, view.text, env, view.kb);
      return;
    }
    if (data === 'ghr_manual_cancel') {
      await clearMatchingPrompt(chatId, userId, env, p => p.type === 'gh_repo_manual');
      await answerCb(cb.id, 'Cancelled', false, env);
      await renderGhRepoBrowserPage(chatId, userId, gState, gState.page || 0, msgId, env);
      return;
    }
    if (data.startsWith('ghr_sel:')) {
      const idx = parseInt(data.split(':')[1], 10);
      const repo = gState.repos[idx];
      if (!repo) {
        await answerCb(cb.id, 'Repository not found', true, env);
        return;
      }
      const profile = await getUserProfile(userId, env);
      if (profile) {
        profile.ghRepo = repo.fullName;
        await saveUserProfile(userId, profile, env);
      }

      if (gState.returnTaskId) {
        const tRaw = await getStore(env).get(`task:${gState.returnTaskId}`);
        if (tRaw) {
          const task = JSON.parse(tRaw);
          if (await canControlRecord(task, userId, env)) {
            task.dest = 'ghrelease';
            task.hasGithub = true;
            task.ghUser = profile?.ghUser || task.ghUser;
            task.ghRepo = repo.fullName;
            task.folderId = '';
            task.folderName = repo.fullName;
            task.share = false;
            task.duplicateExists = false;
            await getStore(env).put(`task:${task.taskId}`, JSON.stringify(task), { expirationTtl: 7200 });
            await answerCb(cb.id, `Repo: ${repo.fullName}`, false, env);
            await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
            return;
          }
        }
      }

      await answerCb(cb.id, `Default Repo: ${repo.fullName}`, false, env);
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Default GitHub Repository Updated</b></blockquote>\n\n` +
          `Repository  ·  <code>${escapeHtml(repo.fullName)}</code>\n\n` +
          `Change anytime  ·  /ghlogin`,
        env
      );
      return;
    }
    if (data.startsWith('ghr_back:')) {
      const tid = data.split(':')[1];
      await clearMatchingPrompt(chatId, userId, env, p => p.returnTaskId === tid || p.taskId === tid || p.browserMsgId === msgId);
      const tRaw = await getStore(env).get(`task:${tid}`);
      if (tRaw) {
        const task = JSON.parse(tRaw);
        if (await canControlRecord(task, userId, env)) {
          await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
        }
      }
      await answerCb(cb.id, 'Returned to task', false, env);
      return;
    }
  }

  if (data.startsWith('ghrel_')) {
    const parts = data.split(':');
    const action = parts[0];
    const tid = parts[1];
    const arg = parts[2] || '';
    const tRaw = await getStore(env).get(`task:${tid}`);
    if (!tRaw) {
      await answerCb(cb.id, 'Task session expired.', true, env);
      return;
    }
    const task = JSON.parse(tRaw);
    if (!(await canControlRecord(task, userId, env))) {
      await answerCb(cb.id, 'Only the task initiator can configure this release.', true, env);
      return;
    }

    if (action === 'ghrel_step') {
      await answerCb(cb.id, '', false, env);
      await openGhReleaseWizard(task, arg || 'tag', env, msgId);
      return;
    }
    if (action === 'ghrel_auto') {
      if (arg === 'tag') {
        task.ghTag = task.ghTag || defaultGhAutoTag();
        await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
        await answerCb(cb.id, `Tag: ${task.ghTag}`, false, env);
        await openGhReleaseWizard(task, 'title', env, msgId);
        return;
      }
      if (arg === 'title') {
        task.ghTitle = task.ghTitle || task.customName || task.detectedName || task.ghTag || defaultGhAutoTag();
        await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
        await answerCb(cb.id, 'Using default title', false, env);
        await openGhReleaseWizard(task, 'notes', env, msgId);
        return;
      }
      if (arg === 'skipnotes') {
        task.ghNotes = '';
        task.ghGenerateNotes = false;
        await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
        await answerCb(cb.id, 'Notes skipped', false, env);
        await openGhReleaseWizard(task, 'confirm', env, msgId);
        return;
      }
      if (arg === 'gennotes') {
        task.ghNotes = '';
        task.ghGenerateNotes = true;
        await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
        await answerCb(cb.id, 'Auto-generated notes selected', false, env);
        await openGhReleaseWizard(task, 'confirm', env, msgId);
        return;
      }
    }
    if (action === 'ghrel_pre') {
      task.ghPrerelease = !task.ghPrerelease;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await answerCb(cb.id, `Pre-release: ${task.ghPrerelease ? 'ON' : 'OFF'}`, false, env);
      await openGhReleaseWizard(task, 'confirm', env, msgId);
      return;
    }
    if (action === 'ghrel_draft') {
      task.ghDraft = !task.ghDraft;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await answerCb(cb.id, `Draft: ${task.ghDraft ? 'ON' : 'OFF'}`, false, env);
      await openGhReleaseWizard(task, 'confirm', env, msgId);
      return;
    }
    if (action === 'ghrel_launch') {
      await getStore(env).delete(promptKey(chatId, userId));
      task.ghTag = task.ghTag || defaultGhAutoTag();
      task.ghTitle = task.ghTitle || task.customName || task.detectedName || task.ghTag;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await answerCb(cb.id, 'Starting GitHub Release upload...', false, env);
      await launchMirrorTask(task, env);
      return;
    }
  }

  if (data.startsWith('gcl_dl:') || data.startsWith('gcl_ign:')) {
    const isDl = data.startsWith('gcl_dl:');
    const promptId = data.split(':')[1];
    const raw = await getStore(env).get(`gc_link:${promptId}`);
    if (!raw) {
      await answerCb(cb.id, 'Link prompt expired.', true, env);
      if (!isDl) await deleteMessage(chatId, msgId, env).catch(() => {});
      return;
    }
    const rec = JSON.parse(raw);
    const allowed =
      String(rec.userId) === String(userId) ||
      isOwner(userId, env) ||
      (await isAdmin(userId, env)) ||
      (await isTelegramGroupAdmin(chatId, userId, env));
    if (!allowed) {
      await answerCb(cb.id, 'Only the link sender or a group/bot admin can choose.', true, env);
      return;
    }
    await getStore(env).delete(`gc_link:${promptId}`);
    if (!isDl) {
      await answerCb(cb.id, 'Ignored', false, env);
      const del = await deleteMessage(chatId, msgId, env).catch(() => null);
      if (!del?.ok) {
        await editMessage(chatId, msgId, `<i>Ignored.</i>`, env).catch(() => {});
      }
      return;
    }
    await answerCb(cb.id, 'Starting...', false, env);
    const uname = cb.from.username || cb.from.first_name || 'User';
    const chatRecord = (rec.chatType || chatType) !== 'private' ? await getApprovedChat(chatId, env) : null;
    await startTaskFromUrls(chatId, userId, uname, rec.replyToMsgId || msgId, rec.urls, env, {
      editMsgId: msgId,
      chatType: rec.chatType || chatType,
      chatRecord,
      threadId: rec.threadId || threadId
    });
    return;
  }

  if (data.startsWith('tm_try_yt:')) {
    const retryId = data.split(':')[1];
    const rRaw = await getStore(env).get(`retry:${retryId}`);
    if (!rRaw) {
      await answerCb(cb.id, 'Link expired. Send the URL with /yt.', true, env);
      return;
    }
    const rData = JSON.parse(rRaw);
    if (!(await canControlRecord(rData, userId, env))) {
      await answerCb(cb.id, 'You can only retry your own link.', true, env);
      return;
    }
    await getStore(env).delete(`retry:${retryId}`);
    await answerCb(cb.id, 'Switching to yt-dlp mode...', false, env);
    const uname = cb.from.username || cb.from.first_name || 'User';
    const chatRecord = chatType !== 'private' ? await getApprovedChat(chatId, env) : null;
    await startTaskFromUrls(chatId, userId, uname, rData.replyToMsgId || msgId, [rData.url], env, {
      forceYtdl: true,
      editMsgId: msgId,
      chatType: rData.chatType || chatType,
      chatRecord,
      threadId: rData.threadId || threadId
    });
    return;
  }

  if (data.startsWith('probe_cancel:')) {
    const tid = data.split(':')[1];
    const tRaw = await getStore(env).get(`task:${tid}`);
    const jRaw = await getStore(env).get(`job:${tid}`);
    const rec = tRaw ? JSON.parse(tRaw) : (jRaw ? JSON.parse(jRaw) : null);
    if (rec && !(await canControlRecord(rec, userId, env))) {
      await answerCb(cb.id, 'You can only cancel your own task.', true, env);
      return;
    }
    if (jRaw) {
      const job = JSON.parse(jRaw);
      job.cancelled = true;
      job.status = 'cancelled';
      await getStore(env).put(`job:${tid}`, JSON.stringify(job), { expirationTtl: 600 });
    }
    if (tRaw) await getStore(env).delete(`task:${tid}`);
    await editMessage(chatId, msgId, `<blockquote><b>Task Cancelled</b></blockquote>`, env);
    await answerCb(cb.id, 'Cancelled', false, env);
    return;
  }

  if (data.startsWith('tm_')) {
    const parts = data.split(':');
    const action = parts[0];
    const tid = parts[1];
    const arg = parts[2];

    const tRaw = await getStore(env).get(`task:${tid}`);
    if (!tRaw) {
      await answerCb(cb.id, 'Task session expired.', true, env);
      return;
    }
    const task = JSON.parse(tRaw);
    if (!(await canControlRecord(task, userId, env))) {
      await answerCb(cb.id, 'You can only modify your own task.', true, env);
      return;
    }
    task.menuMsgId = msgId;
    if (cb.message?.photo) task.menuIsPhoto = true;

    if (action === 'tm_cancel') {
      await clearMatchingPrompt(chatId, userId, env, p => p.taskId === tid || p.returnTaskId === tid || p.menuMsgId === msgId);
      await getStore(env).delete(`task:${tid}`);
      const jRaw = await getStore(env).get(`job:${tid}`);
      if (jRaw) {
        const job = JSON.parse(jRaw);
        job.cancelled = true;
        job.status = 'cancelled';
        await getStore(env).put(`job:${tid}`, JSON.stringify(job), { expirationTtl: 600 });
      }
      if (!task.isChannel) {
        await bumpUserStats(task.userId || userId, { cancelled: 1 }, {}, env);
      }
      await editMessage(chatId, msgId, `<blockquote><b>Task Cancelled</b></blockquote>`, env);
      await answerCb(cb.id, 'Cancelled', false, env);
      return;
    }

    if (action === 'tm_back') {
      await clearMatchingPrompt(chatId, userId, env, p => p.taskId === tid || p.returnTaskId === tid || p.menuMsgId === msgId || p.browserMsgId === msgId);
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, 'Updated', false, env);
      return;
    }

    const promptSpec = TASK_PROMPT_ACTIONS[action];
    if (promptSpec) {
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await getStore(env).put(
        promptKey(chatId, userId),
        JSON.stringify({
          type: promptSpec.type,
          taskId: tid,
          menuMsgId: msgId,
          threadId: task.threadId || threadId || null
        }),
        { expirationTtl: 600 }
      );
      const view = buildTaskPromptView(promptSpec.type, task);
      await answerCb(cb.id, promptSpec.toast, false, env);
      await editMessage(chatId, msgId, view.text, env, view.kb);
      return;
    }

    if (action === 'tm_ytqual') {
      const { text, kb } = buildYtdlQualityMenu(task);
      await editMessage(chatId, msgId, text, env, kb);
      await answerCb(cb.id, 'Select quality', false, env);
      return;
    }

    if (action === 'tm_ytv') {
      const idx = parseInt(arg, 10);
      const variants = Array.isArray(task.ytVariants) ? task.ytVariants : [];
      const chosen = (!Number.isNaN(idx) && idx >= 0 && idx < variants.length) ? variants[idx] : null;
      if (!chosen) {
        await answerCb(cb.id, 'Variant unavailable — please pick again.', true, env);
        return;
      }
      task.ytQuality = String(chosen.tier || 'best');
      task.ytFormatId = String(chosen.formatId || '');
      task.ytFormatHasAudio = !!chosen.hasAudio;
      task.ytFormatLabel = String(chosen.btnLabel || `${chosen.tier}p`);
      task.fileSize = parseInt(chosen.sizeBytes || 0, 10) || 0;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Quality: ${task.ytFormatLabel}`, false, env);
      return;
    }

    if (action === 'tm_ytqset' && YT_QUALITY_LABELS[arg]) {
      task.ytQuality = arg;
      task.ytFormatId = '';
      task.ytFormatHasAudio = false;
      task.ytFormatLabel = '';
      if (arg === 'best') {
        task.fileSize = parseInt(task.ytBestSize || 0, 10) || 0;
      } else if (arg === 'flac' || arg === 'mp3') {
        task.fileSize = parseInt(task.ytAudioOptions?.[arg]?.sizeBytes || 0, 10) || 0;
      }
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Quality: ${ytQualityLabel(arg)}`, false, env);
      return;
    }

    if (action === 'tm_ytcont') {
      const curIdx = YT_CONTAINERS.indexOf(task.ytContainer || 'mp4');
      task.ytContainer = YT_CONTAINERS[(curIdx + 1) % YT_CONTAINERS.length];
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Container: ${ytContainerLabel(task.ytContainer)}`, false, env);
      return;
    }

    if (action === 'tm_ytsubs') {
      task.ytSubs = !task.ytSubs;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Subtitles: ${task.ytSubs ? 'ON' : 'OFF'}`, false, env);
      return;
    }

    if (action === 'tm_ytmeta') {
      task.ytMeta = task.ytMeta === false;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Metadata & Thumb: ${task.ytMeta ? 'ON' : 'OFF'}`, false, env);
      return;
    }

    if (action === 'tm_ytsb') {
      task.ytSponsorBlock = !task.ytSponsorBlock;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `SponsorBlock: ${task.ytSponsorBlock ? 'ON' : 'OFF'}`, false, env);
      return;
    }

    if (action === 'tm_ytpl') {
      task.ytPlaylist = task.ytPlaylist === 'all' ? 'single' : 'all';
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Playlist: ${task.ytPlaylist === 'all' ? 'All Items' : 'Single Video'}`, false, env);
      return;
    }

    if (action === 'tm_ext') {
      task.mode = task.mode === 'extract' ? 'normal' : 'extract';
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Extract: ${task.mode === 'extract' ? 'ON' : 'OFF'}`, false, env);
      return;
    }

    if (action === 'tm_zip') {
      task.mode = task.mode === 'zip' ? 'normal' : 'zip';
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Create ZIP: ${task.mode === 'zip' ? 'ON' : 'OFF'}`, false, env);
      return;
    }

    if (action === 'tm_share') {
      if (task.isSharedGcTemp) {
        await answerCb(cb.id, 'Shared GC links are always public.', false, env);
        return;
      }
      task.share = !task.share;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Share Link: ${task.share ? 'ON' : 'OFF'}`, false, env);
      return;
    }

    if (action === 'tm_confmenu') {
      const { text, kb } = buildConflictMenu(task);
      await editMessage(chatId, msgId, text, env, kb);
      await answerCb(cb.id, 'Duplicate Handling', false, env);
      return;
    }

    if (action === 'tm_confset' && ['rename', 'overwrite', 'skip'].includes(arg)) {
      task.conflict = arg;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Duplicate: ${conflictLabel(arg)}`, false, env);
      return;
    }

    if (action === 'tm_asdoc') {
      task.leechAsDoc = !task.leechAsDoc;
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Upload As: ${task.leechAsDoc ? 'Document' : 'Media (Auto)'}`, false, env);
      return;
    }

    if (action === 'tm_dest') {
      await clearMatchingPrompt(chatId, userId, env, p => p.taskId === tid || p.returnTaskId === tid || p.menuMsgId === msgId || p.browserMsgId === msgId);
      const profile = await getUserProfile(userId, env);
      const userHasDrive = hasDriveAuth(profile);
      const userHasGh = hasGithubAuth(profile);
      const canUseSharedGc = !!(task.chatType && task.chatType !== 'private' && task.driveFolderId && !userHasDrive);
      const driveName = userHasDrive
        ? (task.driveFolderName || profile?.folderName || 'My Drive')
        : (task.driveFolderName || task.folderName || GC_TEMP_FOLDER_NAME);
      const view = buildDestMenuView({
        currentDest: task.dest || 'gdrive',
        hasDrive: userHasDrive,
        canUseSharedGc,
        driveFolderName: driveName,
        hasGh: userHasGh,
        ghUser: profile?.ghUser || task.ghUser || '',
        ghRepo: task.ghRepo || profile?.ghRepo || '',
        onSelectPrefix: `tm_destset:${tid}:`,
        backCallback: `tm_back:${tid}`,
        title: 'Choose Destination'
      });
      await editMessage(chatId, msgId, view.text, env, view.kb);
      await answerCb(cb.id, 'Choose Destination', false, env);
      return;
    }

    if (action === 'tm_destset' && ['gdrive', 'gofile', 'telegram', 'ghrelease'].includes(arg)) {
      const profile = await getUserProfile(userId, env);
      const canUseSharedGc = !!(task.chatType && task.chatType !== 'private' && task.driveFolderId && !hasDriveAuth(profile));
      const userHasDrive = hasDriveAuth(profile);
      const userHasGh = hasGithubAuth(profile);

      if (arg === 'gdrive') {
        if (!userHasDrive && !canUseSharedGc) {
          const uname = cb.from.username || cb.from.first_name || 'User';
          const authUrl = await createOAuthUrl(chatId, userId, uname, env);
          await answerCb(cb.id, 'Connect Google Drive first', false, env);
          await editMessage(
            chatId,
            msgId,
            `<blockquote><b>Google Drive Not Connected</b></blockquote>\n\nConnect your Google Drive account to upload to Google Drive:`,
            env,
            {
              inline_keyboard: [
                [{ text: '▸ Connect Google Drive', url: authUrl, style: 'primary' }],
                [{ text: '↩ Back to Destinations', callback_data: `tm_dest:${tid}`, style: 'primary' }]
              ]
            }
          );
          return;
        }
        task.dest = 'gdrive';
        let authUrl = '';
        if (canUseSharedGc) {
          task.isSharedGcTemp = true;
          task.hasDrive = false;
          task.folderId = task.driveFolderId;
          task.folderName = task.driveFolderName || GC_TEMP_FOLDER_NAME;
          task.share = true;
          task.duplicateExists = false;
          const uname = cb.from.username || cb.from.first_name || 'User';
          authUrl = await createOAuthUrl(chatId, userId, uname, env);
        } else {
          task.hasDrive = true;
          task.isSharedGcTemp = false;
          task.credUserId = String(userId);
          task.folderId = task.driveFolderId || profile?.folderId || 'root';
          task.folderName = task.driveFolderName || profile?.folderName || 'My Drive';
          task.driveFolderId = task.folderId;
          task.driveFolderName = task.folderName;
          if (!task.batch) {
            const accessToken = await getValidAccessToken(userId, env);
            if (accessToken) {
              const ex = await findDriveExisting(accessToken, task.folderId, task.customName || task.detectedName);
              task.duplicateExists = ex.length > 0;
            }
          }
        }
        await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
        const view = buildGdriveConfirmView({
          folderName: task.folderName,
          duplicateExists: task.duplicateExists,
          isSharedGcTemp: task.isSharedGcTemp,
          authUrl,
          confirmCallback: `tm_back:${tid}`,
          changeCallback: `tm_dir:${tid}`,
          backCallback: `tm_dest:${tid}`
        });
        await editMessage(chatId, msgId, view.text, env, view.kb);
        await answerCb(cb.id, `Destination: ${task.isSharedGcTemp ? 'GC Drive (5d)' : 'Google Drive'}`, false, env);
        return;
      }

      if (arg === 'ghrelease') {
        if (!userHasGh) {
          await answerCb(cb.id, 'Connect GitHub first', false, env);
          await sendGhLoginScreen(chatId, userId, env, {
            editMsgId: msgId,
            returnTaskId: tid,
            backCallback: `tm_dest:${tid}`,
            threadId: task.threadId || threadId,
            isGroup: task.chatType !== 'private'
          });
          return;
        }
        if (userHasDrive && task.folderId && task.folderId !== '') {
          task.driveFolderId = task.folderId;
          task.driveFolderName = task.folderName || profile?.folderName || 'My Drive';
        }
        task.dest = 'ghrelease';
        task.isSharedGcTemp = false;
        task.hasGithub = true;
        task.ghUser = profile.ghUser;
        if (!task.ghRepo) task.ghRepo = profile.ghRepo || '';
        task.folderId = '';
        task.folderName = task.ghRepo || 'GitHub Release';
        task.share = false;
        task.duplicateExists = false;
        await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
        const view = buildGhReleaseConfirmView({
          ghUser: task.ghUser,
          ghRepo: task.ghRepo,
          confirmCallback: `tm_back:${tid}`,
          changeCallback: `tm_ghrepo:${tid}`,
          backCallback: `tm_dest:${tid}`
        });
        await editMessage(chatId, msgId, view.text, env, view.kb);
        await answerCb(cb.id, 'Destination: GitHub Release', false, env);
        return;
      }

      if (userHasDrive && task.folderId && task.folderId !== '') {
        task.driveFolderId = task.folderId;
        task.driveFolderName = task.folderName || profile?.folderName || 'My Drive';
      }
      if (arg === 'gofile') {
        task.dest = 'gofile';
        task.isSharedGcTemp = false;
        task.folderId = '';
        task.folderName = 'Gofile (Guest)';
        task.duplicateExists = false;
      } else if (arg === 'telegram') {
        task.dest = 'telegram';
        task.isSharedGcTemp = false;
        task.folderId = '';
        task.folderName = 'Telegram (Leech)';
        task.duplicateExists = false;
      }
      await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
      await editMessage(chatId, msgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await answerCb(cb.id, `Destination: ${arg === 'telegram' ? 'Telegram (Leech)' : 'Gofile (Temp)'}`, false, env);
      return;
    }

    if (action === 'tm_ghrepo') {
      const profile = await getUserProfile(userId, env);
      if (!hasGithubAuth(profile)) {
        await answerCb(cb.id, 'Connect GitHub first with /ghlogin', false, env);
        await sendGhLoginScreen(chatId, userId, env, {
          editMsgId: msgId,
          returnTaskId: tid,
          threadId: task.threadId || threadId,
          isGroup: task.chatType !== 'private'
        });
        return;
      }
      await answerCb(cb.id, 'Loading GitHub Repositories', false, env);
      await openGhRepoBrowser(chatId, userId, msgId, tid, env, 0, task.threadId || threadId);
      return;
    }

    if (action === 'tm_dir') {
      const profile = await getUserProfile(userId, env);
      if (!hasDriveAuth(profile)) {
        const uname = cb.from.username || cb.from.first_name || 'User';
        const authUrl = await createOAuthUrl(chatId, userId, uname, env);
        await answerCb(cb.id, 'Connect Google Drive first', false, env);
        await editMessage(
          chatId,
          msgId,
          `<blockquote><b>Google Drive Not Connected</b></blockquote>\n\nConnect your Google Drive account to choose a Drive folder:`,
          env,
          {
            inline_keyboard: [
              [{ text: '▸  Connect Google Drive', url: authUrl, style: 'primary' }],
              [{ text: '⛔ Cancel', callback_data: `tm_back:${tid}`, style: 'danger' }]
            ]
          }
        );
        return;
      }
      await answerCb(cb.id, 'Opening Folder Browser', false, env);
      await openFolderBrowser(chatId, userId, task.driveFolderId || task.folderId || 'root', msgId, tid, env, 0, task.threadId || threadId);
      return;
    }

    if (action === 'tm_info') {
      const rangeLine = task.isDrive
        ? `Transfer  ·  Server-Side / Drive API`
        : task.isTgMedia
          ? `Transfer  ·  Telegram MTProto (Kurigram)`
          : `Range I/O  ·  ${task.acceptRanges ? 'Supported (16x parallel)' : 'Single Stream'}`;
      const viaLine = task.resolvedVia ? `\n\nResolved  ·  ${escapeHtml(task.resolvedVia)}` : '';
      const dupLine = task.duplicateExists ? `\n\nDuplicate  ·  Exists in target folder` : '';
      const infoMsg =
        `<blockquote><b>Stream Metadata</b>\n\n` +
        `<code>${escapeHtml(task.detectedName)}</code></blockquote>\n\n` +
        `Size  ·  <code>${task.fileSize > 0 ? fmtBytes(task.fileSize) : 'Unknown'}</code>` +
        `${task.fileSize > 0 ? `  (<code>${task.fileSize.toLocaleString()} B</code>)` : ''}\n\n` +
        `MIME  ·  <code>${escapeHtml(task.contentType)}</code>\n\n` +
        `${rangeLine}${viaLine}${dupLine}`;
      await editMessage(chatId, msgId, infoMsg, env, {
        inline_keyboard: [[{ text: '↩ Back to Options', callback_data: `tm_back:${tid}`, style: 'primary' }]]
      });
      await answerCb(cb.id, 'Stream Metadata', false, env);
      return;
    }

    if (action === 'tm_nobtn') {
      await clearMatchingPrompt(chatId, userId, env, p => p.taskId === tid || p.returnTaskId === tid || p.menuMsgId === msgId);
      const stored = await getUserProfile(userId, env);
      const profile = getEffectiveProfile(userId, stored);
      profile.buttonMode = false;
      await saveUserProfile(userId, profile, env);
      await answerCb(cb.id, 'ButtonMode disabled. Starting...', false, env);
      await launchMirrorTask(task, env);
      return;
    }

    if (action === 'tm_start') {
      await clearMatchingPrompt(chatId, userId, env, p => p.taskId === tid || p.returnTaskId === tid || p.menuMsgId === msgId);
      if (task.dest === 'ghrelease') {
        const ghProfile = await getUserProfile(userId, env);
        if (!hasGithubAuth(ghProfile)) {
          await answerCb(cb.id, 'Connect GitHub first with /ghlogin', false, env);
          await sendGhLoginScreen(chatId, userId, env, {
            editMsgId: msgId,
            returnTaskId: tid,
            threadId: task.threadId || threadId,
            isGroup: task.chatType !== 'private'
          });
          return;
        }
        task.ghUser = ghProfile.ghUser;
        if (!task.ghRepo) task.ghRepo = ghProfile.ghRepo || '';
        if (!task.ghRepo) {
          await answerCb(cb.id, 'Select a target repository first', false, env);
          await openGhRepoBrowser(chatId, userId, msgId, tid, env, 0, task.threadId || threadId);
          return;
        }
        await getStore(env).put(`task:${tid}`, JSON.stringify(task), { expirationTtl: 7200 });
        await answerCb(cb.id, 'Configure release details', false, env);
        await openGhReleaseWizard(task, 'tag', env, msgId);
        return;
      }
      await answerCb(cb.id, 'Starting...', false, env);
      await launchMirrorTask(task, env);
      return;
    }
  }

  if (data.startsWith('st_')) {
    const [action, jobId] = data.split(':');
    const jr = await getStore(env).get(`job:${jobId}`);
    const job = jr ? JSON.parse(jr) : null;

    if (action === 'st_ref') {
      await answerCb(cb.id, 'Live telemetry updates every 2.5s automatically.', false, env);
      return;
    }

    if (job && !(await canControlRecord(job, userId, env))) {
      await answerCb(cb.id, 'You can only control your own task.', true, env);
      return;
    }

    if (action === 'st_close') {
      await deleteMessage(chatId, msgId, env);
      if (job) {
        job.messageId = '';
        await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 25200 });
      }
      await answerCb(cb.id, 'Closed — use /tasks to reopen', false, env);
      return;
    }
    if (action === 'st_cancel') {
      await answerCb(cb.id, 'Stopping task...', false, env);
      await cancelActiveJob(chatId, userId, jobId, env, threadId);
      return;
    }
  }

  if (data.startsWith('tg_dec:')) {
    const [, jobId, choice] = data.split(':');
    if (choice !== 'lt2gb' && choice !== 'skip') {
      await answerCb(cb.id, 'Unknown option.', true, env);
      return;
    }
    const jr = await getStore(env).get(`job:${jobId}`);
    if (!jr) {
      await answerCb(cb.id, 'Task already finished or expired.', true, env);
      return;
    }
    const job = JSON.parse(jr);
    if (!(await canControlRecord(job, userId, env))) {
      await answerCb(cb.id, 'You can only control your own task.', true, env);
      return;
    }
    job.tgDecision = choice;
    await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 25200 });
    await answerCb(
      cb.id,
      choice === 'lt2gb' ? 'Uploading < 2 GB files to Telegram...' : 'Skipping Telegram upload...',
      false,
      env
    );
    await editMessage(
      chatId,
      msgId,
      choice === 'lt2gb'
        ? `<blockquote><b>Telegram Media Upload</b>\n\nConfirmed: uploading files under 2 GB to this chat and skipping oversized files.</blockquote>`
        : `<blockquote><b>Telegram Media Upload Skipped</b>\n\nSkipped Telegram media upload. Continuing standard mirror upload...</blockquote>`,
      env
    );
    return;
  }

  if (data === 'hist_clear') {
    await getStore(env).delete(`history:${userId}`);
    await answerCb(cb.id, 'History cleared', false, env);
    await sendHistory(chatId, userId, msgId, env, threadId);
    return;
  }

  if (data.startsWith('cfg_')) {
    const stored = await getUserProfile(userId, env);
    const profile = getEffectiveProfile(userId, stored);
    if (data === 'cfg_toggle_dest') {
      await clearMatchingPrompt(chatId, userId, env, p => p.backCallback === 'cfg_toggle_dest' || p.menuMsgId === msgId);
      const userHasDrive = hasDriveAuth(stored);
      const userHasGh = hasGithubAuth(stored);
      const view = buildDestMenuView({
        currentDest: profile.defaultDest || 'gofile',
        hasDrive: userHasDrive,
        canUseSharedGc: false,
        driveFolderName: profile.folderName || 'My Drive',
        hasGh: userHasGh,
        ghUser: profile.ghUser || '',
        ghRepo: profile.ghRepo || '',
        onSelectPrefix: 'cfg_destset:',
        backCallback: 'cfg_back',
        title: 'Choose Default Destination'
      });
      await editMessage(chatId, msgId, view.text, env, view.kb);
      await answerCb(cb.id, 'Default Destination', false, env);
      return;
    }
    if (data.startsWith('cfg_destset:')) {
      const val = data.split(':')[1];
      if (val === 'gdrive') {
        if (!hasDriveAuth(stored)) {
          const uname = cb.from.username || cb.from.first_name || 'User';
          const authUrl = await createOAuthUrl(chatId, userId, uname, env);
          await answerCb(cb.id, 'Connect Google Drive first', false, env);
          await editMessage(
            chatId,
            msgId,
            `<blockquote><b>Google Drive Not Connected</b></blockquote>\n\nConnect your Google Drive account to use Google Drive as your default destination:`,
            env,
            {
              inline_keyboard: [
                [{ text: '▸ Connect Google Drive', url: authUrl, style: 'primary' }],
                [{ text: '↩ Back to Destinations', callback_data: 'cfg_toggle_dest', style: 'primary' }]
              ]
            }
          );
          return;
        }
        profile.defaultDest = 'gdrive';
        await saveUserProfile(userId, profile, env);
        const view = buildGdriveConfirmView({
          folderName: profile.folderName || 'My Drive',
          isSettings: true,
          confirmCallback: 'cfg_back',
          changeCallback: 'cfg_dir',
          backCallback: 'cfg_toggle_dest'
        });
        await editMessage(chatId, msgId, view.text, env, view.kb);
        await answerCb(cb.id, 'Default Dest: Google Drive', false, env);
        return;
      }
      if (val === 'ghrelease') {
        if (!hasGithubAuth(stored)) {
          await answerCb(cb.id, 'Connect GitHub first', false, env);
          await sendGhLoginScreen(chatId, userId, env, { editMsgId: msgId, backCallback: 'cfg_toggle_dest', threadId });
          return;
        }
        profile.defaultDest = 'ghrelease';
        await saveUserProfile(userId, profile, env);
        const view = buildGhReleaseConfirmView({
          ghUser: profile.ghUser,
          ghRepo: profile.ghRepo,
          isSettings: true,
          confirmCallback: 'cfg_back',
          changeCallback: 'cfg_ghrepo',
          backCallback: 'cfg_toggle_dest'
        });
        await editMessage(chatId, msgId, view.text, env, view.kb);
        await answerCb(cb.id, 'Default Dest: GitHub Release', false, env);
        return;
      }
      if (val === 'gofile' || val === 'telegram') {
        profile.defaultDest = val;
        await saveUserProfile(userId, profile, env);
        await answerCb(cb.id, `Default Dest: ${val === 'telegram' ? 'Telegram (Leech)' : 'Gofile (Temp)'}`, false, env);
        await sendSettingsMenu(chatId, userId, profile, msgId, env, threadId);
        return;
      }
    }
    if (data === 'cfg_ghrepo') {
      if (!hasGithubAuth(stored)) {
        await answerCb(cb.id, 'Connect GitHub first with /ghlogin', false, env);
        await sendGhLoginScreen(chatId, userId, env, { editMsgId: msgId, backCallback: 'cfg_back', threadId });
        return;
      }
      await answerCb(cb.id, 'Loading GitHub repositories...', false, env);
      await openGhRepoBrowser(chatId, userId, msgId, null, env, 0, threadId);
      return;
    }
    if (data === 'cfg_toggle_asdoc') {
      profile.leechAsDoc = !profile.leechAsDoc;
      await saveUserProfile(userId, profile, env);
      await answerCb(cb.id, `Leech As: ${profile.leechAsDoc ? 'Document' : 'Media (Auto)'}`, false, env);
      await sendSettingsMenu(chatId, userId, profile, msgId, env, threadId);
      return;
    }
    if (data === 'cfg_toggle_btn') {
      profile.buttonMode = !profile.buttonMode;
      await saveUserProfile(userId, profile, env);
      await answerCb(cb.id, `ButtonMode: ${profile.buttonMode ? 'ON' : 'OFF'}`, false, env);
      await sendSettingsMenu(chatId, userId, profile, msgId, env, threadId);
      return;
    }
    if (data === 'cfg_toggle_share') {
      profile.autoShare = !profile.autoShare;
      await saveUserProfile(userId, profile, env);
      await answerCb(cb.id, `Auto Share: ${profile.autoShare ? 'ON' : 'OFF'}`, false, env);
      await sendSettingsMenu(chatId, userId, profile, msgId, env, threadId);
      return;
    }
    if (data === 'cfg_conf_menu') {
      const cur = profile.conflict || 'rename';
      const mark = (v, l) => (cur === v ? `✓ ${l}` : l);
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Default Duplicate Policy</b></blockquote>\n\n` +
          `Choose what happens when a file with the same name already exists in your Drive folder:`,
        env,
        {
          inline_keyboard: [
            [
              { text: mark('rename', 'Rename (Keep Both)'), callback_data: 'cfg_conf:rename', style: cur === 'rename' ? 'success' : undefined },
              { text: mark('overwrite', 'Overwrite'), callback_data: 'cfg_conf:overwrite', style: cur === 'overwrite' ? 'success' : undefined }
            ],
            [
              { text: mark('skip', 'Skip'), callback_data: 'cfg_conf:skip', style: cur === 'skip' ? 'success' : undefined },
              { text: '↩ Back', callback_data: 'cfg_back', style: 'primary' }
            ]
          ]
        }
      );
      await answerCb(cb.id, 'Duplicate Policy', false, env);
      return;
    }
    if (data.startsWith('cfg_conf:')) {
      const val = data.split(':')[1];
      if (['rename', 'overwrite', 'skip'].includes(val)) {
        profile.conflict = val;
        await saveUserProfile(userId, profile, env);
        await answerCb(cb.id, `Duplicate: ${conflictLabel(val)}`, false, env);
      }
      await sendSettingsMenu(chatId, userId, profile, msgId, env, threadId);
      return;
    }
    if (data === 'cfg_back') {
      await clearMatchingPrompt(chatId, userId, env, p => p.backCallback === 'cfg_back' || p.menuMsgId === msgId);
      await answerCb(cb.id, 'Preferences', false, env);
      await sendSettingsMenu(chatId, userId, profile, msgId, env, threadId);
      return;
    }
    if (data === 'cfg_yt_menu') {
      const q = profile.ytQuality || 'best';
      const c = profile.ytContainer || 'mp4';
      const qBtn = (val, label) => ({
        text: q === val ? `✓ ${label}` : label,
        callback_data: `cfg_ytq:${val}`,
        style: q === val ? 'success' : undefined
      });
      const cBtn = (val, label) => ({
        text: c === val ? `✓ ${label}` : label,
        callback_data: `cfg_ytc:${val}`,
        style: c === val ? 'primary' : undefined
      });
      await editMessage(
        chatId,
        msgId,
        `<blockquote><b>Default Media (yt-dlp) Settings</b></blockquote>\n\n` +
          `Quality  ·  <code>${ytQualityLabel(q)}</code>\n` +
          `Container  ·  <code>${ytContainerLabel(c)}</code>`,
        env,
        {
          inline_keyboard: [
            [qBtn('best', 'Best Video'), qBtn('2160', '4K'), qBtn('1440', '2K')],
            [qBtn('1080', '1080p'), qBtn('720', '720p'), qBtn('480', '480p')],
            [qBtn('240', '240p'), qBtn('flac', 'FLAC'), qBtn('mp3', '320kbps MP3')],
            [cBtn('mp4', 'MP4'), cBtn('mkv', 'MKV'), cBtn('auto', 'Auto')],
            [{ text: '↩ Back', callback_data: 'cfg_back', style: 'primary' }]
          ]
        }
      );
      await answerCb(cb.id, 'Media Defaults', false, env);
      return;
    }
    if (data.startsWith('cfg_ytq:')) {
      const val = data.split(':')[1];
      if (YT_QUALITY_LABELS[val]) {
        profile.ytQuality = val;
        await saveUserProfile(userId, profile, env);
        await answerCb(cb.id, `Default Quality: ${ytQualityLabel(val)}`, false, env);
      }
      await sendSettingsMenu(chatId, userId, profile, msgId, env, threadId);
      return;
    }
    if (data.startsWith('cfg_ytc:')) {
      const val = data.split(':')[1];
      if (YT_CONTAINERS.includes(val)) {
        profile.ytContainer = val;
        await saveUserProfile(userId, profile, env);
        await answerCb(cb.id, `Default Container: ${ytContainerLabel(val)}`, false, env);
      }
      await sendSettingsMenu(chatId, userId, profile, msgId, env, threadId);
      return;
    }
    if (data === 'cfg_dir') {
      if (!hasDriveAuth(stored)) {
        const uname = cb.from.username || cb.from.first_name || 'User';
        const authUrl = await createOAuthUrl(chatId, userId, uname, env);
        await answerCb(cb.id, 'Connect Google Drive first', false, env);
        await editMessage(
          chatId,
          msgId,
          `<blockquote><b>Google Drive Not Connected</b></blockquote>\n\nConnect your Google Drive account first to browse Drive folders:`,
          env,
          {
            inline_keyboard: [
              [{ text: '▸  Connect Google Drive', url: authUrl, style: 'primary' }],
              [{ text: '↩ Back', callback_data: 'cfg_back', style: 'primary' }]
            ]
          }
        );
        return;
      }
      await answerCb(cb.id, 'Opening directory browser', false, env);
      await openFolderBrowser(chatId, userId, profile.folderId || 'root', msgId, null, env, 0, threadId);
      return;
    }
  }
}

// ============================================================================
// PRE-FLIGHT SPACE VERIFICATION, DIRECT DRIVE COPY & WORKFLOW LAUNCH
// ============================================================================

async function launchMirrorTask(task, env) {
  const { chatId, userId, taskId, menuMsgId } = task;
  const credUserId = String(task.credUserId || userId);
  const dest = ['gofile', 'telegram', 'ghrelease'].includes(task.dest) ? task.dest : 'gdrive';
  const isGofile = dest === 'gofile';
  const isLeech = dest === 'telegram';
  const isGhRelease = dest === 'ghrelease';
  const needsDrive = !isGofile && !isLeech && !isGhRelease;

  let ghProfile = null;
  if (isGhRelease) {
    ghProfile = await getUserProfile(userId, env);
    if (!hasGithubAuth(ghProfile)) {
      await editMessage(
        chatId,
        menuMsgId,
        `<blockquote><b>GitHub Not Connected</b>\n\nPlease connect your GitHub PAT with /ghlogin first.</blockquote>`,
        env
      );
      return;
    }
    if (!task.ghRepo) task.ghRepo = ghProfile.ghRepo || '';
    if (!task.ghRepo) {
      await openGhRepoBrowser(chatId, userId, menuMsgId, taskId, env, 0, task.threadId || null);
      return;
    }
  }

  const accessToken = needsDrive ? await getValidAccessToken(credUserId, env) : null;

  if (needsDrive && !accessToken) {
    await editMessage(
      chatId,
      menuMsgId,
      task.isSharedGcTemp
        ? `<blockquote><b>Owner Drive Unavailable</b>\n\nThe bot owner needs to reconnect Google Drive with /login.</blockquote>`
        : `<blockquote><b>Session Expired</b>\n\nPlease reconnect your Google Drive with /login.</blockquote>`,
      env
    );
    return;
  }

  const quota = (needsDrive && accessToken) ? await getDriveQuota(accessToken) : null;
  const fileSize = task.fileSize || 0;

  if (needsDrive && !task.batch && fileSize > 0 && quota && quota.free !== Infinity && fileSize > quota.free) {
    const msg =
      `<blockquote><b>Insufficient Drive Storage</b>\n\n` +
      `<code>${escapeHtml(task.customName || task.detectedName)}</code></blockquote>\n\n` +
      `Required  ·  <code>${fmtBytes(fileSize)}</code>\n\n` +
      `Available  ·  <code>${fmtBytes(quota.free)}</code>\n\n` +
      `<i>Free up space in Google Drive and try again.</i>`;
    await editMessage(chatId, menuMsgId, msg, env);
    return;
  }

  // Fast server-side copy directly in Worker for single Drive file in normal mode
  const singleItem = !task.batch && task.items?.length === 1 ? task.items[0] : null;
  if (needsDrive && singleItem && singleItem.type === 'gdrive' && !task.isFolder && task.mode === 'normal') {
    await executeDirectDriveCopy(task, singleItem, accessToken, env);
    return;
  }

  let fallbackNotice = '';
  if (!task.batch && fileSize > 0) {
    if (task.mode === 'extract' || task.mode === 'zip') {
      const workspaceNeeded = fileSize * 2.1;
      if (workspaceNeeded > RUNNER_LIMIT_BYTES) {
        fallbackNotice =
          `<blockquote><b>Workspace Notice</b>\n\n` +
          `Archive processing needs <code>${fmtBytes(workspaceNeeded)}</code>. Switching to direct upload.</blockquote>\n\n`;
        task.mode = 'normal';
      }
    }

    if (fileSize > RUNNER_LIMIT_BYTES) {
      await editMessage(
        chatId,
        menuMsgId,
        `<blockquote><b>Capacity Limit</b>\n\n` +
          `File size (<code>${fmtBytes(fileSize)}</code>) exceeds the 112 GiB runner workspace.</blockquote>`,
        env
      );
      return;
    }
  }

  const modeTag = task.isYtdl
    ? (YT_AUDIO_QUALITIES.has(task.ytQuality) ? '#Audio' : '#ytdlp') + (isLeech ? ' #Leech' : isGhRelease ? ' #GHRelease' : '')
    : (isGhRelease
        ? (task.mode === 'extract' ? '#Extract #GHRelease' : task.mode === 'zip' ? '#ZIP #GHRelease' : '#GHRelease')
        : isLeech
          ? (task.mode === 'extract' ? '#Extract #Leech' : task.mode === 'zip' ? '#ZIP #Leech' : '#Leech')
          : (task.mode === 'extract' ? '#Extract' : task.mode === 'zip' ? '#ArchiveZIP' : '#Mirror'));
  const freeDriveStr = quota && quota.free !== Infinity ? fmtBytes(quota.free) : 'Unlimited';
  const actionsUrl = getActionsUrl(env) || 'https://github.com';
  const displayTitle = task.batch
    ? `Batch (${task.items.length} links)`
    : (task.customName || task.detectedName);

  const ghTagFinal = isGhRelease ? (task.ghTag || defaultGhAutoTag()) : '';
  const ghTitleFinal = isGhRelease ? (task.ghTitle || displayTitle || ghTagFinal) : '';
  const destLines = isGhRelease
    ? `├ Dest : GitHub Release (<code>${escapeHtml(task.ghRepo)}</code>)\n├ Tag : <code>${escapeHtml(ghTagFinal)}</code>\n`
    : isLeech
      ? (task.ytAutoDestBySize
          ? `├ Dest : Auto (Telegram &lt; 2 GB / Gofile ≥ 2 GB)\n├ Mode : <code>Media (Auto)</code>\n`
          : `├ Dest : Telegram (Leech)\n├ Part Limit : <code>2.00 GB (Auto Split)</code>\n`)
      : isGofile
        ? `├ Dest : Gofile (Fresh Guest)\n├ Quota : <code>100GB DL / 10d idle</code>\n`
        : `├ Folder : ${escapeHtml(task.isSharedGcTemp ? 'GC Shared (5-Day Temp)' : task.folderName)}\n├ Drive Free : <code>${freeDriveStr}</code>\n`;

  const userRole = task.userRole || await getUserRoleTag(userId, !!task.isChannel, env);
  const displayBy = /^[a-zA-Z0-9_]{4,}$/.test(String(task.username || '')) ? `@${task.username}` : (task.username || 'User');

  const copyrightLine = isLeech
    ? `\n\n<blockquote>⚠️ <b>Copyright Warning:</b> Do not leech copyrighted content — it could get the group and bot both flagged or banned.${task.chatType === 'private' ? ' DM files auto-delete in 30m.' : ''}</blockquote>`
    : '';

  const existingJobRaw = task.warmRunner ? await getStore(env).get(`job:${taskId}`) : null;
  const existingJob = existingJobRaw ? JSON.parse(existingJobRaw) : null;
  const reuseWarmRunner = Boolean(
    existingJob &&
    existingJob.isInteractiveProbe &&
    existingJob.status === 'waiting_user' &&
    !existingJob.cancelled &&
    (Date.now() - Number(existingJob.lastHeartbeatAt || 0) < 45000)
  );

  const bootText =
    `${fallbackNotice}` +
    `<blockquote>📄 <b>Name :</b> <code>${escapeHtml(displayTitle)}</code></blockquote>\n\n` +
    `┌ Status : <a href="${actionsUrl}">Booting..</a> (0.00%)\n` +
    `├ [<code>□□□□□□□□□□□□</code>]\n` +
    `├ By : ${escapeHtml(displayBy)} [${escapeHtml(userRole)}]\n` +
    `├ UserID : <code>[${escapeHtml(String(userId))}]</code>\n` +
    `├ Size : <code>${fileSize > 0 ? fmtBytes(fileSize) : 'Unknown'}</code>\n` +
    `${destLines}` +
    `├ Mode : <code>${modeTag}</code>\n` +
    `└ ⛔ /cancel_${taskId}\n\n` +
    `____________________________\n\n` +
    `<pre><code>┌ SYSTEM\n` +
    `├ 🟢 Cpu [□□□□□□□□□□] 0.0%\n` +
    `├ 🟢 Ram [□□□□□□□□□□] 0.0%\n` +
    `├ 🟢 Free [■□□□□□□□□□] 115.00GB\n` +
    `└ 🕒 ${reuseWarmRunner ? 'Starting warm runner (~1s)..' : 'Allocating runner (~10s)..'}</code></pre>${copyrightLine}`;

  const statusKb = {
    inline_keyboard: [
      [
        { text: '🔄 Refresh', callback_data: `st_ref:${taskId}`, style: 'primary' },
        { text: '🔽 Close', callback_data: `st_close:${taskId}`, style: 'danger' }
      ]
    ]
  };

  let statusMsgId = menuMsgId;
  if (task.menuIsPhoto) {
    // Thumbnail is shown only until the mirror starts; swap to a full-text status card now.
    if (menuMsgId) {
      await deleteMessage(chatId, menuMsgId, env).catch(() => {});
    }
    const sentStatus = await sendMessage(chatId, bootText, env, statusKb, task.replyToMsgId || null, task.threadId || null);
    statusMsgId = sentStatus?.result?.message_id || menuMsgId;
  } else {
    await editMessage(chatId, menuMsgId, bootText, env, statusKb);
  }

  const jobData = {
    jobId: taskId,
    userId: String(userId),
    userRole,
    credUserId,
    username: task.username,
    chatId,
    chatType: task.chatType || 'private',
    isChannel: !!task.isChannel,
    isSharedGcTemp: !!task.isSharedGcTemp,
    threadId: task.threadId || null,
    replyToMsgId: task.replyToMsgId || null,
    messageId: statusMsgId,
    repoUrl: getRepoUrl(env),
    tgDecision: '',
    fileUrl: task.fileUrl,
    items: task.items,
    batch: !!task.batch,
    detectedName: displayTitle,
    customName: task.customName,
    fileSize: task.fileSize,
    dest,
    leechAsDoc: !!task.leechAsDoc,
    ghRepo: isGhRelease ? (task.ghRepo || '') : '',
    ghUser: isGhRelease ? (ghProfile?.ghUser || task.ghUser || '') : '',
    ghTag: isGhRelease ? ghTagFinal : '',
    ghTitle: isGhRelease ? ghTitleFinal : '',
    ghNotes: isGhRelease ? (task.ghNotes || '') : '',
    ghPrerelease: isGhRelease ? !!task.ghPrerelease : false,
    ghDraft: isGhRelease ? !!task.ghDraft : false,
    ghGenerateNotes: isGhRelease ? !!task.ghGenerateNotes : false,
    folderId: (isGofile || isLeech || isGhRelease) ? '' : task.folderId,
    folderName: isGhRelease
      ? (task.ghRepo || 'GitHub Release')
      : (isLeech ? 'Telegram (Leech)' : (isGofile ? 'Gofile (Guest)' : task.folderName)),
    mode: task.mode,
    selectFilter: task.selectFilter,
    archivePassword: task.archivePassword || '',
    share: (isLeech || isGhRelease) ? false : (task.isSharedGcTemp ? true : !!task.share),
    conflict: task.conflict || 'rename',
    isYtdl: !!task.isYtdl,
    ytAutoDestBySize: !!task.ytAutoDestBySize,
    ytQuality: task.ytQuality || 'best',
    ytFormatId: task.ytFormatId || '',
    ytFormatHasAudio: !!task.ytFormatHasAudio,
    ytContainer: task.ytContainer || 'mp4',
    ytSubs: !!task.ytSubs,
    ytSubLang: task.ytSubLang || 'en',
    ytMeta: task.ytMeta !== false,
    ytSponsorBlock: !!task.ytSponsorBlock,
    ytPlaylist: task.ytPlaylist || 'single',
    ytPlaylistItems: task.ytPlaylistItems || '',
    ytTrim: task.ytTrim || '',
    ytLivePart: 1,
    ytLiveParts: [],
    ytLiveCombine: false,
    runId: reuseWarmRunner ? (existingJob.runId || '') : '',
    isInteractiveProbe: reuseWarmRunner,
    status: 'booting',
    cancelled: false,
    createdAt: Date.now()
  };

  await getStore(env).delete(`task:${taskId}`);
  await getStore(env).put(`job:${taskId}`, JSON.stringify(jobData), { expirationTtl: 25200 });
  await addActiveJobForUser(userId, taskId, env);

  if (!reuseWarmRunner) {
    const dispatched = await triggerGithubWorkflow(taskId, env);
    if (!dispatched) {
      await removeActiveJobForUser(userId, taskId, env);
      await editMessage(
        chatId,
        statusMsgId,
        `<blockquote><b>Dispatch Error</b>\n\nCould not trigger GitHub Actions runner.</blockquote>`,
        env
      );
    }
  }
}

async function executeDirectDriveCopy(task, item, accessToken, env) {
  const { chatId, userId, menuMsgId, folderId, folderName } = task;
  const targetName = (task.customName || task.detectedName || 'Drive File').trim();
  const conflict = task.conflict || 'rename';

  await editMessage(
    chatId,
    menuMsgId,
    `<blockquote>📄 <b>Name :</b> <code>${escapeHtml(targetName)}</code></blockquote>\n\n` +
      `┌ Status : Server-Side Copy..\n` +
      `├ Engine : <code>Drive API v3</code>\n` +
      `└ Folder : ${escapeHtml(task.isSharedGcTemp ? 'GC Shared (5-Day Temp)' : (folderName || 'My Drive'))}`,
    env
  );

  try {
    let finalName = targetName;
    const existing = await findDriveExisting(accessToken, folderId, targetName);
    let copied = null;
    let status = 'completed';

    if (existing.length > 0) {
      if (conflict === 'skip') {
        copied = existing[0];
        status = 'skipped';
      } else if (conflict === 'overwrite') {
        await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existing[0].id)}?supportsAllDrives=true`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ trashed: true })
          }
        );
      } else {
        finalName = await findFreeDriveName(accessToken, folderId, targetName, false);
      }
    }

    if (!copied) {
      const headers = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      };
      if (item.resourceKey) {
        headers['X-Goog-Drive-Resource-Keys'] = `${item.id}/${item.resourceKey}`;
      }
      const copyRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(item.id)}/copy?fields=id,name,mimeType,webViewLink,size&supportsAllDrives=true`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            name: finalName,
            parents: [folderId || 'root']
          })
        }
      );
      const copyJson = await copyRes.json();
      if (!copyRes.ok || !copyJson.id) {
        throw new Error(extractDriveApiError(copyJson, 'Drive server-side copy failed'));
      }
      copied = copyJson;
    }

    const fid = copied.id;
    const fileLink = copied.webViewLink || `https://drive.google.com/file/d/${fid}/view`;
    const folderUrl = folderId && folderId !== 'root'
      ? `https://drive.google.com/drive/folders/${folderId}`
      : 'https://drive.google.com/drive/my-drive';
    const size = parseInt(copied.size || task.fileSize || 0, 10) || 0;

    let shared = false;
    let direct = '';
    if ((task.share || task.isSharedGcTemp) && status === 'completed') {
      shared = await makeDrivePublic(accessToken, fid);
      if (shared) {
        direct = `https://drive.google.com/uc?id=${fid}&export=download`;
      }
    }

    const userRole = task.userRole || await getUserRoleTag(userId, !!task.isChannel, env);
    const uname = task.username && !task.username.startsWith('@') && /^[a-zA-Z0-9_]{4,}$/.test(task.username)
      ? `@${task.username}`
      : (task.username || 'User');
    const title = status === 'completed' ? 'Transfer Complete' : 'Skipped — Already Exists';
    let text =
      `<blockquote><b>${title}</b>\n\n` +
      `<code>${escapeHtml(copied.name || finalName)}</code></blockquote>\n\n` +
      `Size  ·  <code>${fmtBytes(size)}</code>\n\n` +
      `Folder  ·  ${escapeHtml(task.isSharedGcTemp ? 'GC Shared (5-Day Temp)' : (folderName || 'My Drive'))}\n\n` +
      `Engine  ·  <code>Drive Server-Side</code>\n\n`;
    if (shared) {
      text += `Access  ·  Anyone with the link\n\n`;
    }
    text += `User  ·  ${escapeHtml(uname)} [${escapeHtml(userRole)}]`;

    if (task.isSharedGcTemp) {
      text += `\n\n<blockquote>${GC_TEMP_NOTICE_HTML}</blockquote>`;
    }

    const rows = [[
      { text: task.isSharedGcTemp ? '⬇ Download File' : '▸  Open File', url: fileLink, style: 'success' },
      { text: 'Open Folder', url: folderUrl, style: 'primary' }
    ]];
    if (direct && !task.isSharedGcTemp) {
      rows.push([{ text: '⬇ Direct Download', url: direct, style: 'primary' }]);
    }
    if (task.isSharedGcTemp && status === 'completed' && fid && size <= PERM_REQ_MAX_BYTES) {
      rows.push([{ text: '📌 Request Permanent Storage', callback_data: `perm_req:${task.taskId}`, style: 'primary' }]);
    }

    await editMessage(chatId, menuMsgId, text, env, { inline_keyboard: rows });

    if (task.isSharedGcTemp && status === 'completed' && fid) {
      const chatRec = await getApprovedChat(chatId, env);
      await registerGcTempExpiry({
        jobId: task.taskId,
        credUserId: String(task.credUserId || getOwnerId(env)),
        chatId: String(chatId),
        chatTitle: chatRec?.title || String(chatId),
        threadId: task.threadId || null,
        msgId: menuMsgId,
        userId: String(userId),
        username: task.username || '',
        files: [{ id: fid, name: copied.name || finalName, size, link: fileLink }],
        totalSize: size,
        createdAt: Date.now(),
        expiresAt: Date.now() + GC_TEMP_TTL_MS,
        permRequested: false,
        permDenied: false,
        permApproved: false,
        mirrorHtml: text,
        mirrorKbRows: rows
      }, env);
    }

    await appendHistory(userId, [{
      name: copied.name || finalName,
      link: fileLink,
      direct,
      size,
      status,
      mode: 'gdrive-copy',
      shared,
      ts: Date.now()
    }], env);
    if (!task.isChannel) {
      await bumpUserStats(task.userId || userId, { succeeded: 1 }, {}, env);
    }
  } catch (err) {
    if (!task.isChannel) {
      await bumpUserStats(task.userId || userId, { failed: 1 }, {}, env);
    }
    const reason = friendlyDriveError(err.message) || err.message || 'Drive copy failed';
    await editMessage(
      chatId,
      menuMsgId,
      `<blockquote><b>Transfer Failed</b>\n\n` +
        `<code>${escapeHtml(targetName)}</code></blockquote>\n\n` +
        `Reason  ·  <code>${escapeHtml(reason.slice(0, 300))}</code>`,
      env
    );
  }
}

async function triggerGithubWorkflow(jobId, env, jobMode = 'mirror') {
  const apiUrl = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW || 'mirror.yml'}/dispatches`;
  const res = await fetch(apiUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${env.GITHUB_PAT}`,
      'User-Agent': 'Telegram-GDrive-Worker'
    },
    body: JSON.stringify({
      ref: 'main',
      inputs: { job_id: jobId, job_mode: jobMode }
    })
  });
  return res.ok;
}

// ============================================================================
// INTERNAL RUNNER ENDPOINTS
// ============================================================================

async function handleInternalRunner(request, path, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!env.JOB_SECRET || auth !== `Bearer ${env.JOB_SECRET}`) {
    return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
  }

  const body = await request.json();
  const jobId = body.job_id;
  if (!jobId) return jsonResponse({ ok: false, error: 'Missing job_id' }, 400);

  const jRaw = await getStore(env).get(`job:${jobId}`);
  if (!jRaw) return jsonResponse({ ok: false, error: 'Job not found' }, 404);
  const job = JSON.parse(jRaw);
  const credUid = String(job.credUserId || job.userId);

  if (path === '/internal/job') {
    const isProbing = job.status === 'probing' && job.isInteractiveProbe;
    if (body.run_id) {
      job.runId = String(body.run_id);
      if (!isProbing) {
        job.status = 'running';
      } else {
        job.lastHeartbeatAt = Date.now();
      }
      await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: isProbing ? 3600 : 25200 });
    }
    if (isProbing) {
      return jsonResponse({ ok: true, job });
    }
    const needsDrive = !['gofile', 'telegram', 'ghrelease'].includes(job.dest);
    const tokenInfo = needsDrive ? await getValidTokenInfo(credUid, env, false) : null;
    if (needsDrive && !tokenInfo) {
      return jsonResponse({ ok: false, error: 'Could not mint Google access token for user' }, 400);
    }
    let ghPat = '';
    if (job.dest === 'ghrelease') {
      const ghProfile = await getUserProfile(job.userId, env);
      if (!ghProfile?.ghPat) {
        return jsonResponse({ ok: false, error: 'User GitHub PAT missing. Reconnect via /ghlogin.' }, 400);
      }
      ghPat = ghProfile.ghPat;
    }
    return jsonResponse({
      ok: true,
      job: {
        ...job,
        ghPat,
        accessToken: tokenInfo?.accessToken || '',
        tokenExpiry: tokenInfo?.tokenExpiry || null
      }
    });
  }

  if (path === '/internal/probe_result') {
    const tRaw = await getStore(env).get(`task:${jobId}`);
    if (!tRaw || job.cancelled || job.status === 'cancelled') {
      return jsonResponse({ ok: false, cancelled: true });
    }
    const task = JSON.parse(tRaw);

    if (body.uploaded_msg_id) {
      const oldMsgId = task.menuMsgId;
      const newMsgId = body.uploaded_msg_id;
      task.menuMsgId = newMsgId;
      task.menuIsPhoto = true;
      task.probeStatus = 'ready';
      task.warmRunner = true;
      job.messageId = newMsgId;
      job.status = 'waiting_user';
      job.lastHeartbeatAt = Date.now();
      await getStore(env).put(`task:${jobId}`, JSON.stringify(task), { expirationTtl: 7200 });
      await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 3600 });
      if (oldMsgId && String(oldMsgId) !== String(newMsgId)) {
        await deleteMessage(task.chatId, oldMsgId, env).catch(() => {});
      }
      await trackChatMessages(task.chatId, [newMsgId], env).catch(() => {});
      return jsonResponse({ ok: true, state: 'waiting' });
    }

    if (body.thumb_upload_failed) {
      const menuText = buildTaskMenuMessage(task);
      const menuKb = buildTaskMenuKeyboard(task);
      task.menuIsPhoto = false;
      task.probeStatus = 'ready';
      task.warmRunner = true;
      job.status = 'waiting_user';
      job.lastHeartbeatAt = Date.now();
      await editMessage(task.chatId, task.menuMsgId, menuText, env, menuKb);
      await getStore(env).put(`task:${jobId}`, JSON.stringify(task), { expirationTtl: 7200 });
      await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 3600 });
      return jsonResponse({ ok: true, state: 'waiting' });
    }

    if (!body.ok) {
      const oembed = await fetchMediaOEmbed(task.fileUrl).catch(() => null);
      task.detectedName = oembed?.title || task.detectedName || 'Media';
      task.mediaAuthor = oembed?.author || task.mediaAuthor || '';
      task.items = [{ type: 'ytdl', url: task.fileUrl, name: task.detectedName }];
      task.probeStatus = 'fallback';
      task.warmRunner = false;
      job.status = 'cancelled';
      job.cancelled = true;
      await editMessage(task.chatId, task.menuMsgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task));
      await getStore(env).put(`task:${jobId}`, JSON.stringify(task), { expirationTtl: 7200 });
      await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 600 });
      return jsonResponse({ ok: false, cancelled: true });
    }

    const probe = body.probe || {};
    if (probe.title) {
      task.detectedName = probe.title;
      task.items = [{ type: 'ytdl', url: task.fileUrl, name: probe.title }];
    }
    if (probe.uploader) task.mediaAuthor = probe.uploader;
    if (probe.description) task.mediaDesc = probe.description;
    if (probe.duration) task.mediaDuration = parseInt(probe.duration, 10) || 0;
    task.mediaIsLive = !!probe.isLive;
    if (probe.thumbnailUrl) task.mediaThumbUrl = probe.thumbnailUrl;
    if (probe.isPlaylist && (probe.playlistCount || 0) > 1) {
      task.ytPlaylist = 'all';
      task.mediaPlaylistCount = parseInt(probe.playlistCount, 10) || 0;
    }
    task.ytVariants = Array.isArray(probe.variants) ? probe.variants : [];
    task.ytBestSize = parseInt(probe.bestSize || 0, 10) || 0;
    task.ytBestApprox = probe.bestApprox !== false;
    task.ytAudioOptions = probe.audioOptions && typeof probe.audioOptions === 'object' ? probe.audioOptions : {};
    if ((task.ytQuality || 'best') === 'best' && !task.ytFormatId) {
      task.fileSize = task.ytBestSize || 0;
    }
    task.probeStatus = 'ready';
    task.warmRunner = true;

    const menuText = buildTaskMenuMessage(task);
    const menuKb = buildTaskMenuKeyboard(task);

    if (task.mediaThumbUrl) {
      const caption = fitTelegramCaption(menuText, 1024);
      if (probe.thumbPrepared) {
        // Runner already normalized/cropped the image to exact 16:9 fill; upload those bytes directly
        job.status = 'waiting_user';
        job.lastHeartbeatAt = Date.now();
        await getStore(env).put(`task:${jobId}`, JSON.stringify(task), { expirationTtl: 7200 });
        await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 3600 });
        return jsonResponse({ ok: true, need_thumb_upload: true, caption, reply_markup: menuKb });
      }
      const photoRes = await sendPhoto(
        task.chatId,
        task.mediaThumbUrl,
        caption,
        env,
        menuKb,
        task.replyToMsgId || null,
        task.threadId || null
      ).catch(() => null);

      if (photoRes?.ok && photoRes.result?.message_id) {
        const oldMsgId = task.menuMsgId;
        const newMsgId = photoRes.result.message_id;
        task.menuMsgId = newMsgId;
        task.menuIsPhoto = true;
        job.messageId = newMsgId;
        job.status = 'waiting_user';
        job.lastHeartbeatAt = Date.now();
        await getStore(env).put(`task:${jobId}`, JSON.stringify(task), { expirationTtl: 7200 });
        await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 3600 });
        if (oldMsgId && String(oldMsgId) !== String(newMsgId)) {
          await deleteMessage(task.chatId, oldMsgId, env).catch(() => {});
        }
        return jsonResponse({ ok: true, state: 'waiting' });
      }

      // Ask runner to upload thumbnail bytes directly when Telegram rejects remote URL
      job.status = 'waiting_user';
      job.lastHeartbeatAt = Date.now();
      await getStore(env).put(`task:${jobId}`, JSON.stringify(task), { expirationTtl: 7200 });
      await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 3600 });
      return jsonResponse({ ok: true, need_thumb_upload: true, caption, reply_markup: menuKb });
    }

    task.menuIsPhoto = false;
    job.status = 'waiting_user';
    job.lastHeartbeatAt = Date.now();
    await editMessage(task.chatId, task.menuMsgId, menuText, env, menuKb);
    await getStore(env).put(`task:${jobId}`, JSON.stringify(task), { expirationTtl: 7200 });
    await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 3600 });
    return jsonResponse({ ok: true, state: 'waiting' });
  }

  if (path === '/internal/probe-wait') {
    if (job.cancelled || job.status === 'cancelled') {
      return jsonResponse({ ok: true, status: 'cancelled' });
    }
    if (job.status === 'booting' || job.status === 'running') {
      if (body.run_id) job.runId = String(body.run_id);
      job.status = 'running';
      await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 25200 });
      const needsDrive = !['gofile', 'telegram', 'ghrelease'].includes(job.dest);
      const tokenInfo = needsDrive ? await getValidTokenInfo(credUid, env, false) : null;
      if (needsDrive && !tokenInfo) {
        return jsonResponse({ ok: false, status: 'cancelled', error: 'Could not mint Google access token for user' });
      }
      let ghPat = '';
      if (job.dest === 'ghrelease') {
        const ghProfile = await getUserProfile(job.userId, env);
        if (!ghProfile?.ghPat) {
          return jsonResponse({ ok: false, status: 'cancelled', error: 'User GitHub PAT missing.' });
        }
        ghPat = ghProfile.ghPat;
      }
      return jsonResponse({
        ok: true,
        status: 'started',
        job: {
          ...job,
          ghPat,
          accessToken: tokenInfo?.accessToken || '',
          tokenExpiry: tokenInfo?.tokenExpiry || null
        }
      });
    }
    // Persist heartbeat periodically (~every 15s) to reduce KV write churn
    if (Date.now() - Number(job.lastHeartbeatAt || 0) >= 15000) {
      job.lastHeartbeatAt = Date.now();
      await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 3600 });
    }
    return jsonResponse({ ok: true, status: 'waiting' });
  }

  if (path === '/internal/probe_timeout') {
    if (job.status === 'waiting_user' || job.status === 'probing') {
      const tRaw = await getStore(env).get(`task:${jobId}`);
      const task = tRaw ? JSON.parse(tRaw) : null;
      if (task) {
        task.warmRunner = false;
        task.probeStatus = 'timeout';
        await getStore(env).put(`task:${jobId}`, JSON.stringify(task), { expirationTtl: 1800 });
        if (task.menuMsgId && task.chatId) {
          await editMessage(task.chatId, task.menuMsgId, buildTaskMenuMessage(task), env, buildTaskMenuKeyboard(task)).catch(() => {});
        }
      }
      job.status = 'timed_out';
      await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 600 });
    }
    return jsonResponse({ ok: true });
  }

  if (path === '/internal/refresh') {
    const tokenInfo = await getValidTokenInfo(credUid, env, !!body.force);
    return jsonResponse({
      ok: !!tokenInfo,
      accessToken: tokenInfo?.accessToken || null,
      expiry: tokenInfo?.tokenExpiry || null
    });
  }

  if (path === '/internal/job-status') {
    if (typeof body.last_card === 'string' && body.last_card.length > 0) {
      job.lastCardHtml = body.last_card;
      await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 25200 });
    }
    return jsonResponse({
      ok: true,
      cancelled: !!job.cancelled,
      status: job.status,
      messageId: job.messageId || '',
      tgDecision: job.tgDecision || ''
    });
  }

  if (path === '/internal/complete') {
    if (['gdrive', 'gofile', 'telegram', 'ghrelease'].includes(body.actual_dest)) {
      job.dest = body.actual_dest;
      if (body.actual_dest === 'gofile') {
        job.folderId = '';
        job.folderName = 'Gofile (Guest)';
      } else if (body.actual_dest === 'telegram') {
        job.folderId = '';
        job.folderName = 'Telegram (Leech)';
      }
    }
    job.status = body.status || 'completed';
    if (body.error) {
      job.error = String(body.error).slice(0, 500);
    }
    if (!job.statsRecorded && !job.isChannel) {
      job.statsRecorded = true;
      const statField = job.status === 'cancelled' ? 'cancelled' : (job.status === 'failed' ? 'failed' : 'succeeded');
      await bumpUserStats(job.userId, { [statField]: 1 }, {}, env);
    }
    await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 3600 });
    await removeActiveJobForUser(job.userId, jobId, env);

    if (Array.isArray(body.items) && body.items.length > 0) {
      const doneItems = body.items
        .filter(it => it && (it.status === 'completed' || it.status === 'skipped') && (it.link || job.dest === 'telegram'))
        .map(it => ({
          id: it.id || '',
          name: it.name || 'File',
          link: it.link || '',
          direct: it.direct || '',
          size: it.size || 0,
          status: it.status,
          mode: job.dest === 'ghrelease' ? 'ghrelease' : (job.dest === 'telegram' ? 'leech' : (job.mode || 'normal')),
          shared: !!it.shared,
          ts: Date.now()
        }));
      if (doneItems.length) {
        await appendHistory(job.userId, doneItems, env);
      }

      if (job.dest === 'telegram') {
        const msgIds = Array.isArray(body.leech_msg_ids) ? body.leech_msg_ids.filter(Boolean) : [];
        if (msgIds.length > 0 && job.chatId) {
          await trackChatMessages(job.chatId, msgIds, env);
          const isPrivateChat = job.chatType === 'private';
          const noticeText = isPrivateChat
            ? `<blockquote><b>⏳ Save Your File(s) — Auto-Delete in 30 Minutes</b></blockquote>\n\n` +
              `Please forward these file(s) to <b>Saved Messages</b> or somewhere safe — they will be <b>automatically deleted in 30 minutes</b>.\n\n` +
              `<blockquote>⚠️ <b>Copyright Warning:</b> Do not leech copyrighted content, as it could get the group and bot both flagged and possibly banned.</blockquote>`
            : `<blockquote><b>⚠️ Copyright Notice</b></blockquote>\n\n` +
              `Do not leech copyrighted content — it could get the group and bot both flagged and possibly banned.\n\n` +
              `<i>Use the button below to delete the uploaded file(s) anytime.</i>`;
          const delKb = {
            inline_keyboard: [[
              { text: isPrivateChat ? '🗑 Delete Now' : '🗑 Delete File(s)', callback_data: `leech_del:${jobId}`, style: 'danger' }
            ]]
          };
          const sentNotice = await sendMessage(job.chatId, noticeText, env, delKb, null, job.threadId || null).catch(() => null);
          const delRec = {
            jobId,
            chatId: String(job.chatId),
            userId: String(job.userId),
            isPrivate: isPrivateChat,
            fileMsgIds: msgIds,
            noticeMsgId: sentNotice?.result?.message_id || null,
            createdAt: Date.now(),
            expiresAt: isPrivateChat ? (Date.now() + 30 * 60 * 1000) : null
          };
          await getStore(env).put(`leech_del:${jobId}`, JSON.stringify(delRec), { expirationTtl: isPrivateChat ? 3600 : 2592000 });
          if (isPrivateChat && env.STATE_DO && delRec.expiresAt) {
            const stub = env.STATE_DO.get(env.STATE_DO.idFromName('global'));
            await stub.fetch('https://state.do/leech-schedule', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(delRec)
            }).catch(() => {});
          }
        }
      }

      if (job.isSharedGcTemp && job.dest === 'gdrive') {
        const expFiles = doneItems.filter(it => it.status === 'completed' && it.id);
        if (expFiles.length) {
          const totalSize = expFiles.reduce((acc, it) => acc + (parseInt(it.size || 0, 10) || 0), 0);
          const chatRec = await getApprovedChat(job.chatId, env);
          await registerGcTempExpiry({
            jobId,
            credUserId: credUid,
            chatId: String(job.chatId),
            chatTitle: chatRec?.title || String(job.chatId),
            threadId: job.threadId || null,
            msgId: body.msg_id || job.messageId || null,
            userId: String(job.userId),
            username: job.username || '',
            files: expFiles.map(it => ({ id: it.id, name: it.name, size: it.size || 0, link: it.link })),
            totalSize,
            createdAt: Date.now(),
            expiresAt: Date.now() + GC_TEMP_TTL_MS,
            permRequested: false,
            permDenied: false,
            permApproved: false,
            mirrorHtml: body.mirror_html || '',
            mirrorKbRows: Array.isArray(body.mirror_kb?.inline_keyboard) ? body.mirror_kb.inline_keyboard : null
          }, env);
        }
      }
    }
    return jsonResponse({ ok: true });
  }

  if (path === '/internal/chain_live') {
    if (job.cancelled || job.status === 'cancelled' || job.status === 'failed') {
      return jsonResponse({ ok: false, error: 'Task cancelled or stopped' }, 409);
    }
    const mode = body.mode === 'combine' ? 'combine' : 'record';
    const nextPart = Math.max(2, parseInt(body.next_part || 2, 10) || 2);
    const prevParts = Array.isArray(job.ytLiveParts) ? job.ytLiveParts : [];
    const uploadedPart = body.uploaded_part && typeof body.uploaded_part === 'object' ? body.uploaded_part : null;
    const allParts = uploadedPart ? [...prevParts, uploadedPart] : prevParts;

    const nextJobId = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const actionsUrl = getActionsUrl(env) || 'https://github.com';
    const baseTitle = job.customName || job.detectedName || 'Live Stream';
    const statusLabel = mode === 'combine'
      ? `Combining ${allParts.length} Parts..`
      : `Booting Part ${nextPart}..`;
    const cardTitle = mode === 'combine'
      ? `${baseTitle} (Merging ${allParts.length} Parts)`
      : `${baseTitle} [Part ${nextPart}]`;
    const partText =
      `<blockquote>📄 <b>Name :</b> <code>${escapeHtml(cardTitle)}</code></blockquote>\n\n` +
      `┌ Status : <a href="${actionsUrl}">${statusLabel}</a>\n` +
      `├ Mode : <code>#ytdlp #MultiPart</code>\n` +
      `└ ⛔ /cancel_${nextJobId}\n\n` +
      `<i>${mode === 'combine' ? 'Downloading all 5h parts and combining into final original file…' : 'Downloading next 5h part automatically…'}</i>`;

    const sent = await sendMessage(
      job.chatId,
      partText,
      env,
      {
        inline_keyboard: [[
          { text: '🔄 Refresh', callback_data: `st_ref:${nextJobId}`, style: 'primary' },
          { text: '🔽 Close', callback_data: `st_close:${nextJobId}`, style: 'danger' }
        ]]
      },
      null,
      job.threadId || null
    ).catch(() => null);

    const nextMsgId = sent?.result?.message_id || null;
    const chainDest = ['gdrive', 'gofile', 'telegram', 'ghrelease'].includes(body.actual_dest)
      ? body.actual_dest
      : job.dest;
    const nextJob = {
      ...job,
      dest: chainDest,
      folderId: chainDest === 'gofile' || chainDest === 'telegram' ? '' : job.folderId,
      folderName: chainDest === 'gofile' ? 'Gofile (Guest)' : (chainDest === 'telegram' ? 'Telegram (Leech)' : job.folderName),
      share: chainDest === 'gofile' ? true : job.share,
      jobId: nextJobId,
      runId: '',
      messageId: nextMsgId,
      ytLive: true,
      ytLiveFrom: 'now',
      ytLivePart: mode === 'combine' ? allParts.length : nextPart,
      ytLiveParts: allParts,
      ytLiveCombine: mode === 'combine',
      lastCardHtml: '',
      statsRecorded: false,
      status: 'booting',
      cancelled: false,
      createdAt: Date.now()
    };
    await getStore(env).put(`job:${nextJobId}`, JSON.stringify(nextJob), { expirationTtl: 25200 });
    await addActiveJobForUser(job.userId, nextJobId, env);

    const dispatched = await triggerGithubWorkflow(nextJobId, env);
    if (!dispatched) {
      await removeActiveJobForUser(job.userId, nextJobId, env);
      if (nextMsgId) {
        await editMessage(
          job.chatId,
          nextMsgId,
          `<blockquote><b>Live Chain Error</b>\n\nCould not dispatch ${mode === 'combine' ? 'combine job' : `Part ${nextPart}`}.</blockquote>`,
          env
        );
      }
      return jsonResponse({ ok: false, error: 'Could not dispatch next live job' }, 502);
    }
    return jsonResponse({ ok: true, next_job_id: nextJobId, mode });
  }

  return jsonResponse({ ok: false, error: 'Unknown path' }, 404);
}

// ============================================================================
// HISTORY, ACTIVE TASKS & CANCELLATION
// ============================================================================

async function appendHistory(userId, entries, env) {
  if (!entries || !entries.length) return;
  const raw = await getStore(env).get(`history:${userId}`);
  const list = raw ? JSON.parse(raw) : [];
  const merged = [...entries.reverse(), ...list].slice(0, MAX_HISTORY_ITEMS);
  await getStore(env).put(`history:${userId}`, JSON.stringify(merged));
}

async function sendHistory(chatId, userId, editMsgId, env, threadId = null) {
  const raw = await getStore(env).get(`history:${userId}`);
  const list = raw ? JSON.parse(raw) : [];

  if (!list.length) {
    const emptyText = `<blockquote><b>Transfer History</b>\n\n<i>No completed transfers yet.</i></blockquote>`;
    if (editMsgId) {
      await editMessage(chatId, editMsgId, emptyText, env);
    } else {
      await sendMessage(chatId, emptyText, env, null, null, threadId);
    }
    return;
  }

  let body = '';
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const icon = it.status === 'skipped' ? '↷' : '✓';
    const name = escapeHtml(truncate(it.name || 'File', 42));
    const sizeStr = it.size > 0 ? `  <code>${fmtBytes(it.size)}</code>` : '';
    const line = it.link
      ? `${i + 1}. ${icon} <a href="${escapeHtml(it.link)}">${name}</a>${sizeStr}\n`
      : `${i + 1}. ${icon} <code>${name}</code>${it.mode === 'leech' ? ' <i>(Telegram)</i>' : ''}${sizeStr}\n`;
    if (body.length + line.length > 3400) break;
    body += line;
  }

  const text =
    `<blockquote><b>Transfer History</b>\n\n` +
    `<i>Last ${list.length} transfers</i></blockquote>\n\n` +
    body;

  const kb = {
    inline_keyboard: [[{ text: '🗑 Clear History', callback_data: 'hist_clear', style: 'danger' }]]
  };

  if (editMsgId) {
    await editMessage(chatId, editMsgId, text, env, kb);
  } else {
    await sendMessage(chatId, text, env, kb, null, threadId);
  }
}

async function addActiveJobForUser(userId, jobId, env) {
  const raw = await getStore(env).get(`active:${userId}`);
  const list = raw ? JSON.parse(raw) : [];
  if (!list.includes(jobId)) list.push(jobId);
  await getStore(env).put(`active:${userId}`, JSON.stringify(list), { expirationTtl: 25200 });
}

async function removeActiveJobForUser(userId, jobId, env) {
  const raw = await getStore(env).get(`active:${userId}`);
  if (!raw) return;
  const list = JSON.parse(raw).filter(id => id !== jobId);
  await getStore(env).put(`active:${userId}`, JSON.stringify(list), { expirationTtl: 25200 });
}

async function cancelActiveJob(chatId, userId, jobId, env, threadId = null) {
  const jRaw = await getStore(env).get(`job:${jobId}`);
  if (!jRaw) {
    await sendMessage(chatId, `<i>Task <code>${escapeHtml(jobId)}</code> is no longer active.</i>`, env, null, null, threadId);
    return;
  }
  const job = JSON.parse(jRaw);
  if (!(await canControlRecord(job, userId, env))) {
    await sendMessage(chatId, `<i>You can only cancel your own tasks.</i>`, env, null, null, threadId);
    return;
  }
  job.cancelled = true;
  job.status = 'cancelled';
  if (!job.statsRecorded && !job.isChannel) {
    job.statsRecorded = true;
    await bumpUserStats(job.userId, { cancelled: 1 }, {}, env);
  }
  await getStore(env).put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 3600 });
  await removeActiveJobForUser(job.userId, jobId, env);

  if (job.runId) {
    await fetch(
      `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/runs/${job.runId}/cancel`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${env.GITHUB_PAT}`,
          'User-Agent': 'Telegram-GDrive-Worker'
        }
      }
    );
  }

  await sendMessage(chatId, `Cancelling  ·  <code>${escapeHtml(jobId)}</code>`, env, null, null, threadId);
}

async function sendActiveTasks(chatId, userId, env, _filterChatId = null, threadId = null) {
  const raw = await getStore(env).get(`active:${userId}`);
  const list = raw ? JSON.parse(raw) : [];
  const activeJobs = [];
  const keptIds = [];

  for (const jid of list) {
    const jr = await getStore(env).get(`job:${jid}`);
    if (!jr) continue;
    const j = JSON.parse(jr);
    if (j.cancelled || ['completed', 'cancelled', 'failed'].includes(j.status)) continue;
    keptIds.push(jid);
    activeJobs.push([jid, j]);
  }

  if (keptIds.length !== list.length) {
    await getStore(env).put(`active:${userId}`, JSON.stringify(keptIds), { expirationTtl: 25200 });
  }

  if (!activeJobs.length) {
    await sendMessage(chatId, `<blockquote><b>Active Tasks</b>\n\n<i>No transfers running right now.</i></blockquote>`, env, null, null, threadId);
    return;
  }

  for (const [jid, j] of activeJobs) {
    if (j.messageId) {
      await deleteMessage(chatId, j.messageId, env);
    }

    const name = escapeHtml(j.customName || j.detectedName || 'Task');
    const state = escapeHtml(j.status || 'starting');
    const userTag = j.username ? `@${escapeHtml(j.username)}` : `<code>${escapeHtml(String(j.userId || userId))}</code>`;
    const folder = escapeHtml(
      j.dest === 'ghrelease'
        ? `GitHub (${j.ghRepo || 'Release'})`
        : j.dest === 'telegram'
          ? 'Telegram (Leech)'
          : (j.dest === 'gofile' ? 'Gofile (Guest)' : (j.isSharedGcTemp ? 'GC Shared (5-Day Temp)' : (j.folderName || 'My Drive')))
    );

    const cardText = j.lastCardHtml || (
      `<code>${name}</code>\n\n` +
      `<b>Status  ·  ${state}</b>\n` +
      `<code>[░░░░░░░░░░░░░░░░░░░░]</code>  <b><code>0.0%</code></b>\n` +
      `Size  ·  <code>${fmtBytes(j.fileSize)}</code>\n` +
      `Dest  ·  <code>${folder}</code>\n` +
      `User  ·  ${userTag}  |  ID  ·  <code>${escapeHtml(String(j.userId || userId))}</code>\n` +
      `Stop  ·  /cancel_${jid}\n\n` +
      `<pre><code>SYSTEM\nLive card restored — awaiting next sync..</code></pre>`
    );

    const kb = {
      inline_keyboard: [[
        { text: '🔄 Refresh', callback_data: `st_ref:${jid}`, style: 'primary' },
        { text: '🔽 Close', callback_data: `st_close:${jid}`, style: 'danger' }
      ]]
    };

    const sent = await sendMessage(chatId, cardText, env, kb, null, j.threadId || threadId);
    if (sent?.result?.message_id) {
      j.messageId = String(sent.result.message_id);
      await getStore(env).put(`job:${jid}`, JSON.stringify(j), { expirationTtl: 25200 });
    }
  }
}

// ============================================================================
// MENUS, URL PARSING & LINK VERIFICATION
// ============================================================================

function buildOpenSourceNoteHtml(env) {
  const repoUrl = getRepoUrl(env);
  const actionsUrl = getActionsUrl(env);
  if (!repoUrl) {
    return `<blockquote><b>Open-Source &amp; Transparent VM</b>\n\nThis bot is open-source and runs every mirror job on GitHub Actions VMs.</blockquote>`;
  }
  return (
    `<blockquote><b>Open-Source &amp; Transparent VM</b>\n\n` +
    `This bot is open-source and uses <b>GitHub Actions</b> as its VM. ` +
    `You can watch every upload &amp; mirror live in <a href="${escapeHtml(actionsUrl)}">GitHub Actions</a> ` +
    `and inspect the full code &amp; workflow on the <a href="${escapeHtml(repoUrl)}">Repository Page</a>.</blockquote>`
  );
}

async function sendStartScreen(chatId, userId, username, env, opts = {}) {
  const isGroup = !!opts.isGroup;
  const threadId = opts.threadId || null;
  const replyToMsgId = opts.replyToMsgId || null;
  const stored = await getUserProfile(userId, env);
  const profile = getEffectiveProfile(userId, stored);
  const osNote = buildOpenSourceNoteHtml(env);

  const hasGh = hasGithubAuth(stored);
  const ghSummary = hasGh ? `\n\nGitHub Release  ·  <b>@${escapeHtml(stored.ghUser)}</b> (<code>${escapeHtml(stored.ghRepo || 'No repo picked')}</code>)` : '';

  if (!hasDriveAuth(stored)) {
    const gcInfo = isGroup
      ? `Default GC Dest  ·  <b>${profile.defaultDest === 'ghrelease' ? 'GitHub Release' : (profile.defaultDest === 'telegram' ? 'Telegram (Leech)' : 'Shared Group Drive (5-Day Auto-Delete)')}</b>${ghSummary}\n\n<i>Tip: Run /login for personal Drive or /ghlogin for GitHub Releases.</i>\n\n`
      : `Destination  ·  <b>${profile.defaultDest === 'ghrelease' ? 'GitHub Release' : (profile.defaultDest === 'telegram' ? 'Telegram (Leech)' : 'Gofile (No Login Required)')}</b>${ghSummary}\n\n`;
    const text =
      `<blockquote><b>Cloud Mirror &amp; Leech Engine</b>\n\n` +
      `Free On-Demand Mirroring &amp; Leeching (Telegram + Gofile + GitHub Release + Google Drive)</blockquote>\n\n` +
      gcInfo +
      `Bandwidth  ·  Up to <code>1.8 Gbps</code> (16x Aria2c)\n\n` +
      `Features  ·  Direct URLs · Telegram Files (&lt;4GB) · GitHub Releases · Auto Split (&gt;2GB) · yt-dlp · Batch · Extract · ZIP\n\n` +
      `Telemetry  ·  <code>2.5s</code> Live Progress &amp; System Stats\n\n` +
      `${osNote}\n\n` +
      `<b>Commands</b>\n\n` +
      `<code>/m &lt;link&gt;</code> — Mirror URLs, reply to any Telegram file, or send a <code>t.me</code> link\n\n` +
      `<code>/leech &lt;link&gt;</code> (<code>/l</code>) — Leech files directly into Telegram (auto-splits &gt; 2 GB)\n\n` +
      `<code>/yt &lt;link&gt;</code> — Download videos / audio / playlists via yt-dlp\n\n` +
      `/help — Full guide    /tasks — Active transfers    /history — Recent transfers\n\n` +
      `/settings — Preferences    /login — Connect Google Drive    /ghlogin — Connect GitHub`;

    if (isGroup) {
      await sendMessage(chatId, text, env, null, replyToMsgId, threadId);
      return;
    }
    const authUrl = await createOAuthUrl(chatId, userId, username, env);
    await sendMessage(
      chatId,
      text,
      env,
      { inline_keyboard: [[{ text: '▸  Connect Google Drive (Permanent)', url: authUrl, style: 'primary' }]] },
      replyToMsgId,
      threadId
    );
    return;
  }

  const destLabel = profile.defaultDest === 'ghrelease'
    ? `GitHub Release (${profile.ghRepo || 'No repo picked'})`
    : profile.defaultDest === 'telegram'
      ? 'Telegram (Leech)'
      : (profile.defaultDest === 'gofile' ? 'Gofile (Temp Guest)' : 'Google Drive (Permanent)');
  const text =
    `<blockquote><b>Cloud Mirror &amp; Leech Engine</b>\n\n` +
    `<code>${escapeHtml(profile.email)}</code></blockquote>\n\n` +
    `Default Dest  ·  ${escapeHtml(destLabel)}\n\n` +
    `Upload Folder  ·  ${escapeHtml(profile.folderName || 'My Drive')}` +
    `${ghSummary}\n\n` +
    `Options Menu  ·  ${profile.buttonMode !== false ? 'Enabled' : 'Disabled'}\n\n` +
    `Auto Share  ·  ${profile.autoShare ? 'Enabled' : 'Disabled'}    Duplicate  ·  ${conflictLabel(profile.conflict || 'rename')}\n\n` +
    `${osNote}\n\n` +
    `<b>Commands</b>\n\n` +
    `<code>/m &lt;link&gt;</code> — Mirror URLs, Drive links, Telegram files, or <code>t.me</code> links\n\n` +
    `<code>/leech &lt;link&gt;</code> (<code>/l</code>) — Leech files directly into Telegram (auto-splits &gt; 2 GB)\n\n` +
    `<code>/yt &lt;link&gt;</code> — Download videos / audio / playlists via yt-dlp\n\n` +
    `/setdldir — Browse &amp; select target folder    /ghlogin — Connect GitHub Releases\n\n` +
    `/tasks — Active transfers    /history — Recent transfers    /clear — Clear chat\n\n` +
    `/settings — Preferences    /help — Full guide    /logout — Unlink Drive`;

  await sendMessage(
    chatId,
    text,
    env,
    isGroup
      ? null
      : {
          inline_keyboard: [[
            { text: 'Browse Folder', callback_data: 'cfg_dir', style: 'primary' },
            { text: `ButtonMode: ${profile.buttonMode !== false ? 'ON' : 'OFF'}`, callback_data: 'cfg_toggle_btn' }
          ]]
        },
    replyToMsgId,
    threadId
  );
}

async function sendHelpScreen(chatId, userId, env, opts = {}) {
  const threadId = opts.threadId || null;
  const replyToMsgId = opts.replyToMsgId || null;
  const isOwnerUser = isOwner(userId, env);
  const isAdminUser = await isAdmin(userId, env);
  const osNote = buildOpenSourceNoteHtml(env);

  let adminLines = '';
  if (!opts.isGroup && isAdminUser) {
    adminLines += `\n\n<b>Admin Commands (DM)</b>\n\n` +
      `<code>/reqgroup &lt;link_or_id&gt;</code> — Request Owner approval for a Group or Channel\n\n` +
      `<code>/leave [id|@user|name]</code> — Make the bot leave a Group or Channel (or open picker)`;
  }
  if (!opts.isGroup && isOwnerUser) {
    adminLines += `\n\n<b>Owner Commands</b>\n\n` +
      `/admin — Manage Admins &amp; Authorized Groups/Channels\n\n` +
      `<code>/status @username</code> — Check Admin status, bot start &amp; mirror stats\n\n` +
      `<code>/auth &lt;id&gt;</code> / <code>/unauth &lt;id&gt;</code> — Quick approve or revoke a user/chat ID\n\n` +
      `/authorize — Approve the current group/channel`;
  }

  const text =
    `<blockquote><b>Cloud Mirror &amp; Leech Engine — Help &amp; Guide</b></blockquote>\n\n` +
    `<b>Mirror &amp; Leech Commands</b>\n\n` +
    `<code>/m &lt;url&gt;</code> — Mirror direct links, Drive links, Mega.nz, Gofile, Pixeldrain, SourceForge, <code>t.me</code> posts, or reply <code>/m</code> to any file\n\n` +
    `<code>/leech &lt;url&gt;</code> (<code>/l</code>) — Leech files straight to Telegram (auto-splits files &gt; 2 GB into <code>1.95 GB</code> parts)\n\n` +
    `<code>/yt &lt;url&gt;</code> — Download videos, audio, or playlists (YouTube, Instagram, TikTok, X, etc.)\n\n` +
    `<b>Account &amp; Preferences</b>\n\n` +
    `/login — Connect your personal Google Drive (works in both DMs &amp; Groups)\n\n` +
    `/ghlogin — Connect your GitHub account via PAT to upload GitHub Releases\n\n` +
    `/ghlogout — Unlink your GitHub PAT\n\n` +
    `/setdldir — Pick your default Drive upload folder\n\n` +
    `/settings — Configure default destination, Leech type, ButtonMode, Auto Share, Duplicate policy &amp; yt-dlp presets\n\n` +
    `/logout — Unlink your Google Drive\n\n` +
    `<b>Status &amp; History</b>\n\n` +
    `/tasks — View or reopen running jobs\n\n` +
    `/history — View recent transfers\n\n` +
    `/clear — Clear current chat messages (keeps /history intact)\n\n` +
    `<b>Group Storage Rules</b>\n\n` +
    `• Bare links in approved groups prompt <b>Download This</b> or <b>Ignore</b> (or run immediately via <code>/m</code>, <code>/l</code>, or <code>/yt</code>); casual media requires <code>/m</code> or <code>/l</code>.\n` +
    `• Without <code>/login</code>, group <code>/m</code> files upload to shared temporary Drive storage (public link, auto-deleted after <b>5 days</b>; files ≤ 50 GB can be requested for permanent storage).\n` +
    `• With <code>/login</code>, your group mirrors upload straight to <b>your own Drive</b> privately.` +
    `${adminLines}\n\n` +
    `${osNote}`;

  const repoUrl = getRepoUrl(env);
  const actionsUrl = getActionsUrl(env);
  const kb = repoUrl
    ? {
        inline_keyboard: [[
          { text: '📂 View Source Repo', url: repoUrl, style: 'primary' },
          { text: '⚙ GitHub Actions', url: actionsUrl, style: 'primary' }
        ]]
      }
    : null;

  await sendMessage(chatId, text, env, kb, replyToMsgId, threadId);
}

async function sendSettingsMenu(chatId, userId, profile, editMsgId, env, threadId = null) {
  const hasDrive = hasDriveAuth(profile);
  const hasGithub = hasGithubAuth(profile);
  const eff = getEffectiveProfile(userId, profile);
  const yq = ytQualityLabel(eff.ytQuality || 'best');
  const yc = ytContainerLabel(eff.ytContainer || 'mp4');
  const destStr = eff.defaultDest === 'ghrelease'
    ? `GitHub Release (${eff.ghRepo || 'No repo picked'})`
    : eff.defaultDest === 'telegram'
      ? 'Telegram (Leech to Chat)'
      : (eff.defaultDest === 'gofile' ? 'Gofile (Temp · Fresh Guest)' : 'Google Drive (Permanent)');
  const leechModeStr = eff.leechAsDoc ? 'Document (Original File)' : 'Media (Stream Video / Audio)';
  const acctLine = hasDrive ? `<code>${escapeHtml(eff.email)}</code>` : `<i>Guest Mode (No Google Drive Linked)</i>`;
  const ghLine = hasGithub
    ? `GitHub Release  ·  <b>@${escapeHtml(eff.ghUser)}</b> (<code>${escapeHtml(eff.ghRepo || 'Not selected')}</code>)\n\n`
    : `GitHub Release  ·  <i>Not linked (/ghlogin)</i>\n\n`;
  const text =
    `<blockquote><b>Preferences</b>\n\n` +
    `${acctLine}</blockquote>\n\n` +
    `Default Dest  ·  ${escapeHtml(destStr)}\n\n` +
    `${ghLine}` +
    `Leech Upload As  ·  ${leechModeStr}\n\n` +
    (hasDrive ? `Target Folder  ·  ${escapeHtml(eff.folderName || 'My Drive')}\n\n` : '') +
    `ButtonMode  ·  ${eff.buttonMode !== false ? 'Enabled' : 'Disabled'}\n\n` +
    (hasDrive
      ? `Auto Share  ·  ${eff.autoShare ? 'Enabled (Anyone with link)' : 'Disabled'}\n\n` +
        `On Duplicate  ·  ${conflictLabel(eff.conflict || 'rename')}\n\n`
      : '') +
    `Media (yt-dlp)  ·  <code>${yq} · ${yc}</code>`;

  const destBtnLabel = eff.defaultDest === 'ghrelease'
    ? 'GitHub Release'
    : eff.defaultDest === 'telegram'
      ? 'Telegram (Leech)'
      : (eff.defaultDest === 'gofile' ? 'Gofile' : 'Google Drive');
  const rows = [];
  rows.push([
    { text: `Dest: ${destBtnLabel}`, callback_data: 'cfg_toggle_dest', style: 'primary' },
    { text: `Leech: ${eff.leechAsDoc ? 'Document' : 'Media'}`, callback_data: 'cfg_toggle_asdoc' }
  ]);
  if (hasDrive && hasGithub) {
    rows.push([
      { text: '📁 Drive Folder', callback_data: 'cfg_dir', style: 'primary' },
      { text: '📦 GitHub Repo', callback_data: 'cfg_ghrepo', style: 'primary' }
    ]);
  } else if (hasDrive) {
    rows.push([{ text: 'Browse / Change Folder', callback_data: 'cfg_dir', style: 'primary' }]);
  } else if (hasGithub) {
    rows.push([{ text: '📦 Select GitHub Repo', callback_data: 'cfg_ghrepo', style: 'primary' }]);
  }
  if (hasDrive) {
    rows.push([
      { text: `ButtonMode: ${eff.buttonMode !== false ? 'ON' : 'OFF'}`, callback_data: 'cfg_toggle_btn' },
      { text: `Auto Share: ${eff.autoShare ? 'ON' : 'OFF'}`, callback_data: 'cfg_toggle_share' }
    ]);
    rows.push([
      { text: `Duplicate: ${conflictLabel(eff.conflict || 'rename')}`, callback_data: 'cfg_conf_menu' },
      { text: `🎬 Media: ${yq}`, callback_data: 'cfg_yt_menu' }
    ]);
  } else {
    rows.push([
      { text: `ButtonMode: ${eff.buttonMode !== false ? 'ON' : 'OFF'}`, callback_data: 'cfg_toggle_btn' },
      { text: `🎬 Media: ${yq}`, callback_data: 'cfg_yt_menu', style: 'primary' }
    ]);
  }

  const kb = { inline_keyboard: rows };
  if (editMsgId) {
    await editMessage(chatId, editMsgId, text, env, kb);
  } else {
    await sendMessage(chatId, text, env, kb, null, threadId);
  }
}

function extractUrls(text, entities = null) {
  const matches = String(text || '').match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/gi) || [];
  const seen = new Set();
  const out = [];
  const pushUrl = (raw) => {
    const clean = String(raw || '').trim().replace(/[.,;!?)]+$/, '');
    if (clean && /^https?:\/\//i.test(clean) && !seen.has(clean) && out.length < MAX_BATCH_URLS) {
      seen.add(clean);
      out.push(clean);
    }
  };
  for (const raw of matches) {
    pushUrl(raw);
    if (out.length >= MAX_BATCH_URLS) return out;
  }
  if (Array.isArray(entities)) {
    for (const ent of entities) {
      if (ent?.type === 'text_link' && ent.url) {
        pushUrl(ent.url);
        if (out.length >= MAX_BATCH_URLS) break;
      }
    }
  }
  return out;
}

function guessNameFromUrl(url) {
  try {
    const u = new URL(url);
    const seg = u.pathname.split('/').filter(Boolean).pop();
    return seg ? decodeURIComponent(seg) : u.hostname;
  } catch (_) {
    return 'link';
  }
}

function parseTelegramPostUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 't.me' && host !== 'telegram.me' && host !== 'telegram.dog') {
      return null;
    }
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;

    if (parts[0] === 'c' && parts.length >= 3) {
      const internalId = parts[1];
      const msgId = parseInt(parts[parts.length - 1], 10);
      if (/^\d+$/.test(internalId) && Number.isInteger(msgId) && msgId > 0) {
        return { chat: `-100${internalId}`, messageId: msgId, isPrivate: true, url: rawUrl };
      }
      return null;
    }

    const chIdx = parts[0] === 's' && parts.length >= 3 ? 1 : 0;
    const channel = parts[chIdx];
    const msgId = parseInt(parts[parts.length - 1], 10);
    if (
      !channel ||
      channel.startsWith('+') ||
      /^(?:joinchat|addstickers|addlist|addemoji|proxy|socks|share|iv|login|confirmphone|contact)$/i.test(channel) ||
      !/^[a-zA-Z0-9_]{4,}$/.test(channel) ||
      !Number.isInteger(msgId) ||
      msgId <= 0
    ) {
      return null;
    }
    return { chat: channel, messageId: msgId, isPrivate: false, url: rawUrl };
  } catch (_) {
    return null;
  }
}

async function inspectTelegramPostLink(tgPost) {
  let fileName = `Telegram_${tgPost.isPrivate ? 'post' : tgPost.chat}_${tgPost.messageId}`;
  let sizeBytes = 0;
  if (!tgPost.isPrivate) {
    try {
      const embedUrl = `https://t.me/${encodeURIComponent(tgPost.chat)}/${tgPost.messageId}?embed=1&mode=tme`;
      const res = await fetch(embedUrl, { headers: { 'User-Agent': DEFAULT_UA } });
      if (res.ok) {
        const html = (await res.text()).slice(0, 65536);
        const titleM = html.match(/<div[^>]+class=["'][^"']*tgme_widget_message_document_title[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
        if (titleM && titleM[1]) {
          const clean = decodeHtmlEntities(titleM[1].replace(/<[^>]+>/g, '').trim()).replace(/[/\\?%*:|"<>]/g, '_');
          if (clean) fileName = clean;
        }
        const extraM = html.match(/<div[^>]+class=["'][^"']*tgme_widget_message_document_extra[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
        if (extraM && extraM[1]) {
          const szM = extraM[1].match(/([\d.]+)\s*(B|KB|KiB|MB|MiB|GB|GiB)/i);
          if (szM) {
            const val = parseFloat(szM[1]);
            const unit = szM[2].toUpperCase();
            const mult =
              unit === 'GB' || unit === 'GIB'
                ? 1024 ** 3
                : unit === 'MB' || unit === 'MIB'
                  ? 1024 ** 2
                  : unit === 'KB' || unit === 'KIB'
                    ? 1024
                    : 1;
            if (!Number.isNaN(val) && val > 0) {
              sizeBytes = Math.round(val * mult);
            }
          }
        }
      }
    } catch (_) {}
  }
  return { fileName, sizeBytes };
}

function parseDriveUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (!host.endsWith('drive.google.com') && !host.endsWith('docs.google.com') && host !== 'drive.usercontent.google.com') {
      return null;
    }
    const resourceKey = u.searchParams.get('resourcekey') || u.searchParams.get('resourceKey') || '';
    const folderMatch = u.pathname.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
    if (folderMatch) {
      return { id: folderMatch[1], resourceKey, isFolder: true };
    }
    const fileMatch = u.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,})/);
    if (fileMatch) {
      return { id: fileMatch[1], resourceKey, isFolder: false };
    }
    const idParam = u.searchParams.get('id');
    if (idParam && /^[a-zA-Z0-9_-]{10,}$/.test(idParam)) {
      return { id: idParam, resourceKey, isFolder: false };
    }
    return null;
  } catch (_) {
    return null;
  }
}

async function inspectDriveLink(info, accessToken) {
  try {
    const headers = { Authorization: `Bearer ${accessToken}` };
    if (info.resourceKey) {
      headers['X-Goog-Drive-Resource-Keys'] = `${info.id}/${info.resourceKey}`;
    }
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(info.id)}?fields=id,name,mimeType,size,webViewLink&supportsAllDrives=true`,
      { headers }
    );
    const data = await res.json();
    if (!res.ok || !data.id) {
      return { valid: false, reason: extractDriveApiError(data, 'Could not inspect Google Drive link') };
    }
    const isFolder = data.mimeType === FOLDER_MIME;
    return {
      valid: true,
      fileName: data.name || 'Drive Item',
      sizeBytes: data.size ? parseInt(data.size, 10) : 0,
      contentType: data.mimeType || 'application/octet-stream',
      acceptRanges: true,
      isFolder
    };
  } catch (err) {
    return { valid: false, reason: `Drive inspection error: ${err.message}` };
  }
}

const DIRECT_FILE_EXT_RE = /\.(zip|rar|7z|tar\.gz|tgz|tar\.bz2|tar\.xz|txz|mkv|mp4|avi|webm|mov|m4v|mp3|flac|m4a|ogg|wav|iso|img|apk|exe|msi|dmg|deb|rpm|appimage|pdf|epub|bin)(\?.*)?$/i;
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WGET_UA = 'Wget/1.21.3';

function isSourceForgeHost(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  return h === 'sourceforge.net' || h === 'sf.net' || h.endsWith('.sourceforge.net');
}

function isSourceForgeUrl(rawUrl) {
  try {
    return isSourceForgeHost(new URL(rawUrl).hostname);
  } catch (_) {
    return false;
  }
}

function uaForUrl(rawUrl) {
  return isSourceForgeUrl(rawUrl) ? WGET_UA : DEFAULT_UA;
}

// ============================================================================
// GOFILE SOURCE (download FROM Gofile)
// Gofile's store links are authorized by the same guest token that listed the
// content. The website token is derived from UA + account token + a rotating
// salt; the salt lives (hex-escaped) in https://gofile.io/js/wt.obf.js.
// ============================================================================

const GOFILE_API_BASE = 'https://api.gofile.io';
const GOFILE_DEFAULT_WT_SALT = '12af056dacea0b';
let gofileSaltCache = { salt: '', at: 0 };

function isGofileHost(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  return h === 'gofile.io' || h.endsWith('.gofile.io');
}

function isGofileUrl(rawUrl) {
  return !!parseGofileUrl(rawUrl);
}

function isGofileContentId(value) {
  const v = String(value || '').trim();
  if (!v) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return true;
  if (!/^[A-Za-z0-9]{8}$/.test(v)) return false;
  return !['download', 'contents', 'accounts', 'uploadfile', 'createfolder'].includes(v.toLowerCase());
}

function parseGofileUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!isGofileHost(host)) return null;

    for (const key of ['c', 'id', 'contentId', 'code']) {
      const v = (u.searchParams.get(key) || '').trim();
      if (isGofileContentId(v)) {
        return { id: v, host, url: u.toString(), isStore: host !== 'gofile.io' };
      }
    }

    const segs = u.pathname.split('/').filter(Boolean).map(s => decodeURIComponent(s));
    let cand = '';
    if (segs[0] === 'd' && segs[1]) cand = segs[1];
    else if (segs[0] === 'download' && segs[1]) cand = segs[1] === 'web' ? (segs[2] || '') : segs[1];
    else if (segs[0] === 'f' && segs[1]) cand = segs[1];
    if (isGofileContentId(cand)) {
      return { id: cand, host, url: u.toString(), isStore: host !== 'gofile.io' };
    }

    const uuid = u.pathname.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuid) return { id: uuid[0], host, url: u.toString(), isStore: host !== 'gofile.io' };
    return null;
  } catch (_) {
    return null;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function gofileWebsiteToken(ua, token, salt) {
  const slot = Math.floor(Date.now() / 1000 / 14400);
  const raw = `${ua}::en-US::${token}::${slot}::${salt}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function getGofileWtSalt(env, force = false) {
  const override = String(env?.GOFILE_WT_SALT || '').trim();
  if (override) return override;
  if (!force && gofileSaltCache.salt && Date.now() - gofileSaltCache.at < 60 * 60 * 1000) {
    return gofileSaltCache.salt;
  }
  try {
    const res = await fetchWithTimeout(
      'https://gofile.io/js/wt.obf.js',
      { headers: { 'User-Agent': DEFAULT_UA, Accept: '*/*' } },
      6000
    );
    if (res.ok) {
      const text = await res.text();
      const decoded = text.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      const hits = decoded.match(/[0-9a-f]{12,20}/g) || [];
      const salt = hits.find(s => /[a-f]/.test(s) && /\d/.test(s)) || hits[0];
      if (salt) {
        gofileSaltCache = { salt, at: Date.now() };
        return salt;
      }
    }
  } catch (_) {}
  return GOFILE_DEFAULT_WT_SALT;
}

async function gofileApiFetch(path, opts = {}) {
  const {
    method = 'GET',
    token = '',
    env,
    body = null,
    timeoutMs = 9000,
    retrySalt = true
  } = opts;
  const ua = DEFAULT_UA;

  const doFetch = async (salt) => {
    const wt = await gofileWebsiteToken(ua, token, salt);
    const headers = {
      'User-Agent': ua,
      'X-Website-Token': wt,
      'X-BL': 'en-US',
      Accept: '*/*',
      Origin: 'https://gofile.io',
      Referer: 'https://gofile.io/'
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      headers.Cookie = `accountToken=${token}`;
    }
    if (body !== null) headers['Content-Type'] = 'application/json';
    const res = await fetchWithTimeout(`${GOFILE_API_BASE}${path}`, {
      method,
      headers,
      body: body === null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      redirect: 'follow'
    }, timeoutMs);
    let data = null;
    try { data = await res.json(); } catch (_) {}
    return { res, data };
  };

  let salt = await getGofileWtSalt(env);
  let out = await doFetch(salt);
  if (retrySalt && out.data?.status === 'error-notPremium') {
    salt = await getGofileWtSalt(env, true);
    out = await doFetch(salt);
  }
  return out;
}

async function gofileGuestToken(env) {
  const { res, data } = await gofileApiFetch('/accounts', { method: 'POST', body: {}, env });
  const token = data?.data?.token;
  if (!res.ok || data?.status !== 'ok' || !token) {
    throw new Error(data?.status || `HTTP ${res.status}`);
  }
  return token;
}

async function inspectGofileLink(info, env) {
  try {
    const token = await gofileGuestToken(env);
    const { res, data } = await gofileApiFetch(
      `/contents/${encodeURIComponent(info.id)}?cache=true&page=1&pageSize=1000&sortField=createTime&sortDirection=1`,
      { token, env, timeoutMs: 10000 }
    );
    const status = data?.status;
    const d = data?.data || {};
    if (status === 'error-notFound' || res.status === 404) {
      return { valid: false, reason: 'Gofile content was not found (expired, deleted, or invalid link).' };
    }
    if (status !== 'ok' || !d.id) {
      return { valid: false, reason: `Gofile API error: ${status || `HTTP ${res.status}`}` };
    }
    if (d.canAccess === false) {
      return { valid: false, reason: 'This Gofile content is not publicly accessible.' };
    }
    const isFolder = d.type === 'folder';
    const name = String(d.name || '').trim() || `Gofile_${String(info.id).slice(0, 8)}`;
    const size = isFolder ? Number(d.totalSize || 0) : Number(d.size || 0);
    return {
      valid: true,
      fileName: name,
      sizeBytes: size,
      contentType: isFolder ? 'inode/directory' : (d.mimetype || 'application/octet-stream'),
      acceptRanges: true,
      isFolder,
      gofileMeta: {
        id: d.id || info.id,
        name,
        size,
        childrenCount: isFolder ? Number(d.childrenCount || 0) : 0,
        md5: d.md5 || '',
        type: d.type || 'file'
      }
    };
  } catch (err) {
    // Cloudflare egress can be blocked by Gofile. Keep the task usable and let
    // the runner inspect with Chrome impersonation.
    const guess = guessNameFromUrl(info.url || '') || `Gofile_${String(info.id).slice(0, 8)}`;
    return {
      valid: true,
      fallback: true,
      fileName: guess,
      sizeBytes: 0,
      contentType: 'application/octet-stream',
      acceptRanges: true,
      isFolder: false,
      gofileMeta: { id: info.id, name: guess, size: 0, childrenCount: 0, md5: '', type: 'file' },
      warning: `Gofile metadata unavailable from Worker (${err?.message || err}); runner will inspect.`
    };
  }
}

const PIXELDRAIN_HOSTS = new Set([
  'pixeldrain.com',
  'pixeldrain.net',
  'pixeldra.in',
  'pixeldrain.nl',
  'pixeldrain.biz',
  'pixeldrain.tech',
  'pixeldrain.dev'
]);

function isPixeldrainHost(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  return PIXELDRAIN_HOSTS.has(h);
}

function parsePixeldrainUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!isPixeldrainHost(host)) return null;
    const p = u.pathname;
    const mFile = p.match(/^\/(?:u|file|api\/file)\/([A-Za-z0-9_-]+)/);
    if (mFile) {
      const id = mFile[1];
      return {
        kind: 'file',
        id,
        fsPath: '',
        url: u.toString(),
        dlUrl: `https://pixeldrain.net/api/file/${encodeURIComponent(id)}?download`,
        fallbackUrl: `https://pixeldrain.com/api/file/${encodeURIComponent(id)}?download`,
        infoPath: `/api/file/${encodeURIComponent(id)}/info`
      };
    }
    const mList = p.match(/^\/(?:l|api\/list)\/([A-Za-z0-9_-]+)/);
    if (mList) {
      const id = mList[1];
      return {
        kind: 'list',
        id,
        fsPath: '',
        url: u.toString(),
        dlUrl: `https://pixeldrain.net/api/list/${encodeURIComponent(id)}/zip`,
        fallbackUrl: `https://pixeldrain.com/api/list/${encodeURIComponent(id)}/zip`,
        infoPath: `/api/list/${encodeURIComponent(id)}`
      };
    }
    const mFs = p.match(/^\/(?:d|api\/filesystem)\/([^?#]+)/);
    if (mFs) {
      const cleanPath = mFs[1].replace(/^\/+|\/+$/g, '');
      const bucket = cleanPath.split('/')[0] || '';
      if (!bucket) return null;
      const encPath = cleanPath.split('/').map(seg => encodeURIComponent(decodeURIComponent(seg))).join('/');
      return {
        kind: 'fs',
        id: bucket,
        fsPath: cleanPath,
        url: u.toString(),
        dlUrl: `https://pixeldrain.net/api/filesystem/${encPath}?attach`,
        fallbackUrl: `https://pixeldrain.com/api/filesystem/${encPath}?attach`,
        infoPath: `/api/filesystem/${encPath}?stat`
      };
    }
  } catch (_) {}
  return null;
}

function isPixeldrainUrl(rawUrl) {
  return !!parsePixeldrainUrl(rawUrl);
}

async function pixeldrainApiGet(apiPath, env) {
  const headers = { 'User-Agent': DEFAULT_UA, Accept: 'application/json' };
  const apiKey = String(env?.PIXELDRAIN_API_KEY || '').trim();
  if (apiKey) {
    headers.Authorization = `Basic ${btoa(`:${apiKey}`)}`;
  }
  let lastErr = null;
  for (const base of ['https://pixeldrain.com', 'https://pixeldrain.net']) {
    try {
      const res = await fetchWithTimeout(`${base}${apiPath}`, { headers }, 8000);
      const data = await res.json().catch(() => null);
      if (res.status >= 500 && base === 'https://pixeldrain.com') continue;
      return { res, data };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Pixeldrain API unreachable');
}

async function inspectPixeldrainLink(pdInfo, env) {
  try {
    const { res, data } = await pixeldrainApiGet(pdInfo.infoPath, env);
    if (res.status === 404 || res.status === 410 || data?.value === 'not_found' || data?.value === 'path_not_found') {
      return { valid: false, reason: data?.message || 'Pixeldrain file/list was not found or expired.' };
    }
    if (res.status === 451 || data?.value === 'unavailable_for_legal_reasons') {
      return { valid: false, reason: 'Pixeldrain removed this file due to a legal takedown (HTTP 451).' };
    }
    if (!res.ok && (!data || data.success === false)) {
      if (res.status === 401 || res.status === 403 || res.status === 400) {
        if (['virus_detected_captcha_required', 'permission_denied', 'authentication_required'].includes(data?.value)) {
          return { valid: false, reason: data?.message || `Pixeldrain access denied (${data?.value}).` };
        }
      }
      throw new Error(data?.message || `HTTP ${res.status}`);
    }

    if (pdInfo.kind === 'file') {
      const avail = String(data?.availability || '');
      if (avail === 'virus_detected_captcha_required' || avail === 'unavailable_for_legal_reasons') {
        return { valid: false, reason: data?.availability_message || `Pixeldrain blocked download (${avail}).` };
      }
      const name = String(data?.name || '').trim() || `pixeldrain_${pdInfo.id}.bin`;
      const size = Number(data?.size || 0);
      const viaSuffix = Number(data?.download_speed_limit || 0) > 0 ? ' (Throttled)' : '';
      return {
        valid: true,
        fileName: name,
        sizeBytes: size,
        contentType: data?.mime_type || 'application/octet-stream',
        acceptRanges: true,
        isFolder: false,
        resolvedVia: `Pixeldrain API${viaSuffix}`,
        pdMeta: {
          type: 'pixeldrain',
          pdKind: 'file',
          id: pdInfo.id,
          fsPath: '',
          url: pdInfo.url,
          dlUrl: pdInfo.dlUrl,
          fallbackUrl: pdInfo.fallbackUrl,
          name,
          size,
          mimeType: data?.mime_type || 'application/octet-stream',
          sha256: data?.hash_sha256 || '',
          isFolder: false,
          childrenCount: 0
        }
      };
    }

    if (pdInfo.kind === 'list') {
      const files = Array.isArray(data?.files) ? data.files : [];
      if (!files.length) {
        return { valid: false, reason: 'This Pixeldrain list contains no files.' };
      }
      const totalSize = files.reduce((acc, f) => acc + Number(f?.size || 0), 0);
      const title = String(data?.title || '').trim() || `Pixeldrain_List_${pdInfo.id}`;
      return {
        valid: true,
        fileName: title,
        sizeBytes: totalSize,
        contentType: 'inode/directory',
        acceptRanges: true,
        isFolder: true,
        resolvedVia: 'Pixeldrain List API',
        pdMeta: {
          type: 'pixeldrain',
          pdKind: 'list',
          id: pdInfo.id,
          fsPath: '',
          url: pdInfo.url,
          dlUrl: pdInfo.dlUrl,
          fallbackUrl: pdInfo.fallbackUrl,
          name: title,
          size: totalSize,
          isFolder: true,
          childrenCount: files.length
        }
      };
    }

    // Filesystem node (/d/bucket[/subpath])
    const pathArr = Array.isArray(data?.path) ? data.path : [];
    const baseIdx = Number.isInteger(data?.base_index) ? data.base_index : (pathArr.length - 1);
    const node = pathArr[baseIdx] || data || {};
    const isDir = node?.type === 'dir';
    const children = Array.isArray(data?.children) ? data.children : [];
    const name = String(node?.name || '').trim() || pdInfo.id;
    const size = isDir
      ? children.reduce((acc, c) => acc + Number(c?.file_size || 0), 0)
      : Number(node?.file_size || 0);
    return {
      valid: true,
      fileName: name,
      sizeBytes: size,
      contentType: isDir ? 'inode/directory' : (node?.file_type || 'application/octet-stream'),
      acceptRanges: true,
      isFolder: isDir,
      resolvedVia: isDir ? 'Pixeldrain Folder API' : 'Pixeldrain Filesystem API',
      pdMeta: {
        type: 'pixeldrain',
        pdKind: 'fs',
        id: pdInfo.id,
        fsPath: pdInfo.fsPath,
        url: pdInfo.url,
        dlUrl: pdInfo.dlUrl,
        fallbackUrl: pdInfo.fallbackUrl,
        name,
        size,
        mimeType: isDir ? 'inode/directory' : (node?.file_type || 'application/octet-stream'),
        sha256: isDir ? '' : (node?.sha256_sum || ''),
        isFolder: isDir,
        childrenCount: isDir ? children.length : 0
      }
    };
  } catch (err) {
    const guess = pdInfo.kind === 'list' ? `Pixeldrain_List_${pdInfo.id}` : `pixeldrain_${pdInfo.id}`;
    return {
      valid: true,
      fallback: true,
      fileName: guess,
      sizeBytes: 0,
      contentType: pdInfo.kind === 'list' ? 'inode/directory' : 'application/octet-stream',
      acceptRanges: true,
      isFolder: pdInfo.kind === 'list',
      resolvedVia: 'Pixeldrain (Runner Metadata)',
      pdMeta: {
        type: 'pixeldrain',
        pdKind: pdInfo.kind,
        id: pdInfo.id,
        fsPath: pdInfo.fsPath || '',
        url: pdInfo.url,
        dlUrl: pdInfo.dlUrl,
        fallbackUrl: pdInfo.fallbackUrl,
        name: guess,
        size: 0,
        isFolder: pdInfo.kind === 'list',
        childrenCount: 0
      }
    };
  }
}

function isMegaHost(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  return h === 'mega.nz' || h === 'mega.co.nz';
}

function parseMegaUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!isMegaHost(u.hostname)) return null;
    const canonBase = 'https://mega.nz';
    const path = u.pathname || '';
    const hash = u.hash || '';

    // Modern file: https://mega.nz/file/<id>#<key>
    const mFile = path.match(/^\/file\/([A-Za-z0-9_-]{4,})\/?$/);
    if (mFile) {
      const id = mFile[1];
      const key = hash.replace(/^#/, '').split(/[/?!]/)[0].trim();
      if (!key) {
        return { kind: 'invalid_key', id, key: '', subId: '', url: u.toString() };
      }
      return { kind: 'file', id, key, subId: '', url: `${canonBase}/file/${id}#${key}` };
    }

    // Modern folder (with optional /folder/<subId> or /file/<subId>): https://mega.nz/folder/<id>#<key>[/folder|<file>/<subId>]
    const mFolder = path.match(/^\/folder\/([A-Za-z0-9_-]{4,})(?:\/(folder|file)\/([A-Za-z0-9_-]{4,}))?\/?$/);
    if (mFolder) {
      const id = mFolder[1];
      const rawFrag = hash.replace(/^#/, '');
      const [keyPart, ...restParts] = rawFrag.split('/').filter(Boolean);
      const key = (keyPart || '').trim();
      if (!key) {
        return { kind: 'invalid_key', id, key: '', subId: '', url: u.toString() };
      }
      let subType = mFolder[2] || '';
      let subId = mFolder[3] || '';
      if (!subId && restParts.length >= 2 && (restParts[0] === 'folder' || restParts[0] === 'file')) {
        subType = restParts[0];
        subId = restParts[1];
      }
      if (subType === 'file' && subId) {
        return { kind: 'folder_file', id, key, subId, url: `${canonBase}/folder/${id}#${key}/file/${subId}` };
      }
      const suffix = subId ? `/folder/${subId}` : '';
      return { kind: 'folder', id, key, subId, url: `${canonBase}/folder/${id}#${key}${suffix}` };
    }

    // Legacy file / folder hash links: #!<id>!<key> and #F!<id>!<key>[!<subId>]
    if (hash.startsWith('#!')) {
      const parts = hash.slice(2).split('!');
      const id = (parts[0] || '').trim();
      const key = (parts[1] || '').trim();
      if (!id || !key) {
        return { kind: 'invalid_key', id, key: '', subId: '', url: u.toString() };
      }
      return { kind: 'file', id, key, subId: '', url: `${canonBase}/file/${id}#${key}` };
    }
    if (hash.startsWith('#F!')) {
      const parts = hash.slice(3).split('!');
      const id = (parts[0] || '').trim();
      const key = (parts[1] || '').trim();
      const subId = (parts[2] || '').trim();
      if (!id || !key) {
        return { kind: 'invalid_key', id, key: '', subId: '', url: u.toString() };
      }
      const suffix = subId ? `/folder/${subId}` : '';
      return { kind: 'folder', id, key, subId, url: `${canonBase}/folder/${id}#${key}${suffix}` };
    }

    if (path.startsWith('/file') || path.startsWith('/folder')) {
      return { kind: 'invalid_key', id: '', key: '', subId: '', url: u.toString() };
    }
  } catch (_) {}
  return null;
}

function megaBase64UrlDecode(str) {
  let s = String(str || '').trim().replace(/-/g, '+').replace(/_/g, '/').replace(/,/g, '');
  while (s.length % 4 !== 0) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function megaXorFileKey(rawKey) {
  if (rawKey.length < 32) return rawKey.slice(0, 16);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = rawKey[i] ^ rawKey[i + 16];
  return out;
}

async function megaAesCbcDecryptRawZeroIv(cipherBytes, keyBytes) {
  if (!cipherBytes?.length || cipherBytes.length % 16 !== 0 || keyBytes.length !== 16) return null;
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt', 'decrypt']);
  const lastBlock = cipherBytes.subarray(cipherBytes.length - 16);
  const padEnc = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: lastBlock }, cryptoKey, new Uint8Array(0));
  const combined = new Uint8Array(cipherBytes.length + 16);
  combined.set(cipherBytes, 0);
  combined.set(new Uint8Array(padEnc).subarray(0, 16), cipherBytes.length);
  const pt = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, cryptoKey, combined);
  return new Uint8Array(pt);
}

async function megaDecryptNodeKey(keyStr, sharedKey, rootId = '') {
  const segs = String(keyStr || '').split('/').filter(Boolean);
  const seg = (rootId && segs.find(s => s.startsWith(`${rootId}:`))) || segs[0] || '';
  const idx = seg.indexOf(':');
  if (idx === -1) return null;
  const enc = megaBase64UrlDecode(seg.slice(idx + 1));
  if (!enc.length || enc.length % 16 !== 0) return null;
  const out = new Uint8Array(enc.length);
  for (let off = 0; off < enc.length; off += 16) {
    const dec = await megaAesCbcDecryptRawZeroIv(enc.subarray(off, off + 16), sharedKey);
    if (!dec) return null;
    out.set(dec, off);
  }
  return out;
}

async function megaDecryptAttr(atB64, keyBytes16) {
  try {
    const enc = megaBase64UrlDecode(atB64);
    const pt = await megaAesCbcDecryptRawZeroIv(enc, keyBytes16);
    if (!pt) return null;
    const text = new TextDecoder().decode(pt).replace(/\0+$/g, '');
    if (!text.startsWith('MEGA{"')) return null;
    return JSON.parse(text.slice(4));
  } catch (_) {
    return null;
  }
}

function megaApiErrorText(code) {
  switch (Number(code)) {
    case -2:
    case -15:
      return 'Invalid Mega.nz link or encryption key.';
    case -9:
      return 'Mega.nz file or folder does not exist (removed or expired).';
    case -11:
      return 'Mega.nz link access denied or decryption key invalid.';
    case -16:
      return 'Mega.nz blocked this file/folder for Terms of Service violations.';
    case -17:
      return 'Mega.nz account transfer quota exceeded for this resource.';
    case -18:
      return 'Mega.nz resource is temporarily unavailable; try again shortly.';
    default:
      return `Mega.nz API returned error code ${code}.`;
  }
}

async function inspectMegaLink(megaInfo) {
  if (!megaInfo || megaInfo.kind === 'invalid_key') {
    return { valid: false, reason: 'Mega.nz link is missing its decryption key (the #key fragment at the end).' };
  }
  const isFolderRoot = megaInfo.kind === 'folder';
  try {
    if (megaInfo.kind === 'file') {
      const rawKey = megaBase64UrlDecode(megaInfo.key);
      const aesKey = megaXorFileKey(rawKey);
      if (aesKey.length !== 16) {
        return { valid: false, reason: 'Invalid Mega.nz file decryption key.' };
      }
      const res = await fetchWithTimeout(
        'https://g.api.mega.co.nz/cs?id=0',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': DEFAULT_UA },
          body: JSON.stringify([{ a: 'g', p: megaInfo.id }])
        },
        8000
      );
      const data = await res.json().catch(() => null);
      if (typeof data === 'number' && data < 0) {
        return { valid: false, reason: megaApiErrorText(data) };
      }
      const first = Array.isArray(data) ? data[0] : null;
      if (typeof first === 'number' && first < 0) {
        return { valid: false, reason: megaApiErrorText(first) };
      }
      if (!first || typeof first !== 'object' || !first.at) {
        throw new Error('Unexpected Mega API response');
      }
      const attr = await megaDecryptAttr(first.at, aesKey);
      if (!attr?.n) {
        return { valid: false, reason: 'Failed to decrypt Mega.nz file metadata (invalid key or corrupted link).' };
      }
      const sizeBytes = Number(first.s || 0);
      const fileName = String(attr.n).trim() || `mega_${megaInfo.id}`;
      return {
        valid: true,
        fileName,
        sizeBytes,
        contentType: 'application/octet-stream',
        isFolder: false,
        resolvedVia: 'Mega.nz API',
        megaMeta: {
          type: 'mega',
          megaKind: 'file',
          id: megaInfo.id,
          subId: '',
          url: megaInfo.url,
          name: fileName,
          size: sizeBytes,
          isFolder: false,
          childrenCount: 0
        }
      };
    }

    // Shared folder or /folder/.../file/<subId>
    const sharedKey = megaBase64UrlDecode(megaInfo.key).slice(0, 16);
    if (sharedKey.length !== 16) {
      return { valid: false, reason: 'Invalid Mega.nz folder decryption key.' };
    }
    const res = await fetchWithTimeout(
      `https://g.api.mega.co.nz/cs?id=0&n=${encodeURIComponent(megaInfo.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': DEFAULT_UA },
        body: JSON.stringify([{ a: 'f', c: 1, ca: 1, r: 1 }])
      },
      8000
    );
    const data = await res.json().catch(() => null);
    if (typeof data === 'number' && data < 0) {
      return { valid: false, reason: megaApiErrorText(data) };
    }
    const first = Array.isArray(data) ? data[0] : null;
    if (typeof first === 'number' && first < 0) {
      return { valid: false, reason: megaApiErrorText(first) };
    }
    const nodes = Array.isArray(first?.f) ? first.f : null;
    if (!nodes || !nodes.length) {
      return { valid: false, reason: 'This Mega.nz folder appears empty or unavailable.' };
    }

    const byId = new Map();
    const childrenMap = new Map();
    for (const n of nodes) {
      if (!n || !n.h) continue;
      byId.set(n.h, n);
      if (n.p) {
        if (!childrenMap.has(n.p)) childrenMap.set(n.p, []);
        childrenMap.get(n.p).push(n);
      }
    }

    if (megaInfo.kind === 'folder_file' && megaInfo.subId) {
      const targetNode = byId.get(megaInfo.subId);
      if (!targetNode || targetNode.t !== 0) {
        return { valid: false, reason: 'Target file was not found inside this Mega.nz folder.' };
      }
      const nodeKey = await megaDecryptNodeKey(targetNode.k, sharedKey, megaInfo.id);
      const attr = nodeKey ? await megaDecryptAttr(targetNode.a, megaXorFileKey(nodeKey)) : null;
      const fileName = String(attr?.n || '').trim() || `mega_${megaInfo.subId}`;
      const sizeBytes = Number(targetNode.s || 0);
      return {
        valid: true,
        fileName,
        sizeBytes,
        contentType: 'application/octet-stream',
        isFolder: false,
        resolvedVia: 'Mega.nz Folder File API',
        megaMeta: {
          type: 'mega',
          megaKind: 'folder_file',
          id: megaInfo.id,
          subId: megaInfo.subId,
          url: megaInfo.url,
          name: fileName,
          size: sizeBytes,
          isFolder: false,
          childrenCount: 0
        }
      };
    }

    const rootNode = (megaInfo.subId && byId.get(megaInfo.subId)) || nodes.find(n => n.t === 1 && !byId.has(n.p)) || nodes.find(n => n.t === 1);
    if (!rootNode) {
      return { valid: false, reason: 'Could not locate target folder inside Mega.nz share.' };
    }
    const rootKey = await megaDecryptNodeKey(rootNode.k, sharedKey, megaInfo.id);
    const rootAttr = rootKey ? await megaDecryptAttr(rootNode.a, rootKey.slice(0, 16)) : null;
    const folderName = String(rootAttr?.n || '').trim() || `Mega_${megaInfo.id}`;

    let totalSize = 0;
    let fileCount = 0;
    const queue = [rootNode.h];
    const seen = new Set();
    while (queue.length) {
      const curId = queue.shift();
      if (seen.has(curId)) continue;
      seen.add(curId);
      for (const ch of (childrenMap.get(curId) || [])) {
        if (ch.t === 0) {
          fileCount++;
          totalSize += Number(ch.s || 0);
        } else if (ch.t === 1) {
          queue.push(ch.h);
        }
      }
    }
    if (fileCount === 0) {
      return { valid: false, reason: 'This Mega.nz folder contains no downloadable files.' };
    }
    return {
      valid: true,
      fileName: folderName,
      sizeBytes: totalSize,
      contentType: 'inode/directory',
      isFolder: true,
      resolvedVia: 'Mega.nz Folder API',
      megaMeta: {
        type: 'mega',
        megaKind: megaInfo.subId ? 'subfolder' : 'folder',
        id: megaInfo.id,
        subId: megaInfo.subId || '',
        url: megaInfo.url,
        name: folderName,
        size: totalSize,
        isFolder: true,
        childrenCount: fileCount
      }
    };
  } catch (_) {
    const guess = isFolderRoot ? `Mega_${megaInfo.id}` : `mega_${megaInfo.id}`;
    return {
      valid: true,
      fallback: true,
      fileName: guess,
      sizeBytes: 0,
      contentType: isFolderRoot ? 'inode/directory' : 'application/octet-stream',
      isFolder: isFolderRoot,
      resolvedVia: 'Mega.nz (Runner Metadata)',
      megaMeta: {
        type: 'mega',
        megaKind: megaInfo.kind,
        id: megaInfo.id,
        subId: megaInfo.subId || '',
        url: megaInfo.url,
        name: guess,
        size: 0,
        isFolder: isFolderRoot,
        childrenCount: 0
      }
    };
  }
}

async function resolveMegaInput(megaInfo, rawUrl, viaChain = []) {
  const insp = await inspectMegaLink(megaInfo);
  if (!insp.valid) {
    return { kind: 'error', reason: insp.reason };
  }
  return {
    kind: 'mega',
    megaInfo: insp.megaMeta,
    verification: {
      valid: true,
      fileName: insp.fileName,
      sizeBytes: insp.sizeBytes || 0,
      contentType: insp.contentType || 'application/octet-stream',
      acceptRanges: true,
      isFolder: !!insp.isFolder
    },
    finalUrl: insp.megaMeta?.url || rawUrl,
    sourceUrl: insp.megaMeta?.url || rawUrl,
    resolvedVia: [...viaChain, insp.resolvedVia || 'Mega.nz API'].filter(Boolean).join(' → ')
  };
}

function normalizeSourceForgeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'sourceforge.net') {
      const mP = u.pathname.match(/^\/p\/([^/]+)(\/files(?:\/.*)?)$/);
      if (mP) {
        u.pathname = `/projects/${mP[1]}${mP[2]}`;
        return u.toString();
      }
      const mPOnly = u.pathname.match(/^\/p\/([^/]+)\/?$/);
      if (mPOnly) {
        u.pathname = `/projects/${mPOnly[1]}/files/`;
        return u.toString();
      }
    }
  } catch (_) {}
  return rawUrl;
}

function parseSourceForgeProjectPath(rawUrl) {
  try {
    const norm = normalizeSourceForgeUrl(rawUrl);
    const u = new URL(norm);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'sourceforge.net') return null;

    const mRoot = u.pathname.match(/^\/projects\/([^/]+)\/?$/);
    if (mRoot) {
      return { kind: 'folder', project: mRoot[1], relPath: '', folderUrl: `https://sourceforge.net/projects/${mRoot[1]}/files/` };
    }

    const mFilesRoot = u.pathname.match(/^\/projects\/([^/]+)\/files\/?$/);
    if (mFilesRoot) {
      return { kind: 'folder', project: mFilesRoot[1], relPath: '', folderUrl: `https://sourceforge.net/projects/${mFilesRoot[1]}/files/` };
    }

    const mFiles = u.pathname.match(/^\/projects\/([^/]+)\/files\/(.+)$/);
    if (!mFiles) return null;

    const project = mFiles[1];
    const rawRest = mFiles[2];
    const trimmedRest = rawRest.replace(/\/+$/, '');
    if (trimmedRest === 'latest/download') {
      return {
        kind: 'file',
        project,
        relPath: 'latest',
        fileName: `${project}_latest`,
        directUrl: `https://sourceforge.net/projects/${project}/files/latest/download`,
        sourceUrl: `https://sourceforge.net/projects/${project}/files/latest/download`
      };
    }
    if (trimmedRest.endsWith('/download')) {
      const rel = trimmedRest.slice(0, -'/download'.length).replace(/^\/+|\/+$/g, '');
      const fName = decodeURIComponent(rel.split('/').filter(Boolean).pop() || `${project}_file`);
      return {
        kind: 'file',
        project,
        relPath: rel,
        fileName: fName,
        directUrl: `https://downloads.sourceforge.net/project/${project}/${rel}?viasf=1`,
        sourceUrl: `https://sourceforge.net/projects/${project}/files/${rel}/download`
      };
    }
    if (rawRest.endsWith('/')) {
      const rel = trimmedRest.replace(/^\/+|\/+$/g, '');
      return {
        kind: 'folder',
        project,
        relPath: rel,
        folderUrl: `https://sourceforge.net/projects/${project}/files/${rel}/`
      };
    }

    const rel = trimmedRest.replace(/^\/+|\/+$/g, '');
    const fName = decodeURIComponent(rel.split('/').filter(Boolean).pop() || `${project}_file`);
    return {
      kind: 'maybe',
      project,
      relPath: rel,
      fileName: fName,
      directUrl: `https://downloads.sourceforge.net/project/${project}/${rel}?viasf=1`,
      sourceUrl: `https://sourceforge.net/projects/${project}/files/${rel}/download`,
      folderUrl: `https://sourceforge.net/projects/${project}/files/${rel}/`
    };
  } catch (_) {
    return null;
  }
}

async function fetchSourceForgeRssItems(project, dirRelPath = '') {
  const cleanDir = String(dirRelPath || '').replace(/^\/+|\/+$/g, '');
  const rssPath = cleanDir ? `/${cleanDir}` : '/';
  const rssUrl = `https://sourceforge.net/projects/${encodeURIComponent(project)}/rss?path=${encodeURIComponent(rssPath)}`;
  try {
    const res = await fetch(rssUrl, {
      method: 'GET',
      headers: { 'User-Agent': WGET_UA, Accept: 'application/rss+xml, application/xml, text/xml' },
      redirect: 'follow'
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = itemRe.exec(xml)) !== null) {
      const blk = m[1];
      const linkM = blk.match(/<link>([\s\S]*?)<\/link>/i);
      const titleM = blk.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
      const szM = blk.match(/\bfilesize=["'](\d+)["']/i);
      const link = decodeHtmlEntities((linkM?.[1] || '').trim());
      if (!link || /\/files\/latest\/download$/i.test(link)) continue;
      items.push({
        link,
        relPath: (titleM?.[1] || '').trim().replace(/^\/+/, ''),
        sizeBytes: szM ? parseInt(szM[1], 10) || 0 : 0
      });
    }
    return items;
  } catch (_) {
    return [];
  }
}

async function buildSourceForgeRunnerFallback(rawUrl, sfMeta) {
  let fileName = sfMeta?.fileName || '';
  let sizeBytes = 0;

  if (!fileName) {
    try {
      const u = new URL(rawUrl);
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts[parts.length - 1] === 'download' && parts.length >= 2) {
        fileName = decodeURIComponent(parts[parts.length - 2]);
      } else if (parts.length) {
        fileName = decodeURIComponent(parts[parts.length - 1]);
      }
    } catch (_) {}
  }

  if (sfMeta?.project && sfMeta?.relPath && sfMeta.relPath !== 'latest') {
    const dirParts = sfMeta.relPath.split('/').filter(Boolean);
    dirParts.pop();
    const rssItems = await fetchSourceForgeRssItems(sfMeta.project, dirParts.join('/'));
    const match = rssItems.find(it => it.relPath === sfMeta.relPath || it.link.includes(`/${sfMeta.relPath}/download`));
    if (match) {
      if (match.sizeBytes > 0) sizeBytes = match.sizeBytes;
      if (!fileName && match.relPath) fileName = match.relPath.split('/').pop() || fileName;
    }
  }

  return {
    kind: 'url',
    verification: {
      valid: true,
      fileName: fileName || 'sourceforge_file.bin',
      sizeBytes,
      contentType: 'application/octet-stream',
      acceptRanges: true
    },
    finalUrl: sfMeta?.directUrl || rawUrl,
    sourceUrl: sfMeta?.sourceUrl || rawUrl,
    resolvedVia: 'SourceForge (Runner)'
  };
}

async function expandSourceForgeFolder(folderUrl, maxFiles = MAX_BATCH_URLS) {
  const queue = [folderUrl];
  const seenPages = new Set();
  const files = [];
  const seenFiles = new Set();

  while (queue.length && seenPages.size < 12 && files.length < maxFiles) {
    const pageUrl = queue.shift();
    if (seenPages.has(pageUrl)) continue;
    seenPages.add(pageUrl);

    let htmlText = '';
    try {
      const res = await fetch(pageUrl, {
        method: 'GET',
        headers: { 'User-Agent': WGET_UA, Accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow'
      });
      if (res.ok) {
        htmlText = await res.text();
      }
    } catch (_) {}

    if (htmlText) {
      const rowRe = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;
      let m;
      while ((m = rowRe.exec(htmlText)) !== null) {
        const trAttrs = m[1];
        const trBody = m[2];
        const cls = extractAttr(trAttrs, 'class').toLowerCase();
        const hrefMatch = trBody.match(/<a\b[^>]*\bhref=["']([^"']+)["']/i);
        if (!hrefMatch) continue;

        let absUrl;
        try {
          absUrl = new URL(decodeHtmlEntities(hrefMatch[1]), pageUrl).toString();
        } catch (_) {
          continue;
        }

        if (/\bfile\b/.test(cls) && absUrl.includes('/files/') && absUrl.endsWith('/download')) {
          if (/\/files\/latest\/download$/i.test(absUrl)) continue;
          if (!seenFiles.has(absUrl)) {
            seenFiles.add(absUrl);
            files.push(absUrl);
            if (files.length >= maxFiles) break;
          }
        } else if (/\bfolder\b/.test(cls) && absUrl.includes('/files/') && !absUrl.endsWith('/download')) {
          const cleanDir = absUrl.split('#')[0].split('?')[0];
          if (!seenPages.has(cleanDir) && !queue.includes(cleanDir)) {
            queue.push(cleanDir);
          }
        }
      }
    }
  }

  // Fallback to SourceForge RSS feed if HTML folder listing was blocked or empty
  if (!files.length) {
    const sf = parseSourceForgeProjectPath(folderUrl);
    if (sf?.project) {
      const rssItems = await fetchSourceForgeRssItems(sf.project, sf.relPath || '');
      for (const it of rssItems) {
        if (!seenFiles.has(it.link)) {
          seenFiles.add(it.link);
          files.push(it.link);
          if (files.length >= maxFiles) break;
        }
      }
    }
  }

  return files;
}

async function expandSourceForgeInputs(urls) {
  const out = [];
  const seen = new Set();
  const pushUrl = (u) => {
    if (u && !seen.has(u) && out.length < MAX_BATCH_URLS) {
      seen.add(u);
      out.push(u);
    }
  };

  for (const raw of urls) {
    let cur = normalizeSourceForgeUrl(raw);
    try {
      const host = new URL(cur).hostname.toLowerCase().replace(/^www\./, '');
      if (host === 'sf.net') {
        const r = await fetch(cur, { method: 'HEAD', headers: { 'User-Agent': WGET_UA }, redirect: 'follow' }).catch(() => null);
        if (r?.url) cur = normalizeSourceForgeUrl(r.url);
      }
    } catch (_) {}

    const sf = parseSourceForgeProjectPath(cur);
    if (!sf) {
      pushUrl(cur);
      continue;
    }
    if (sf.kind === 'file') {
      pushUrl(cur);
      continue;
    }
    if (sf.kind === 'maybe') {
      const v = await verifyDirectLink(sf.directUrl);
      if (v.valid || /\.[a-z0-9]{1,8}$/i.test(sf.relPath)) {
        pushUrl(cur);
        continue;
      }
    }
    const found = await expandSourceForgeFolder(sf.folderUrl, MAX_BATCH_URLS - out.length);
    if (!found.length) {
      // Worker may be CF-blocked by SourceForge; let runner crawl the folder directly
      pushUrl(sf.folderUrl);
      continue;
    }
    for (const f of found) pushUrl(f);
    if (out.length >= MAX_BATCH_URLS) break;
  }

  return { urls: out.length ? out : urls };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function rewriteKnownDirectUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');

    const pd = parsePixeldrainUrl(rawUrl);
    if (pd) {
      return { url: pd.dlUrl, via: pd.kind === 'list' ? 'Pixeldrain List' : 'Pixeldrain' };
    }

    if (host === 'dropbox.com') {
      if (u.searchParams.get('dl') !== '1') {
        u.searchParams.set('dl', '1');
        return { url: u.toString(), via: 'Dropbox' };
      }
    }

    if (host === 'github.com') {
      const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/);
      if (m) {
        return { url: `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`, via: 'GitHub Raw' };
      }
    }

    if (host === 'gitlab.com' && u.pathname.includes('/-/blob/')) {
      u.pathname = u.pathname.replace('/-/blob/', '/-/raw/');
      return { url: u.toString(), via: 'GitLab Raw' };
    }

    if (host === 'huggingface.co' && u.pathname.includes('/blob/')) {
      u.pathname = u.pathname.replace('/blob/', '/resolve/');
      return { url: u.toString(), via: 'Hugging Face' };
    }

    if (isSourceForgeHost(host)) {
      const sf = parseSourceForgeProjectPath(rawUrl);
      if (sf && (sf.kind === 'file' || sf.kind === 'maybe') && sf.directUrl && sf.directUrl !== rawUrl) {
        return { url: sf.directUrl, via: 'SourceForge', sourceUrl: sf.sourceUrl || '' };
      }
      if (host === 'master.dl.sourceforge.net') {
        const dlUrl = rawUrl.replace('://master.dl.sourceforge.net/', '://downloads.sourceforge.net/');
        return { url: dlUrl, via: 'SourceForge', sourceUrl: dlUrl };
      }
    }
  } catch (_) {}
  return null;
}

function detectChallengePage(headers, htmlText) {
  const cfMitigated = (headers?.get?.('cf-mitigated') || '').toLowerCase();
  if (cfMitigated === 'challenge') {
    return 'Protected by anti-bot verification. Open in your browser and send the direct file link.';
  }
  const low = (htmlText || '').slice(0, 60000).toLowerCase();
  if (
    low.includes('cf-turnstile') ||
    low.includes('challenges.cloudflare.com') ||
    low.includes('cdn-cgi/challenge-platform') ||
    low.includes('<title>just a moment...</title>') ||
    low.includes('g-recaptcha') ||
    low.includes('www.google.com/recaptcha') ||
    low.includes('h-captcha') ||
    low.includes('hcaptcha.com/1/api.js')
  ) {
    return 'Protected by CAPTCHA or anti-bot verification. Open in your browser and send the direct file link.';
  }
  return null;
}

function extractHtmlRedirect(htmlText, baseUrl) {
  const snippet = (htmlText || '').slice(0, 60000);
  const metaMatch = snippet.match(/<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url\s*=\s*([^"'\s>]+)/i) ||
    snippet.match(/<meta[^>]+content=["'][^"']*url\s*=\s*([^"'\s>]+)[^>]+http-equiv=["']?refresh["']?/i);
  if (metaMatch && metaMatch[1]) {
    try {
      const resolved = new URL(decodeHtmlEntities(metaMatch[1].trim()), baseUrl).toString();
      if (/^https?:\/\//i.test(resolved) && resolved !== baseUrl) return resolved;
    } catch (_) {}
  }

  const jsMatch = snippet.match(/(?:window\.location(?:\.href)?\s*=\s*|location\.replace\(\s*)["'](https?:\/\/[^"']+)["']/i);
  if (jsMatch && jsMatch[1]) {
    const resolved = decodeHtmlEntities(jsMatch[1].trim());
    if (resolved !== baseUrl) return resolved;
  }
  return null;
}

function extractAttr(tag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = tag.match(re);
  return m ? decodeHtmlEntities((m[1] ?? m[2] ?? m[3] ?? '').trim()) : '';
}

function extractHostDownloadCandidates(pageUrl, htmlText) {
  let host = '';
  let pathname = '';
  try {
    const u = new URL(pageUrl);
    host = u.hostname.toLowerCase().replace(/^www\./, '');
    pathname = u.pathname;
  } catch (_) {}

  if (host === 'mediafire.com' || host.endsWith('.mediafire.com')) {
    if (pathname.startsWith('/folder/')) {
      return { error: 'MediaFire folders are not supported as a single direct link.' };
    }
    const cands = [];
    const btnMatch = htmlText.match(/<a\b[^>]*\bid=["']downloadButton["'][^>]*>/i);
    if (btnMatch) {
      const href = extractAttr(btnMatch[0], 'href');
      if (/^https?:\/\//i.test(href)) {
        cands.push({ url: href, via: 'MediaFire', reExtractOnRunner: true });
      }
      const scrambled = extractAttr(btnMatch[0], 'data-scrambled-url');
      if (scrambled) {
        try {
          const decoded = atob(scrambled);
          if (/^https?:\/\//i.test(decoded)) {
            cands.push({ url: decoded, via: 'MediaFire', reExtractOnRunner: true });
          }
        } catch (_) {}
      }
    }
    if (cands.length) return { candidates: cands };
  }

  if (host === 'sourceforge.net') {
    const cands = [];
    const releaseMatch = htmlText.match(/data-release-url=["'](https?:\/\/[^"']+)["']/i);
    if (releaseMatch) {
      cands.push({ url: decodeHtmlEntities(releaseMatch[1]), via: 'SourceForge', reExtractOnRunner: true });
    }
    const dlLinkMatch = htmlText.match(/href=["'](https?:\/\/downloads\.sourceforge\.net\/[^"']+)["']/i);
    if (dlLinkMatch) {
      cands.push({ url: decodeHtmlEntities(dlLinkMatch[1]), via: 'SourceForge', reExtractOnRunner: true });
    }
    if (cands.length) return { candidates: cands };
  }

  if (host === 'onedrive.live.com' || host.endsWith('.sharepoint.com')) {
    try {
      const bytes = new TextEncoder().encode(pageUrl);
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return {
        candidates: [{ url: `https://api.onedrive.com/v1.0/shares/u!${b64}/root/content`, via: 'OneDrive', reExtractOnRunner: false }]
      };
    } catch (_) {}
  }

  // Generic HTML download button / direct binary link extractor
  const scored = [];
  const seen = new Set();
  const anchorRe = /<a\b([^>]{1,600})>/gi;
  let m;
  while ((m = anchorRe.exec(htmlText)) !== null) {
    const attrs = m[1];
    const href = extractAttr(attrs, 'href');
    if (!href || href.startsWith('#') || /^(?:javascript|mailto|tel):/i.test(href)) continue;

    let absUrl;
    try {
      absUrl = new URL(href, pageUrl).toString();
    } catch (_) {
      continue;
    }
    if (!/^https?:\/\//i.test(absUrl) || absUrl === pageUrl || seen.has(absUrl)) continue;
    seen.add(absUrl);

    const idVal = extractAttr(attrs, 'id').toLowerCase();
    const clsVal = extractAttr(attrs, 'class').toLowerCase();
    const hasDownloadAttr = /\bdownload\b/i.test(attrs);
    let score = 0;
    if (hasDownloadAttr) score += 5;
    if (/(?:^|[\s_-])(download|dl-btn|dl_btn|download-btn|btn-download)(?:$|[\s_-])/i.test(`${idVal} ${clsVal}`)) score += 4;
    if (DIRECT_FILE_EXT_RE.test(absUrl)) score += 3;

    if (score >= 3) {
      scored.push({ url: absUrl, via: 'Page Extractor', reExtractOnRunner: false, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return { candidates: scored.slice(0, 3) };
}

function parseMetaFromResponse(res, fallbackUrl) {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const contentDisp = res.headers.get('content-disposition') || '';
  const acceptRanges = (res.headers.get('accept-ranges') || '').toLowerCase() === 'bytes' || res.status === 206;

  let sizeBytes = 0;
  const contentRange = res.headers.get('content-range') || '';
  const rangeMatch = contentRange.match(/\/(\d+)$/);
  if (rangeMatch) {
    sizeBytes = parseInt(rangeMatch[1], 10);
  } else {
    const cl = res.headers.get('content-length');
    if (cl) sizeBytes = parseInt(cl, 10) || 0;
  }

  if (contentType.includes('text/html') && !contentDisp.toLowerCase().includes('attachment')) {
    return { isHtml: true, contentType, contentDisp };
  }

  let fileName = 'download.bin';
  const dispMatch = contentDisp.match(/filename\*?=['"]?(?:UTF-8'')?([^'";\n]+)['"]?/i);
  if (dispMatch && dispMatch[1]) {
    try {
      fileName = decodeURIComponent(dispMatch[1].trim());
    } catch (_) {
      fileName = dispMatch[1].trim();
    }
  } else {
    try {
      const u = new URL(res.url || fallbackUrl);
      const seg = u.pathname.split('/').filter(Boolean).pop();
      if (seg && seg.length < 180) {
        fileName = decodeURIComponent(seg);
      }
    } catch (_) {}
  }

  return {
    isHtml: false,
    valid: true,
    fileName,
    sizeBytes,
    contentType,
    acceptRanges
  };
}

async function resolveAndInspectInput(rawUrl, accessToken, env) {
  const gofileInfo = parseGofileUrl(rawUrl);
  if (gofileInfo) {
    const inspection = await inspectGofileLink(gofileInfo, env);
    if (!inspection.valid) {
      return { kind: 'error', reason: inspection.reason };
    }
    return {
      kind: 'gofile',
      gofileInfo: {
        type: 'gofile',
        id: inspection.gofileMeta?.id || gofileInfo.id,
        url: rawUrl,
        name: inspection.fileName,
        size: inspection.sizeBytes || 0,
        isFolder: !!inspection.isFolder,
        childrenCount: inspection.gofileMeta?.childrenCount || 0,
        md5: inspection.gofileMeta?.md5 || ''
      },
      verification: {
        valid: true,
        fileName: inspection.fileName,
        sizeBytes: inspection.sizeBytes || 0,
        contentType: inspection.contentType || 'application/octet-stream',
        acceptRanges: true,
        isFolder: !!inspection.isFolder
      },
      finalUrl: rawUrl,
      sourceUrl: '',
      resolvedVia: inspection.fallback ? 'Gofile (Runner Metadata)' : 'Gofile API'
    };
  }

  const pdInit = parsePixeldrainUrl(rawUrl);
  if (pdInit) {
    const pdInsp = await inspectPixeldrainLink(pdInit, env);
    if (!pdInsp.valid) {
      return { kind: 'error', reason: pdInsp.reason };
    }
    return {
      kind: 'pixeldrain',
      pdInfo: pdInsp.pdMeta,
      verification: {
        valid: true,
        fileName: pdInsp.fileName,
        sizeBytes: pdInsp.sizeBytes || 0,
        contentType: pdInsp.contentType || 'application/octet-stream',
        acceptRanges: true,
        isFolder: !!pdInsp.isFolder
      },
      finalUrl: pdInsp.pdMeta?.dlUrl || rawUrl,
      sourceUrl: rawUrl,
      resolvedVia: pdInsp.resolvedVia || 'Pixeldrain API'
    };
  }

  const megaInit = parseMegaUrl(rawUrl);
  if (megaInit) {
    return await resolveMegaInput(megaInit, rawUrl);
  }

  let currentUrl = normalizeSourceForgeUrl(rawUrl);
  const sfInit = isSourceForgeUrl(currentUrl) ? parseSourceForgeProjectPath(currentUrl) : null;
  if (sfInit && sfInit.kind === 'folder') {
    const folderLabel = decodeURIComponent((sfInit.relPath || sfInit.project || 'SourceForge').split('/').filter(Boolean).pop() || sfInit.project);
    return {
      kind: 'sf_folder',
      sfInfo: {
        type: 'sf_folder',
        url: sfInit.folderUrl,
        project: sfInit.project,
        relPath: sfInit.relPath || '',
        name: folderLabel
      },
      verification: {
        valid: true,
        fileName: folderLabel,
        sizeBytes: 0,
        contentType: 'inode/directory',
        acceptRanges: true,
        isFolder: true
      },
      finalUrl: sfInit.folderUrl,
      sourceUrl: sfInit.folderUrl,
      resolvedVia: 'SourceForge Folder (Runner)'
    };
  }

  const visited = new Set();
  const viaChain = [];
  let stickySourceUrl = sfInit?.sourceUrl || '';
  let preRedirectUrl = '';
  let fetches = 0;

  const sfFallbackOrError = async (reason) => {
    if (isSourceForgeUrl(rawUrl) || isSourceForgeUrl(currentUrl)) {
      return await buildSourceForgeRunnerFallback(rawUrl, sfInit);
    }
    return { kind: 'error', reason };
  };

  for (let hop = 0; hop < 10 && fetches < 14; hop++) {
    if (isMediaSiteUrl(currentUrl)) {
      return {
        kind: 'ytdl',
        finalUrl: currentUrl,
        resolvedVia: viaChain.join(' → ')
      };
    }

    const pdHop = parsePixeldrainUrl(currentUrl);
    if (pdHop) {
      const pdInsp = await inspectPixeldrainLink(pdHop, env);
      if (!pdInsp.valid) {
        return { kind: 'error', reason: pdInsp.reason };
      }
      return {
        kind: 'pixeldrain',
        pdInfo: pdInsp.pdMeta,
        verification: {
          valid: true,
          fileName: pdInsp.fileName,
          sizeBytes: pdInsp.sizeBytes || 0,
          contentType: pdInsp.contentType || 'application/octet-stream',
          acceptRanges: true,
          isFolder: !!pdInsp.isFolder
        },
        finalUrl: pdInsp.pdMeta?.dlUrl || currentUrl,
        sourceUrl: currentUrl,
        resolvedVia: [...viaChain, pdInsp.resolvedVia || 'Pixeldrain API'].filter(Boolean).join(' → ')
      };
    }

    const megaHop = parseMegaUrl(currentUrl);
    if (megaHop) {
      return await resolveMegaInput(megaHop, currentUrl, viaChain);
    }

    const tgPost = parseTelegramPostUrl(currentUrl);
    if (tgPost) {
      const tgMeta = await inspectTelegramPostLink(tgPost);
      return {
        kind: 'tg_media',
        tgInfo: {
          type: 'tg_media',
          chatId: tgPost.chat,
          messageId: tgPost.messageId,
          fileId: '',
          url: currentUrl,
          name: tgMeta.fileName,
          size: tgMeta.sizeBytes || 0
        },
        verification: {
          valid: true,
          fileName: tgMeta.fileName,
          sizeBytes: tgMeta.sizeBytes || 0,
          contentType: 'application/octet-stream',
          acceptRanges: true,
          isFolder: false
        },
        finalUrl: currentUrl,
        sourceUrl: '',
        resolvedVia: [...viaChain, 'Telegram MTProto (Kurigram)'].filter(Boolean).join(' → ')
      };
    }

    const driveInfo = parseDriveUrl(currentUrl);
    if (driveInfo) {
      if (!accessToken) {
        if (driveInfo.isFolder) {
          return { kind: 'error', reason: 'Google Drive folders require /login to read folder contents.' };
        }
        const rk = driveInfo.resourceKey ? `&resourcekey=${encodeURIComponent(driveInfo.resourceKey)}` : '';
        const pubUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(driveInfo.id)}&export=download&confirm=t${rk}`;
        const v = await verifyDirectLink(pubUrl);
        if (v.valid) {
          return {
            kind: 'url',
            verification: v,
            finalUrl: pubUrl,
            sourceUrl: '',
            resolvedVia: [...viaChain, 'Public Drive'].filter(Boolean).join(' → ')
          };
        }
        return { kind: 'error', reason: 'This Google Drive link requires /login (private or confirmation-gated).' };
      }
      const verification = await inspectDriveLink(driveInfo, accessToken);
      if (!verification.valid) {
        return { kind: 'error', reason: verification.reason };
      }
      return {
        kind: 'gdrive',
        driveInfo,
        verification,
        finalUrl: currentUrl,
        sourceUrl: '',
        resolvedVia: viaChain.join(' → ')
      };
    }

    const rewritten = rewriteKnownDirectUrl(currentUrl);
    if (rewritten && rewritten.url !== currentUrl && !visited.has(rewritten.url)) {
      visited.add(currentUrl);
      currentUrl = rewritten.url;
      if (rewritten.sourceUrl && !stickySourceUrl) stickySourceUrl = rewritten.sourceUrl;
      if (!viaChain.includes(rewritten.via)) viaChain.push(rewritten.via);
      continue;
    }

    if (visited.has(currentUrl)) break;
    visited.add(currentUrl);

    if (isSourceForgeUrl(currentUrl) && !stickySourceUrl) {
      const sfMeta = parseSourceForgeProjectPath(currentUrl);
      if (sfMeta?.sourceUrl) stickySourceUrl = sfMeta.sourceUrl;
      else if (currentUrl.includes('downloads.sourceforge.net/')) stickySourceUrl = currentUrl;
      if (!viaChain.includes('SourceForge')) viaChain.push('SourceForge');
    }

    const reqUa = uaForUrl(currentUrl);
    let res;
    try {
      fetches++;
      res = await fetch(currentUrl, {
        method: 'HEAD',
        headers: { 'User-Agent': reqUa },
        redirect: 'manual'
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (loc) {
          if (!preRedirectUrl) preRedirectUrl = currentUrl;
          currentUrl = new URL(loc, currentUrl).toString();
          if (!viaChain.includes('Redirect') && !isSourceForgeUrl(currentUrl)) viaChain.push('Redirect');
          continue;
        }
      }

      if (!res.ok || res.status === 405 || res.status === 403 || res.status === 501) {
        fetches++;
        const controller = new AbortController();
        res = await fetch(currentUrl, {
          method: 'GET',
          headers: { 'User-Agent': reqUa, Range: 'bytes=0-0' },
          redirect: 'manual',
          signal: controller.signal
        });
        if (res.status >= 300 && res.status < 400) {
          controller.abort();
          const loc = res.headers.get('location');
          if (loc) {
            if (!preRedirectUrl) preRedirectUrl = currentUrl;
            currentUrl = new URL(loc, currentUrl).toString();
            if (!viaChain.includes('Redirect') && !isSourceForgeUrl(currentUrl)) viaChain.push('Redirect');
            continue;
          }
        }
        controller.abort();
      }
    } catch (err) {
      return await sfFallbackOrError(`Connection error: ${err.message}`);
    }

    const meta = parseMetaFromResponse(res, currentUrl);
    if (!meta.isHtml) {
      if (!res.ok && res.status !== 206) {
        return await sfFallbackOrError(`Remote server returned HTTP ${res.status}.`);
      }
      return {
        kind: 'url',
        verification: meta,
        finalUrl: currentUrl,
        sourceUrl: (preRedirectUrl && preRedirectUrl !== currentUrl) ? preRedirectUrl : '',
        resolvedVia: viaChain.join(' → ')
      };
    }

    // Response is HTML — fetch page text to unwrap meta/JS redirects or extract host download link
    let htmlText = '';
    try {
      fetches++;
      const pageRes = await fetch(currentUrl, {
        method: 'GET',
        headers: { 'User-Agent': reqUa, Accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow'
      });
      const finalPageUrl = pageRes.url || currentUrl;
      if (finalPageUrl !== currentUrl) {
        currentUrl = finalPageUrl;
        if (isMediaSiteUrl(currentUrl)) {
          return { kind: 'ytdl', finalUrl: currentUrl, resolvedVia: viaChain.join(' → ') };
        }
        const driveAfter = parseDriveUrl(currentUrl);
        if (driveAfter) continue;
      }
      htmlText = (await pageRes.text()).slice(0, 262144);
      const blocked = detectChallengePage(pageRes.headers, htmlText);
      if (blocked) {
        return await sfFallbackOrError(blocked);
      }
      if (!pageRes.ok) {
        let host = '';
        try { host = new URL(currentUrl).hostname.toLowerCase(); } catch {}
        if (host.endsWith('googleusercontent.com') && (pageRes.status === 400 || pageRes.status === 403 || pageRes.status === 410)) {
          return {
            kind: 'error',
            reason: `Google download server returned HTTP ${pageRes.status} (signed download URLs are IP/session-bound or expired; share the original Drive/source link instead).`
          };
        }
        return await sfFallbackOrError(`Remote server returned HTTP ${pageRes.status}.`);
      }
    } catch (err) {
      return await sfFallbackOrError(`Failed to inspect page: ${err.message}`);
    }

    const hostRes = extractHostDownloadCandidates(currentUrl, htmlText);
    if (hostRes.error) {
      return { kind: 'error', reason: hostRes.error };
    }
    if (hostRes.candidates && hostRes.candidates.length) {
      for (const cand of hostRes.candidates) {
        fetches++;
        const v = await verifyDirectLink(cand.url);
        if (v.valid) {
          const chain = [...viaChain, cand.via].filter(Boolean);
          return {
            kind: 'url',
            verification: v,
            finalUrl: cand.url,
            sourceUrl: cand.reExtractOnRunner ? currentUrl : '',
            resolvedVia: chain.join(' → ')
          };
        }
      }
    }

    const htmlRedir = extractHtmlRedirect(htmlText, currentUrl);
    if (htmlRedir && !visited.has(htmlRedir)) {
      currentUrl = htmlRedir;
      if (!viaChain.includes('Redirect')) viaChain.push('Redirect');
      continue;
    }

    return await sfFallbackOrError('URL points to an HTML webpage with no extractable direct file link.');
  }

  return await sfFallbackOrError('Too many redirects while resolving link.');
}

async function verifyDirectLink(url) {
  try {
    const reqUa = uaForUrl(url);
    let res = await fetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': reqUa },
      redirect: 'follow'
    });

    if (!res.ok || res.status === 405 || res.status === 403 || res.status === 501) {
      const controller = new AbortController();
      res = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': reqUa, Range: 'bytes=0-0' },
        redirect: 'follow',
        signal: controller.signal
      });
      controller.abort();
    }

    if (!res.ok && res.status !== 206) {
      return { valid: false, reason: `HTTP ${res.status}` };
    }

    const meta = parseMetaFromResponse(res, url);
    if (meta.isHtml) {
      return { valid: false, reason: 'URL points to an HTML webpage rather than a direct file.' };
    }
    return meta;
  } catch (err) {
    return { valid: false, reason: `Connection error: ${err.message}` };
  }
}

// ============================================================================
// TELEGRAM & FORMATTING UTILITIES
// ============================================================================

async function postTelegramMessage(method, payload, env) {
  const endpoint = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  let data = await res.json();
  if (!data?.ok && payload.reply_markup?.inline_keyboard) {
    const hasStyle = payload.reply_markup.inline_keyboard.some(row => row.some(b => b && b.style));
    if (hasStyle) {
      const cleanPayload = {
        ...payload,
        reply_markup: {
          ...payload.reply_markup,
          inline_keyboard: payload.reply_markup.inline_keyboard.map(row =>
            row.map(({ style: _s, ...btn }) => btn)
          )
        }
      };
      const retryRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cleanPayload)
      });
      data = await retryRes.json();
    }
  }
  if (method === 'sendMessage' && data?.ok && data.result?.message_id && payload.chat_id) {
    await trackChatMessages(payload.chat_id, [data.result.message_id], env);
  }
  if (method === 'sendPhoto' && data?.ok && data.result?.message_id && payload.chat_id) {
    await trackChatMessages(payload.chat_id, [data.result.message_id], env);
  }
  return data;
}

async function sendMessage(chatId, text, env, replyMarkup = null, replyToMsgId = null, threadId = null) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  if (replyToMsgId) payload.reply_to_message_id = replyToMsgId;
  if (threadId && !replyToMsgId) payload.message_thread_id = threadId;
  return await postTelegramMessage('sendMessage', payload, env);
}

async function sendPhoto(chatId, photoUrl, caption, env, replyMarkup = null, replyToMsgId = null, threadId = null) {
  const payload = {
    chat_id: chatId,
    photo: photoUrl,
    caption: fitTelegramCaption(caption, 1024),
    parse_mode: 'HTML'
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  if (replyToMsgId) payload.reply_to_message_id = replyToMsgId;
  if (threadId && !replyToMsgId) payload.message_thread_id = threadId;
  return await postTelegramMessage('sendPhoto', payload, env);
}

async function editMessageCaption(chatId, messageId, caption, env, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    caption: fitTelegramCaption(caption, 1024),
    parse_mode: 'HTML'
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return await postTelegramMessage('editMessageCaption', payload, env);
}

async function editMessage(chatId, messageId, text, env, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const res = await postTelegramMessage('editMessageText', payload, env);
  if (!res?.ok && String(res?.description || '').includes('there is no text in the message to edit')) {
    return await editMessageCaption(chatId, messageId, text, env, replyMarkup);
  }
  return res;
}

async function editOrSendMessage(chatId, editMsgId, text, env, replyMarkup = null, replyToMsgId = null, threadId = null) {
  if (editMsgId) {
    const res = await editMessage(chatId, editMsgId, text, env, replyMarkup);
    if (res?.ok || String(res?.description || '').includes('message is not modified')) {
      return { msgId: editMsgId, edited: true, res };
    }
  }
  const sent = await sendMessage(chatId, text, env, replyMarkup, replyToMsgId, threadId);
  return { msgId: sent?.result?.message_id || null, edited: false, res: sent };
}

async function deleteMessage(chatId, messageId, env) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/deleteMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId })
  });
  return await res.json().catch(() => ({ ok: false }));
}

async function deleteMessagesBatch(chatId, messageIds, env) {
  if (!messageIds.length) return { ok: true };
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/deleteMessages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, message_ids: messageIds })
  });
  return await res.json().catch(() => ({ ok: false }));
}

async function trackChatMessages(chatId, msgIds, env) {
  if (!env.STATE_DO || !chatId || !Array.isArray(msgIds) || !msgIds.length) return;
  const stub = env.STATE_DO.get(env.STATE_DO.idFromName('global'));
  await stub.fetch('https://state.do/chat-msg', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId: String(chatId), msgIds })
  }).catch(() => {});
}

async function getTrackedChatMessages(chatId, env) {
  if (!env.STATE_DO || !chatId) return [];
  try {
    const stub = env.STATE_DO.get(env.STATE_DO.idFromName('global'));
    const res = await stub.fetch(`https://state.do/chat-msg?chat_id=${encodeURIComponent(String(chatId))}`);
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.msgIds) ? data.msgIds : [];
  } catch (_) {
    return [];
  }
}

async function clearTrackedChatMessages(chatId, maxId, env) {
  if (!env.STATE_DO || !chatId) return;
  const stub = env.STATE_DO.get(env.STATE_DO.idFromName('global'));
  await stub.fetch(
    `https://state.do/chat-msg?chat_id=${encodeURIComponent(String(chatId))}&max_id=${encodeURIComponent(String(maxId || 0))}`,
    { method: 'DELETE' }
  ).catch(() => {});
}

async function deleteChatMessagesBulk(chatId, trackedIds, currentMsgId, floorId, env) {
  const trackedSet = new Set(
    (Array.isArray(trackedIds) ? trackedIds : []).filter(n => Number.isInteger(n) && n > 0 && n <= currentMsgId)
  );
  const allSet = new Set(trackedSet);
  for (let id = currentMsgId; id >= floorId; id--) {
    allSet.add(id);
  }
  const allIds = [...allSet].sort((a, b) => b - a);

  async function tryDeleteChunk(chunk) {
    if (!chunk.length) return 0;
    const res = await deleteMessagesBatch(chatId, chunk, env);
    if (res?.ok) return chunk.length;
    if (chunk.length <= 5) {
      let deleted = 0;
      for (const id of chunk) {
        const r = await deleteMessage(chatId, id, env).catch(() => ({ ok: false }));
        if (r?.ok) deleted += 1;
      }
      return deleted;
    }
    const mid = Math.ceil(chunk.length / 2);
    const d1 = await tryDeleteChunk(chunk.slice(0, mid));
    const d2 = await tryDeleteChunk(chunk.slice(mid));
    return d1 + d2;
  }

  let emptySweepStreak = 0;
  for (let i = 0; i < allIds.length; i += 100) {
    const chunk = allIds.slice(i, i + 100);
    const hasTracked = chunk.some(id => trackedSet.has(id));
    if (!hasTracked && emptySweepStreak >= 1) {
      continue;
    }
    const deleted = await tryDeleteChunk(chunk);
    if (!hasTracked && deleted === 0) {
      emptySweepStreak += 1;
    } else if (deleted > 0) {
      emptySweepStreak = 0;
    }
  }
}

function formatIstTimestamp(tsMs) {
  return new Date(tsMs + 19800 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' IST';
}

async function isTelegramGroupAdmin(chatId, userId, env) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChatMember`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, user_id: Number(userId) })
    });
    const data = await res.json();
    const st = data?.result?.status || '';
    return st === 'creator' || st === 'administrator';
  } catch (_) {
    return false;
  }
}

async function answerCb(cbId, text, showAlert, env) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      callback_query_id: cbId,
      text: text || undefined,
      show_alert: !!showAlert
    })
  });
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0.00 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(2)} ${units[i]}`;
}

function truncate(str, maxLen) {
  if (!str) return '';
  return str.length > maxLen ? str.slice(0, maxLen - 1) + '…' : str;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function htmlResponse(title, bodyHtml) {
  const page = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Roboto+Mono:wght@400&family=Roboto:wght@300;400;500&display=swap" rel="stylesheet"><style>body{font-family:'Roboto',system-ui,-apple-system,sans-serif;font-weight:400;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}.card{background:#1e293b;padding:32px;border-radius:16px;max-width:420px;text-align:center;box-shadow:0 10px 25px rgba(0,0,0,0.4)}h1{margin-top:0;color:#38bdf8;font-size:1.45rem;font-weight:500}p{color:#cbd5e1;line-height:1.75;font-weight:300}code{font-family:'Roboto Mono',monospace}</style></head><body><div class="card"><h1>${escapeHtml(title)}</h1><p>${bodyHtml}</p></div></body></html>`;
  return new Response(page, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}
