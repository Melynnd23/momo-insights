/**
 * MoMo Insights - SMS Analyzer
 * ---------------------------------
 * Parses mobile money SMS alerts, classifies them as income/expenditure,
 * extracts key fields, stores transactions locally, and generates reports.
 *
 * "Training" model: rule-based parser + user corrections saved as keyword rules.
 * Corrections are applied on future parses, so the app learns personal patterns.
 */

(function () {
  'use strict';

  // =========================
  // Storage
  // =========================
  const STORAGE_KEY = 'momo_insights_v1';
  const RULES_KEY = 'momo_insights_rules_v1';

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { transactions: [] };
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.transactions)) return { transactions: [] };
      return parsed;
    } catch (e) {
      return { transactions: [] };
    }
  }

  function saveState(state) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function loadRules() {
    try {
      const raw = localStorage.getItem(RULES_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function saveRules(rules) {
    localStorage.setItem(RULES_KEY, JSON.stringify(rules));
  }

  let state = loadState();
  let rules = loadRules();

  // =========================
  // Utilities
  // =========================
  function uid() {
    return 'tx_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  function normalizeText(text) {
    return String(text || '')
      .replace(/\r\n/g, '\n')
      .replace(/\u00A0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .trim();
  }

  function toNumber(value) {
    if (value === null || value === undefined) return null;
    const cleaned = String(value).replace(/,/g, '').trim();
    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  function formatMoney(amount, currency) {
    const cur = currency || guessCurrency();
    const n = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
    return cur + ' ' + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function guessCurrency() {
    // Use the most common currency seen in stored transactions, default GHS.
    const counts = {};
    for (const tx of state.transactions) {
      if (tx.currency) counts[tx.currency] = (counts[tx.currency] || 0) + 1;
    }
    let best = 'GHS';
    let bestCount = -1;
    for (const k of Object.keys(counts)) {
      if (counts[k] > bestCount) { best = k; bestCount = counts[k]; }
    }
    return best;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function shortDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function formatDateTime(iso) {
    if (!iso) return 'Date not detected';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
  }

  function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), 2400);
  }

  function hashMessage(text) {
    // Simple normalized hash for duplicate detection.
    const n = normalizeText(text).toLowerCase().replace(/\s+/g, ' ');
    let h = 0;
    for (let i = 0; i < n.length; i++) {
      h = ((h << 5) - h) + n.charCodeAt(i);
      h |= 0;
    }
    return 'h' + (h >>> 0).toString(16);
  }

  // =========================
  // SMS Parsing
  // =========================
  const CATEGORY_DEFAULTS = {
    income: 'Transfer in',
    expense: 'Transfer out'
  };

  function detectCurrency(text) {
    const patterns = [
      /\b(GHS|GHC|USD|EUR|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)\b/i,
      /\b(Rs|INR)\b/i
    ];
    for (const p of patterns) {
      const m = text.match(p);
      if (m) return m[1].toUpperCase().replace('RS', 'INR');
    }
    // Symbol hints
    if (/\bGH\u20B5/i.test(text) || /\u20B5/.test(text)) return 'GHS';
    return 'GHS';
  }

  function extractAmountAfterKeywords(text, keywords) {
    function looksLikePhone(numStr) {
      const digits = String(numStr).replace(/[^0-9]/g, '');
      // Phone-like: long integer, no decimal, 9+ digits (e.g. 0508935766, 233508935766)
      return digits.length >= 9 && !/\./.test(String(numStr));
    }

    for (const kw of keywords) {
      // amount AFTER keyword: "sent GHS 20.00" / "received 20.00 GHS"
      const re1 = new RegExp(kw + '[^\\dA-Z]{0,30}([A-Z]{2,4})?\\s*([0-9][0-9,]*\\.?[0-9]{0,2})', 'i');
      const m1 = text.match(re1);
      if (m1 && m1[2]) {
        const n = toNumber(m1[2]);
        const hasCurrency = !!m1[1];
        const hasDecimal = /\./.test(m1[2]);
        if (n !== null && (hasCurrency || hasDecimal || !looksLikePhone(m1[2]))) {
          return { amount: n, currency: m1[1] ? m1[1].toUpperCase() : null };
        }
      }
      const re2 = new RegExp(kw + '[^\\d]{0,30}([0-9][0-9,]*\\.?[0-9]{0,2})\\s*([A-Z]{2,4})?', 'i');
      const m2 = text.match(re2);
      if (m2 && m2[1]) {
        const n = toNumber(m2[1]);
        const hasCurrency = !!m2[2];
        const hasDecimal = /\./.test(m2[1]);
        if (n !== null && (hasCurrency || hasDecimal || !looksLikePhone(m2[1]))) {
          return { amount: n, currency: m2[2] ? m2[2].toUpperCase() : null };
        }
      }

      // amount BEFORE keyword: "GHS20.00 sent" / "20.00 GHS sent"
      const re3 = new RegExp('([A-Z]{2,4})\\s*([0-9][0-9,]*\\.?[0-9]{0,2})\\s{0,10}' + kw, 'i');
      const m3 = text.match(re3);
      if (m3 && m3[2]) {
        const n = toNumber(m3[2]);
        if (n !== null) return { amount: n, currency: m3[1] ? m3[1].toUpperCase() : null };
      }
      const re4 = new RegExp('([0-9][0-9,]*\\.?[0-9]{0,2})\\s*([A-Z]{2,4})?\\s{0,10}' + kw, 'i');
      const m4 = text.match(re4);
      if (m4 && m4[1]) {
        const n = toNumber(m4[1]);
        const hasCurrency = !!m4[2];
        const hasDecimal = /\./.test(m4[1]);
        if (n !== null && (hasCurrency || hasDecimal || !looksLikePhone(m4[1]))) {
          return { amount: n, currency: m4[2] ? m4[2].toUpperCase() : null };
        }
      }
    }
    return null;
  }

  function extractFirstAmount(text) {
    // Prefer currency-marked amounts.
    const curFirst = text.match(/\b(GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)\s*([0-9][0-9,]*\.?[0-9]{0,2})\b/i);
    if (curFirst) return { amount: toNumber(curFirst[2]), currency: curFirst[1].toUpperCase() };
    const amtFirst = text.match(/\b([0-9][0-9,]*\.?[0-9]{0,2})\s*(GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)\b/i);
    if (amtFirst) return { amount: toNumber(amtFirst[1]), currency: amtFirst[2].toUpperCase() };
    // Fallback: first plain number that looks like money
    const plain = text.match(/\b([0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]{1,2})|[0-9]+\.[0-9]{1,2})\b/);
    if (plain) return { amount: toNumber(plain[1]), currency: null };
    return { amount: null, currency: null };
  }

  function detectType(text) {
    const t = text.toLowerCase();

    const incomePatterns = [
      /\breceived\b/, /\bdeposit(ed)?\b/, /\bcash[\s-]?in\b/, /\bcredited\b/,
      /\byou have received\b/, /\bhas sent you\b/, /\bpaid to you\b/, /\bincoming\b/,
      /\breversal\b/, /\brefund(ed)?\b/, /\bsalary\b/, /\bdisbursement\b/
    ];
    const expensePatterns = [
      /\bpaid\b/, /\bpayment\b/, /\bpurchase\b/, /\bsent\b/, /\btransfer(ed)? to\b/,
      /\bdebit(ed)?\b/, /\bcash[\s-]?out\b/, /\bwithdraw(al|n)?\b/, /\byou paid\b/,
      /\byou have paid\b/, /\bairtime\b/, /\bbundle\b/, /\bdata\b/, /\bbill\b/,
      /\bmerchant\b/, /\bpos\b/, /\bbuy\b/, /\bspent\b/
    ];

    let incomeScore = 0;
    let expenseScore = 0;
    for (const p of incomePatterns) if (p.test(t)) incomeScore += 2;
    for (const p of expensePatterns) if (p.test(t)) expenseScore += 2;

    // Disambiguate "payment received" / "received payment"
    if (/\b(payment|money)\s+received\b/.test(t) || /\breceived\s+(payment|money)\b/.test(t)) {
      incomeScore += 3; expenseScore -= 1;
    }
    // "you have paid" is strongly expense
    if (/\byou\s+(have\s+)?(paid|sent|bought|withdrawn)\b/.test(t)) {
      expenseScore += 3;
    }
    // "sent you" is income
    if (/\b(sent|paid)\s+you\b/.test(t)) {
      incomeScore += 3;
    }

    if (incomeScore === 0 && expenseScore === 0) return 'expense'; // conservative default
    return incomeScore >= expenseScore ? 'income' : 'expense';
  }

  function detectCategory(text, type) {
    const t = text.toLowerCase();

    const rulesMap = [
      { cat: 'Airtime/Data', type: 'expense', patterns: [/\bairtime\b/, /\bdata\b/, /\bbundle\b/, /\binternet\b/, /\btop\s*-?\s*up\b/] },
      { cat: 'Cash out', type: 'expense', patterns: [/\bcash[\s-]?out\b/, /\bwithdraw(al|n)?\b/, /\bagent\b/] },
      { cat: 'Cash in', type: 'income', patterns: [/\bcash[\s-]?in\b/, /\bdeposit(ed)?\b/] },
      { cat: 'Merchant payment', type: 'expense', patterns: [/\bmerchant\b/, /\bpos\b/, /\bpaid to\b/, /\bpayment to\b/, /\bpurchase\b/] },
      { cat: 'Bills & utilities', type: 'expense', patterns: [/\bbill\b/, /\butility\b/, /\belectric(ity)?\b/, /\bwater\b/, /\bdstv\b/, /\bgotv\b/, /\bprepaid\b/, /\bpostpaid\b/] },
      { cat: 'Bank transfer', type: null, patterns: [/\bbank\b/] },
      { cat: 'Salary', type: 'income', patterns: [/\bsalary\b/, /\bpayroll\b/, /\bwages\b/] },
      { cat: 'Transfer in', type: 'income', patterns: [/\breceived\b/, /\bcredited\b/, /\bsent you\b/] },
      { cat: 'Transfer out', type: 'expense', patterns: [/\bsent\b/, /\btransfer(ed)?\b/, /\bdebit(ed)?\b/] },
    ];

    for (const rule of rulesMap) {
      if (rule.type && rule.type !== type) continue;
      for (const p of rule.patterns) {
        if (p.test(t)) return rule.cat;
      }
    }
    // fallback: try without type constraint
    for (const rule of rulesMap) {
      for (const p of rule.patterns) {
        if (p.test(t)) return rule.cat;
      }
    }
    return type === 'income' ? CATEGORY_DEFAULTS.income : CATEGORY_DEFAULTS.expense;
  }

  function extractCounterparty(text, type) {
    const t = normalizeText(text);

    // Common patterns
    const patterns = type === 'income'
      ? [
          /\bfrom\s+([A-Z0-9][A-Za-z0-9 .,&'()+-]{1,70}?)(?=\s+on\b|\s+at\b|\s*\.|,|\s+Ref\b|\s+Reference\b|\s+Txn\b|\s+Transaction\b|\s+ID\b|\s+Balance\b|\s+Your\b|$)/i,
          /\breceived\s+(?:[A-Z]{2,4}\s*)?[0-9.,]+\s+from\s+([A-Z0-9][A-Za-z0-9 .,&'()+-]{1,70}?)(?=\s+on\b|\s+at\b|\.|,|\s+Ref\b|$)/i,
          /\b([A-Z0-9][A-Za-z0-9 .,&'()+-]{1,70}?)\s+has sent you\b/i
        ]
      : [
          /\bto\s+([A-Z0-9][A-Za-z0-9 .,&'()+-]{1,70}?)(?=\s+on\b|\s+at\b|\s*\.|,|\s+Ref\b|\s+Reference\b|\s+Txn\b|\s+Transaction\b|\s+ID\b|\s+Balance\b|\s+Your\b|$)/i,
          /\bpayment\s+(?:made\s+)?(?:of\s+(?:[A-Z]{2,4}\s*)?[0-9.,]+\s+)?(?:to|for)\s+([A-Z0-9][A-Za-z0-9 .,&'()+-]{1,70}?)(?=\s+on\b|\s+at\b|\.|,|\s+Ref\b|\s+Current\b|\s+Available\b|\s+Balance\b|$)/i,
          /\bpaid\s+(?:to\s+)?([A-Z0-9][A-Za-z0-9 .,&'()+-]{1,70}?)(?=\s+on\b|\s+at\b|\.|,|\s+Ref\b|\s+Current\b|$)/i
        ];

    for (const p of patterns) {
      const m = t.match(p);
      if (m && m[1]) {
        let name = m[1].trim();
        // Clean trailing noise
        name = name.replace(/\s+(?:via|using|with|for|dial|ref|reference|current|available).*$/i, '').trim();
        name = name.replace(/[.,;:]+$/, '').trim();
        // Avoid capturing generic words
        if (/^(momo|mobile money|your|the|a|an|telecel cash|mtn momo)$/i.test(name)) continue;
        if (name.length < 2) continue;
        return name;
      }
    }
    return '';
  }

  function extractFee(text) {
    const t = text;
    // Match labeled fee/charge/levy/tax amounts. We collect by match index to avoid double-counting.
    const patterns = [
      /\b(?:you were charged|fee charged|tax charged|service charge|transaction fee|e-?levy(?:\s+charge)?|levy|tax|fee|charge|charges)\s*(?:is|was|:)?\s*(?:GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)?\s*([0-9][0-9,]*\.?[0-9]{0,2})/gi,
      /\b(?:GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)\s*([0-9][0-9,]*\.?[0-9]{0,2})\s*(?:fee|charge|tax|levy)\b/gi
    ];
    const seen = new Set();
    let total = 0;
    let found = false;
    for (const re of patterns) {
      let m;
      while ((m = re.exec(t)) !== null) {
        const key = m.index + ':' + m[0];
        if (seen.has(key)) continue;
        // Skip if this looks like the main transaction amount context (unlikely given keywords)
        seen.add(key);
        const v = toNumber(m[1]);
        if (v !== null) { total += v; found = true; }
      }
    }
    return found ? total : null;
  }

  function extractBalance(text) {
    // Prefer "available balance" / "new balance" / explicit balance labels.
    const patterns = [
      /\b(?:available\s+balance|new\s+balance|current\s+balance)\s*[:is]*\s*(?:GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)?\s*([0-9][0-9,]*\.?[0-9]{0,2})/i,
      /\b(?:GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)\s*([0-9][0-9,]*\.?[0-9]{0,2})\s*(?:available\s+balance|new\s+balance|current\s+balance)\b/i,
      /\b(?:balance|bal)\s*[:is]*\s*(?:GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)?\s*([0-9][0-9,]*\.?[0-9]{0,2})/i,
      /\b(?:GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)\s*([0-9][0-9,]*\.?[0-9]{0,2})\s*(?:balance|bal)\b/i
    ];
    for (const p of patterns) {
      const m = text.match(p);
      if (m && m[1]) return toNumber(m[1]);
    }
    return null;
  }

  function extractReference(text) {
    const patterns = [
      /\b(?:transaction\s*id|trans(?:action)?\s*id|txn\s*id)\s*[:#-]?\s*([A-Za-z0-9._-]{3,40})\b/i,
      /\b(?:reference|ref(?:erence)?(?:\s*no\.?|\s*number)?)\s*[:#-]?\s*([A-Za-z0-9._-]{1,40})\b/i,
      /\bRef[:#\s]+([A-Za-z0-9._-]{1,40})\b/i
    ];
    for (const p of patterns) {
      const m = text.match(p);
      if (m && m[1]) {
        const v = m[1].trim().replace(/[.,;]+$/, '');
        // avoid capturing words like "is", "number" or empty placeholders
        if (!v || /^(is|no|number|id|ref|transaction|nil|n\/a|none)$/i.test(v)) continue;
        return v;
      }
    }
    return '';
  }

  function extractDate(text) {
    // ISO-like: 2026-05-10 09:24 or 2026/05/10 or "2026-12-06 at 02:09:23"
    let m = text.match(/\b(20\d{2})[-\/](\d{1,2})[-\/](\d{1,2})(?:[ T]|(?:\s+at\s+))(\d{1,2}):(\d{2})(?::(\d{2}))?\b/i);
    if (m) {
      return buildISO(m[1], m[2], m[3], m[4], m[5], m[6]);
    }
    m = text.match(/\b(20\d{2})[-\/](\d{1,2})[-\/](\d{1,2})\b/);
    if (m) {
      return buildISO(m[1], m[2], m[3], '0', '0', '0');
    }
    // DD-MM-YYYY or DD/MM/YYYY
    m = text.match(/\b(\d{1,2})[-\/](\d{1,2})[-\/](20\d{2})(?:[ T]|(?:\s+at\s+))(\d{1,2}):(\d{2})(?::(\d{2}))?\b/i);
    if (m) {
      return buildISO(m[3], m[2], m[1], m[4], m[5], m[6]);
    }
    m = text.match(/\b(\d{1,2})[-\/](\d{1,2})[-\/](20\d{2})\b/);
    if (m) {
      return buildISO(m[3], m[2], m[1], '0', '0', '0');
    }
    // DD Mon YYYY (e.g. 10 May 2026 09:24)
    m = text.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\s,.-]+(20\d{2})(?:(?:[ T]|(?:\s+at\s+))(\d{1,2}):(\d{2})(?::(\d{2}))?)?\b/i);
    if (m) {
      const month = monthIndex(m[2]);
      return buildISO(m[3], month, m[1], m[4], m[5], m[6]);
    }
    return null;
  }

  function monthIndex(mon) {
    const map = { jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12 };
    return map[String(mon).toLowerCase().slice(0,3)] || 1;
  }

  function buildISO(y, mo, d, h, mi, s) {
    const yy = parseInt(y, 10);
    const mm = parseInt(mo, 10);
    const dd = parseInt(d, 10);
    const hh = parseInt(h || '0', 10);
    const min = parseInt(mi || '0', 10);
    const sec = parseInt(s || '0', 10);
    const dt = new Date(yy, mm - 1, dd, hh, min, sec);
    if (isNaN(dt.getTime())) return null;
    // Store as local ISO-like string without timezone ambiguity for display
    return dt.toISOString();
  }

  function parseSms(text) {
    const raw = normalizeText(text);
    const currency = detectCurrency(raw);
    const type = detectType(raw);

    // Amount: prefer "received/paid/sent/amount" anchored amount; avoid balance.
    let amountInfo = extractAmountAfterKeywords(raw, [
      'you have received', 'you received', 'received', 'amount received',
      'you have paid', 'you paid', 'payment of', 'paid', 'sent', 'transfer of',
      'cash out of', 'withdrawn', 'withdraw', 'deposit of', 'credited with',
      'debited with', 'amount', 'amt'
    ]);

    // If the anchored amount looks like the balance, fall back.
    const balance = extractBalance(raw);
    let amount = amountInfo ? amountInfo.amount : null;
    if (amount === null) {
      const first = extractFirstAmount(raw);
      amount = first.amount;
    }

    // Guard: if amount equals balance and there is another number, pick the other.
    if (amount !== null && balance !== null && Math.abs(amount - balance) < 0.001) {
      const all = [];
      const re = /\b(?:GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|XOF|XAF|ZMW|ZAR)?\s*([0-9][0-9,]*\.?[0-9]{0,2})\b/gi;
      let mm;
      while ((mm = re.exec(raw)) !== null) {
        const v = toNumber(mm[1]);
        if (v !== null) all.push(v);
      }
      const alt = all.find(v => Math.abs(v - balance) > 0.001);
      if (alt !== undefined) amount = alt;
    }

    const fee = extractFee(raw);
    const counterparty = extractCounterparty(raw, type);
    const reference = extractReference(raw);
    const date = extractDate(raw);
    const category = detectCategory(raw, type);

    const tx = {
      id: uid(),
      raw: raw,
      hash: hashMessage(raw),
      type: type, // 'income' | 'expense'
      amount: amount,
      currency: (amountInfo && amountInfo.currency) ? amountInfo.currency : currency,
      fee: fee,
      balance: balance,
      counterparty: counterparty,
      reference: reference,
      date: date, // ISO string or null
      category: category,
      createdAt: new Date().toISOString(),
      source: 'sms',
      confidence: computeConfidence({ amount, type, date, counterparty, reference })
    };

    return applyLearningRules(tx);
  }

  function computeConfidence(fields) {
    let score = 0;
    if (fields.amount !== null) score += 0.4;
    if (fields.type) score += 0.2;
    if (fields.date) score += 0.15;
    if (fields.counterparty) score += 0.15;
    if (fields.reference) score += 0.1;
    return Math.min(1, score);
  }

  // =========================
  // Learning rules (user corrections)
  // =========================
  function makeRuleFromCorrection(tx) {
    // Create a simple keyword rule based on counterparty or a distinctive token.
    const key = (tx.counterparty || '').trim().toLowerCase();
    if (key.length < 3) return null;
    return {
      id: 'rule_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      keyword: key,
      type: tx.type,
      category: tx.category,
      createdAt: new Date().toISOString()
    };
  }

  function applyLearningRules(tx) {
    if (!rules.length) return tx;
    const hay = ((tx.counterparty || '') + ' ' + (tx.raw || '')).toLowerCase();
    // Prefer longer (more specific) keywords.
    const sorted = rules.slice().sort((a, b) => (b.keyword || '').length - (a.keyword || '').length);
    for (const rule of sorted) {
      const kw = (rule.keyword || '').trim().toLowerCase();
      if (!kw) continue;
      if (hay.indexOf(kw) !== -1) {
        if (rule.type) tx.type = rule.type;
        if (rule.category) tx.category = rule.category;
        tx.learned = true;
        tx.confidence = Math.max(tx.confidence || 0, 0.9);
        break;
      }
    }
    return tx;
  }

  function upsertRule(rule) {
    if (!rule || !rule.keyword) return;
    const kw = rule.keyword.toLowerCase();
    const existing = rules.find(r => r.keyword.toLowerCase() === kw);
    if (existing) {
      existing.type = rule.type;
      existing.category = rule.category;
      existing.createdAt = rule.createdAt;
    } else {
      rules.push(rule);
    }
    saveRules(rules);
  }
// =========================
  // State operations
  // =========================
  function addTransactions(newTxs) {
    const existingHashes = new Set(state.transactions.map(t => t.hash));
    const added = [];
    const duplicates = [];
    for (const tx of newTxs) {
      if (!tx.amount && tx.amount !== 0) {
        // Still add it but mark low confidence; user can correct/delete
      }
      if (existingHashes.has(tx.hash)) {
        duplicates.push(tx);
      } else {
        existingHashes.add(tx.hash);
        state.transactions.push(tx);
        added.push(tx);
      }
    }
    // Sort newest first by date then createdAt
    state.transactions.sort((a, b) => {
      const da = new Date(a.date || a.createdAt).getTime();
      const db = new Date(b.date || b.createdAt).getTime();
      return db - da;
    });
    saveState(state);
    return { added, duplicates };
  }

  function deleteTransaction(id) {
    state.transactions = state.transactions.filter(t => t.id !== id);
    saveState(state);
  }

  function updateTransaction(id, patch) {
    const tx = state.transactions.find(t => t.id === id);
    if (!tx) return null;
    Object.assign(tx, patch);
    tx.corrected = true;
    tx.confidence = Math.max(tx.confidence || 0, 1);
    saveState(state);
    return tx;
  }

  function clearAll() {
    state = { transactions: [] };
    saveState(state);
  }

  // =========================
  // Derived data / report
  // =========================
  function getTransactionsFiltered() {
    const q = (document.getElementById('search-input').value || '').trim().toLowerCase();
    const typeFilter = document.getElementById('filter-type').value;
    return state.transactions.filter(tx => {
      if (typeFilter !== 'all' && tx.type !== typeFilter) return false;
      if (!q) return true;
      const hay = [
        tx.counterparty, tx.category, tx.reference, tx.raw, tx.currency,
        tx.type, tx.amount !== null ? String(tx.amount) : ''
      ].join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });
  }

  function computeSummary(txs) {
    let income = 0;
    let expense = 0;
    let fees = 0;
    let incomeCount = 0;
    let expenseCount = 0;
    for (const tx of txs) {
      const amt = typeof tx.amount === 'number' ? tx.amount : 0;
      const fee = typeof tx.fee === 'number' ? tx.fee : 0;
      fees += fee;
      if (tx.type === 'income') {
        income += amt;
        incomeCount++;
      } else {
        expense += amt;
        expenseCount++;
      }
    }
    return {
      income,
      expense,
      fees,
      net: income - expense - fees,
      incomeCount,
      expenseCount,
      total: txs.length
    };
  }

  function groupBy(txs, keyFn) {
    const map = new Map();
    for (const tx of txs) {
      const key = keyFn(tx) || 'Other';
      if (!map.has(key)) map.set(key, { key, amount: 0, count: 0 });
      const entry = map.get(key);
      entry.amount += (typeof tx.amount === 'number' ? tx.amount : 0);
      entry.count += 1;
    }
    return Array.from(map.values()).sort((a, b) => b.amount - a.amount);
  }

  // =========================
  // Rendering
  // =========================
  function render() {
    renderSummary();
    renderTransactions();
    renderReport();
    document.getElementById('tx-badge').textContent = String(state.transactions.length);
  }

  function renderSummary() {
    const s = computeSummary(state.transactions);
    const currency = guessCurrency();
    const netEl = document.getElementById('stat-net');
    netEl.textContent = formatMoney(s.net, currency);
    document.getElementById('stat-net-sub').textContent = s.total === 0
      ? 'Based on analyzed messages'
      : `Based on ${s.total} analyzed message${s.total === 1 ? '' : 's'}`;

    document.getElementById('stat-income').textContent = formatMoney(s.income, currency).replace(currency + ' ', currency + ' ');
    // Show just number with currency prefix
    document.getElementById('stat-income').textContent = formatMoney(s.income, currency);
    document.getElementById('stat-income-count').textContent = `${s.incomeCount} transaction${s.incomeCount === 1 ? '' : 's'}`;

    document.getElementById('stat-expense').textContent = formatMoney(s.expense, currency);
    document.getElementById('stat-expense-count').textContent = `${s.expenseCount} transaction${s.expenseCount === 1 ? '' : 's'}`;
  }

  function renderTransactions() {
    const list = document.getElementById('tx-list');
    const footer = document.getElementById('tx-footer');
    const items = getTransactionsFiltered();

    if (state.transactions.length === 0) {
      list.innerHTML = `
        <div class="empty-state" id="empty-tx">
          <div class="empty-illu" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 7h16M4 12h16M4 17h10"/></svg>
          </div>
          <p class="empty-title">No transactions yet</p>
          <p class="muted">Analyze a MoMo SMS on the Analyze tab to see it here.</p>
        </div>`;
      footer.style.display = 'none';
      return;
    }

    if (items.length === 0) {
      list.innerHTML = `
        <div class="empty-state">
          <p class="empty-title">No matching transactions</p>
          <p class="muted">Try a different search or filter.</p>
        </div>`;
      footer.style.display = 'block';
      return;
    }

    list.innerHTML = items.map(tx => renderTxItem(tx)).join('');
    footer.style.display = 'block';
  }

  function renderTxItem(tx) {
    const isIncome = tx.type === 'income';
    const sign = isIncome ? '+' : '-';
    const amt = typeof tx.amount === 'number' ? formatMoney(tx.amount, tx.currency) : 'Amount not detected';
    const title = escapeHtml(tx.counterparty || (isIncome ? 'Incoming transaction' : 'Outgoing transaction'));
    const cat = escapeHtml(tx.category || 'Other');
    const date = escapeHtml(formatDateTime(tx.date || tx.createdAt));
    const ref = tx.reference ? `<span class="tx-ref">Ref: ${escapeHtml(tx.reference)}</span>` : '';
    const fee = (typeof tx.fee === 'number' && tx.fee > 0) ? `<span class="tx-fee">Fee: ${escapeHtml(formatMoney(tx.fee, tx.currency))}</span>` : '';
    const learned = tx.learned ? `<span class="tx-pill tx-pill-learned">Learned</span>` : '';
    const lowConf = (tx.confidence !== undefined && tx.confidence < 0.5) ? `<span class="tx-pill tx-pill-warn">Check</span>` : '';

    return `
      <article class="tx-item" data-id="${escapeHtml(tx.id)}">
        <div class="tx-icon ${isIncome ? 'tx-icon-in' : 'tx-icon-out'}" aria-hidden="true">
          ${isIncome
            ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 19V5m0 0-5 5m5-5 5 5"/></svg>'
            : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 5v14m0 0-5-5m5 5 5-5"/></svg>'}
        </div>
        <div class="tx-main">
          <div class="tx-top">
            <p class="tx-title">${title}</p>
            <p class="tx-amount ${isIncome ? 'income-text' : 'expense-text'}">${isIncome ? '' : ''}${sign} ${escapeHtml(amt)}</p>
          </div>
          <div class="tx-meta">
            <span class="tx-cat">${cat}</span>
            <span class="tx-dot" aria-hidden="true"></span>
            <span class="tx-date">${date}</span>
            ${ref ? '<span class="tx-dot" aria-hidden="true"></span>' + ref : ''}
            ${fee ? '<span class="tx-dot" aria-hidden="true"></span>' + fee : ''}
            ${learned}
            ${lowConf}
          </div>
        </div>
        <div class="tx-actions">
          <button class="tx-action-btn" data-action="edit" data-id="${escapeHtml(tx.id)}" title="Correct this transaction" aria-label="Correct transaction">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 20h4l10.2-10.2a1 1 0 0 0 0-1.4l-2.6-2.6a1 1 0 0 0-1.4 0L4 16v4Z"/></svg>
          </button>
          <button class="tx-action-btn tx-action-del" data-action="delete" data-id="${escapeHtml(tx.id)}" title="Delete" aria-label="Delete transaction">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 7h12l-1 13H7L6 7Zm3-3h6l1 3H8l1-3Z"/></svg>
          </button>
        </div>
      </article>`;
  }

  function renderReport() {
    const s = computeSummary(state.transactions);
    const currency = guessCurrency();

    document.getElementById('r-income').textContent = formatMoney(s.income, currency);
    document.getElementById('r-expense').textContent = formatMoney(s.expense, currency);
    document.getElementById('r-fees').textContent = formatMoney(s.fees, currency);
    const netEl = document.getElementById('r-net');
    netEl.textContent = formatMoney(s.net, currency);
    netEl.className = 'report-stat-value ' + (s.net >= 0 ? 'income-text' : 'expense-text');

    // Period
    const dated = state.transactions.filter(t => t.date).map(t => new Date(t.date).getTime()).filter(n => !isNaN(n));
    const periodEl = document.getElementById('report-period');
    if (dated.length > 0) {
      const min = new Date(Math.min(...dated));
      const max = new Date(Math.max(...dated));
      periodEl.textContent = `Covering ${min.toLocaleDateString()} to ${max.toLocaleDateString()} · ${s.total} transaction${s.total === 1 ? '' : 's'}`;
    } else {
      periodEl.textContent = 'A summary of your analyzed MoMo activity.';
    }

    // Category breakdown (expenses)
    const expenses = state.transactions.filter(t => t.type === 'expense');
    const expenseGroups = groupBy(expenses, t => t.category || 'Other');
    renderBreakdown('category-breakdown', expenseGroups, s.expense, currency, 'No expense data yet.');

    // Income breakdown (by counterparty/category)
    const incomes = state.transactions.filter(t => t.type === 'income');
    const incomeGroups = groupBy(incomes, t => t.counterparty || t.category || 'Other');
    renderBreakdown('income-breakdown', incomeGroups, s.income, currency, 'No income data yet.');

    // Notes
    renderNotes(s, expenseGroups, incomeGroups);
  }

  function renderBreakdown(containerId, groups, total, currency, emptyMsg) {
    const el = document.getElementById(containerId);
    if (!groups.length) {
      el.innerHTML = `<p class="muted">${escapeHtml(emptyMsg)}</p>`;
      return;
    }
    const max = groups[0].amount || 1;
    el.innerHTML = groups.map(g => {
      const pct = total > 0 ? (g.amount / total) * 100 : 0;
      const width = max > 0 ? (g.amount / max) * 100 : 0;
      return `
        <div class="breakdown-row">
          <div class="breakdown-top">
            <span class="breakdown-label">${escapeHtml(g.key)}</span>
            <span class="breakdown-value">${escapeHtml(formatMoney(g.amount, currency))} <span class="breakdown-pct">${pct.toFixed(0)}%</span></span>
          </div>
          <div class="breakdown-bar"><div class="breakdown-fill" style="width:${width.toFixed(1)}%"></div></div>
          <div class="breakdown-meta">${g.count} transaction${g.count === 1 ? '' : 's'}</div>
        </div>`;
    }).join('');
  }

  function renderNotes(summary, expenseGroups, incomeGroups) {
    const el = document.getElementById('report-notes');
    if (summary.total === 0) {
      el.innerHTML = '<li class="muted">Analyze messages to generate insights.</li>';
      return;
    }
    const notes = [];
    const currency = guessCurrency();

    if (summary.net > 0) {
      notes.push(`You received more than you spent by <strong>${escapeHtml(formatMoney(summary.net, currency))}</strong> (after fees).`);
    } else if (summary.net < 0) {
      notes.push(`You spent more than you received by <strong>${escapeHtml(formatMoney(Math.abs(summary.net), currency))}</strong> (after fees).`);
    } else {
      notes.push('Your income and expenditure (including fees) are balanced.');
    }

    if (summary.fees > 0) {
      const feePct = summary.expense > 0 ? ((summary.fees / summary.expense) * 100).toFixed(1) : '0.0';
      notes.push(`Fees/charges totaled <strong>${escapeHtml(formatMoney(summary.fees, currency))}</strong>${summary.expense > 0 ? ` (${feePct}% of total expenditure)` : ''}.`);
    }

    if (expenseGroups.length > 0) {
      const top = expenseGroups[0];
      notes.push(`Your largest spending category is <strong>${escapeHtml(top.key)}</strong> at ${escapeHtml(formatMoney(top.amount, currency))}.`);
    }

    if (incomeGroups.length > 0) {
      const top = incomeGroups[0];
      notes.push(`Your largest income source is <strong>${escapeHtml(top.key)}</strong> at ${escapeHtml(formatMoney(top.amount, currency))}.`);
    }

    const unknownAmounts = state.transactions.filter(t => typeof t.amount !== 'number').length;
    if (unknownAmounts > 0) {
      notes.push(`<span class="note-warn">${unknownAmounts} message${unknownAmounts === 1 ? '' : 's'} could not be fully parsed. Review them in the Transactions list.</span>`);
    }

    const learnedCount = rules.length;
    if (learnedCount > 0) {
      notes.push(`The analyzer has <strong>${learnedCount}</strong> saved learning rule${learnedCount === 1 ? '' : 's'} from your corrections.`);
    }

    el.innerHTML = notes.map(n => `<li>${n}</li>`).join('');
  }
// =========================
  // Preview
  // =========================
  function showPreview(txs) {
    const card = document.getElementById('preview-card');
    const list = document.getElementById('preview-list');
    const sub = document.getElementById('preview-sub');
    if (!txs.length) {
      card.style.display = 'none';
      return;
    }
    card.style.display = 'block';
    sub.textContent = `${txs.length} message${txs.length === 1 ? '' : 's'} analyzed. Review what was detected — you can correct category/type in the Transactions tab.`;
    list.innerHTML = txs.map(tx => {
      const isIncome = tx.type === 'income';
      const amt = typeof tx.amount === 'number' ? formatMoney(tx.amount, tx.currency) : 'Amount not detected';
      const conf = Math.round((tx.confidence || 0) * 100);
      return `
        <div class="preview-item">
          <div class="preview-top">
            <span class="preview-badge ${isIncome ? 'badge-income' : 'badge-expense'}">${isIncome ? 'Income' : 'Expenditure'}</span>
            <span class="preview-amount ${isIncome ? 'income-text' : 'expense-text'}">${escapeHtml(amt)}</span>
          </div>
          <div class="preview-meta">
            <span><strong>Category:</strong> ${escapeHtml(tx.category || 'Other')}</span>
            ${tx.counterparty ? `<span><strong>${isIncome ? 'From' : 'To'}:</strong> ${escapeHtml(tx.counterparty)}</span>` : ''}
            ${tx.date ? `<span><strong>Date:</strong> ${escapeHtml(formatDateTime(tx.date))}</span>` : ''}
            ${tx.reference ? `<span><strong>Ref:</strong> ${escapeHtml(tx.reference)}</span>` : ''}
            ${typeof tx.fee === 'number' ? `<span><strong>Fee:</strong> ${escapeHtml(formatMoney(tx.fee, tx.currency))}</span>` : ''}
            ${tx.balance !== null && tx.balance !== undefined ? `<span><strong>Balance:</strong> ${escapeHtml(formatMoney(tx.balance, tx.currency))}</span>` : ''}
            <span><strong>Confidence:</strong> ${conf}%</span>
            ${tx.learned ? '<span class="tx-pill tx-pill-learned">Learned rule applied</span>' : ''}
          </div>
          <details class="preview-raw">
            <summary>Show original SMS</summary>
            <p>${escapeHtml(tx.raw)}</p>
          </details>
        </div>`;
    }).join('');
  }

  // =========================
  // Analyze flow
  // =========================
  function splitMessages(input) {
    const normalized = String(input || '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];
    // Split on blank lines, but also handle the case where user pastes single-line messages separated by blank lines.
    // Also split if a line looks like a new message start (common keywords) and is separated by a newline.
    const chunks = normalized.split(/\n\s*\n+/).map(s => s.trim()).filter(Boolean);
    // If only one chunk but it contains multiple "You have" / "Transaction" style starts, try to split further.
    if (chunks.length === 1) {
      const lines = chunks[0].split('\n').map(s => s.trim()).filter(Boolean);
      // Heuristic: if multiple lines and each looks like a full SMS (contains amount/currency), split per line.
      const smsLike = lines.filter(l => /(?:GHS|GHC|USD|NGN|KES|UGX|TZS|RWF|received|paid|sent|balance|transaction)/i.test(l));
      if (lines.length > 1 && smsLike.length === lines.length) {
        return lines;
      }
    }
    return chunks;
  }

  function handleAnalyze() {
    const input = document.getElementById('sms-input');
    const raw = input.value;
    const messages = splitMessages(raw);
    if (messages.length === 0) {
      toast('Paste at least one SMS message to analyze.');
      input.focus();
      return;
    }

    const parsed = messages.map(m => parseSms(m));
    const { added, duplicates } = addTransactions(parsed);

    showPreview(parsed);
    render();

    if (added.length > 0) {
      toast(`Analyzed ${added.length} message${added.length === 1 ? '' : 's'}${duplicates.length ? ` (${duplicates.length} duplicate${duplicates.length === 1 ? '' : 's'} skipped)` : ''}.`);
      input.value = '';
    } else if (duplicates.length > 0) {
      toast('All those messages were already analyzed (duplicates skipped).');
    } else {
      toast('No messages were added.');
    }
  }

  // =========================
  // Sample data
  // =========================
  function loadSamples() {
    const samples = [
      `You have received GHS 150.00 from AMA MENSAH on 2026-05-10 09:24. Your new balance is GHS 420.50. Transaction ID: 1234567890. Fee: GHS 0.00`,
      `Payment of GHS 75.50 to KOFI SHOP was successful on 2026-05-10 12:41. Ref: 987654321. Fee: GHS 1.00. Your available balance is GHS 344.00.`,
      `You have sent GHS 200.00 to KWAME ASANTE (0244123456) on 2026-05-11 08:15. Transaction ID: TXN55220011. Fee: GHS 2.00. E-levy: GHS 1.00. New balance: GHS 141.00.`,
      `Cash Out of GHS 100.00 to Agent ADJOA STORE on 2026-05-11 14:05 was successful. Fee: GHS 1.50. Ref: CO998877. Balance: GHS 39.50.`,
      `You have received GHS 2,500.00 from ACME LTD SALARY on 2026-05-12 07:30. Transaction ID: SAL202605. Fee: GHS 0.00. Your new balance is GHS 2,539.50.`,
      `Airtime purchase of GHS 20.00 for 0244000000 was successful on 2026-05-12 18:22. Ref: AIR44321. Fee: GHS 0.00. Balance: GHS 2,519.50.`
    ];
    document.getElementById('sms-input').value = samples.join('\n\n');
    toast('Sample messages loaded. Click "Analyze & save".');
    document.getElementById('sms-input').focus();
  }
// =========================
  // Edit modal
  // =========================
  function openEditModal(id) {
    const tx = state.transactions.find(t => t.id === id);
    if (!tx) return;
    document.getElementById('edit-id').value = tx.id;
    document.getElementById('edit-type').value = tx.type || 'expense';
    setCategoryValue(tx.category || (tx.type === 'income' ? 'Transfer in' : 'Transfer out'));
    document.getElementById('edit-counterparty').value = tx.counterparty || '';
    const overlay = document.getElementById('modal-overlay');
    overlay.classList.add('open');
    overlay.setAttribute('aria-hidden', 'false');
  }

  function closeModal() {
    const overlay = document.getElementById('modal-overlay');
    overlay.classList.remove('open');
    overlay.setAttribute('aria-hidden', 'true');
  }

  function setCategoryValue(value) {
    const sel = document.getElementById('edit-category');
    const exists = Array.from(sel.options).some(o => o.value === value);
    if (!exists) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = value;
      sel.appendChild(opt);
    }
    sel.value = value;
  }

  function saveCorrection() {
    const id = document.getElementById('edit-id').value;
    const type = document.getElementById('edit-type').value;
    const category = document.getElementById('edit-category').value;
    const counterparty = document.getElementById('edit-counterparty').value.trim();

    const tx = updateTransaction(id, { type, category, counterparty });
    if (!tx) {
      toast('Could not find that transaction.');
      closeModal();
      return;
    }

    // Save a learning rule
    const rule = makeRuleFromCorrection(tx);
    if (rule) {
      upsertRule(rule);
      toast('Correction saved. Future similar messages will use this rule.');
    } else {
      toast('Correction saved.');
    }

    closeModal();
    render();
  }

  // =========================
  // Export / copy
  // =========================
  function buildReportText() {
    const s = computeSummary(state.transactions);
    const currency = guessCurrency();
    const lines = [];
    lines.push('MOMO INSIGHTS — INCOME & EXPENDITURE REPORT');
    lines.push('Generated: ' + new Date().toLocaleString());
    lines.push('');
    lines.push('SUMMARY');
    lines.push('Total income:      ' + formatMoney(s.income, currency));
    lines.push('Total expenditure: ' + formatMoney(s.expense, currency));
    lines.push('Fees/charges:      ' + formatMoney(s.fees, currency));
    lines.push('Net movement:      ' + formatMoney(s.net, currency));
    lines.push('Transactions:      ' + s.total + ' (' + s.incomeCount + ' income, ' + s.expenseCount + ' expenditure)');
    lines.push('');

    const expenses = state.transactions.filter(t => t.type === 'expense');
    const expenseGroups = groupBy(expenses, t => t.category || 'Other');
    if (expenseGroups.length) {
      lines.push('SPENDING BY CATEGORY');
      for (const g of expenseGroups) {
        const pct = s.expense > 0 ? ((g.amount / s.expense) * 100).toFixed(1) : '0.0';
        lines.push('- ' + g.key + ': ' + formatMoney(g.amount, currency) + ' (' + pct + '%, ' + g.count + ')');
      }
      lines.push('');
    }

    const incomes = state.transactions.filter(t => t.type === 'income');
    const incomeGroups = groupBy(incomes, t => t.counterparty || t.category || 'Other');
    if (incomeGroups.length) {
      lines.push('INCOME BY SOURCE');
      for (const g of incomeGroups) {
        const pct = s.income > 0 ? ((g.amount / s.income) * 100).toFixed(1) : '0.0';
        lines.push('- ' + g.key + ': ' + formatMoney(g.amount, currency) + ' (' + pct + '%, ' + g.count + ')');
      }
      lines.push('');
    }

    lines.push('TRANSACTIONS');
    if (state.transactions.length === 0) {
      lines.push('- No transactions recorded.');
    } else {
      for (const tx of state.transactions) {
        const when = tx.date ? formatDateTime(tx.date) : formatDateTime(tx.createdAt);
        const amt = typeof tx.amount === 'number' ? formatMoney(tx.amount, tx.currency) : 'N/A';
        const who = tx.counterparty ? (' | ' + (tx.type === 'income' ? 'From: ' : 'To: ') + tx.counterparty) : '';
        const ref = tx.reference ? (' | Ref: ' + tx.reference) : '';
        const fee = typeof tx.fee === 'number' ? (' | Fee: ' + formatMoney(tx.fee, tx.currency)) : '';
        lines.push('- [' + when + '] ' + tx.type.toUpperCase() + ' | ' + amt + ' | ' + (tx.category || 'Other') + who + ref + fee);
      }
    }
    return lines.join('\n');
  }

  async function copyReport() {
    const text = buildReportText();
    try {
      await navigator.clipboard.writeText(text);
      toast('Report copied to clipboard.');
    } catch (e) {
      // Fallback
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        toast('Report copied to clipboard.');
      } catch (err) {
        toast('Could not copy. You can select the report manually.');
      }
      document.body.removeChild(ta);
    }
  }

  function exportReport() {
    const text = buildReportText();
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = 'momo-report-' + stamp + '.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast('Report downloaded.');
  }

  // =========================
  // Native SMS import (Capacitor Android only)
  // =========================
  function isAndroidNative() {
    const cap = window.Capacitor;
    return !!(cap && typeof cap.getPlatform === 'function' && cap.getPlatform() === 'android');
  }

  async function importSmsFromDevice() {
    if (!isAndroidNative()) {
      toast('SMS inbox import is available only in the Android app.');
      return;
    }

    const SmsPlugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SmsInbox;
    if (!SmsPlugin || typeof SmsPlugin.list !== 'function') {
      toast('SMS plugin not found. Install and sync the native plugin first.');
      return;
    }

    try {
      // Request/read recent inbox messages. The plugin must handle Android permission.
      const result = await SmsPlugin.list({
        filter: 'inbox',      // inbox messages
        maxCount: 200,        // adjust as needed
        // Optional: filter by sender keywords (provider names/numbers) in the plugin implementation
      });

      const messages = Array.isArray(result && result.messages) ? result.messages : [];
      if (messages.length === 0) {
        toast('No SMS messages found (or permission was denied).');
        return;
      }

      // Keep likely MoMo messages; fall back to all if filter is too strict.
      const momoLike = messages.filter(m => {
        const body = String((m && (m.body || m.message)) || '');
        return /momo|telecel cash|cash|received|sent|payment|balance|transaction|e-levy|fee/i.test(body);
      });
      const picked = (momoLike.length > 0 ? momoLike : messages).slice(0, 200);
      const bodies = picked.map(m => String((m && (m.body || m.message)) || '').trim()).filter(Boolean);

      if (!bodies.length) {
        toast('SMS messages were found, but no message text was available.');
        return;
      }

      // Load into the textarea for review, then the user can analyze/save.
      const input = document.getElementById('sms-input');
      const existing = input.value.trim();
      input.value = (existing ? existing + '\n\n' : '') + bodies.join('\n\n');
      toast(`Imported ${bodies.length} SMS message${bodies.length === 1 ? '' : 's'}. Review, then click Analyze & save.`);
      input.focus();
    } catch (err) {
      console.error('SMS import failed', err);
      toast('Could not import SMS. Check permission and plugin setup.');
    }
  }

  function setupNativeSmsButton() {
    const btn = document.getElementById('btn-import-sms');
    if (!btn) return;
    if (isAndroidNative()) {
      btn.style.display = 'inline-flex';
      btn.addEventListener('click', importSmsFromDevice);
    }
  }

  // =========================
  // Events
  // =========================
  function bindEvents() {
    // Tabs
    document.querySelectorAll('.tab').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-tab');
        document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'panel-' + tab));
      });
    });

    // Analyze
    document.getElementById('btn-analyze').addEventListener('click', handleAnalyze);
    document.getElementById('btn-sample').addEventListener('click', loadSamples);

    // Ctrl+Enter to analyze
    document.getElementById('sms-input').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        handleAnalyze();
      }
    });

    // Filters
    document.getElementById('search-input').addEventListener('input', renderTransactions);
    document.getElementById('filter-type').addEventListener('change', renderTransactions);

    // Transaction actions (delegation)
    document.getElementById('tx-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const id = btn.getAttribute('data-id');
      const action = btn.getAttribute('data-action');
      if (action === 'edit') {
        openEditModal(id);
      } else if (action === 'delete') {
        const tx = state.transactions.find(t => t.id === id);
        const label = tx ? (tx.counterparty || tx.category || 'this transaction') : 'this transaction';
        if (confirm('Delete "' + label + '"? This cannot be undone.')) {
          deleteTransaction(id);
          render();
          toast('Transaction deleted.');
        }
      }
    });

    // Modal
    document.getElementById('modal-close').addEventListener('click', closeModal);
    document.getElementById('modal-cancel').addEventListener('click', closeModal);
    document.getElementById('modal-save').addEventListener('click', saveCorrection);
    document.getElementById('modal-overlay').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModal();
    });

    // Export/copy
    document.getElementById('btn-export').addEventListener('click', exportReport);
    document.getElementById('btn-copy-report').addEventListener('click', copyReport);

    // Clear
    document.getElementById('btn-clear').addEventListener('click', () => {
      if (state.transactions.length === 0) {
        toast('There is no data to clear.');
        return;
      }
      if (confirm('Clear all saved transactions and learned rules? This cannot be undone.')) {
        clearAll();
        rules = [];
        saveRules(rules);
        showPreview([]);
        render();
        toast('All data cleared.');
      }
    });
  }

  // =========================
  // Init
  // =========================
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    // Service workers require http/https (or localhost). Ignore file:// failures.
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Non-fatal: app still works without offline caching.
      });
    });
  }

  function init() {
    bindEvents();
    setupNativeSmsButton();
    render();
    registerServiceWorker();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
