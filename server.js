require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');

const app = express();
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https://cdn.buymeacoffee.com"],
      scriptSrc: ["'self'"],
      connectSrc: ["'self'"],
    },
  },
}));
const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-6-luna';

const IMAGE_MAP_PATH = path.join(__dirname, 'data', 'image-map.json');
const DOCS_DIR = path.join(__dirname, 'data', 'documents');

// Per-document cleanup: delete each document 24 hours after creation
const DOC_TTL = 24 * 60 * 60 * 1000; // 24 hours in milliseconds

function scheduleDocumentDeletion(filePath, delayMs) {
  setTimeout(() => {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        console.log(`[Cleanup] Deleted ${path.basename(filePath)} (${new Date().toISOString()})`);
      }
    } catch (err) {
      console.error(`[Cleanup] Error deleting ${path.basename(filePath)}:`, err.message);
    }
  }, delayMs);
}

// On startup, schedule deletion for any existing documents based on their age
function scheduleExistingDocuments() {
  if (!fs.existsSync(DOCS_DIR)) return;
  try {
    const files = fs.readdirSync(DOCS_DIR);
    const now = Date.now();

    files.forEach(file => {
      if (!file.endsWith('.json')) return;
      try {
        const filePath = path.join(DOCS_DIR, file);
        const stats = fs.statSync(filePath);
        const age = now - stats.mtime.getTime();

        if (age >= DOC_TTL) {
          fs.unlinkSync(filePath);
          console.log(`[Cleanup] Deleted expired ${file} (${new Date().toISOString()})`);
        } else {
          scheduleDocumentDeletion(filePath, DOC_TTL - age);
        }
      } catch (fileErr) {
        console.error(`[Cleanup] Error processing ${file}:`, fileErr.message);
      }
    });
  } catch (err) {
    console.error('[Cleanup] Error reading documents:', err.message);
  }
}

// Ensure documents directory exists
if (!fs.existsSync(DOCS_DIR)) {
  fs.mkdirSync(DOCS_DIR, { recursive: true });
}

scheduleExistingDocuments();

function loadImageMap() {
  try {
    const raw = fs.readFileSync(IMAGE_MAP_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    const map = {};
    Object.keys(parsed).forEach(k => {
      if (k !== '_meta' && k !== '_attribution') map[k] = parsed[k];
    });
    return map;
  } catch (e) {
    console.error('Warning: could not load image-map.json', e.message);
    return {};
  }
}

// Basic security/limits
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});
app.use(limiter);

app.use(express.json({ limit: '200kb' }));

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
  },
}));

// Claude skill page
app.get('/claude-skill', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'claude-skill.html'));
});

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', env: NODE_ENV });
});

// Serve image map to client (re-reads file so edits take effect immediately)
app.get('/api/image-map', (_req, res) => {
  res.json(loadImageMap());
});

// Helper: generate unique document ID
function generateDocId() {
  return crypto.randomBytes(8).toString('hex');
}

// Save document and return ID
app.post('/api/save-document', rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
}), (req, res) => {
  try {
    const { title, summary, sections, originalText } = req.body;
    if (!title || !summary || !Array.isArray(sections)) {
      return res.status(400).json({ error: 'Invalid document data.' });
    }
    
    const docId = generateDocId();
    const docData = {
      id: docId,
      title,
      summary,
      sections,
      originalText: originalText || '',
      createdAt: new Date().toISOString()
    };
    
    const filePath = path.join(DOCS_DIR, `${docId}.json`);
    fs.writeFileSync(filePath, JSON.stringify(docData, null, 2), 'utf-8');
    scheduleDocumentDeletion(filePath, DOC_TTL);
    
    return res.json({ id: docId, url: `/doc/${docId}` });
  } catch (err) {
    if (NODE_ENV !== 'production') {
      console.error('Save document error:', err.message);
    }
    return res.status(500).json({ error: 'Failed to save document.' });
  }
});

// Serve document by ID
app.get('/doc/:id', (req, res) => {
  const docId = req.params.id;
  // Validate ID format (hex string)
  if (!/^[a-f0-9]{16}$/.test(docId)) {
    return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  }
  
  const filePath = path.join(DOCS_DIR, `${docId}.json`);
  if (!fs.existsSync(filePath)) {
    return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  }
  
  res.sendFile(path.join(__dirname, 'public', 'results.html'));
});

// API to fetch document data by ID
app.get('/api/document/:id', (req, res) => {
  const docId = req.params.id;
  if (!/^[a-f0-9]{16}$/.test(docId)) {
    return res.status(404).json({ error: 'Document not found.' });
  }
  
  const filePath = path.join(DOCS_DIR, `${docId}.json`);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Document not found.' });
  }
  
  try {
    const docData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return res.json(docData);
  } catch (err) {
    return res.status(500).json({ error: 'Error loading document.' });
  }
});

// --- Helpers ---
const MAX_CHARS = 30000;
const MIN_CHARS = 1;

// Each OpenAI call has a capped output, so long work is split across several calls
const MAX_OUTPUT_TOKENS = 4000;
const CHUNK_CHARS = 6000; // longer texts are converted in parts
const MIN_SPLIT_CHARS = 500; // stop splitting a part that is still cut off below this
const IMAGE_BATCH_SIZE = 200; // sentences per image selection call

function validateInput(body) {
  if (!body || typeof body.text !== 'string') {
    return 'Body must be JSON with a string field "text".';
  }
  const len = body.text.trim().length;
  if (len < MIN_CHARS || len > MAX_CHARS) {
    return `Text must be between ${MIN_CHARS} and ${MAX_CHARS} characters.`;
  }
  return null;
}

// Split text into parts of maxChars or less. Prefers paragraph breaks, then line
// breaks, sentence ends and spaces. Joining the parts gives back the original text.
function splitText(text, maxChars) {
  const parts = [];
  let rest = text;
  while (rest.length > maxChars) {
    const head = rest.slice(0, maxChars);
    let cut = 0;
    for (const pattern of [/\n[ \t\r]*\n\s*/g, /\n\s*/g, /[.!?]\s+/g, /\s+/g]) {
      for (const match of head.matchAll(pattern)) {
        cut = match.index + match[0].length;
      }
      // Ignore breaks near the start, which would leave a tiny part
      if (cut >= maxChars / 3) break;
      cut = 0;
    }
    if (!cut) {
      cut = maxChars;
      // Do not cut an emoji or other surrogate pair in half
      if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  parts.push(rest);
  return parts.filter(part => part.trim());
}

function buildMessages(userText) {
  const system = `You are an expert Easy Read document writer. You convert complex text into Easy Read format following these strict rules:

EASY READ RULES:
- Each sentence has ONE idea only
- Maximum 15 words per sentence
- Use simple, everyday words — no jargon
- Use active voice (say "we will do" not "it will be done")
- Use "do not" instead of "don't" (no contractions)
- Use "you" for the reader and "we" for the author/organization
- Write numbers as figures (3, not three)
- If a hard word is unavoidable, define it simply in the next sentence
- Use clear headings to break up sections
- Use bullet points for lists

OUTPUT FORMAT — respond with ONLY valid JSON, no commentary:
{
  "title": "Short Easy Read title for the document (max 8 words)",
  "summary": "2-4 sentence plain-language summary of the original text. Max 80 words.",
  "sections": [
    {
      "heading": "Section heading (short, clear)",
      "sentences": [
        {
          "text": "One short Easy Read sentence."
        }
      ]
    }
  ]
}`;

  const user = `Convert this text into Easy Read format:\n\n${userText}`;

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

// For texts converted in parts: one title and summary for the whole document
function buildOverviewMessages(parts) {
  const system = `You write the title and summary for an Easy Read document. Use simple, everyday words, short sentences and active voice. Do not use contractions. Write numbers as figures. Only use facts from the parts you are given. Do not count or total things yourself.

OUTPUT FORMAT — respond with ONLY valid JSON, no commentary:
{
  "title": "Short Easy Read title for the document (max 8 words)",
  "summary": "2-4 sentence plain-language summary of the whole document. Max 80 words."
}`;
  const list = parts.map((p, i) => `Part ${i + 1}: ${p.title}\n${p.summary}`).join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: `These are the parts of one document, in order:\n\n${list}` }
  ];
}

function buildImageSelectionMessages(title, sentences, imageMap) {
  // Build keyword catalog with descriptions
  const keywordCatalog = [];
  const seen = new Set();
  
  Object.keys(imageMap).forEach(kw => {
    const img = imageMap[kw];
    if (!img.file || seen.has(img.file)) return;
    seen.add(img.file);
    
    // Group keywords that share the same image
    const relatedKws = Object.keys(imageMap).filter(k => imageMap[k].file === img.file);
    const desc = img.desc || img.alt || kw;
    const aliases = relatedKws.slice(1, 4).join(', ');
    keywordCatalog.push(`"${relatedKws[0]}": ${desc}${aliases ? ' — also: ' + aliases : ''}`);
  });

  const system = `You are an image selection expert for Easy Read documents. Your job is to pick the best illustrative image for each sentence.

AVAILABLE IMAGES (keyword: description):
${keywordCatalog.join('\n')}

INSTRUCTIONS:
- This document is about: "${title}"
- For each sentence, pick the keyword whose image best helps a reader VISUALLY UNDERSTAND that sentence
- Think about what a reader would expect to SEE next to each sentence
- VARY your choices — do NOT repeat the same keyword for many sentences. Use different images to keep the document visually interesting
- Prefer images of OBJECTS, ACTIONS, and PEOPLE over abstract symbols like "document" or "information"
- "document" should only be used for sentences literally about documents, forms, or lists
- For sentences about body parts or personal care, prefer: hair, scissors, shower, wash, grooming
- For sentences about safety or protection, prefer: shield, warning, caution
- For sentences about time or waiting, prefer: clock, time, calendar, wait
- For sentences about mixing or preparing, prefer: cooking, mix, food
- ONLY use keywords from the list above

OUTPUT FORMAT — respond with ONLY valid JSON mapping sentence numbers to keywords:
{
  "1": "keyword",
  "2": "keyword"
}`;

  const sentenceList = sentences.map((s, i) => `${i + 1}. ${s}`).join('\n');
  const user = `Document: "${title}"\n\nSentences:\n${sentenceList}\n\nPick the best image keyword for each sentence.`;

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

function extractJson(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/^```[a-zA-Z]*\n?|```$/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  const candidate = cleaned.slice(start, end + 1);
  try { return JSON.parse(candidate); } catch (_) { return null; }
}

function validateEasyReadResponse(parsed) {
  if (!parsed) return false;
  if (typeof parsed.title !== 'string') return false;
  if (typeof parsed.summary !== 'string') return false;
  if (!Array.isArray(parsed.sections)) return false;
  for (const section of parsed.sections) {
    if (typeof section.heading !== 'string') return false;
    if (!Array.isArray(section.sentences)) return false;
    for (const s of section.sentences) {
      if (typeof s.text !== 'string') return false;
    }
  }
  return true;
}

// Returns { content, truncated }. truncated means the output hit MAX_OUTPUT_TOKENS.
async function callOpenAI(messages, label) {
  const controller = new AbortController();
  const timeoutMs = 45_000; // 45 seconds for structured output
  const to = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        // GPT-4.x models reject reasoning_effort; keep it off so OPENAI_MODEL can roll back
        ...(!OPENAI_MODEL.startsWith('gpt-4') && { reasoning_effort: 'none' }),
        temperature: 0.3,
        max_completion_tokens: MAX_OUTPUT_TOKENS,
        messages
      }),
      signal: controller.signal,
    });
  } catch (e) {
    const err = new Error(e && e.name === 'AbortError' ? 'Request timeout' : 'Network error');
    err.code = e && e.name === 'AbortError' ? 'ETIMEDOUT' : 'ENETWORK';
    throw err;
  } finally {
    clearTimeout(to);
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    const err = new Error(`OpenAI error: ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  const data = await resp.json();
  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  const truncated = choice?.finish_reason === 'length';
  // Counts only: never log document text or AI output
  if (NODE_ENV !== 'production') {
    console.log(`[OpenAI] ${label}: finish_reason=${choice?.finish_reason} prompt_tokens=${data?.usage?.prompt_tokens} completion_tokens=${data?.usage?.completion_tokens}`);
    if (truncated) console.warn(`[OpenAI] ${label}: output truncated at ${MAX_OUTPUT_TOKENS} tokens`);
  }
  return { content: typeof content === 'string' ? content : '', truncated };
}

// Convert one part of the text. Returns a list of Easy Read results, in order:
// usually one, or more if the output was cut off and the part had to be split.
async function convertPart(text) {
  const messages = buildMessages(text);
  let result = await callOpenAI(messages, 'convert');
  let parsed = result.truncated ? null : extractJson(result.content);

  if (!result.truncated && !validateEasyReadResponse(parsed)) {
    if (NODE_ENV !== 'production') console.warn('[OpenAI] convert: malformed JSON, retrying');
    result = await callOpenAI([
      ...messages,
      { role: 'assistant', content: result.content },
      { role: 'user', content: 'That was not valid JSON matching the required schema. Please try again. Output ONLY the JSON object, nothing else.' }
    ], 'convert retry');
    parsed = result.truncated ? null : extractJson(result.content);
  }

  if (result.truncated) {
    if (text.length < MIN_SPLIT_CHARS) {
      const err = new Error('Output truncated');
      err.code = 'ETRUNCATED';
      throw err;
    }
    return convertParts(splitText(text, Math.ceil(text.length / 2)));
  }

  if (!validateEasyReadResponse(parsed)) {
    const err = new Error('Malformed AI response');
    err.code = 'EMALFORMED';
    throw err;
  }
  return [parsed];
}

async function convertParts(parts) {
  return (await Promise.all(parts.map(convertPart))).flat();
}

async function convertText(text) {
  const results = await convertParts(splitText(text, CHUNK_CHARS));
  if (results.length === 1) return results[0];

  let { title, summary } = results[0];
  try {
    const overview = extractJson((await callOpenAI(buildOverviewMessages(results), 'overview')).content);
    if (overview && typeof overview.title === 'string' && overview.title.trim()) title = overview.title;
    if (overview && typeof overview.summary === 'string' && overview.summary.trim()) summary = overview.summary;
  } catch (err) {
    // Keep the first part's title and summary rather than lose the document
    if (NODE_ENV !== 'production') console.warn('Overview failed:', err.message);
  }

  // A section split across two parts comes back with its heading twice: join it up
  const sections = [];
  results.forEach(result => {
    result.sections.forEach((section, i) => {
      const previous = sections[sections.length - 1];
      const sameHeading = previous &&
        previous.heading.trim().toLowerCase() === section.heading.trim().toLowerCase();
      if (i === 0 && sameHeading) {
        previous.sentences.push(...section.sentences);
      } else {
        sections.push(section);
      }
    });
  });
  return { title, summary, sections };
}

// Add an imageKeyword to each sentence. If a batch fails, its sentences are left
// without one and client-side findImage() handles them.
async function selectImages(doc) {
  const imageMap = loadImageMap();
  const sentences = doc.sections.flatMap(section => section.sentences);
  const batches = [];
  for (let i = 0; i < sentences.length; i += IMAGE_BATCH_SIZE) {
    batches.push(sentences.slice(i, i + IMAGE_BATCH_SIZE));
  }

  await Promise.all(batches.map(async batch => {
    try {
      const messages = buildImageSelectionMessages(doc.title, batch.map(s => s.text), imageMap);
      const keywords = extractJson((await callOpenAI(messages, 'images')).content);
      if (!keywords) return;
      batch.forEach((s, i) => {
        s.imageKeyword = keywords[String(i + 1)] || '';
      });
    } catch (err) {
      if (NODE_ENV !== 'production') console.warn('Image selection failed:', err.message);
    }
  }));
}

const transformLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
});

app.post('/api/transform', transformLimiter, async (req, res) => {
  const validationError = validateInput(req.body);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }
  const text = req.body.text.trim();

  if (!OPENAI_API_KEY) {
    return res.status(500).json({ error: 'Server not configured: missing OpenAI API key.' });
  }

  try {
    const doc = await convertText(text);
    await selectImages(doc);
    return res.status(200).json(doc);
  } catch (err) {
    if (NODE_ENV !== 'production') {
      console.error('Transform error:', err && err.message ? err.message : err);
    }
    if (err && err.code === 'ETRUNCATED') {
      return res.status(413).json({ error: 'Your text is too long to convert. Please split it into shorter parts and try again.' });
    }
    if (err && err.code === 'EMALFORMED') {
      return res.status(500).json({ error: 'The AI response was malformed. Please try again.' });
    }
    if (err && err.code === 'ETIMEDOUT') {
      return res.status(500).json({ error: 'The request took too long. Please try again.' });
    }
    if (err && err.status === 429) {
      return res.status(429).json({ error: 'Rate limit exceeded. Please wait and try again.' });
    }
    return res.status(500).json({ error: 'Server error. Please try again.' });
  }
});

app.listen(PORT, () => {
  if (NODE_ENV !== 'production') {
    console.log(`Easy Read Generator running on http://localhost:${PORT}`);
  }
});
