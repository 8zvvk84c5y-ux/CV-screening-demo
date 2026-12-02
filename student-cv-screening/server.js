const http = require('http');
const fs = require('fs');
const path = require('path');
const { PLEVEL, PROMPT, P_LEVELS } = require('./analysis-prompt');

const ROOT = __dirname;
const ENV_PATH = path.join(__dirname, '..', '.env');
const PORT = 8765;
const MAX_BODY = 12 * 1024 * 1024;

function loadEnvValue(name) {
  if (!fs.existsSync(ENV_PATH)) return '';
  const prefix = name + '=';
  const raw = fs.readFileSync(ENV_PATH, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!trimmed.startsWith(prefix)) continue;
    let value = trimmed.slice(prefix.length).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    return value.trim();
  }
  return '';
}

function loadKey() {
  return loadEnvValue('DEEPSEEK_API_KEY');
}

function asText(value) {
  const text = String(value == null ? '' : value).trim();
  return text || null;
}

function buildPrompt(fields) {
  const cvText = String(fields.cvText || '').slice(0, 50000);
  return PROMPT
    .split('{{plevelTable}}').join(PLEVEL)
    .split('{{jdText}}').join(fields.jdText || '')
    .split('{{jdKeywords}}').join(fields.jdKeywords || '')
    .split('{{jdTitle}}').join(fields.jdTitle || '')
    .split('{{jdLevel}}').join(fields.jdLevel || '')
    .split('{{cvText}}').join(cvText);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('That file is too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

async function extractText(filename, buffer) {
  const ext = path.extname(filename || '').toLowerCase();
  if (ext === '.txt' || ext === '.md') return buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (ext === '.docx') {
    const mammoth = require('mammoth');
    const result = await mammoth.extractRawText({ buffer });
    return String(result.value || '').trim();
  }
  if (ext === '.pdf') {
    const pdfParse = require('pdf-parse/lib/pdf-parse.js');
    const result = await pdfParse(buffer);
    return String(result.text || '').trim();
  }
  const error = new Error('Upload a PDF, DOCX, TXT, or MD file.');
  error.status = 400;
  throw error;
}

function asScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function parseModelJson(content) {
  let text = String(content || '').trim();
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  text = text.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  const report = JSON.parse(text);
  const jdMatchScore = asScore(report.jdMatchScore);
  const aiNativenessScore = asScore(report.aiNativenessScore);
  if (jdMatchScore === null || aiNativenessScore === null) {
    throw new Error('The model did not return both scores.');
  }
  if (!P_LEVELS.includes(report.suggestedPLevel)) {
    throw new Error('The model returned a P-level outside the allowed list.');
  }
  report.jdMatchScore = jdMatchScore;
  report.aiNativenessScore = aiNativenessScore;
  return report;
}

const OLLAMA_ORIGIN = 'http://127.0.0.1:11434';

async function firstLocalModel() {
  let response;
  try {
    response = await fetch(OLLAMA_ORIGIN + '/api/tags');
  } catch (err) {
    const error = new Error('The local model is missing. Install Ollama and pull a model, then try again.');
    error.status = 400;
    throw error;
  }
  if (!response.ok) {
    const error = new Error('The local model is missing. Install Ollama and pull a model, then try again.');
    error.status = 400;
    throw error;
  }
  const payload = await response.json().catch(() => ({}));
  const models = Array.isArray(payload.models) ? payload.models : [];
  const name = models[0] && models[0].name;
  if (!name) {
    const error = new Error('The local model is missing. Pull a model in Ollama, then try again.');
    error.status = 400;
    throw error;
  }
  return name;
}

async function screenWithLocalModel(fields) {
  const model = await firstLocalModel();
  const prompt = buildPrompt(fields);
  const response = await fetch(OLLAMA_ORIGIN + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
      format: 'json',
      options: { temperature: 0.2, num_predict: 2500 }
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error('The local model could not screen this CV. Try again.');
    error.status = 502;
    throw error;
  }
  const content = payload.message && payload.message.content ? payload.message.content : '';
  return parseModelJson(content);
}

async function screenCv(fields) {
  if (fields.provider === 'local') return screenWithLocalModel(fields);
  const key = loadKey();
  if (!key) {
    const error = new Error('Add your DeepSeek API key to the .env file, then try again.');
    error.status = 400;
    throw error;
  }
  const prompt = buildPrompt(fields);
  const response = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + key
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' }
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(response.status === 401
      ? 'DeepSeek rejected the API key. Check DEEPSEEK_API_KEY in the .env file.'
      : 'DeepSeek could not screen this CV. Try again.');
    error.status = 502;
    throw error;
  }
  const content = payload.choices && payload.choices[0] && payload.choices[0].message
    ? payload.choices[0].message.content
    : '';
  return parseModelJson(content);
}

async function saveToSupabase(rows) {
  if (!Array.isArray(rows) || !rows.length) {
    const error = new Error('Screen a CV first.');
    error.status = 400;
    throw error;
  }
  const base = loadEnvValue('SUPABASE_URL').replace(/\/$/, '');
  const key = loadEnvValue('SUPABASE_PUBLISHABLE_KEY');
  if (!base || !key) {
    const error = new Error('Add the Supabase URL and publishable key to the .env file, then try again.');
    error.status = 400;
    throw error;
  }
  const payload = rows.map((row) => {
    const fileName = asText(row && row.cvFile);
    const report = row && row.analysisReport;
    if (!fileName) {
      const error = new Error('A finished report is missing its CV file name.');
      error.status = 400;
      throw error;
    }
    if (!report || typeof report !== 'object' || Array.isArray(report)) {
      const error = new Error('A finished report is missing its analysis JSON.');
      error.status = 400;
      throw error;
    }
    const score = Number(row.overallScore);
    return {
      candidate: asText(row.candidate),
      current_role: asText(row.currentRole),
      current_company: asText(row.currentCompany),
      cv_file: fileName,
      overall_score: Number.isFinite(score) ? Math.round(score) : null,
      analysis_report: report,
      updated_at: new Date().toISOString()
    };
  });
  const response = await fetch(base + '/rest/v1/candidate_analyses?on_conflict=cv_file', {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation'
    },
    body: JSON.stringify(payload)
  });
  if (!response.ok) {
    const error = new Error('Supabase could not save the analysis.');
    error.status = 502;
    throw error;
  }
  const savedRows = await response.json().catch(() => []);
  return { saved: Array.isArray(savedRows) ? savedRows.length : payload.length };
}

function servePage(res) {
  const file = path.join(ROOT, 'index.html');
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      servePage(res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/local-model') {
      try {
        const name = await firstLocalModel();
        send(res, 200, { name: name });
      } catch (err) {
        send(res, 200, { name: '', error: err.message });
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/save') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (body.destination !== 'supabase') {
        send(res, 400, { error: 'That database is not connected yet.' });
        return;
      }
      send(res, 200, await saveToSupabase(body.rows));
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/api/extract' || url.pathname === '/api/screen')) {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (url.pathname === '/api/extract') {
        const buffer = Buffer.from(body.dataBase64 || '', 'base64');
        const text = await extractText(body.filename || '', buffer);
        if (!text) {
          send(res, 400, { error: 'No text found in that file.' });
          return;
        }
        send(res, 200, { filename: body.filename, text });
        return;
      }
      const report = await screenCv(body);
      send(res, 200, { report });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    const status = err.status || (err instanceof SyntaxError ? 400 : 500);
    send(res, status, { error: err.message || 'Screening failed.' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('LISTENING http://127.0.0.1:' + PORT + '/');
});
