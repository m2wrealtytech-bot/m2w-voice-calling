import path from 'node:path';
import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';
import { chatCompletion } from './sarvam.js';

const MAX_SCRIPT_BYTES = 5 * 1024 * 1024; // 5 MB

function stripBase64Prefix(raw) {
  const s = String(raw || '').trim();
  const idx = s.indexOf('base64,');
  return idx !== -1 ? s.slice(idx + 7) : s;
}

export function detectScriptFileType({ filename = '', mimeType = '' }) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === '.docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (ext === '.txt' || ext === '.md' || mime === 'text/plain' || mime === 'text/markdown') return 'txt';
  if (!filename) return 'pasted';
  return 'unsupported';
}

export async function extractTextFromScriptInput({ filename = '', mimeType = '', fileBase64 = '', rawText = '' }) {
  const fileType = detectScriptFileType({ filename, mimeType });

  if (fileBase64 && String(fileBase64).trim()) {
    if (fileType === 'unsupported') {
      const err = new Error('Unsupported file format. Upload .txt, .docx, .pdf, or paste script text.');
      err.statusCode = 400;
      throw err;
    }

    const buffer = Buffer.from(stripBase64Prefix(fileBase64), 'base64');
    if (!buffer.length) {
      const err = new Error('Uploaded script file is empty.');
      err.statusCode = 400;
      throw err;
    }
    if (buffer.byteLength > MAX_SCRIPT_BYTES) {
      const err = new Error('Uploaded script exceeds the 5 MB file size limit.');
      err.statusCode = 400;
      throw err;
    }

    let extracted = '';
    let parserUsed = 'utf8';

    if (fileType === 'txt' || fileType === 'pasted') {
      extracted = buffer.toString('utf8');
      parserUsed = 'utf8_text';
    } else if (fileType === 'docx') {
      const res = await mammoth.extractRawText({ buffer });
      extracted = res?.value || '';
      parserUsed = 'mammoth_docx';
    } else if (fileType === 'pdf') {
      const parser = new PDFParse({ data: new Uint8Array(buffer) });
      try {
        const res = await parser.getText();
        extracted = res?.text || '';
        parserUsed = 'pdf_parse';
      } finally {
        await parser.destroy().catch(() => {});
      }
    }

    const cleaned = String(extracted || '').replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
    if (!cleaned) {
      const err = new Error(`Could not extract readable text from ${filename || fileType.toUpperCase()} file.`);
      err.statusCode = 400;
      throw err;
    }

    return {
      filename: filename || `script.${fileType}`,
      fileType,
      rawText: cleaned,
      parserUsed,
      byteSize: buffer.byteLength
    };
  }

  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) {
    const err = new Error('Provide pasted script text or upload a .txt, .docx, or .pdf file.');
    err.statusCode = 400;
    throw err;
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_SCRIPT_BYTES) {
    const err = new Error('Script text exceeds 5 MB limit.');
    err.statusCode = 400;
    throw err;
  }

  return {
    filename: filename || 'pasted-script.txt',
    fileType: fileType === 'unsupported' ? 'pasted' : fileType,
    rawText: text,
    parserUsed: 'pasted_text',
    byteSize: Buffer.byteLength(text, 'utf8')
  };
}

const SECTION_PATTERNS = [
  { key: 'inboundGreeting', regex: /^(?:#+\s*)?(?:inbound\s*greeting|incoming\s*(?:call\s*)?greeting|greeting\s*\(inbound\))\s*:?\s*(.*)$/i },
  { key: 'outboundGreeting', regex: /^(?:#+\s*)?(?:outbound\s*greeting|outgoing\s*(?:call\s*)?greeting|greeting\s*\(outbound\))\s*:?\s*(.*)$/i },
  { key: 'salesPitch', regex: /^(?:#+\s*)?(?:sales\s*pitch|pitch|opening\s*pitch|project\s*overview|value\s*proposition)\s*:?\s*(.*)$/i },
  { key: 'discoveryQuestions', regex: /^(?:#+\s*)?(?:discovery\s*questions?|qualification\s*questions?|key\s*questions?|questions\s*to\s*ask)\s*:?\s*(.*)$/i },
  { key: 'objectionHandling', regex: /^(?:#+\s*)?(?:objection\s*handling|objections?|common\s*objections?)\s*:?\s*(.*)$/i },
  { key: 'faqs', regex: /^(?:#+\s*)?(?:faqs?|frequently\s*asked\s*questions?|q\s*&\s*a)\s*:?\s*(.*)$/i },
  { key: 'handoffConditions', regex: /^(?:#+\s*)?(?:handoff\s*conditions?|escalation\s*rules?|human\s*(?:handoff|callback|transfer)(?:\s*conditions?)?)\s*:?\s*(.*)$/i },
  { key: 'closing', regex: /^(?:#+\s*)?(?:closing|call\s*closing|sign[\s-]*off|goodbye)\s*:?\s*(.*)$/i }
];

function cleanBulletLines(lines) {
  return lines
    .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((line) => line.length >= 3);
}

function parseFaqPairs(lines) {
  const pairs = [];
  let pendingQ = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const qMatch = line.match(/^(?:q(?:uestion)?\s*\d*\s*[:.-]\s*)(.+)$/i);
    const aMatch = line.match(/^(?:a(?:nswer)?\s*\d*\s*[:.-]\s*)(.+)$/i);
    if (qMatch) {
      if (pendingQ) pairs.push({ question: pendingQ, answer: '', verificationStatus: 'unverified' });
      pendingQ = qMatch[1].trim();
    } else if (aMatch) {
      if (pendingQ) {
        pairs.push({ question: pendingQ, answer: aMatch[1].trim(), verificationStatus: 'unverified' });
        pendingQ = '';
      } else {
        pairs.push({ question: 'FAQ', answer: aMatch[1].trim(), verificationStatus: 'unverified' });
      }
    } else if (pendingQ) {
      pairs.push({ question: pendingQ, answer: line.replace(/^[-*•\s]+/, ''), verificationStatus: 'unverified' });
      pendingQ = '';
    } else {
      const splitIdx = line.indexOf('?') !== -1 ? line.indexOf('?') + 1 : -1;
      if (splitIdx > 5 && splitIdx < line.length - 3) {
        pairs.push({
          question: line.slice(0, splitIdx).trim(),
          answer: line.slice(splitIdx).replace(/^[:\s-]+/, '').trim(),
          verificationStatus: 'unverified'
        });
      } else {
        pairs.push({
          question: line.replace(/^[-*•\d.)\s]+/, '').slice(0, 220),
          answer: '',
          verificationStatus: 'unverified'
        });
      }
    }
  }
  if (pendingQ) {
    pairs.push({ question: pendingQ, answer: '', verificationStatus: 'unverified' });
  }
  return pairs.slice(0, 30);
}

const TECHNICAL_NOISE_PATTERNS = [
  { reason: 'Contains Markdown table pipes or documentation formatting', regex: /\|[^|\n]{1,60}\|[^|\n]{1,60}\|/ },
  { reason: 'Contains inline code backticks or code snippets', regex: /`[^`\n]{2,}`|```|=>|\b(?:const|let|var|function|export|import|module\.exports)\b/ },
  { reason: 'Contains source file path, webhook route, or URL', regex: /(?:workflows\/|\/webhook\/|\/api\/|server\/|client\/|src\/|https?:\/\/|[a-z0-9_-]+\.(?:json|js|jsx|ts|tsx|mjs|cjs|yml|yaml|env|md|sh)\b)/i },
  { reason: 'Contains technical identifiers, workflow enums, or config keys', regex: /\b[a-z0-9]+_[a-z0-9]+_[a-z0-9_]+\b|\b(?:SAMVAAD|N8N|SARVAM|MONGODB|JWT|CRM|WEBHOOK|DOCKER|REDIS)_[A-Z0-9_]+\b/ },
  { reason: 'Contains JSON object/workflow configuration syntax', regex: /"nodes"\s*:|"connections"\s*:|"parameters"\s*:|"typeVersion"\s*:|^\s*[{[]|"\s*:\s*[{[]/ },
  { reason: 'Contains package, runtime, or log diagnostic tokens', regex: /\b(?:mongodb\+srv|localhost:\d{2,5}|npm\s+run|curl\s+-|node_modules|stacktrace|HTTP\/\d)\b/i },
  { reason: 'Contains internal sales coaching instructions, script steps, or training-document disclaimers rather than customer property facts', regex: /(?:^|\b)(?:COACHING\s+NOTE|STEP\s+\d+\s*[·:-]|training\s+document,\s*not\s+an\s+approved|Do\s+not\s+mention\s+price\s+in\s+the\s+first|Natural\s+Hinglish;\s+female\s+executive|Secure\s+one\s+clear\s+next\s+step:|must\s+be\s+verified\s+against\s+the\s+latest\s+approved\s+project\s+pack)|^\|\s*Future\s+context/i }
];

const DISPUTED_CLAIM_PATTERNS = [
  {
    reason: 'References disputed Tijara / Kishangarh Bas / Bhiwadi / Kotkasim corridor or airport',
    regex: /\b(?:Tijara|Kishangarh\s*Bas|Bhiwadi|Kotkasim|60\s*mins?\s*Gurgaon)\b/i
  },
  {
    reason: 'References unverified exact proximity ("10–15 minutes from Udaipur")',
    regex: /\b10\s*[–-]\s*15\s*(?:mins?|minutes?)\s*from\s*Udaipur\b/i
  }
];

export function detectDisputedClaimReason(text = '') {
  const clean = String(text || '').trim();
  for (const rule of DISPUTED_CLAIM_PATTERNS) {
    if (rule.regex.test(clean)) return rule.reason;
  }
  return '';
}

const TECHNICAL_SOURCE_PATTERN = /(?:^|[\W_])(?:n8n|setup\.md|readme\.md|package\.json|docker[-_]compose|workflow[^/\\]*\.json|\.env)(?:$|[\W_])/i;

export function detectTechnicalClaimReason(text = '', sourceReference = '') {
  const clean = String(text || '').trim();
  for (const rule of TECHNICAL_NOISE_PATTERNS) {
    if (rule.regex.test(clean)) {
      return rule.reason;
    }
  }
  if (sourceReference && TECHNICAL_SOURCE_PATTERN.test(String(sourceReference))) {
    return 'Imported from a technical setup or automation document rather than a sales script';
  }
  return '';
}

export function isTechnicalOrNonPropertyText(text = '', sourceReference = '') {
  return Boolean(detectTechnicalClaimReason(text, sourceReference));
}

export function validateScriptDocumentQuality(rawText = '', filename = '') {
  const text = String(rawText || '').trim();
  const warnings = [];
  if (filename && TECHNICAL_SOURCE_PATTERN.test(filename)) {
    warnings.push(`"${filename}" looks like a technical setup/automation file rather than a customer sales script. Technical lines will be quarantined and excluded from customer knowledge.`);
  }
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const technicalLines = lines.filter((l) => isTechnicalOrNonPropertyText(l));
  const looksLikeJsonDoc = text.startsWith('{') && (text.includes('"nodes"') || text.includes('"name"') || text.includes('"connections"'));

  if (looksLikeJsonDoc) {
    warnings.push('Uploaded content appears to be JSON/workflow configuration data rather than a customer sales script. Technical fields will not be added to Property Information.');
  } else if (lines.length >= 4 && technicalLines.length / lines.length >= 0.35) {
    warnings.push(`Detected ${technicalLines.length} technical/code/documentation lines in this upload. Those lines were quarantined from Property Information so the AI never speaks setup instructions to customers.`);
  }

  return {
    looksTechnicalDocument: looksLikeJsonDoc || Boolean(filename && TECHNICAL_SOURCE_PATTERN.test(filename)),
    technicalLineCount: technicalLines.length,
    warnings
  };
}

function inferClaimCategory(text) {
  const lower = String(text || '').toLowerCase();
  if (/(?:₹|\brs\.?\b|\binr\b|\bprice\b|\brate\b|\blakh\b|\bcrore\b|\bpayment\b|\bbooking amount\b|\bemi\b|\bdiscount\b|\bper sq\b)/i.test(lower)) return 'pricing';
  if (/\b(?:available|availability|inventory|remaining|plots? left|sold out|units? available)\b/i.test(lower)) return 'availability';
  if (/\b(?:rera|approval|approved|registry|title deed|clu|noc|legal|freehold|leasehold)\b/i.test(lower)) return 'legal_documents';
  if (/\b(?:location|km|kms|highway|udaipur|distance|drive|road|airport|railway|bambora)\b/i.test(lower)) return 'location';
  if (/\b(?:club|clubhouse|pool|park|security|water|electricity|fence|gate|amenit(?:y|ies))\b/i.test(lower)) return 'amenities';
  if (/\b(?:site visit|visit|tour|inspection|slot|saturday|sunday)\b/i.test(lower)) return 'site_visits';
  if (/\b(?:farmhouse|project|gated|layout|acres?|bigha|overview|concept)\b/i.test(lower)) return 'project_overview';
  return 'common_questions';
}

export function extractUnverifiedCandidateClaims(rawText, faqs = []) {
  const seen = new Set();
  const claims = [];
  const quarantinedClaims = [];

  const pushClaim = (claimText, sourceTitle = '') => {
    const clean = String(claimText || '').replace(/\s+/g, ' ').trim();
    if (clean.length < 15 || clean.length > 600) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);

    const techReason = detectTechnicalClaimReason(clean);
    if (techReason) {
      quarantinedClaims.push({
        title: `Quarantined Technical Snippet (${quarantinedClaims.length + 1})`,
        category: 'common_questions',
        claim: clean,
        verificationStatus: 'quarantined',
        quarantineReason: techReason,
        allowedToStateOnCall: false,
        notes: `Quarantined automatically: ${techReason}`
      });
      return;
    }

    const category = inferClaimCategory(clean);
    claims.push({
      title: sourceTitle || `Suggested ${category.replaceAll('_', ' ').toUpperCase()} Info (${claims.length + 1})`,
      category,
      claim: clean,
      // CRITICAL GUARD: imported script claims MUST NEVER be marked verified automatically
      verificationStatus: 'unverified',
      allowedToStateOnCall: false,
      notes: 'Extracted from sales script. Needs human review before approving for customer calls.'
    });
  };

  const sentences = String(rawText || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean);

  const factualPattern = /(₹|\binr\b|\blakh\b|\bcrore\b|\bsq\.?\s*(?:ft|yd|mtr|yard|feet)\b|\bacre\b|\bbigha\b|\brera\b|\bregistry\b|\bfreehold\b|\bpossession\b|\bapproval\b|\bapproved\b|\bclubhouse\b|\bswimming\b|\bsecurity\b|\bkm\b|\bmins?\b|\bminutes?\b|\budaipur\b|\bhighway\b|\bairport\b|\bdiscount\b|\bprice\b|\bstarting at\b|\bavailable\b|\bsite visit\b)/i;

  for (const s of sentences) {
    if (factualPattern.test(s) && !s.endsWith('?')) {
      pushClaim(s);
    }
    if (claims.length >= 20) break;
  }

  for (const faq of faqs) {
    if (faq.answer && factualPattern.test(faq.answer)) {
      pushClaim(faq.answer, `FAQ Info: ${String(faq.question || '').slice(0, 60)}`);
    }
    if (claims.length >= 25) break;
  }

  return { claims, quarantinedClaims };
}

export function deterministicParseScriptSections(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const buckets = {
    inboundGreeting: [],
    outboundGreeting: [],
    salesPitch: [],
    discoveryQuestions: [],
    objectionHandling: [],
    faqs: [],
    handoffConditions: [],
    closing: []
  };

  let activeSection = '';
  const unmatchedLines = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (activeSection === 'salesPitch' || activeSection === 'inboundGreeting' || activeSection === 'outboundGreeting') {
        buckets[activeSection].push('');
      }
      continue;
    }

    let matchedHeader = false;
    for (const pattern of SECTION_PATTERNS) {
      const m = line.match(pattern.regex);
      if (m) {
        activeSection = pattern.key;
        const inlineRest = String(m[1] || '').trim();
        if (inlineRest) buckets[activeSection].push(inlineRest);
        matchedHeader = true;
        break;
      }
    }
    if (matchedHeader) continue;

    if (activeSection) {
      buckets[activeSection].push(line);
    } else {
      unmatchedLines.push(line);
    }
  }

  // Fallback inference if no explicit headings were used in uploaded script
  const nonEmptyQuestionFallback = unmatchedLines.filter((l) => l.endsWith('?') && l.length >= 8);
  const salesPitchText = buckets.salesPitch.join('\n').trim()
    || (!buckets.inboundGreeting.length && !buckets.outboundGreeting.length
      ? unmatchedLines.filter((l) => !l.endsWith('?')).slice(0, 8).join(' ').trim()
      : '');

  const faqs = parseFaqPairs(buckets.faqs);
  const { claims: candidateClaims, quarantinedClaims } = extractUnverifiedCandidateClaims(rawText, faqs);

  return {
    inboundGreeting: buckets.inboundGreeting.join(' ').trim(),
    outboundGreeting: buckets.outboundGreeting.join(' ').trim(),
    salesPitch: salesPitchText,
    discoveryQuestions: cleanBulletLines(buckets.discoveryQuestions.length ? buckets.discoveryQuestions : nonEmptyQuestionFallback).slice(0, 20),
    objectionHandling: cleanBulletLines(buckets.objectionHandling).slice(0, 20),
    faqs,
    handoffConditions: cleanBulletLines(buckets.handoffConditions).slice(0, 20),
    closing: buckets.closing.join(' ').trim(),
    candidateClaims,
    quarantinedClaims
  };
}

function parseJsonObjectLoose(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : s).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function sanitizeExtractedSections(sections) {
  const safeStr = (val, max = 3000) => (typeof val === 'string' ? val.trim().slice(0, max) : '');
  const safeArr = (arr, maxItems = 25) => (Array.isArray(arr)
    ? arr.map((x) => safeStr(x, 400)).filter(Boolean).slice(0, maxItems)
    : []);
  const safeFaqs = Array.isArray(sections?.faqs)
    ? sections.faqs
        .filter((f) => f && safeStr(f.question || f.q, 300))
        .map((f) => ({
          question: safeStr(f.question || f.q, 300),
          answer: safeStr(f.answer || f.a, 800),
          // Never auto-verify imported FAQ answers
          verificationStatus: 'unverified'
        }))
        .slice(0, 30)
    : [];

  const safeClaims = Array.isArray(sections?.candidateClaims)
    ? sections.candidateClaims
        .filter((c) => c && safeStr(c.claim, 600))
        .map((c, idx) => {
          const text = safeStr(c.claim, 600);
          const techReason = detectTechnicalClaimReason(text);
          if (techReason) return null;
          return {
            title: safeStr(c.title, 140) || `Suggested Property Info ${idx + 1}`,
            category: ['location', 'project_overview', 'amenities', 'pricing', 'availability', 'approvals', 'legal_documents', 'site_visits', 'process', 'faq', 'common_questions'].includes(c.category)
              ? c.category
              : inferClaimCategory(text),
            claim: text,
            // Hard security & factual guardrail: NEVER auto-verify
            verificationStatus: 'unverified',
            allowedToStateOnCall: false,
            notes: safeStr(c.notes, 300) || 'Extracted from sales script. Needs review before approving for calls.'
          };
        })
        .filter(Boolean)
        .slice(0, 30)
    : [];

  return {
    inboundGreeting: safeStr(sections?.inboundGreeting, 800),
    outboundGreeting: safeStr(sections?.outboundGreeting, 800),
    salesPitch: safeStr(sections?.salesPitch, 3000),
    discoveryQuestions: safeArr(sections?.discoveryQuestions, 25),
    objectionHandling: safeArr(sections?.objectionHandling, 25),
    faqs: safeFaqs,
    handoffConditions: safeArr(sections?.handoffConditions, 25),
    closing: safeStr(sections?.closing, 800),
    candidateClaims: safeClaims
  };
}

export async function extractStructuredScriptSections({ rawText, filename = '', config, useSarvamAi = true }) {
  const qualityCheck = validateScriptDocumentQuality(rawText, filename);
  const deterministic = deterministicParseScriptSections(rawText);
  let merged = deterministic;
  let extractionEngine = 'deterministic_parser';

  if (useSarvamAi && config?.sarvamApiKey && !qualityCheck.looksTechnicalDocument && String(rawText || '').trim().length >= 30) {
    try {
      const messages = [
        {
          role: 'system',
          content: `You extract structured voice-agent sections strictly from a user-provided M2W Realty sales script.
STRICT RULES:
1. Extract ONLY what exists in the script. NEVER invent prices, plot sizes, approvals, RERA IDs, dates, distances, or claims not explicitly written in the script.
2. Keep inboundGreeting and outboundGreeting separate if both appear; if only one appears, leave the other empty "".
3. Put project factual claims (prices, location distances, amenities, approvals) into candidateClaims so a human can verify them later. Do NOT mark anything verified.
4. Output ONLY valid JSON matching:
{
  "inboundGreeting": "",
  "outboundGreeting": "",
  "salesPitch": "",
  "discoveryQuestions": [],
  "objectionHandling": [],
  "faqs": [{"question": "", "answer": ""}],
  "handoffConditions": [],
  "closing": "",
  "candidateClaims": [{"title": "", "category": "location|pricing|amenities|approvals|process|faq", "claim": ""}]
}`
        },
        {
          role: 'user',
          content: `Extract sections from this M2W Realty sales script:\n\n${String(rawText).slice(0, 12000)}`
        }
      ];

      const completion = await chatCompletion({
        apiKey: config.sarvamApiKey,
        model: config.sarvamAnalysisModel || config.sarvamChatModel || 'sarvam-105b-conversations',
        messages,
        temperature: 0.1,
        maxTokens: 1100
      });

      const aiParsed = parseJsonObjectLoose(completion?.reply);
      if (aiParsed && typeof aiParsed === 'object') {
        merged = {
          inboundGreeting: aiParsed.inboundGreeting || deterministic.inboundGreeting,
          outboundGreeting: aiParsed.outboundGreeting || deterministic.outboundGreeting,
          salesPitch: aiParsed.salesPitch || deterministic.salesPitch,
          discoveryQuestions: aiParsed.discoveryQuestions?.length ? aiParsed.discoveryQuestions : deterministic.discoveryQuestions,
          objectionHandling: aiParsed.objectionHandling?.length ? aiParsed.objectionHandling : deterministic.objectionHandling,
          faqs: aiParsed.faqs?.length ? aiParsed.faqs : deterministic.faqs,
          handoffConditions: aiParsed.handoffConditions?.length ? aiParsed.handoffConditions : deterministic.handoffConditions,
          closing: aiParsed.closing || deterministic.closing,
          candidateClaims: [...(aiParsed.candidateClaims || []), ...deterministic.candidateClaims]
        };
        extractionEngine = 'sarvam_105b_structured';
      }
    } catch {
      // Keep deterministic parser output cleanly when model call is unavailable
    }
  }

  // Deduplicate candidateClaims by normalized text & enforce unverified status (and block technical lines)
  const sanitized = sanitizeExtractedSections(merged);
  const dedupedClaims = [];
  const quarantinedClaims = [...(deterministic.quarantinedClaims || [])];
  const seenClaims = new Set();

  if (qualityCheck.looksTechnicalDocument) {
    // Do not inject claims from technical workflow/code docs into customer property facts
    for (const item of sanitized.candidateClaims) {
      quarantinedClaims.push({
        ...item,
        verificationStatus: 'quarantined',
        quarantineReason: 'Uploaded file appears to be technical/workflow documentation.',
        allowedToStateOnCall: false
      });
    }
  } else {
    for (const item of sanitized.candidateClaims) {
      const key = item.claim.toLowerCase();
      if (!seenClaims.has(key)) {
        seenClaims.add(key);
        dedupedClaims.push({
          ...item,
          verificationStatus: 'unverified',
          allowedToStateOnCall: false
        });
      }
    }
  }

  return {
    sections: {
      ...sanitized,
      candidateClaims: dedupedClaims
    },
    quarantinedClaims,
    qualityWarnings: qualityCheck.warnings,
    looksTechnicalDocument: qualityCheck.looksTechnicalDocument,
    extractionEngine
  };
}

export function composeSystemInstructionsFromSections({ baseAgent, sections }) {
  const parts = [];
  parts.push(`You are ${baseAgent?.name || 'Bambora Farms Sales Agent'}, a warm, natural, polite senior Indian female real estate sales executive for M2W Realty.`);
  parts.push('Speak with a calm, respectful Indian sales advisor cadence. Keep every spoken turn crisp (1-3 conversational sentences), pause gently between points, ask only one question at a time, and remember what the caller already shared without repeating questions.');
  parts.push('Never add an unsolicited "AI assistant" disclaimer to greetings; if asked directly whether you are an AI, answer honestly and politely in one short line and never claim to be human. Never read headings, bullets, or formatting aloud.');

  if (sections?.salesPitch) {
    parts.push(`\n## Sales Pitch (Approved Framing Only)\n${sections.salesPitch}`);
  }
  if (sections?.discoveryQuestions?.length) {
    parts.push(`\n## Discovery Questions (Ask One at a Time)\n${sections.discoveryQuestions.map((q) => `- ${q}`).join('\n')}`);
  }
  if (sections?.objectionHandling?.length) {
    parts.push(`\n## Objection Handling\n${sections.objectionHandling.map((o) => `- ${o}`).join('\n')}`);
  }
  if (sections?.handoffConditions?.length) {
    parts.push(`\n## Human Handoff & Escalation Rules\n${sections.handoffConditions.map((h) => `- ${h}`).join('\n')}`);
  }
  if (baseAgent?.humanTransferConfig?.enabled) {
    parts.push('\n## Live Call Transfer Tool\n- When caller requests a senior human executive or asks verified pricing/legal details, say one polite transition sentence and invoke: call tool:call_transfer (available on live phone calls). Never force extra qualification questions once transfer is requested.');
  }
  if (sections?.closing) {
    parts.push(`\n## Call Closing\n${sections.closing}`);
  }

  parts.push(`\n## Mandatory M2W Realty Accuracy & Compliance Guardrails
- NEVER invent pricing, plot sizes, RERA/approvals, discounts, distances, or dates. Share ONLY verified Knowledge Base facts.
- If a customer asks about unverified details or legal approvals, politely offer to schedule a human relationship manager callback.
- Site visits: record customer's requested day/time without confirming the slot as booked until a human coordinator confirms it.
- Respect Do-Not-Call / opt-out immediately with a polite apology and stop pitching.
- Ask explicit WhatsApp consent before noting WhatsApp follow-up.`);

  return parts.join('\n').trim();
}

export async function insertUnverifiedClaimsToKnowledge({ store, candidateClaims = [], quarantinedClaims = [], filename = '' }) {
  if (!candidateClaims.length && !quarantinedClaims.length) return { created: [], quarantined: [], skippedExisting: 0 };
  const existing = await store.listKnowledge('Bambora Farms');
  const existingKeys = new Set(existing.map((k) => String(k.claim || '').trim().toLowerCase()));

  const created = [];
  const quarantined = [];
  let skippedExisting = 0;

  for (const item of candidateClaims) {
    const claimText = String(item.claim || '').trim();
    if (!claimText) continue;
    const key = claimText.toLowerCase();
    if (existingKeys.has(key)) {
      skippedExisting += 1;
      continue;
    }
    existingKeys.add(key);
    const techReason = detectTechnicalClaimReason(claimText, filename);
    if (techReason) {
      const qSaved = await store.createKnowledge({
        project: 'Bambora Farms',
        category: 'common_questions',
        title: String(item.title || 'Quarantined Technical Snippet').slice(0, 160),
        claim: claimText.slice(0, 2000),
        verificationStatus: 'quarantined',
        quarantineReason: techReason,
        sourceReference: filename ? `Imported script: ${filename}` : 'Imported sales script',
        allowedToStateOnCall: false,
        notes: `Quarantined automatically: ${techReason}`
      });
      quarantined.push(qSaved);
      continue;
    }
    const saved = await store.createKnowledge({
      project: 'Bambora Farms',
      category: [
        'location',
        'project_overview',
        'amenities',
        'pricing',
        'availability',
        'approvals',
        'legal_documents',
        'site_visits',
        'process',
        'faq',
        'common_questions'
      ].includes(item.category)
        ? item.category
        : 'common_questions',
      title: String(item.title || 'Suggested Property Information').slice(0, 160),
      claim: claimText.slice(0, 2000),
      // ALWAYS force unverified & disallowed on calls until human review
      verificationStatus: 'unverified',
      sourceReference: filename ? `Imported script: ${filename}` : 'Imported sales script',
      allowedToStateOnCall: false,
      notes: 'Extracted from sales script. Needs human review before approving for customer calls.'
    });
    created.push(saved);
  }

  for (const qItem of quarantinedClaims.slice(0, 5)) {
    const claimText = String(qItem.claim || '').trim();
    if (!claimText) continue;
    const key = claimText.toLowerCase();
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    const qSaved = await store.createKnowledge({
      project: 'Bambora Farms',
      category: 'common_questions',
      title: String(qItem.title || 'Quarantined Invalid Import').slice(0, 160),
      claim: claimText.slice(0, 2000),
      verificationStatus: 'quarantined',
      quarantineReason: qItem.quarantineReason || 'Technical/workflow text excluded from customer knowledge.',
      sourceReference: filename ? `Imported script: ${filename}` : 'Imported upload',
      allowedToStateOnCall: false,
      notes: 'Quarantined for admin review; never shared with callers.'
    });
    quarantined.push(qSaved);
  }

  return { created, quarantined, skippedExisting };
}

/**
 * Audits existing Knowledge Base records and quarantines any invalid technical/n8n/code items
 * (e.g. legacy Imported APPROVALS Claim from N8N_SETUP.md) WITHOUT silently deleting records.
 */
export async function quarantineInvalidKnowledgeClaims({ store }) {
  const items = await store.listKnowledge();
  const quarantined = [];
  for (const item of items) {
    const reason = detectTechnicalClaimReason(item.claim, item.sourceReference);
    if (reason) {
      if (item.verificationStatus !== 'quarantined' || item.allowedToStateOnCall !== false) {
        const updated = await store.updateKnowledge(item.itemId, {
          verificationStatus: 'quarantined',
          allowedToStateOnCall: false,
          quarantineReason: reason,
          notes: `Quarantined for review: ${reason}`
        });
        if (updated) quarantined.push(updated);
      }
      continue;
    }

    const disputedReason = detectDisputedClaimReason(item.claim);
    if (disputedReason) {
      if (item.verificationStatus !== 'disputed' || item.allowedToStateOnCall !== false) {
        const updated = await store.updateKnowledge(item.itemId, {
          verificationStatus: 'disputed',
          allowedToStateOnCall: false,
          quarantineReason: disputedReason,
          notes: `STRICTLY BLOCKED: ${disputedReason}`
        });
        if (updated) quarantined.push(updated);
      }
      continue;
    }

    const isUnreviewedSuggestedExtract =
      /^Suggested\s+.+\s+Info\s*\(\d+\)$/i.test(String(item.title || '').trim()) &&
      !String(item.approvedBy || '').trim() &&
      !String(item.sourceReference || '').trim();
    if (isUnreviewedSuggestedExtract && (item.verificationStatus === 'verified' || item.allowedToStateOnCall)) {
      const updated = await store.updateKnowledge(item.itemId, {
        verificationStatus: 'unverified',
        allowedToStateOnCall: false,
        notes: 'Extracted from sales script. Needs human review and source verification before approving for customer calls.'
      });
      if (updated) quarantined.push(updated);
    }
  }
  return quarantined;
}

