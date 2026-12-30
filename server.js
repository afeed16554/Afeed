import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BASE_DIR = path.resolve(__dirname);
const DATA_FILE = path.join(BASE_DIR, 'data.json');

const ALLOWED_THEMES = new Set(['blue', 'orange', 'emerald', 'teal', 'rose', 'pink', 'cyan']);
const ALLOWED_STATUSES = new Set(['available', 'planned', 'partial']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROTECTED_HTML_FILES = new Set([
  'index.html',
  'admin_portal.html',
  'study-center.html',
  'googled8b4f25649b6c39f.html',
]);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.set('trust proxy', 1);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asCleanString(value, maxLen = 300) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function isSafeExternalUrl(link) {
  try {
    const parsed = new URL(link);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isSafeHtmlFileName(fileName) {
  if (typeof fileName !== 'string') return false;
  const trimmed = fileName.trim();
  if (!trimmed || trimmed.length > 150) return false;
  if (trimmed.startsWith('.')) return false;
  if (/[\x00-\x1f\x7f\\/]/.test(trimmed)) return false;
  if (trimmed.includes('..')) return false;
  if (path.basename(trimmed) !== trimmed) return false;
  if (!/\.html?$/i.test(trimmed)) return false;
  return true;
}

function resolveSafeSimulationPath(fileName) {
  if (!isSafeHtmlFileName(fileName)) return null;
  const trimmed = fileName.trim();
  if (PROTECTED_HTML_FILES.has(trimmed.toLowerCase())) return null;
  const resolved = path.resolve(BASE_DIR, trimmed);
  if (!resolved.startsWith(BASE_DIR + path.sep)) return null;
  return { fileName: trimmed, resolved };
}

function validateAndSanitizeDatabase(input) {
  if (!isPlainObject(input)) {
    throw new Error('Database root must be a JSON object.');
  }

  const sanitized = {};
  for (const [subKey, subVal] of Object.entries(input)) {
    if (FORBIDDEN_KEYS.has(subKey)) continue;
    if (!/^[a-z0-9_-]{1,64}$/.test(subKey)) {
      throw new Error(`Invalid subject key: "${subKey}". Use lowercase letters, numbers, underscores, or hyphens.`);
    }
    if (!isPlainObject(subVal)) {
      throw new Error(`Subject "${subKey}" must be an object.`);
    }

    const name = asCleanString(subVal.name, 120);
    if (!name) throw new Error(`Subject "${subKey}" requires a display name.`);
    const icon = asCleanString(subVal.icon || 'book', 64) || 'book';
    const itemLabel = asCleanString(subVal.itemLabel || 'Simulation', 64) || 'Simulation';
    const rawPapers = Array.isArray(subVal.papers) ? subVal.papers : [];

    const papers = rawPapers.map((p, pIdx) => {
      if (!isPlainObject(p)) {
        throw new Error(`Paper #${pIdx + 1} in "${name}" must be an object.`);
      }
      const pId = asCleanString(p.id || `paper_${Date.now().toString(36)}_${pIdx}`, 80);
      const pTitle = asCleanString(p.title, 160);
      if (!pTitle) throw new Error(`Paper #${pIdx + 1} in "${name}" requires a title.`);
      const pBn = asCleanString(p.bn, 200);
      const themeColor = ALLOWED_THEMES.has(p.themeColor) ? p.themeColor : 'blue';
      const rawChapters = Array.isArray(p.chapters) ? p.chapters : [];

      const chapters = rawChapters.map((c, cIdx) => {
        if (!isPlainObject(c)) {
          throw new Error(`Chapter #${cIdx + 1} in "${pTitle}" must be an object.`);
        }
        const cId = asCleanString(c.id || `ch_${Date.now().toString(36)}_${cIdx}`, 80);
        const cName = asCleanString(c.name, 160);
        if (!cName) throw new Error(`Chapter #${cIdx + 1} in "${pTitle}" requires a name.`);
        const cBn = asCleanString(c.bn, 240);
        const cIcon = asCleanString(c.icon || 'file', 64) || 'file';
        const keywords = Array.isArray(c.keywords)
          ? c.keywords.map((k) => asCleanString(k, 64)).filter(Boolean).slice(0, 50)
          : [];
        const rawSims = Array.isArray(c.simulations) ? c.simulations : [];

        const simulations = rawSims.map((s, sIdx) => {
          if (!isPlainObject(s)) {
            throw new Error(`Simulation #${sIdx + 1} in "${cName}" must be an object.`);
          }
          const sTitle = asCleanString(s.title, 200);
          const sLink = asCleanString(s.link, 2048);
          if (!sTitle) throw new Error(`Simulation #${sIdx + 1} in "${cName}" requires a title.`);
          if (!isSafeExternalUrl(sLink) && !isSafeHtmlFileName(sLink)) {
            throw new Error(`Invalid simulation link "${sLink}" in "${cName}". Use an http(s) URL or a valid .html filename.`);
          }
          return { title: sTitle, link: sLink };
        });

        let status = ALLOWED_STATUSES.has(c.status) ? c.status : (simulations.length > 0 ? 'available' : 'planned');
        if (simulations.length === 0 && status === 'available') {
          status = 'planned';
        }

        const outChapter = {
          id: cId,
          name: cName,
          bn: cBn,
          status,
          icon: cIcon,
          keywords,
        };
        if (simulations.length > 0) {
          outChapter.simulations = simulations;
        } else if (Array.isArray(c.simulations)) {
          outChapter.simulations = [];
        }
        return outChapter;
      });

      return {
        id: pId,
        title: pTitle,
        bn: pBn,
        themeColor,
        chapters,
      };
    });

    sanitized[subKey] = {
      name,
      icon,
      itemLabel,
      papers,
    };
  }

  return sanitized;
}

async function atomicWriteFile(filePath, data, encoding = 'utf8') {
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, data, encoding);
  await fs.rename(tmpPath, filePath);
}

function requireSameOriginAndHeader(req, res, next) {
  if (req.get('X-Requested-With') !== 'AFEED-Admin') {
    return res.status(403).json({ error: 'Missing required admin request header.' });
  }
  const origin = req.get('Origin');
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const forwardedHost = (req.get('X-Forwarded-Host') || '').split(',')[0].trim().toLowerCase();
      const requestHost = (req.get('Host') || '').toLowerCase();
      if (originHost !== forwardedHost && originHost !== requestHost) {
        return res.status(403).json({ error: 'Cross-origin admin requests are not allowed.' });
      }
    } catch {
      return res.status(403).json({ error: 'Invalid Origin header.' });
    }
  }
  next();
}

// Do not expose server or package metadata files
app.use((req, res, next) => {
  let decodedPath = req.path;
  try {
    decodedPath = decodeURIComponent(req.path);
  } catch {
    return res.status(400).end();
  }
  const normalized = path.posix.normalize(decodedPath).toLowerCase();
  const blocked = ['/server.js', '/package.json', '/package-lock.json'];
  if (
    blocked.includes(normalized) ||
    normalized.startsWith('/node_modules') ||
    normalized.split('/').some((seg) => seg.startsWith('.') && seg.length > 0)
  ) {
    return res.status(404).end();
  }
  next();
});

// JSON API for Admin Portal (Local Server Mode)
app.get('/api/data', async (_req, res) => {
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    res.set('Cache-Control', 'no-store');
    res.type('application/json').send(raw);
  } catch (err) {
    console.error('Failed to read data.json:', err);
    res.status(500).json({ error: 'Failed to read database file on server.' });
  }
});

app.put('/api/data', requireSameOriginAndHeader, express.json({ limit: '5mb' }), async (req, res) => {
  try {
    const sanitized = validateAndSanitizeDatabase(req.body);
    await atomicWriteFile(DATA_FILE, JSON.stringify(sanitized, null, 2) + '\n', 'utf8');
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, data: sanitized });
  } catch (err) {
    console.error('Failed to save data.json:', err);
    res.status(400).json({ error: err.message || 'Invalid database payload.' });
  }
});

app.post('/api/simulations', requireSameOriginAndHeader, express.json({ limit: '10mb' }), async (req, res) => {
  try {
    const { fileName, contentBase64 } = req.body || {};
    const target = resolveSafeSimulationPath(fileName);
    if (!target) {
      return res.status(400).json({
        error: 'Invalid or protected filename. Use a flat .html/.htm name (not index.html, admin_portal.html, or study-center.html).',
      });
    }
    if (typeof contentBase64 !== 'string' || contentBase64.length === 0) {
      return res.status(400).json({ error: 'Missing HTML file content.' });
    }
    const cleanBase64 = contentBase64.replace(/\s/g, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    if (buffer.length === 0) {
      return res.status(400).json({ error: 'Uploaded file appears to be empty.' });
    }
    await atomicWriteFile(target.resolved, buffer);
    res.json({ ok: true, fileName: target.fileName, bytes: buffer.length });
  } catch (err) {
    console.error('Failed to upload simulation:', err);
    res.status(500).json({ error: 'Failed to save simulation file on server.' });
  }
});

app.delete('/api/simulations/:fileName', requireSameOriginAndHeader, async (req, res) => {
  try {
    const target = resolveSafeSimulationPath(req.params.fileName);
    if (!target) {
      return res.status(400).json({ error: 'Invalid or protected filename.' });
    }
    try {
      await fs.unlink(target.resolved);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    res.json({ ok: true, fileName: target.fileName });
  } catch (err) {
    console.error('Failed to delete simulation:', err);
    res.status(500).json({ error: 'Failed to delete simulation file on server.' });
  }
});

// Return JSON errors for malformed JSON / oversized API payloads
app.use('/api', (err, _req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload is too large.' });
  }
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  next(err);
});

app.use('/data.json', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

app.use(
  express.static(BASE_DIR, {
    dotfiles: 'ignore',
    index: 'index.html',
    extensions: ['html'],
  })
);

app.get('/', (_req, res) => {
  res.sendFile(path.join(BASE_DIR, 'index.html'));
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

app.use((_req, res) => {
  res.status(404).sendFile(path.join(BASE_DIR, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`AFEED server running at http://${HOST}:${PORT}`);
});
