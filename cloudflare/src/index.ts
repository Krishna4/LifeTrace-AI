import { Hono } from 'hono';
import { cors } from 'hono/cors';

export interface Env {
  DB: D1Database;
  VECTORIZE: VectorizeIndex;
  AI: any;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_SECRET_TOKEN?: string;
  API_KEY?: string;
  DEFAULT_USER?: string;
  USER_TIMEZONE?: string;
  ENVIRONMENT?: string;
  RAG_MODEL?: string;
  SELF_TRANSFER_ALIASES?: string;
}

const app = new Hono<{ Bindings: Env }>();

app.use('*', cors());

// --- Auth Guard Middleware for API Endpoints ---
app.use('/api/v1/*', async (c, next) => {
  const configuredKey = c.env.API_KEY;
  if (!configuredKey) {
    // If API_KEY secret is not set, allow requests (open dev mode)
    return await next();
  }

  const authHeader = c.req.header('Authorization');
  const apiKeyHeader = c.req.header('X-API-Key');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : apiKeyHeader;

  if (!token || token !== configuredKey) {
    return c.json({ error: 'Unauthorized: Missing or invalid API key' }, 401);
  }

  await next();
});

// --- Helper Functions ---

function matchesSelfTransferAlias(rawText: string, aliasesCsv?: string): boolean {
  if (!aliasesCsv) return false;
  const escaped = aliasesCsv
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length >= 3)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (escaped.length === 0) return false;
  return new RegExp(`\\b(?:${escaped.join('|')})\\b`, 'i').test(rawText);
}

function extractAiText(aiRes: any): string {
  if (typeof aiRes === 'string') return aiRes;
  if (!aiRes || typeof aiRes !== 'object') return '';
  if (typeof aiRes.response === 'string') return aiRes.response;
  if (typeof aiRes.result?.response === 'string') return aiRes.result.response;
  const content =
    aiRes.choices?.[0]?.message?.content ??
    aiRes.result?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (typeof part === 'string' ? part : part?.text || ''))
      .join('');
  }
  return '';
}

function getTodayDateStr(timezone?: string): string {
  try {
    const tz = timezone || 'Asia/Kolkata';
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
  } catch {
    return new Date().toISOString().split('T')[0];
  }
}

interface ExpensePeriodQuery {
  startDate?: string;
  endDate?: string;
  keyword?: string;
  limit: number;
  label: string;
}

function parseExpensePeriod(args: string, userTimezone: string = 'Asia/Kolkata'): ExpensePeriodQuery {
  const trimmed = (args || '').trim().toLowerCase();
  const todayStr = getTodayDateStr(userTimezone);
  const [yearStr, monthStr] = todayStr.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);

  if (!trimmed) {
    return { limit: 5, label: 'Recent (Latest 5)' };
  }

  // Pure number limit e.g. "10", "20", "50"
  if (/^\d+$/.test(trimmed)) {
    const lim = Math.min(100, Math.max(1, parseInt(trimmed, 10)));
    return { limit: lim, label: `Recent (Latest ${lim})` };
  }

  // Today
  if (trimmed === 'today') {
    return { startDate: todayStr, endDate: todayStr, limit: 100, label: `Today (${todayStr})` };
  }

  // Yesterday
  if (trimmed === 'yesterday') {
    const d = new Date(`${todayStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    const yestStr = d.toISOString().split('T')[0];
    return { startDate: yestStr, endDate: yestStr, limit: 100, label: `Yesterday (${yestStr})` };
  }

  // Last N days e.g. "7d", "30d", "14d", "7 days"
  const daysMatch = trimmed.match(/^(\d+)\s*(?:d|days?)$/);
  if (daysMatch) {
    const days = parseInt(daysMatch[1], 10);
    const d = new Date(`${todayStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - (days - 1));
    const startStr = d.toISOString().split('T')[0];
    return { startDate: startStr, endDate: todayStr, limit: 100, label: `Last ${days} Days (${startStr} to ${todayStr})` };
  }

  // This month
  if (trimmed === 'this month' || trimmed === 'thismonth') {
    const startStr = `${yearStr}-${monthStr}-01`;
    return { startDate: startStr, endDate: todayStr, limit: 100, label: `This Month (${yearStr}-${monthStr})` };
  }

  // Last month
  if (trimmed === 'last month' || trimmed === 'lastmonth') {
    const prevMonthDate = new Date(Date.UTC(year, month - 2, 1));
    const prevYear = prevMonthDate.getUTCFullYear();
    const prevMonth = String(prevMonthDate.getUTCMonth() + 1).padStart(2, '0');
    const lastDay = new Date(Date.UTC(year, month - 1, 0)).getUTCDate();
    const startStr = `${prevYear}-${prevMonth}-01`;
    const endStr = `${prevYear}-${prevMonth}-${String(lastDay).padStart(2, '0')}`;
    return { startDate: startStr, endDate: endStr, limit: 100, label: `Last Month (${prevYear}-${prevMonth})` };
  }

  // Specific ISO date e.g. "2026-09-17"
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return { startDate: trimmed, endDate: trimmed, limit: 100, label: `on ${trimmed}` };
  }

  // Specific ISO month e.g. "2026-09"
  if (/^\d{4}-\d{2}$/.test(trimmed)) {
    const [y, m] = trimmed.split('-');
    const lastDay = new Date(Date.UTC(parseInt(y, 10), parseInt(m, 10), 0)).getUTCDate();
    const startStr = `${trimmed}-01`;
    const endStr = `${trimmed}-${String(lastDay).padStart(2, '0')}`;
    return { startDate: startStr, endDate: endStr, limit: 100, label: `in ${trimmed}` };
  }

  // Date range e.g. "2026-09-15 2026-09-23" or "2026-09-15 to 2026-09-23" or "2026-09-15 - 2026-09-23"
  const rangeMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})\s*(?:to|-|\s)\s*(\d{4}-\d{2}-\d{2})$/);
  if (rangeMatch) {
    const s = rangeMatch[1];
    const e = rangeMatch[2];
    return { startDate: s, endDate: e, limit: 100, label: `from ${s} to ${e}` };
  }

  // Month names e.g. "september", "sep 2026", "sept", "august"
  const monthNames: Record<string, number> = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12
  };

  const monthWordMatch = trimmed.match(/^([a-z]+)(?:\s+(\d{4}))?$/);
  if (monthWordMatch && monthNames[monthWordMatch[1]]) {
    const mNum = monthNames[monthWordMatch[1]];
    const yNum = monthWordMatch[2] ? parseInt(monthWordMatch[2], 10) : year;
    const mStr = String(mNum).padStart(2, '0');
    const lastDay = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate();
    const startStr = `${yNum}-${mStr}-01`;
    const endStr = `${yNum}-${mStr}-${String(lastDay).padStart(2, '0')}`;
    return { startDate: startStr, endDate: endStr, limit: 100, label: `in ${monthWordMatch[1]} ${yNum}` };
  }

  // Fallback: Keyword search (vendor/note match)
  return { keyword: trimmed, limit: 20, label: `Matching "${args.trim()}"` };
}

async function sendTelegramMessage(token: string, chatId: string, text: string, parseMode?: string) {
  const mode = parseMode === undefined ? 'Markdown' : parseMode;
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
        ...(mode ? { parse_mode: mode } : {}),
        disable_web_page_preview: true,
      }),
    });
    const data: any = await res.json();
    // Resilient fallback: If Telegram rejects Markdown entities (e.g. unclosed underscores), retry in plain text
    if (!data.ok && mode) {
      console.warn(`Telegram markdown parse error: ${data.description}. Retrying without formatting.`);
      const retryRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: text,
          disable_web_page_preview: true,
        }),
      });
      return await retryRes.json();
    }
    return data;
  } catch (err) {
    console.error('Telegram dispatch error:', err);
    return { ok: false, error: String(err) };
  }
}

function getYesterdayDateStr(todayStr: string): string {
  const d = new Date(todayStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().split('T')[0];
}

interface DailyDigestData {
  yesterdayStr: string;
  yesterdayExpenses: any[];
  todayEvents: any[];
  autoSettledBills: any[];
  reminders: any[];
  upcomingEvents: any[];
  todayExpenses: any[];
}

async function getDailyDigestData(
  env: Env,
  username: string,
  targetDate: string
): Promise<DailyDigestData> {
  const yesterdayStr = getYesterdayDateStr(targetDate);
  const [
    { results: todayEvents },
    { results: reminders },
    { results: upcomingEvents },
    { results: autoSettledBills },
    { results: todayExpenses },
    { results: yesterdayExpenses },
  ] = await Promise.all([
    // 1. Events on target date (excluding settled/paid ones)
    env.DB.prepare(
      `SELECT * FROM personal_events 
       WHERE username = ? AND event_date = ? AND (status != 'PAID' OR status IS NULL)
       ORDER BY id ASC`
    ).bind(username, targetDate).all(),

    // 2. Active reminders (daily habits / persistent reminders / pending & overdue bills)
    env.DB.prepare(
      `SELECT * FROM personal_events 
       WHERE username = ? 
         AND (status IN ('PENDING', 'OVERDUE', 'ACTIVE') OR status IS NULL)
         AND (
           category = 'REMINDER' 
           OR LOWER(title) LIKE '%remind%' 
           OR LOWER(title) LIKE '%daily%' 
           OR LOWER(title) LIKE '%everyday%' 
           OR LOWER(title) LIKE '%every day%'
           OR LOWER(details) LIKE '%remind%' 
           OR LOWER(details) LIKE '%daily%' 
           OR LOWER(details) LIKE '%everyday%' 
           OR LOWER(details) LIKE '%every day%'
           OR LOWER(details) LIKE '%recurring%'
           OR LOWER(details) LIKE '%repeat%'
         )
       ORDER BY id DESC LIMIT 10`
    ).bind(username).all(),

    // 3. Upcoming events & bill deadlines in next 5 days (excluding paid/settled)
    env.DB.prepare(
      `SELECT * FROM personal_events 
       WHERE username = ? 
         AND (status IN ('PENDING', 'ACTIVE') OR status IS NULL)
         AND event_date > ? 
         AND event_date <= date(?, '+5 days') 
       ORDER BY event_date ASC, id ASC LIMIT 8`
    ).bind(username, targetDate, targetDate).all(),

    // 4. Recently auto-settled bills (matched to a transaction yesterday or today)
    env.DB.prepare(
      `SELECT e.id, e.title, e.event_date, e.entity_person, e.details, t.amount, t.currency, t.transaction_date, t.id as tx_id
       FROM personal_events e
       JOIN transactions t ON e.matched_tx_id = t.id
       WHERE e.username = ?
         AND e.status = 'PAID'
         AND (t.transaction_date = ? OR t.transaction_date = ?)
       ORDER BY t.transaction_date DESC, e.id DESC LIMIT 5`
    ).bind(username, yesterdayStr, targetDate).all(),

    // 5. Transactions for target date (today)
    env.DB.prepare(
      'SELECT * FROM transactions WHERE username = ? AND transaction_date = ? ORDER BY id ASC'
    ).bind(username, targetDate).all(),

    // 6. Transactions for yesterday (for morning financial recap)
    env.DB.prepare(
      'SELECT * FROM transactions WHERE username = ? AND transaction_date = ? ORDER BY id ASC'
    ).bind(username, yesterdayStr).all(),
  ]);

  // Deduplicate: Don't repeat today's events or upcoming events in active reminders
  const todayIds = new Set((todayEvents || []).map((e: any) => e.id));
  const upcomingIds = new Set((upcomingEvents || []).map((e: any) => e.id));
  const filteredReminders = (reminders || []).filter(
    (r: any) => !todayIds.has(r.id) && !upcomingIds.has(r.id)
  );

  return {
    yesterdayStr,
    yesterdayExpenses: yesterdayExpenses || [],
    todayEvents: todayEvents || [],
    autoSettledBills: autoSettledBills || [],
    reminders: filteredReminders,
    upcomingEvents: upcomingEvents || [],
    todayExpenses: todayExpenses || [],
  };
}

function formatEventsForDigest(
  targetDateStr: string,
  username: string,
  data: DailyDigestData
): string {
  const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
  const { yesterdayStr, yesterdayExpenses, todayEvents, autoSettledBills, reminders, upcomingEvents, todayExpenses } = data;

  const totalItems = yesterdayExpenses.length + todayEvents.length + (autoSettledBills?.length || 0) + reminders.length + upcomingEvents.length + todayExpenses.length;

  if (totalItems === 0) {
    return (
      `🌱 *LifeTrace AI Daily Briefing*\n` +
      `📅 *${targetDateStr}* (User: \`${username}\`)\n\n` +
      `🎉 _No events, reminders, or recent expenses recorded._\n\n` +
      `_Tip: Log events with \`/log <details>\` or expenses with \`/spend <amount> <item>\`._`
    );
  }

  const icons: Record<string, string> = {
    MEETING: '👥',
    TRAVEL: '✈️',
    HEALTH: '🏥',
    DINING: '🍽️',
    MILESTONE: '🏆',
    REMINDER: '⏰',
    DAILY_EVENT: '📌',
    WORK: '💼',
  };

  let output = `🌱 *LifeTrace AI Daily Briefing*\n📅 *${targetDateStr}* (User: \`${username}\`)\n\n`;

  // 1. Yesterday's Financial Ledger Alert (Credits & Debits)
  if (yesterdayExpenses.length > 0) {
    let yCredits = 0;
    let yDebits = 0;
    let yTransfers = 0;
    let yCurr = 'INR';

    const yLines = yesterdayExpenses.map((tx: any) => {
      const sym = symbolMap[tx.currency] || `${tx.currency} `;
      if (tx.currency) yCurr = tx.currency;
      const amt = Number(tx.amount) || 0;
      if (tx.tx_type === 'CREDIT') {
        yCredits += amt;
        return `• 🟢 +${sym}${formatAmount(amt, tx.currency)} — *${tx.entity_person}*`;
      } else if (tx.tx_type === 'TRANSFER') {
        yTransfers += amt;
        return `• 🔄 ⇄ ${sym}${formatAmount(amt, tx.currency)} — *${tx.entity_person}* _(Transfer/Bill)_`;
      } else {
        yDebits += amt;
        return `• 🔴 -${sym}${formatAmount(amt, tx.currency)} — *${tx.entity_person}*`;
      }
    });

    const ySym = symbolMap[yCurr] || `${yCurr} `;
    const yNet = yCredits - yDebits;
    const yNetSign = yNet >= 0 ? '+' : '-';

    output += `📊 *Yesterday's Financial Summary (\`${yesterdayStr}\`):*\n` +
      `🟢 *Income:* +${ySym}${formatAmount(yCredits, yCurr)} | 🔴 *Expenses:* -${ySym}${formatAmount(yDebits, yCurr)}` +
      (yTransfers > 0 ? ` | 🔄 *Transfers:* ${ySym}${formatAmount(yTransfers, yCurr)}` : '') + `\n` +
      `💵 *Net Cash Flow:* *${yNetSign}${ySym}${formatAmount(Math.abs(yNet), yCurr)}*\n` +
      `${yLines.slice(0, 8).join('\n')}` +
      (yLines.length > 8 ? `\n_...and ${yLines.length - 8} more transactions._` : '') +
      `\n\n`;
  } else {
    output += `📊 *Yesterday's Financial Summary (\`${yesterdayStr}\`):*\n` +
      `_No transactions recorded for yesterday._\n\n`;
  }

  // 2. Today's Events
  if (todayEvents.length > 0) {
    const blocks = todayEvents.map((ev, i) => {
      const icon = icons[ev.category?.toUpperCase()] || '📌';
      let line = `*${i + 1}.* (ID: \`#${ev.id}\`) ${icon} *[${ev.category}]* *${ev.title}*`;
      if (ev.location) line += `\n   📍 Location: ${ev.location}`;
      if (ev.entity_person) line += `\n   👤 Person: ${ev.entity_person}`;
      const cleanDetails = ev.details?.trim();
      if (cleanDetails) {
        const titleNorm = ev.title.toLowerCase().replace(/[^a-z0-9]/g, '');
        const detailsNorm = cleanDetails.toLowerCase().replace(/\b(due\s+tomorrow|due\s+today|due|tomorrow|today|yesterday)\b/g, '').replace(/[^a-z0-9]/g, '');
        const isRedundant = !detailsNorm || detailsNorm === titleNorm || cleanDetails.toLowerCase() === ev.title.toLowerCase();
        if (!isRedundant) {
          const sanitizedDetails = cleanDetails.replace(/\bdue\s+tomorrow\b/gi, 'due today');
          line += `\n   📝 Details: _${sanitizedDetails}_`;
        }
      }
      return line;
    });
    output += `🔔 *Today's Schedule (${todayEvents.length}):*\n${blocks.join('\n\n')}\n\n`;
  }

  // 3. Auto-Settled Bills & Reconciled Reminders
  if (autoSettledBills && autoSettledBills.length > 0) {
    const settledLines = autoSettledBills.map((b: any) => {
      const sym = symbolMap[b.currency] || `${b.currency} `;
      const amt = Number(b.amount) || 0;
      return `• 💳 *${b.title}* — ${sym}${formatAmount(amt, b.currency)} paid on \`${b.transaction_date}\` _(Tx: #${b.tx_id})_`;
    });
    output += `🎯 *Auto-Settled Bills (${autoSettledBills.length}):*\n${settledLines.join('\n')}\n\n`;
  }

  // 4. Active Reminders & Daily Habits
  if (reminders.length > 0) {
    const remBlocks = reminders.map((r) => {
      let line = `• (ID: \`#${r.id}\`) ⏰ *${r.title}*`;
      if (r.details && r.details !== r.title) line += ` — _${r.details}_`;
      return line;
    });
    output += `⏰ *Active Reminders & Daily Habits (${reminders.length}):*\n${remBlocks.join('\n')}\n\n`;
  }

  // 4. Upcoming in Next 5 Days (Deadlines & Events)
  if (upcomingEvents.length > 0) {
    const upBlocks = upcomingEvents.map((up) => {
      const icon = icons[up.category?.toUpperCase()] || (up.category === 'REMINDER' ? '⏰' : '🗓️');
      return `• \`${up.event_date}\`: ${icon} *${up.title}*${up.location ? ` (${up.location})` : ''}`;
    });
    output += `🗓️ *Upcoming in Next 5 Days (Deadlines & Events):*\n${upBlocks.join('\n')}\n\n`;
  }

  // 5. Today's Financial Activity
  if (todayExpenses.length > 0) {
    let dayCredits = 0;
    let dayDebits = 0;
    let curr = 'INR';
    const txLines = todayExpenses.map((tx) => {
      const sym = symbolMap[tx.currency] || `${tx.currency} `;
      if (tx.currency) curr = tx.currency;
      const isCredit = tx.tx_type === 'CREDIT';
      const isTransfer = tx.tx_type === 'TRANSFER';
      const icon = isCredit ? '🟢' : (isTransfer ? '🔄' : '🔴');
      const sign = isCredit ? '+' : (isTransfer ? '⇄ ' : '-');
      const amt = Number(tx.amount) || 0;
      if (isCredit) dayCredits += amt;
      else if (!isTransfer) dayDebits += amt;
      return `• ${icon} (ID: \`#${tx.id}\`) *${tx.entity_person}:* ${sign}${sym}${formatAmount(amt, tx.currency)}${tx.notes && tx.notes !== tx.entity_person ? ` — _${tx.notes}_` : ''}`;
    });
    const sym = symbolMap[curr] || `${curr} `;
    const net = dayCredits - dayDebits;
    const netSign = net >= 0 ? '+' : '-';
    output += `💰 *Today's Financial Activity (${todayExpenses.length}):*\n` +
      `🟢 Inflow: +${sym}${formatAmount(dayCredits, curr)} | 🔴 Outflow: -${sym}${formatAmount(dayDebits, curr)} | 💵 Net: ${netSign}${sym}${formatAmount(Math.abs(net), curr)}\n` +
      `${txLines.join('\n')}\n\n`;
  }

  output += `_Tip: Type /yesterday for full recap, /balance for monthly summary, or /today for agenda._`;
  return output.trim();
}

async function extractAndLogEvent(
  env: Env,
  rawText: string,
  username: string
): Promise<{ success: boolean; events: any[]; event: any }> {
  const todayStr = getTodayDateStr(env.USER_TIMEZONE);
  let parsed: any = null;

  try {
    const aiRes = await env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
      messages: [
        {
          role: 'system',
          content: `You are an event extraction engine for a personal life ledger. Today's date is ${todayStr}.
Analyze the user's message. If it contains ONE OR MORE events, reminders, or tasks, extract ALL of them into a JSON object with this exact schema:
{
  "events": [
    {
      "title": "Concise summary of event (e.g. Attended AI Workshop in Office)",
      "category": "WORK" | "MEETING" | "TRAVEL" | "HEALTH" | "DINING" | "MILESTONE" | "REMINDER" | "DAILY_EVENT",
      "event_date": "YYYY-MM-DD (resolve words like today, tomorrow, yesterday relative to ${todayStr})",
      "location": "location if mentioned or null",
      "entity_person": "people mentioned or null",
      "details": "extra details, commentary, or duration"
    }
  ]
}
Rules:
1. If the message contains multiple activities, distinct items, or a numbered/bulleted list, extract EACH item as a separate object in the "events" array.
2. If an item is a daily reminder or recurring task (e.g., "daily reminder", "remember every day", "daily habit"), set category to "REMINDER".
3. In "details", include extra context, commentary, notes, or agenda if provided. DO NOT repeat the title, and DO NOT leave relative temporal phrases like "due tomorrow", "tomorrow", or "yesterday" in details because the exact date is already captured in "event_date". If there are no extra details beyond the title, set "details": null.
4. Return ONLY the raw JSON object. Do not add markdown code fences, backticks, or extra explanation.`,
        },
        { role: 'user', content: rawText },
      ],
      max_tokens: 600,
      temperature: 0.1,
      chat_template_kwargs: { enable_thinking: false },
    });

    const responseText = extractAiText(aiRes);
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      parsed = JSON.parse(jsonMatch[0]);
    }
  } catch (err) {
    console.warn('AI event extraction warning:', err);
  }

  // Normalize parsed output into an array of events
  let rawList: any[] = [];
  if (Array.isArray(parsed?.events) && parsed.events.length > 0) {
    rawList = parsed.events;
  } else if (parsed?.title) {
    rawList = [parsed];
  } else {
    // Fallback: split on newlines if multiple lines, else single event
    const lines = rawText.split('\n').map(l => l.trim().replace(/^[-*•\d.]+\s*/, '')).filter(l => l.length > 0);
    if (lines.length > 1) {
      rawList = lines.map(line => ({
        title: line.slice(0, 80),
        category: /reminder|daily/i.test(line) ? 'REMINDER' : 'DAILY_EVENT',
        event_date: todayStr,
        details: line,
      }));
    } else {
      rawList = [{
        title: rawText.slice(0, 80),
        category: /reminder|daily/i.test(rawText) ? 'REMINDER' : 'DAILY_EVENT',
        event_date: todayStr,
        details: rawText,
      }];
    }
  }

  const savedEvents: any[] = [];

  for (const item of rawList) {
    const title = item.title || rawText.slice(0, 80);
    let category = (item.category || 'DAILY_EVENT').toUpperCase();
    if (
      /reminder|remind|daily|everyday|every day|recurring|repeat/i.test(title) ||
      /reminder|remind|daily|everyday|every day|recurring|repeat/i.test(item.details || '') ||
      /reminder|remind|daily|everyday|every day|recurring|repeat/i.test(rawText)
    ) {
      category = 'REMINDER';
    }
    const eventDate = item.event_date || todayStr;
    const location = item.location || null;
    const entityPerson = item.entity_person || null;
    const details = item.details || null;
    const isDailyHabit = /daily|everyday|every day|recurring|repeat/i.test(title) ||
      /daily|everyday|every day|recurring|repeat/i.test(details || '') ||
      /daily|everyday|every day|recurring|repeat/i.test(rawText);
    const status = isDailyHabit ? 'ACTIVE' : 'PENDING';

    try {
      const stmt = env.DB.prepare(`
        INSERT INTO personal_events (title, category, event_date, location, entity_person, details, username, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const res = await stmt.bind(title, category, eventDate, location, entityPerson, details, username, status).run();
      const eventId = res.meta.last_row_id;

      // Embed and index into Vectorize
      try {
        const textToEmbed = `Personal Event (${eventDate}) [${category}]: ${title}${location ? ` at ${location}` : ''}${entityPerson ? ` with ${entityPerson}` : ''}${details ? `. Details: ${details}` : ''}`;
        const embedRes = await env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [textToEmbed] });
        const vector = embedRes.data[0];
        await env.VECTORIZE.upsert([
          {
            id: `event-${eventId}`,
            values: vector,
            metadata: {
              type: 'event',
              id: eventId,
              title,
              category,
              event_date: eventDate,
              username,
              text: textToEmbed,
            },
          },
        ]);
      } catch (err) {
        console.warn('Vectorize index warning on Telegram log:', err);
      }

      savedEvents.push({
        id: eventId,
        title,
        category,
        event_date: eventDate,
        location,
        entity_person: entityPerson,
        details,
      });
    } catch (dbErr) {
      console.error('Failed to insert event into D1:', dbErr);
    }
  }

  return {
    success: savedEvents.length > 0,
    events: savedEvents,
    event: savedEvents[0] || null,
  };
}

function formatAmount(amount: number, currency: string): string {
  try {
    const locale = currency === 'INR' ? 'en-IN' : 'en-US';
    return Number(amount).toLocaleString(locale, { maximumFractionDigits: 2 });
  } catch {
    return String(amount);
  }
}

function parseAmountAndCurrency(rawText: string): { amount: number | null; currency: string; isCurrencyAnchored: boolean } {
  let currency = 'USD';
  if (/₹|\bINR\b|\bRS\.?\b/i.test(rawText)) currency = 'INR';
  else if (/€|\bEUR\b/i.test(rawText)) currency = 'EUR';
  else if (/£|\bGBP\b/i.test(rawText)) currency = 'GBP';
  else if (/\$|\bUSD\b/i.test(rawText)) currency = 'USD';

  // 1. Currency prefix + amount: e.g. "INR 2,00,000.00", "Rs. 2,71,690", "Rs. 190", "₹1,500", "$50.25", "Rs 8750"
  const prefixMatch = rawText.match(
    /(?:(INR|RS\.?|₹|\$|€|£)\s*)([0-9]{1,3}(?:,[0-9]{2,3})+(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)(?![0-9])/i
  );
  if (prefixMatch && prefixMatch[2]) {
    const sym = prefixMatch[1].toUpperCase();
    if (sym === '₹' || sym.startsWith('RS') || sym === 'INR') currency = 'INR';
    else if (sym === '€' || sym === 'EUR') currency = 'EUR';
    else if (sym === '£' || sym === 'GBP') currency = 'GBP';
    else if (sym === '$' || sym === 'USD') currency = 'USD';

    const num = parseFloat(prefixMatch[2].replace(/,/g, ''));
    if (!isNaN(num) && num > 0) {
      return { amount: num, currency, isCurrencyAnchored: true };
    }
  }

  // 2. Amount + currency suffix: e.g. "2,71,690 INR", "50 USD", "2000 EUR", "190 Rs", "8750 INR"
  const suffixMatch = rawText.match(
    /([0-9]{1,3}(?:,[0-9]{2,3})+(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)\s*(INR|USD|EUR|GBP|₹|\$|€|£|RS\.?)\b/i
  );
  if (suffixMatch && suffixMatch[1]) {
    const sym = suffixMatch[2].toUpperCase();
    if (sym === '₹' || sym.startsWith('RS') || sym === 'INR') currency = 'INR';
    else if (sym === '€' || sym === 'EUR') currency = 'EUR';
    else if (sym === '£' || sym === 'GBP') currency = 'GBP';
    else if (sym === '$' || sym === 'USD') currency = 'USD';

    const num = parseFloat(suffixMatch[1].replace(/,/g, ''));
    if (!isNaN(num) && num > 0) {
      return { amount: num, currency, isCurrencyAnchored: true };
    }
  }

  // 3. Standalone number formatted with commas: e.g. "2,00,000.00", "2,71,690"
  const commaMatch = rawText.match(/\b([0-9]{1,3}(?:,[0-9]{2,3})+(?:\.[0-9]{1,2})?)\b/);
  if (commaMatch && commaMatch[1]) {
    const num = parseFloat(commaMatch[1].replace(/,/g, ''));
    if (!isNaN(num) && num > 0) {
      return { amount: num, currency, isCurrencyAnchored: true };
    }
  }

  // 4. Standalone simple number in short spend commands: e.g. "/spend 50 groceries", "lunch 20.50"
  const standaloneMatch = rawText.match(/(?:^|\s)([0-9]{1,6}(?:\.[0-9]{1,2})?)(?:\s|$)/);
  if (standaloneMatch && standaloneMatch[1]) {
    const num = parseFloat(standaloneMatch[1]);
    if (!isNaN(num) && num > 0) {
      return { amount: num, currency, isCurrencyAnchored: false };
    }
  }

  return { amount: null, currency, isCurrencyAnchored: false };
}

function parseSmsDate(text: string): string | null {
  const monthMap: Record<string, string> = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
  };
  const dMatch = text.match(/\b([0-3]?[0-9])-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-([0-9]{2,4})\b/i);
  if (dMatch) {
    const day = dMatch[1].padStart(2, '0');
    const month = monthMap[dMatch[2].toLowerCase()];
    let year = dMatch[3];
    if (year.length === 2) year = '20' + year;
    return `${year}-${month}-${day}`;
  }
  const isoMatch = text.match(/\b(20\d{2})-(0[1-9]|1[0-2])-([0-3][0-9])\b/);
  if (isoMatch) return isoMatch[0];
  return null;
}

// --- Lightweight Declarative SMS Rules Engine (Shared by Edge Worker & Mobile Clients) ---

export interface SmsRule {
  id: string;
  name: string;
  priority: number; // higher runs first
  action: 'IGNORE' | 'BILL_REMINDER' | 'TRANSACTION';
  tx_type?: 'DEBIT' | 'CREDIT' | 'TRANSFER';
  match_any?: string[]; // case-insensitive regex patterns (OR)
  match_all?: string[]; // case-insensitive regex patterns (AND)
  exclude?: string[];   // if any matches, rule does not fire
  enabled: boolean;
  notes?: string;
}

export interface SmsRuleMatch {
  matched: boolean;
  action: 'IGNORE' | 'BILL_REMINDER' | 'TRANSACTION' | 'NONE';
  tx_type?: 'DEBIT' | 'CREDIT' | 'TRANSFER';
  rule_id?: string;
  rule_name?: string;
}

const SMS_RULES_VERSION = '2027-01-01.1';

const DEFAULT_SMS_RULES: SmsRule[] = [
  {
    id: 'ignore_otp',
    name: 'OTP & Verification Codes',
    priority: 100,
    action: 'IGNORE',
    match_any: [
      '\\b(?:otp|one[- ]?time\\s*password|verification\\s+code|secret\\s+code|do\\s+not\\s+share|never\\s+share)\\b',
      'isyouronetimepasswordfor',
    ],
    enabled: true,
    notes: 'Blocks OTPs (including space-stripped variants) from being logged as credits/debits.',
  },
  {
    id: 'ignore_broker_depository',
    name: 'Broker Balance & Depository Alerts',
    priority: 95,
    action: 'IGNORE',
    match_any: [
      'reported\\s+your\\s+fund\\s+bal',
      'securities\\s+bal',
      'excludes\\s+your\\s+bank,\\s*dp\\s*&\\s*pms',
      '\\b(?:traded\\s+value|turnover\\s+of|capital\\s+market\\s+segment|derivatives\\s+segment|equity\\s+segment)\\b',
      '\\b(?:national\\s+stock\\s+exchange|nsetra|bseltd|nseipo|nsewel|bse\\s+limited)\\b',
      '\\b(?:bo\\s+id|e-dis\\s+facility|edis\\s+transaction|cdsl|nsdl)\\b',
      'check\\s+your\\s+registered\\s+email.*contact\\s+broker',
    ],
    enabled: true,
    notes: 'Skips Zerodha/Upstox fund-balance reports and NSE/BSE/CDSL/NSDL info alerts (without dropping real demat AMC debits).',
  },
  {
    id: 'ignore_alert_policy_notice',
    name: 'SMS Alert Policy Notices',
    priority: 92,
    action: 'IGNORE',
    match_any: [
      'sms\\s+alerts.*discontinued',
      'will\\s+stop.*sms\\s+alerts',
      'electronic\\s+banking\\s+transactions.*discontinued',
    ],
    exclude: [
      '\\b(?:has\\s+been\\s+debited|debited\\s+from|credited\\s+to|spent\\s+on|used\\s+at)\\b',
    ],
    enabled: true,
    notes: 'Skips bank announcements like discontinued SMS alerts below a threshold.',
  },
  {
    id: 'ignore_txn_limit_notice',
    name: 'Txn Limit & Beneficiary Notices',
    priority: 91,
    action: 'IGNORE',
    match_any: [
      'internet\\s+banking\\s+txn\\s+limit',
      'txn\\s+limit.*(?:reduced|changed|updated|revised|exceeded)',
      'limit.*beneficiaries\\s+added',
    ],
    exclude: [
      '\\b(?:has\\s+been\\s+debited|debited\\s+from|credited\\s+to)\\b',
    ],
    enabled: true,
    notes: 'Skips informational banking limit changes.',
  },
  {
    id: 'ignore_order_or_queued_plan',
    name: 'Order Confirmations & Queued Recharge Info',
    priority: 90,
    action: 'IGNORE',
    match_any: [
      'your\\s+order.*has\\s+been\\s+confirmed',
      'expected\\s+delivery\\s*:',
      'recharged\\s+plan.*currently\\s+in\\s+queue',
      'currently\\s+in\\s+queue.*active\\s+plan',
    ],
    exclude: [
      '\\b(?:has\\s+been\\s+debited|debited\\s+from|credited\\s+to|payment\\s+received|paid\\s+to)\\b',
    ],
    enabled: true,
    notes: 'Avoids double-logging order confirmations or queued telecom plan messages.',
  },
  {
    id: 'ignore_promo_offers',
    name: 'Promotional Offers',
    priority: 88,
    action: 'IGNORE',
    match_any: [
      '\\b(?:pre-?approved|limited\\s+period\\s+offer|apply\\s+now|cashback\\s+offer)\\b',
    ],
    exclude: [
      '\\b(?:has\\s+been\\s+debited|debited\\s+from|credited\\s+to|spent\\s+on|payment\\s+received)\\b',
    ],
    enabled: true,
  },
  {
    id: 'bill_future_auto_debit',
    name: 'Future / Scheduled / Auto-Debit Alerts',
    priority: 85,
    action: 'BILL_REMINDER',
    match_any: [
      '\\b(?:will\\s+be\\s+debited|to\\s+be\\s+debited|shall\\s+be\\s+debited|going\\s+to\\s+be\\s+debited)\\b',
      '\\bscheduled\\s+(?:to\\s+be\\s+|for\\s+)?debit(?:ed)?\\b',
      '\\bauto[- ]?debit\\b.*\\b(?:scheduled|due|upcoming|on\\s+\\d)\\b',
      '\\b(?:e[- ]?mandate|nach|standing\\s+instruction)\\b.*\\b(?:due|will\\s+be|scheduled|upcoming)\\b',
      '\\bis\\s+due\\s+(?:tomorrow|today)\\b',
    ],
    exclude: [
      '\\b(?:has\\s+been\\s+debited|was\\s+debited|payment\\s+received|successful\\s+recharge|recharge.*successful)\\b',
      '(?<!will\\s+be\\s)(?<!to\\s+be\\s)(?<!shall\\s+be\\s)\\bdebited\\s+from\\b',
    ],
    enabled: true,
    notes: 'Routes future/scheduled/auto-debit and policy-due notices to Bill Reminders instead of actual debits.',
  },
  {
    id: 'bill_reminder_due',
    name: 'Bill Due & Statement Reminders',
    priority: 80,
    action: 'BILL_REMINDER',
    match_any: [
      '\\b(?:is\\s+due\\s+on|due\\s+on|due\\s+date|due\\s+by|pay\\s+by|pay\\s+before|last\\s+date|pay\\s+now)\\b',
      '\\b(?:total\\s+amt\\s+due|total\\s+amount\\s+due|total\\s+due|min\\s+amt\\s+due|minimum\\s+amt\\s+due|min\\s+due|minimum\\s+due)\\b',
      '\\b(?:bill\\s+generated|statement\\s+generated|statement\\s+for.*ready|bill\\s+for.*ready|e-stmt)\\b',
      '\\b(?:premium\\s+due|premium\\s+is\\s+due|renewal\\s+premium|policy.*is\\s+due)\\b',
      '\\b(?:bill\\s+reminder|payment\\s+reminder|electricity\\s+bill|broadband\\s+bill|water\\s+bill|gas\\s+bill).*(?:due|pay)\\b',
    ],
    exclude: [
      '\\b(?:debited|debited\\s+from|has\\s+been\\s+debited|paid\\s+to|spent|charged\\s+to|withdrawn|payment\\s+received|recharge.*successful|successful\\s+recharge|transferred\\s+to|sent\\s+to)\\b',
      '\\bcredit\\s+card\\s+xx\\d+\\s+used\\b',
      '\\breport\\s+fraud\\b',
    ],
    enabled: true,
    notes: 'Captures due/statement reminders while excluding completed spend alerts (including HSBC card-used alerts that mention "due").',
  },
];

function compileSafeRegex(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

function evaluateSmsRules(text: string, rules: SmsRule[] = DEFAULT_SMS_RULES): SmsRuleMatch {
  const input = (text || '').trim();
  if (!input) return { matched: false, action: 'NONE' };

  const ordered = rules
    .filter((r) => r.enabled)
    .slice()
    .sort((a, b) => b.priority - a.priority);

  for (const rule of ordered) {
    if (rule.exclude && rule.exclude.length > 0) {
      const excluded = rule.exclude.some((p) => {
        const re = compileSafeRegex(p);
        return re ? re.test(input) : false;
      });
      if (excluded) continue;
    }

    if (rule.match_all && rule.match_all.length > 0) {
      const allMatched = rule.match_all.every((p) => {
        const re = compileSafeRegex(p);
        return re ? re.test(input) : false;
      });
      if (!allMatched) continue;
    }

    if (rule.match_any && rule.match_any.length > 0) {
      const anyMatched = rule.match_any.some((p) => {
        const re = compileSafeRegex(p);
        return re ? re.test(input) : false;
      });
      if (!anyMatched) continue;
    }

    return {
      matched: true,
      action: rule.action,
      ...(rule.tx_type ? { tx_type: rule.tx_type } : {}),
      rule_id: rule.id,
      rule_name: rule.name,
    };
  }

  return { matched: false, action: 'NONE' };
}

function unwrapNestedSmsPayload(rawText: string, sender = ''): { text: string; sender: string } {
  let text = (rawText || '').trim();
  let from = (sender || '').trim();

  if (text.startsWith('{')) {
    try {
      const inner = JSON.parse(text);
      if (inner && typeof inner === 'object') {
        const extracted = inner.message || inner.text || inner.sms || inner.body || inner.content;
        if (typeof extracted === 'string' && extracted.trim()) {
          text = extracted.trim();
        }
        if (!from) {
          const innerFrom = inner.from || inner.sender || inner.number;
          if (typeof innerFrom === 'string' && innerFrom.trim()) from = innerFrom.trim();
        }
        return { text, sender: from };
      }
    } catch {
      // Malformed / unescaped JSON wrapper from MacroDroid/Tasker: extract inner "message" & "from" safely
      const originalRaw = text;
      const msgMatch = originalRaw.match(/"(?:message|text|sms|body)"\s*:\s*"([\s\S]*?)(?:"\s*,\s*"(?:from|sender|number|timestamp|date)"|"\s*\}|$)/i);
      if (msgMatch && msgMatch[1]) {
        text = msgMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
      }
      if (!from) {
        const fromMatch = originalRaw.match(/"(?:from|sender|number)"\s*:\s*"([^"]+)"/i);
        if (fromMatch && fromMatch[1]) from = fromMatch[1].trim();
      }
    }
  }

  return { text, sender: from };
}

function isBillReminder(text: string): boolean {
  const match = evaluateSmsRules(text);
  return match.matched && match.action === 'BILL_REMINDER';
}

async function extractAndLogBillReminder(
  env: Env,
  rawText: string,
  username: string
): Promise<{ success: boolean; event: any; autoSettled?: boolean; matchedTx?: any }> {
  const todayStr = getTodayDateStr(env.USER_TIMEZONE);
  let parsed: any = null;

  try {
    const aiRes = await env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
      messages: [
        {
          role: 'system',
          content: `You are a financial bill reminder extraction assistant. Today's date is ${todayStr}.
Analyze the user message (which is a bill due alert, credit card statement notification, insurance premium reminder, or utility bill notification) and extract into a single JSON object with this schema:
{
  "biller": "Card, company, or utility name (e.g. 'SBI Card', 'HDFC Life Insurance', 'Electricity Dept', 'Airtel Broadband', 'LIC', 'Torrent Power')",
  "amount_due": number (The bill amount or total amt due in currency units, e.g. 15450, NOT paise),
  "min_due": number | null (Minimum amount due if stated, otherwise null),
  "due_date": "YYYY-MM-DD (resolve dates like 15-Oct-26, 05-Oct-2026, or 'due on 25th' into YYYY-MM-DD)",
  "account_identifier": "Card number, policy number, consumer number, or CA number if mentioned (e.g. 'Card xx1234', 'Policy 1029384', or null)",
  "title": "Short concise title (e.g. 'SBI Card Bill Due', 'Electricity Bill Due', 'HDFC Life Premium Due')"
}
Return ONLY valid JSON without markdown code fences:`,
        },
        { role: 'user', content: rawText },
      ],
      max_tokens: 300,
      temperature: 0.1,
      chat_template_kwargs: { enable_thinking: false },
    });

    const responseText = extractAiText(aiRes);
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) parsed = JSON.parse(jsonMatch[0]);
  } catch (err) {
    console.warn('AI bill reminder extraction warning:', err);
  }

  // Deterministic fallbacks
  const regexAmt = parseAmountAndCurrency(rawText);
  const amountDue = (parsed?.amount_due && typeof parsed.amount_due === 'number' && parsed.amount_due > 0)
    ? parsed.amount_due
    : (regexAmt.amount || 0);

  const dateMatch = parseSmsDate(rawText);
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  let dueDate = (parsed?.due_date && dateRegex.test(parsed.due_date))
    ? parsed.due_date
    : (dateMatch || todayStr);

  const biller = (parsed?.biller && typeof parsed.biller === 'string' && parsed.biller.trim().length > 0)
    ? parsed.biller.trim()
    : 'Bill Reminder';

  const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
  const currency = regexAmt.currency || 'INR';
  const sym = symbolMap[currency] || `${currency} `;
  const amtFormatted = amountDue > 0 ? `${sym}${formatAmount(amountDue, currency)}` : '';

  const title = parsed?.title || (amtFormatted ? `${biller} Due: ${amtFormatted}` : `${biller} Due`);
  let details = `Amount Due: ${amtFormatted || 'Not stated'}`;
  if (parsed?.min_due) {
    details += ` (Min Due: ${sym}${formatAmount(parsed.min_due, currency)})`;
  }
  if (dueDate) {
    details += ` | Due Date: ${dueDate}`;
  }
  if (parsed?.account_identifier) {
    details += ` | Ref: ${parsed.account_identifier}`;
  }

  // Insert into personal_events with category = 'REMINDER' and status = 'PENDING'
  const stmt = env.DB.prepare(`
    INSERT INTO personal_events (title, category, event_date, location, entity_person, details, username, status)
    VALUES (?, 'REMINDER', ?, ?, ?, ?, ?, 'PENDING')
  `);
  const res = await stmt.bind(title, dueDate, parsed?.account_identifier || null, biller, details, username).run();
  const eventId = res.meta.last_row_id;

  // Automated Analysis: Check if a payment for this bill was ALREADY recorded recently (last 7 days)
  let alreadyPaidTx: any = null;
  if (amountDue > 0) {
    try {
      const { results: recentTxs } = await env.DB.prepare(`
        SELECT id, tx_type, entity_person, amount, currency, transaction_date, notes
        FROM transactions
        WHERE username = ? AND tx_type IN ('DEBIT', 'TRANSFER')
          AND transaction_date >= date(?, '-7 days')
          AND NOT EXISTS (
            SELECT 1 FROM personal_events pe
            WHERE pe.matched_tx_id = transactions.id AND pe.status = 'PAID' AND pe.username = ?
          )
        ORDER BY id DESC LIMIT 20
      `).bind(username, todayStr, username).all();

      const txs = (recentTxs || []) as any[];
      const billerLower = biller.trim().toLowerCase();
      const targetCurrency = (currency || 'INR').toUpperCase();
      for (const t of txs) {
        const tEntity = (t.entity_person || '').trim().toLowerCase();
        const tNotes = (t.notes || '').toLowerCase();
        const tCurrency = (t.currency || 'INR').toUpperCase();
        const tAmt = Number(t.amount) || 0;
        if (tCurrency !== targetCurrency) continue;
        const isEntityMatch =
          billerLower.length >= 2 &&
          ((tEntity.length >= 2 && (billerLower.includes(tEntity) || tEntity.includes(billerLower))) ||
            tNotes.includes(billerLower));
        const isAmtMatch = Math.abs(tAmt - amountDue) < 1;
        if (isEntityMatch && isAmtMatch) {
          alreadyPaidTx = t;
          break;
        }
      }
      if (alreadyPaidTx) {
        await env.DB.prepare(`
          UPDATE personal_events
          SET status = 'PAID', matched_tx_id = ?
          WHERE id = ? AND username = ?
        `).bind(alreadyPaidTx.id, eventId, username).run();
        console.log(`Auto-reconciled bill reminder #${eventId} with pre-existing transaction #${alreadyPaidTx.id}`);
      }
    } catch (e) {
      console.warn('Error checking recent txs for bill reminder:', e);
    }
  }

  // Index in Vectorize
  try {
    const textToEmbed = `Bill Reminder: ${title} on ${dueDate} for ${biller}. ${details}. Notes: ${rawText}`;
    const embedRes = await env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [textToEmbed] });
    await env.VECTORIZE.upsert([
      {
        id: `event-${eventId}`,
        values: embedRes.data[0],
        metadata: {
          type: 'event',
          id: eventId,
          title,
          category: 'REMINDER',
          event_date: dueDate,
          entity_person: biller,
          username,
          text: textToEmbed,
        },
      },
    ]);
  } catch (err) {
    console.warn('Vectorize index reminder warning:', err);
  }

  return {
    success: true,
    event: {
      id: eventId,
      title,
      category: 'REMINDER',
      event_date: dueDate,
      entity_person: biller,
      details,
      amount: amountDue,
      currency,
      status: alreadyPaidTx ? 'PAID' : 'PENDING',
      matched_tx_id: alreadyPaidTx ? alreadyPaidTx.id : null,
    },
    autoSettled: !!alreadyPaidTx,
    matchedTx: alreadyPaidTx,
  };
}

function isFinancialSmsOrSpend(text: string): boolean {
  const trimmed = text.trim();
  const ruleMatch = evaluateSmsRules(trimmed);

  // 1. Rules engine handles IGNORE (OTPs, broker balances, alert policy/txn-limit/order notices) and BILL_REMINDER (future/scheduled debits & dues)
  if (ruleMatch.matched && (ruleMatch.action === 'IGNORE' || ruleMatch.action === 'BILL_REMINDER')) {
    return false;
  }

  const hasMoney = /(?:(INR|RS\.?|₹|\$|€|£)\s*[0-9]|[0-9]+\s*(?:inr|rs|usd|\$))/i.test(trimmed);
  if (!hasMoney) return false;

  // Route to RAG search only if user is explicitly querying about transactions
  const isUserQuery = /^(what|show|list|how|why|when|where|who|did|is|are|check|can|could|tell me|give me|find)\b/i.test(trimmed);
  return !isUserQuery;
}

interface ReconciliationResult {
  matched: boolean;
  reminderId?: number;
  reminderTitle?: string;
  matchedAmount?: number;
}

async function reconcileTransactionWithReminders(
  env: Env,
  username: string,
  tx: {
    id: number;
    tx_type: string;
    entity_person: string;
    amount: number;
    currency: string;
    transaction_date: string;
    notes?: string;
  }
): Promise<ReconciliationResult> {
  // Only DEBIT and TRANSFER transactions can pay bills
  if (tx.tx_type === 'CREDIT' || !tx.amount || tx.amount <= 0) {
    return { matched: false };
  }

  // Find pending or overdue bill reminders
  const { results } = await env.DB.prepare(`
    SELECT id, title, category, event_date, entity_person, details, status
    FROM personal_events
    WHERE username = ?
      AND (status IN ('PENDING', 'OVERDUE') OR status IS NULL)
      AND (
        category = 'REMINDER'
        OR LOWER(title) LIKE '%bill%'
        OR LOWER(title) LIKE '%due%'
        OR LOWER(title) LIKE '%emi%'
        OR LOWER(title) LIKE '%loan%'
        OR LOWER(title) LIKE '%card%'
        OR LOWER(title) LIKE '%insurance%'
        OR LOWER(details) LIKE '%due%'
        OR LOWER(details) LIKE '%bill%'
        OR LOWER(details) LIKE '%amount due%'
      )
  `).bind(username).all();

  const pendingList = (results || []) as any[];
  if (!pendingList.length) return { matched: false };

  const txEntity = (tx.entity_person || '').toLowerCase();
  const txNotes = (tx.notes || '').toLowerCase();
  const txAmt = Number(tx.amount) || 0;
  const txCurrency = (tx.currency || 'INR').toUpperCase();

  // Stop words to ignore when comparing entity names
  const stopWords = new Set(['bank', 'pvt', 'ltd', 'card', 'in', 'pay', 'the', 'bill', 'payment', 'transfer', 'account', 'self', 'inr', 'usd', 'eur', 'gbp', 'debited', 'credited', 'sent', 'received', 'via', 'upi', 'imps', 'neft']);
  const txTokens = `${txEntity} ${txNotes}`
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 2 && !/^\d+$/.test(t) && !stopWords.has(t));

  let bestMatch: any = null;
  let bestScore = 0;

  for (const rem of pendingList) {
    let score = 0;
    const remTitle = (rem.title || '').toLowerCase();
    const remEntity = (rem.entity_person || '').toLowerCase();
    const remDetails = (rem.details || '').toLowerCase();
    const remFull = `${remTitle} ${remEntity} ${remDetails}`;

    // Skip if reminder explicitly mentions a different currency (including symbols / Rs.)
    const remCurrencyMatch = remFull.match(/\b(inr|usd|eur|gbp|cad|aud|sgd)\b|\brs\.?|₹|\$|€|£/i);
    if (remCurrencyMatch) {
      const token = remCurrencyMatch[0].toLowerCase();
      const remCurr = token.startsWith('rs') || token === '₹'
        ? 'INR'
        : token === '$'
          ? 'USD'
          : token === '€'
            ? 'EUR'
            : token === '£'
              ? 'GBP'
              : token.toUpperCase();
      if (remCurr !== txCurrency) continue;
    }

    // 1. Entity / Keyword matching (REQUIRED so exact amount alone never settles an unrelated bill)
    const matchingTokens = txTokens.filter(token => remFull.includes(token));
    if (matchingTokens.length === 0) {
      continue;
    }
    score += 40 * matchingTokens.length;

    // 2. Amount matching (only extract explicit currency / due-amount values, ignoring card last-4, dates, policy/ref numbers, and min due)
    const sanitizedForAmt = remFull
      .replace(/\b(?:min(?:imum)?(?:\s+amt|\s+amount)?\s+due)\s*[:\-]?\s*(?:inr|rs\.?|₹|\$|€|£)?\s*[\d,]+(?:\.\d+)?/gi, ' ')
      .replace(/\b(?:card|a\/c|acct?|policy|ref|ca|consumer|xx+)\s*[:#\-\s]*[\d,]+/gi, ' ')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
    const amtPattern = /(?:(?:inr|rs\.?|₹|\$|€|£)\s*([\d,]+(?:\.\d+)?)|(?:total\s+(?:amt|amount)\s+due|amount\s+due|bill\s+amount|premium)\s*[:\-]?\s*([\d,]+(?:\.\d+)?))/gi;
    const numbers: number[] = [];
    let amtM: RegExpExecArray | null;
    while ((amtM = amtPattern.exec(sanitizedForAmt)) !== null) {
      const n = parseFloat((amtM[1] || amtM[2] || '').replace(/,/g, ''));
      if (!isNaN(n) && n > 0) numbers.push(n);
    }

    const exactMatch = numbers.some(n => Math.abs(n - txAmt) < 0.5);
    const closeMatch = numbers.some(n => Math.abs(n - txAmt) <= Math.max(1, txAmt * 0.05));

    // Amount MUST match (exact or within 5%) — entity tokens alone must never settle a bill of a different amount
    if (!exactMatch && !closeMatch) {
      continue;
    }

    score += exactMatch ? 100 : 60;

    if (score >= 100 && score > bestScore) {
      bestScore = score;
      bestMatch = rem;
    }
  }

  if (bestMatch) {
    await env.DB.prepare(`
      UPDATE personal_events
      SET status = 'PAID', matched_tx_id = ?
      WHERE id = ? AND username = ?
    `).bind(tx.id, bestMatch.id, username).run();

    console.log(`Auto-reconciled bill reminder #${bestMatch.id} ("${bestMatch.title}") with Tx #${tx.id} (${tx.entity_person} ${tx.amount})`);
    return {
      matched: true,
      reminderId: bestMatch.id,
      reminderTitle: bestMatch.title,
      matchedAmount: txAmt,
    };
  }

  return { matched: false };
}

async function extractAndLogExpense(
  env: Env,
  rawText: string,
  username: string
): Promise<{ success: boolean; tx: any; reconciliation?: ReconciliationResult }> {
  const todayStr = getTodayDateStr(env.USER_TIMEZONE);
  let parsed: any = null;

  // 1. Fast deterministic regex extraction
  const regexResult = parseAmountAndCurrency(rawText);
  let regexEntity = 'General Expense';
  let regexNotes = rawText.trim();

  // Fast deterministic recipient/merchant extraction:
  // e.g. "to KUNCHALA BRAHMAIAH", "to KONDA VEEETI PAVANI", "at Ramreddy chicken market", "at G R T JEWELL"
  const toMatch = rawText.match(/\bto\s+([A-Z][A-Za-z0-9\s]{2,40}?)(?:\s*\(|\s+on\s+|\s+via\s+|\s+ref|\s+upi|\.|$)/i);
  const atMatch = rawText.match(/\bat\s+([A-Z][A-Za-z0-9\s]{2,40}?)(?:\s*\(|\s+on\s+|\s+via\s+|\s+ref|\s+upi|\.|$)/i);
  if (toMatch && toMatch[1] && !/^(a\/c|account|card)\b/i.test(toMatch[1].trim())) {
    regexEntity = toMatch[1].trim();
  } else if (atMatch && atMatch[1]) {
    regexEntity = atMatch[1].trim();
  }

  const smsDate = parseSmsDate(rawText);

  // Strip common bank SMS noise, currency symbols, and amount to get fallback entity
  const stripped = rawText
    .replace(/\bAlert:?\b/gi, '')
    .replace(/(?:INR|RS\.?|₹|\$|€|£)\s*([0-9]{1,3}(?:,[0-9]{2,3})+(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)(?![0-9])/gi, '')
    .replace(/\b(for|on|at|to|spent|bought|paid|INR|USD|EUR|GBP)\b/gi, '')
    .replace(/[$₹€£]/g, '')
    .replace(/[-*#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped) {
    if (regexEntity === 'General Expense') {
      regexEntity = stripped.slice(0, 80);
    }
    regexNotes = stripped;
  }

  // 2. AI Extraction for deeper context, merchant detection and SMS parsing
  try {
    const aiRes = await env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
      messages: [
        {
          role: 'system',
          content: `You are a financial transaction extraction assistant. Today's date is ${todayStr}.
Analyze the user message (which may be a bank SMS alert, credit card notification, UPI alert, income, transfer, or spend note) and extract into a single JSON object with this schema:
{
  "tx_type": "DEBIT" | "CREDIT" | "TRANSFER",
  "entity_person": "Sender/Payer if Credit (e.g. Employer, Client name, Person, Refund source); Merchant/Beneficiary/Recipient if Debit (e.g. Swiggy, Amazon, Person name, Grocery); Card/Wallet/Account if Transfer (e.g. HDFC Credit Card Bill, SBI Card, ICICI FASTag, Amazon Pay, Self Transfer)",
  "amount": number (The actual currency amount in RUPEES or DOLLARS, NOT in paise or cents! E.g. For 'Rs. 190', amount MUST BE 190, NEVER 19000. Do NOT multiply by 100. Do NOT use account numbers, card numbers, UPI reference numbers, or dates as amount),
  "currency": "INR" | "USD" | "EUR" | "GBP",
  "transaction_date": "YYYY-MM-DD (resolve dates in SMS like 23-Sep-26 or 17-Sep-26 into YYYY-MM-DD)",
  "account": "Card or account identifier if mentioned (e.g. 'a/c xx1234', 'SBI Card', or null)",
  "balance": number | null (Available or updated account balance if stated in the message e.g. from 'Avail Bal: Rs 1,45,230', otherwise null),
  "notes": "Bank name, UPI reference number, payment mode, or short description"
}
CRITICAL RULES FOR "tx_type":
1. TRANSFERS & BILL REPAYMENTS (tx_type = "TRANSFER"):
   - Credit Card bill payments & acknowledgements: Any SMS saying "Payment of Rs X received towards your credit card ending ...", "payment received for SBI Card / HDFC Card / Axis Card / Scapia / Slice", or "debited towards Credit Card bill / CRED Club / CREDIN" is a TRANSFER (repaying your own card liability, NOT income or new expense!).
   - Wallet top-ups & recharges: "Added to wallet", "loaded to Amazon Pay balance / PayZapp", "recharge for FASTag successful", or "debited for FASTag / wallet load" is a TRANSFER (moving money between your accounts, NOT income or expense!).
   - Self account transfers: Transfer between user's own accounts or sweep-in/sweep-out is a TRANSFER.
2. BENEFICIARY TRANSFERS ARE DEBITS (tx_type = "DEBIT"): If the SMS says "credited to beneficiary", "credited to beneficiary account", "credited to payee", "credited to receiver", "credited to recipient", or mentions "sent to", "transferred to", this is money SENT by the user to someone else. It is a DEBIT from the user's account, NOT a credit!
3. CREDIT CARD CHARGES ARE DEBITS: "spent on Credit Card", "charged to Credit Card", or purchases at merchants are DEBITS.
4. ONLY USE "CREDIT" if real income was deposited INTO the user's account from outside (e.g. "salary", "refund", "cashback", "deposited to your account by employer/client", "received from someone").
5. When in doubt or if money left the user's account, mark as "DEBIT".
Return ONLY valid JSON without markdown code fences:`,
        },
        { role: 'user', content: rawText },
      ],
      max_tokens: 350,
      temperature: 0.1,
      chat_template_kwargs: { enable_thinking: false },
    });

    const responseText = extractAiText(aiRes);
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      parsed = JSON.parse(jsonMatch[0]);
    }
  } catch (err) {
    console.warn('AI expense extraction warning:', err);
  }

  const matchesOwnAlias = matchesSelfTransferAlias(rawText, env.SELF_TRANSFER_ALIASES);

  // Check if this is a transfer/bill payment/wallet recharge:
  const isTransfer = (
    // Credit card bill payments & acknowledgements
    /(?:payment\s+(?:of\s+)?(?:inr|rs\.?|₹)?\s*[0-9].*(?:towards|for|to).*(?:card|sbi\s*card|scapia|slice|cred)|payment.*(?:received|credited|processed|successful).*(?:towards|for|to).*(?:card|sbi\s*card|scapia|slice))/i.test(rawText) ||
    /(?:towards|for)\s+(?:your\s+)?(?:credit\s*card|card ending|card account|sbi card|scapia|slice card)/i.test(rawText) ||
    /\b(?:cred\s*club|credin|credit\s*card\s*bill)\b/i.test(rawText) ||
    // Wallet / FASTag top-ups
    /(?:recharge\s+(?:for|of)|top-?up|loaded).*(?:fastag|wallet|amazon\s*pay|payzapp)/i.test(rawText) ||
    /(?:fastag|wallet).*(?:recharge|top-?up|loaded)/i.test(rawText) ||
    /(?:added|loaded)\s+(?:money\s+)?to\s+(?:your\s+)?(?:wallet|fastag|amazon\s*pay|payzapp)/i.test(rawText) ||
    // Self-transfers & sweeps between user accounts
    /\b(?:transferred to self|credited from self|received from self|transfer to own|from own account|sweep-in|sweep-out|self-transfer|self transfer)\b/i.test(rawText) ||
    matchesOwnAlias
  );

  // Check if this is a transfer to a beneficiary/payee (always a DEBIT for the user)
  const isBeneficiaryCredit = /credited to (?:beneficiary|payee|receiver|recipient|other)/i.test(rawText) ||
                              /(?:sent|transferred|paid)\s+(?:to|from|rs|inr|₹|[0-9]).*credited/i.test(rawText);

  // Determine Transaction Direction (DEBIT vs CREDIT vs TRANSFER)
  let txType = 'DEBIT';
  if (isTransfer) {
    txType = 'TRANSFER';
  } else if (isBeneficiaryCredit) {
    txType = 'DEBIT';
  } else if (parsed?.tx_type === 'TRANSFER' || parsed?.tx_type === 'CREDIT' || parsed?.tx_type === 'DEBIT') {
    txType = parsed.tx_type;
  } else {
    const isCredit = (
      /\b(received|deposited|deposit|refund|refunded|cashback|salary)\b/i.test(rawText) ||
      (/\bcredited\b/i.test(rawText) && !/\bdebited\b/i.test(rawText))
    ) && !isBeneficiaryCredit;
    txType = isCredit ? 'CREDIT' : 'DEBIT';
  }

  // Parse AI amount cleanly: handle numbers or string with commas (e.g. "2,00,000.00" or 200000)
  let aiAmount: number | null = null;
  if (parsed?.amount !== undefined && parsed?.amount !== null) {
    const cleanAiStr = String(parsed.amount).replace(/,/g, '').trim();
    const val = parseFloat(cleanAiStr);
    if (!isNaN(val) && val > 0) {
      aiAmount = val;
    }
  }

  // Determine final amount:
  let finalAmount = 0;
  if (regexResult.isCurrencyAnchored && regexResult.amount !== null && regexResult.amount > 0) {
    if (aiAmount !== null && aiAmount > 0 && Math.abs(aiAmount - regexResult.amount * 100) < 0.01) {
      // AI gave paise, regex gave rupees
      finalAmount = regexResult.amount;
    } else if (aiAmount !== null && aiAmount > regexResult.amount && (aiAmount === regexResult.amount * 10 || aiAmount === regexResult.amount * 100)) {
      // Truncation safeguard: If AI extracted the full number (e.g. 8750) and regex was truncated (875), pick the full AI amount
      finalAmount = aiAmount;
    } else {
      finalAmount = regexResult.amount;
    }
  } else if (aiAmount !== null && aiAmount > 0) {
    if (regexResult.amount !== null && Math.abs(aiAmount - regexResult.amount * 100) < 0.01) {
      finalAmount = regexResult.amount;
    } else {
      finalAmount = aiAmount;
    }
  } else if (regexResult.amount !== null && regexResult.amount > 0) {
    finalAmount = regexResult.amount;
  }

  // Extract account identifier
  let account: string | null = parsed?.account && typeof parsed.account === 'string' ? parsed.account.trim() : null;
  if (!account) {
    const accMatch = rawText.match(/\b(?:a\/c|acct|account|card)\s*(?:no\.?)?\s*([xX0-9]{3,16})\b/i);
    if (accMatch) account = accMatch[0].trim();
  }

  // Extract available balance if reported
  let balance: number | null = null;
  if (parsed?.balance !== undefined && parsed?.balance !== null) {
    const bVal = parseFloat(String(parsed.balance).replace(/,/g, ''));
    if (!isNaN(bVal) && bVal >= 0) balance = bVal;
  }
  if (balance === null) {
    const balMatch = rawText.match(/\b(?:avail(?:able)?\s*bal(?:ance)?|avl\s*bal|bal)[:\s]*(?:inr|rs\.?|₹)?\s*([0-9]{1,3}(?:,[0-9]{2,3})+(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)(?![0-9])/i);
    if (balMatch && balMatch[1]) {
      const bVal = parseFloat(balMatch[1].replace(/,/g, ''));
      if (!isNaN(bVal) && bVal >= 0) balance = bVal;
    }
  }

  const defaultEntity = txType === 'CREDIT' ? 'General Income' : (txType === 'TRANSFER' ? 'Transfer / Card Bill' : 'General Expense');
  let entity = (parsed?.entity_person && typeof parsed.entity_person === 'string' && parsed.entity_person !== 'General Expense' && parsed.entity_person.trim().length > 0)
    ? parsed.entity_person.trim()
    : (regexEntity !== 'General Expense' ? regexEntity : defaultEntity);

  if (txType === 'TRANSFER') {
    if (matchesOwnAlias || /\b(?:self[- ]transfer|transfer to own)\b/i.test(rawText)) {
      entity = 'Self Transfer (Account to Account)';
    }
  }

  let currency = (parsed?.currency || regexResult.currency || 'INR').toUpperCase();
  if (currency === 'RS' || currency === 'RS.') currency = 'INR';
  if (!['USD', 'INR', 'EUR', 'GBP', 'CAD', 'AUD', 'SGD'].includes(currency)) {
    currency = regexResult.currency || 'INR';
  }

  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  const txDate = (parsed?.transaction_date && typeof parsed.transaction_date === 'string' && dateRegex.test(parsed.transaction_date))
    ? parsed.transaction_date
    : (smsDate || todayStr);

  const notes = parsed?.notes || regexNotes || rawText;

  // Deduplication: If this is an internal transfer leg and the other leg was already logged (same IMPS/UPI ref within 2 days), skip duplicate row
  const refMatch = rawText.match(/\b(?:IMPS\s*Ref#?|UPI\s*Ref(?:\s*No)?|Ref\s*No|Txn\s*ID)[:\s]*([0-9]{6,16})\b/i);
  if (txType === 'TRANSFER' && refMatch) {
    const refId = refMatch[1];
    const existing = await env.DB.prepare(`
      SELECT id, tx_type, entity_person, amount, currency, transaction_date, account, balance, notes 
      FROM transactions 
      WHERE tx_type = 'TRANSFER' AND notes LIKE ? AND transaction_date >= date('now', '-2 days')
      LIMIT 1
    `).bind(`%${refId}%`).first();

    if (existing) {
      console.log(`Matching transfer leg already recorded for ref ${refId} (Tx ID: ${existing.id}). Skipping duplicate insertion.`);
      return {
        success: true,
        tx: existing,
      };
    }
  }

  const stmt = env.DB.prepare(`
    INSERT INTO transactions (tx_type, entity_person, amount, currency, transaction_date, account, balance, notes, username)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const res = await stmt.bind(txType, entity, finalAmount, currency, txDate, account, balance, notes, username).run();
  const txId = res.meta.last_row_id;

  try {
    const direction = txType === 'CREDIT' ? 'Received/credited' : (txType === 'TRANSFER' ? 'Transfer/bill payment' : 'Paid/spent');
    const textToEmbed = `Financial Transaction [${txType}]: ${direction} ${currency} ${finalAmount} with ${entity} on ${txDate}.${account ? ` Account: ${account}.` : ''}${balance !== null ? ` Balance: ${balance}.` : ''}${notes ? ` Notes: ${notes}` : ''}`;
    const embedRes = await env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [textToEmbed] });
    const vector = embedRes.data[0];
    await env.VECTORIZE.upsert([
      {
        id: `tx-${txId}`,
        values: vector,
        metadata: {
          type: 'transaction',
          tx_type: txType,
          id: txId,
          entity_person: entity,
          amount: finalAmount,
          currency,
          transaction_date: txDate,
          account: account || '',
          balance: balance !== null && balance !== undefined ? balance : 0,
          username,
          text: textToEmbed,
        },
      },
    ]);
  } catch (err) {
    console.warn('Vectorize transaction index warning on Telegram log:', err);
  }

  // Automated Analysis: Reconcile new debit/transfer against any pending bill reminders
  let reconciliation: ReconciliationResult = { matched: false };
  try {
    reconciliation = await reconcileTransactionWithReminders(env, username, {
      id: txId,
      tx_type: txType,
      entity_person: entity,
      amount: finalAmount,
      currency,
      transaction_date: txDate,
      notes,
    });
  } catch (reconErr) {
    console.warn('Auto-reconciliation error:', reconErr);
  }

  return {
    success: true,
    tx: { id: txId, tx_type: txType, entity_person: entity, amount: finalAmount, currency, transaction_date: txDate, account, balance, notes },
    reconciliation,
  };
}

// --- Deletion & Removal Management Helpers ---

function parseTargetIds(text: string, requireExplicitMarker = false): number[] {
  // Normalize mobile keyboard autocorrects: "i'd", "I'd", "id's", "ids", "ID's" -> "id"
  const normalized = text.replace(/\b(i['’]d|id['’]s|ids)\b/gi, 'id');
  // Strip ISO dates (YYYY-MM-DD) so dates aren't mistaken as IDs
  const withoutDates = normalized.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ').trim();

  const matches: number[] = [];
  const pushValid = (numStr: string) => {
    const n = parseInt(numStr, 10);
    if (!isNaN(n) && n > 0 && n < 10000000 && !matches.includes(n)) {
      matches.push(n);
    }
  };

  if (requireExplicitMarker) {
    // Only extract IDs explicitly marked with #, "id", or right after an entity-type word (e.g. "#8", "id 8 and 7", "event 8 and 7")
    const markedMatches = withoutDates.matchAll(/(?:#\s*(\d+)|\b(?:id|event|events|expense|expenses|transaction|transactions|tx|txs|reminder|reminders)\s*[:#]?\s*(\d+(?:\s*(?:,|and|&)\s*\d+)*))/gi);
    for (const m of markedMatches) {
      const group = m[1] || m[2] || '';
      for (const d of group.match(/\d+/g) || []) pushValid(d);
    }
    return matches;
  }

  const numberTokens = withoutDates.match(/\b\d+\b/g);
  if (numberTokens) {
    for (const numStr of numberTokens) pushValid(numStr);
  }
  return matches;
}

function isExplicitDeleteConfirmation(text: string): boolean {
  return /^(yes\s+delete|confirm\s+delete|please\s+delete\s+(?:it|them|both)|delete\s+(?:it|them|both)|yes\s+remove)(?:\s+(?:event|events|expense|expenses|transaction|transactions|reminder|reminders))?\s*[.!]?$/i.test(text.trim());
}

function isDeleteRequest(text: string): boolean {
  const t = text.trim();
  if (/^\/(delete|delete_event|delete_expense|delete_tx|delete_transaction|remove|remove_event|remove_expense)\b/i.test(t)) {
    return true;
  }
  if (isExplicitDeleteConfirmation(t)) {
    return true;
  }
  // Avoid hijacking reminders/notes/statements that mention "cancel" or "remove"
  if (/^(remind\s+me|remember|don['’]?t\s+forget|note\s*:|i\s+had\s+to|i\s+need\s+to|need\s+to|going\s+to|plan\s+to)\b/i.test(t)) {
    return false;
  }
  const hasExplicitVerb = /\b(delete|remove|erase|discard)\b/i.test(t);
  const startsWithCancel = /^(?:please\s+)?cancel\s+(?:event|events|reminder|reminders|meeting|meetings|expense|expenses|transaction|transactions|tx|id|#\d+)\b/i.test(t);
  const hasTarget = /\b(event|events|reminder|reminders|meeting|meetings|expense|expenses|transaction|transactions|tx|txs|spend|bill|entry|entries|item|items|record|records)\b/i.test(t) ||
                    /\b(i['’]d|id['’]s|ids|id|#\d+)\b/i.test(t) ||
                    /\b(last|latest|recent)\b/i.test(t);
  return (hasExplicitVerb && hasTarget) || startsWithCancel;
}

async function revertMatchedRemindersForTx(env: Env, txIds: number[], username: string): Promise<void> {
  if (!txIds.length) return;
  const placeholders = txIds.map(() => '?').join(',');
  await env.DB.prepare(
    `UPDATE personal_events SET status = 'PENDING', matched_tx_id = NULL WHERE matched_tx_id IN (${placeholders}) AND username = ?`
  ).bind(...txIds, username).run();
}

async function handleDeleteRequest(
  env: Env,
  text: string,
  username: string,
  chatId?: string,
  explicitType?: 'EVENT' | 'TRANSACTION'
): Promise<string> {
  const qLower = text.toLowerCase();

  // 1. Determine entity type
  let isExpense = explicitType === 'TRANSACTION';
  if (!explicitType) {
    if (/\b(expense|expenses|transaction|transactions|tx|txs|spend|spending|bill|payment)\b/i.test(qLower)) {
      isExpense = true;
    } else if (/\b(event|events|reminder|reminders|meeting|meetings|note|notes|agenda)\b/i.test(qLower)) {
      isExpense = false;
    } else {
      isExpense = false;
    }
  }

  // Strip command/boilerplate words once for both isLatest and phrase search
  const searchPhrase = text
    .replace(/^\/(?:delete|delete_event|delete_expense|delete_tx|delete_transaction|remove|remove_event|remove_expense)\b/i, '')
    .replace(/\b(?:delete|remove|erase|cancel|discard|please|can you|my|the|event|events|reminder|reminders|meeting|meetings|note|notes|bill|payment|spend|item|items|record|records|entry|entries|expense|expenses|transaction|transactions|tx|txs)\b/gi, ' ')
    .trim()
    .replace(/\s+/g, ' ');

  // 2. Handle standalone "delete last / latest" entry (ignore phrases like "delete last month's Netflix")
  const leftoverAfterLatest = searchPhrase.replace(/\b(?:most\s+recent|last|latest|recent|one)\b/gi, ' ').trim();
  const isLatest = /\b(last|latest|recent|most recent)\b/i.test(qLower) && leftoverAfterLatest.length === 0;
  if (isLatest) {
    if (isExpense) {
      const { results } = await env.DB.prepare(
        'SELECT id, entity_person, amount, currency, transaction_date FROM transactions WHERE username = ? ORDER BY id DESC LIMIT 1'
      ).bind(username).all();
      const lastTx = (results && results[0]) as any;
      if (!lastTx) {
        return 'ℹ️ No transactions found to delete in your records.';
      }
      await revertMatchedRemindersForTx(env, [lastTx.id], username);
      await env.DB.prepare('DELETE FROM transactions WHERE id = ? AND username = ?').bind(lastTx.id, username).run();
      try {
        await env.VECTORIZE.deleteByIds([`tx-${lastTx.id}`]);
      } catch {}
      const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
      const sym = symbolMap[lastTx.currency] || `${lastTx.currency} `;
      return `🗑️ *Deleted latest transaction (#${lastTx.id}):*\n• *${lastTx.entity_person}:* ${sym}${formatAmount(lastTx.amount, lastTx.currency)} on \`${lastTx.transaction_date}\``;
    } else {
      const { results } = await env.DB.prepare(
        'SELECT id, title, category, event_date FROM personal_events WHERE username = ? ORDER BY id DESC LIMIT 1'
      ).bind(username).all();
      const lastEv = (results && results[0]) as any;
      if (!lastEv) {
        return 'ℹ️ No events found to delete in your ledger.';
      }
      await env.DB.prepare('DELETE FROM personal_events WHERE id = ? AND username = ?').bind(lastEv.id, username).run();
      try {
        await env.VECTORIZE.deleteByIds([`event-${lastEv.id}`]);
      } catch {}
      return `🗑️ *Deleted latest event (#${lastEv.id}):*\n• *[${lastEv.category}]* ${lastEv.title} (\`${lastEv.event_date}\`)`;
    }
  }

  // 3. Extract IDs directly from text (bare numbers allowed only for explicit slash commands or pure ID lists like "delete 8 and 7")
  const pureIdList = /^\s*(?:(?:\/(?:delete|delete_event|delete_expense|delete_tx|delete_transaction|remove|remove_event|remove_expense)|delete|remove|erase|discard)\s+)?\d+(?:\s*(?:,|and|&|\s)\s*\d+)*\s*$/i.test(text);
  let ids = parseTargetIds(text, !(explicitType || pureIdList));

  // 4. Only inspect conversation history for explicit confirmations (e.g. "yes delete events"), matching explicit #<id> / "id <n>" markers
  if (ids.length === 0 && chatId && isExplicitDeleteConfirmation(text)) {
    try {
      const { results: hist } = await env.DB.prepare(
        'SELECT content FROM conversation_history WHERE chat_id = ? AND username = ? ORDER BY id DESC LIMIT 4'
      ).bind(chatId, username).all();
      if (hist && hist.length > 0) {
        for (const row of hist as any[]) {
          const histIds = parseTargetIds(row.content || '', true);
          if (histIds.length > 0) {
            ids = histIds;
            break;
          }
        }
      }
    } catch (err) {
      console.warn('Failed to inspect conversation history for delete IDs:', err);
    }
  }

  // 5. If no IDs found, search for matching records by title / description / entity
  if (ids.length === 0 && searchPhrase.length >= 2) {
    if (isExpense) {
      const { results } = await env.DB.prepare(
        `SELECT id, entity_person, amount, currency, transaction_date, notes FROM transactions 
         WHERE username = ? AND (LOWER(entity_person) LIKE ? OR LOWER(notes) LIKE ?) 
         ORDER BY transaction_date DESC, id DESC LIMIT 5`
      ).bind(username, `%${searchPhrase.toLowerCase()}%`, `%${searchPhrase.toLowerCase()}%`).all();
      const matches = (results || []) as any[];

      if (matches.length === 1) {
        const t = matches[0];
        await revertMatchedRemindersForTx(env, [t.id], username);
        await env.DB.prepare('DELETE FROM transactions WHERE id = ? AND username = ?').bind(t.id, username).run();
        try { await env.VECTORIZE.deleteByIds([`tx-${t.id}`]); } catch {}
        const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
        const sym = symbolMap[t.currency] || `${t.currency} `;
        return `🗑️ *Found and deleted matching transaction (#${t.id}):*\n• *${t.entity_person}:* ${sym}${formatAmount(t.amount, t.currency)} on \`${t.transaction_date}\`${t.notes ? `\n• Notes: _${t.notes}_` : ''}`;
      } else if (matches.length > 1) {
        const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
        const lines = matches.map(t => {
          const sym = symbolMap[t.currency] || `${t.currency} `;
          return `• (ID: \`#${t.id}\`) *${t.entity_person}:* ${sym}${formatAmount(t.amount, t.currency)} on \`${t.transaction_date}\``;
        });
        return `🔍 *Found ${matches.length} matching transactions for "${searchPhrase}":*\n\n${lines.join('\n')}\n\n_Please specify which one to delete with \`/delete_expense <id>\` (e.g. \`/delete_expense ${matches[0].id}\`)._`;
      }
    } else {
      const { results } = await env.DB.prepare(
        `SELECT id, title, category, event_date, location, entity_person, details FROM personal_events 
         WHERE username = ? AND (LOWER(title) LIKE ? OR LOWER(details) LIKE ? OR LOWER(entity_person) LIKE ? OR LOWER(location) LIKE ?) 
         ORDER BY event_date DESC, id DESC LIMIT 5`
      ).bind(username, `%${searchPhrase.toLowerCase()}%`, `%${searchPhrase.toLowerCase()}%`, `%${searchPhrase.toLowerCase()}%`, `%${searchPhrase.toLowerCase()}%`).all();
      const matches = (results || []) as any[];

      if (matches.length === 1) {
        const e = matches[0];
        await env.DB.prepare('DELETE FROM personal_events WHERE id = ? AND username = ?').bind(e.id, username).run();
        try { await env.VECTORIZE.deleteByIds([`event-${e.id}`]); } catch {}
        return `🗑️ *Found and deleted matching event (#${e.id}):*\n• *[${e.category}]* ${e.title} (\`${e.event_date}\`)${e.location ? `\n• Location: ${e.location}` : ''}${e.entity_person ? `\n• With: ${e.entity_person}` : ''}`;
      } else if (matches.length > 1) {
        const lines = matches.map(e => `• (ID: \`#${e.id}\`) *[${e.category}]* ${e.title} (\`${e.event_date}\`)`);
        return `🔍 *Found ${matches.length} matching events for "${searchPhrase}":*\n\n${lines.join('\n')}\n\n_Please specify which one to delete with \`/delete <id>\` (e.g. \`/delete ${matches[0].id}\`)._`;
      }
    }

    return `ℹ️ *No matching record found for "${searchPhrase}" in your ledger.*\n\n_Tip: Type /events or /expenses to view your entries and IDs._`;
  }

  // 6. If still no IDs or search phrase found, provide guidance
  if (ids.length === 0) {
    if (isExpense) {
      return (
        `⚠️ *Please specify which transaction ID or description to delete.*\n\n` +
        `• Example: \`/delete_expense 2\` or _"delete Starbucks expense"_\n` +
        `• Say _"delete last expense"_ to remove the latest transaction.\n` +
        `• Type \`/expenses\` to view your recent transactions and their IDs.`
      );
    } else {
      return (
        `⚠️ *Please specify which event ID or description to delete.*\n\n` +
        `• Example: \`/delete 8\` or _"delete meeting with Alex"_\n` +
        `• Say _"delete last event"_ to remove the latest event.\n` +
        `• Type \`/events\` or \`/today\` to view your recent event IDs.`
      );
    }
  }

  // 6. Execute Deletion for Transactions
  if (isExpense) {
    const placeholders = ids.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      `SELECT id, entity_person, amount, currency, transaction_date FROM transactions WHERE id IN (${placeholders}) AND username = ?`
    ).bind(...ids, username).all();
    const found = (results || []) as any[];

    if (found.length > 0) {
      const foundIds = found.map(t => t.id);
      const delPlaceholders = foundIds.map(() => '?').join(',');
      await revertMatchedRemindersForTx(env, foundIds, username);
      await env.DB.prepare(
        `DELETE FROM transactions WHERE id IN (${delPlaceholders}) AND username = ?`
      ).bind(...foundIds, username).run();
      try {
        await env.VECTORIZE.deleteByIds(foundIds.map(id => `tx-${id}`));
      } catch {}

      const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
      const lines = found.map(t => {
        const sym = symbolMap[t.currency] || `${t.currency} `;
        return `• (ID: \`#${t.id}\`) *${t.entity_person}:* ${sym}${formatAmount(t.amount, t.currency)} on \`${t.transaction_date}\``;
      });

      let reply = `🗑️ *Deleted ${found.length} Transaction${found.length > 1 ? 's' : ''} from your Records:*\n\n${lines.join('\n')}`;
      const missingIds = ids.filter(id => !foundIds.includes(id));
      if (missingIds.length > 0) {
        reply += `\n\n⚠️ _Note: Transaction ID${missingIds.length > 1 ? 's' : ''} ${missingIds.map(id => `#${id}`).join(', ')} were not found._`;
      }
      reply += `\n\n_Tip: Type /expenses or /balance to view your updated records._`;
      return reply;
    } else {
      // Check if IDs belong to personal_events instead
      const { results: evCheck } = await env.DB.prepare(
        `SELECT id FROM personal_events WHERE id IN (${placeholders}) AND username = ?`
      ).bind(...ids, username).all();
      if (evCheck && evCheck.length > 0) {
        return (
          `⚠️ *ID${ids.length > 1 ? 's' : ''} ${ids.map(id => `#${id}`).join(', ')} belong to events, not transactions.*\n\n` +
          `• To delete these events, say _"delete event ${ids.join(' and ')}"_ or use \`/delete ${ids.join(' ')}\`.`
        );
      }
      return (
        `⚠️ *Transaction ID${ids.length > 1 ? 's' : ''} ${ids.map(id => `#${id}`).join(', ')} not found in your records.*\n\n` +
        `_Tip: Type \`/expenses\` to check your transaction IDs._`
      );
    }
  }

  // 7. Execute Deletion for Events
  const placeholders = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT id, title, category, event_date FROM personal_events WHERE id IN (${placeholders}) AND username = ?`
  ).bind(...ids, username).all();
  const found = (results || []) as any[];

  if (found.length > 0) {
    const foundIds = found.map(e => e.id);
    const delPlaceholders = foundIds.map(() => '?').join(',');
    await env.DB.prepare(
      `DELETE FROM personal_events WHERE id IN (${delPlaceholders}) AND username = ?`
    ).bind(...foundIds, username).run();
    try {
      await env.VECTORIZE.deleteByIds(foundIds.map(id => `event-${id}`));
    } catch {}

    const lines = found.map(e => `• (ID: \`#${e.id}\`) *[${e.category}]* ${e.title} (\`${e.event_date}\`)`);
    let reply = `🗑️ *Deleted ${found.length} Event${found.length > 1 ? 's' : ''} from your Ledger:*\n\n${lines.join('\n')}`;
    const missingIds = ids.filter(id => !foundIds.includes(id));
    if (missingIds.length > 0) {
      reply += `\n\n⚠️ _Note: Event ID${missingIds.length > 1 ? 's' : ''} ${missingIds.map(id => `#${id}`).join(', ')} were not found._`;
    }
    reply += `\n\n_Tip: Type /events or /today to view your updated agenda._`;
    return reply;
  } else {
    // Check if IDs belong to transactions instead
    const { results: txCheck } = await env.DB.prepare(
      `SELECT id FROM transactions WHERE id IN (${placeholders}) AND username = ?`
    ).bind(...ids, username).all();
    if (txCheck && txCheck.length > 0) {
      return (
        `⚠️ *ID${ids.length > 1 ? 's' : ''} ${ids.map(id => `#${id}`).join(', ')} belong to transactions, not events.*\n\n` +
        `• To delete these transactions, say _"delete expense ${ids.join(' and ')}"_ or use \`/delete_expense ${ids.join(' ')}\`.`
      );
    }
    return (
      `⚠️ *Event ID${ids.length > 1 ? 's' : ''} ${ids.map(id => `#${id}`).join(', ')} not found in your ledger.*\n\n` +
      `_Tip: Type \`/events\` to list your events and their IDs._`
    );
  }
}

// --- API Routes ---

// Health & System Info
app.get('/', (c) => {
  return c.json({
    status: 'healthy',
    system: 'LifeTrace AI Serverless Edge',
    runtime: 'Cloudflare Workers (V8 Edge)',
    database: 'Cloudflare D1 (SQLite)',
    vector_store: 'Cloudflare Vectorize',
    ai_engine: `Cloudflare Workers AI (${c.env.RAG_MODEL || '@cf/google/gemma-4-26b-a4b-it'} & BGE-Small)`,
    telegram_configured: Boolean(c.env.TELEGRAM_BOT_TOKEN && c.env.TELEGRAM_CHAT_ID),
  });
});

// --- Mobile-Syncable SMS Rules Endpoints (Zero DB / Zero Neurons) ---

app.get('/sms/rules', (c) => {
  return c.json({
    version: SMS_RULES_VERSION,
    engine: 'lifetrace-sms-rules',
    description: 'Lightweight declarative rules shared between Cloudflare Edge Worker and mobile clients (MacroDroid/Tasker/apps). Higher priority runs first; first match wins.',
    rules: DEFAULT_SMS_RULES,
  }, 200, { 'Cache-Control': 'public, max-age=3600' });
});

app.post('/sms/rules/test', async (c) => {
  let rawText = '';
  let sender = '';
  try {
    const json = await c.req.json();
    rawText = String(json.message || json.text || json.sms || json.body || '');
    sender = String(json.from || json.sender || '');
  } catch {
    rawText = await c.req.text();
  }
  const unwrapped = unwrapNestedSmsPayload(rawText, sender);
  const ruleMatch = evaluateSmsRules(unwrapped.text);
  const wouldRouteTo = ruleMatch.matched
    ? ruleMatch.action
    : (isFinancialSmsOrSpend(unwrapped.text) ? 'TRANSACTION' : 'OTHER');
  return c.json({
    version: SMS_RULES_VERSION,
    unwrapped_text: unwrapped.text,
    sender: unwrapped.sender,
    rule_match: ruleMatch,
    would_route_to: wouldRouteTo,
  });
});

// --- Dedicated Phone SMS Ingestion Webhook (for MacroDroid / Tasker / Shortcuts) ---
// Accepts JSON, Form Data, Plain Text, or Query Parameters from mobile automation apps
app.all('/sms/webhook', async (c) => {
  let rawText = '';
  let sender = '';

  // 1. Parse request body (JSON, Form Data, or Text)
  try {
    const contentType = c.req.header('content-type') || '';
    if (contentType.includes('application/json')) {
      const json = await c.req.json();
      rawText = json.message || json.text || json.sms || json.body || json.content || '';
      sender = json.from || json.sender || json.number || '';
    } else if (contentType.includes('form')) {
      const form = await c.req.parseBody();
      rawText = String(form.message || form.text || form.sms || form.body || '');
      sender = String(form.from || form.sender || form.number || '');
    } else {
      rawText = await c.req.text();
    }
  } catch {
    try {
      rawText = await c.req.text();
    } catch {}
  }

  // 2. Query param fallback
  if (!rawText || !rawText.trim()) {
    rawText = c.req.query('message') || c.req.query('text') || c.req.query('sms') || '';
    sender = c.req.query('from') || c.req.query('sender') || sender;
  }

  const unwrapped = unwrapNestedSmsPayload(rawText, sender);
  rawText = unwrapped.text;
  sender = unwrapped.sender;
  if (!rawText) {
    return c.json({ error: 'No SMS message text found in payload. Provide `message` in JSON, form body, or query param.' }, 400);
  }

  const username = c.env.DEFAULT_USER || 'default_user';
  const token = c.env.TELEGRAM_BOT_TOKEN;
  const chatId = c.env.TELEGRAM_CHAT_ID;

  // 0. Run Lightweight Declarative Rules Engine (0 AI Neurons!)
  const ruleMatch = evaluateSmsRules(rawText);
  if (ruleMatch.matched && ruleMatch.action === 'IGNORE') {
    return c.json({
      success: true,
      skipped: true,
      type: 'ignored',
      rule_id: ruleMatch.rule_id,
      rule_name: ruleMatch.rule_name,
    });
  }

  // 1. Check if Bill Reminder (credit card statement due, insurance premium due, future/auto-debit, utility bills)
  if (ruleMatch.matched && ruleMatch.action === 'BILL_REMINDER') {
    const { event } = await extractAndLogBillReminder(c.env, rawText, username);
    if (token && chatId) {
      const reply = 
        `📱 *Auto-Logged Bill Reminder from SMS:*\n` +
        `⏰ *${event.title}* (ID: \`#${event.id}\`)\n` +
        `📅 *Due Date:* \`${event.event_date}\`\n` +
        `👤 *Biller:* ${event.entity_person}\n` +
        `📝 *Details:* _${event.details}_\n` +
        (sender ? `• *Sender:* \`${sender}\`\n` : '') +
        `\n💡 _You will be alerted in your daily morning briefing as the due date approaches!\nType /bills or /reminders to view pending dues._`;
      await sendTelegramMessage(token, chatId, reply);
    }
    return c.json({ success: true, type: 'bill_reminder', event });
  }

  // 2. Intelligent Classification: Expense vs Event vs Note
  const isBankSms = isFinancialSmsOrSpend(rawText);

  if (isBankSms) {
    const { tx, reconciliation } = await extractAndLogExpense(c.env, rawText, username);
    const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
    const sym = symbolMap[tx.currency] || `${tx.currency} `;
    
    if (token && chatId) {
      const isCredit = tx.tx_type === 'CREDIT';
      const isTransfer = tx.tx_type === 'TRANSFER';
      const typeLabel = isCredit ? '🟢 Income / Credit' : (isTransfer ? '🔄 Transfer / Card Bill Payment' : '🔴 Expense / Debit');
      const partyLabel = isCredit ? 'From / Source' : (isTransfer ? 'Account / Card / Wallet' : 'Item / Vendor');
      const sign = isCredit ? '+' : (isTransfer ? '⇄ ' : '-');
      let reply = 
        `📱 *Auto-Logged from Phone SMS:*\n` +
        `• *Type:* ${typeLabel}\n` +
        `• *${partyLabel}:* ${tx.entity_person} (ID: \`#${tx.id}\`)\n` +
        `• *Amount:* ${sign}${sym}${formatAmount(tx.amount, tx.currency)} (${tx.currency})\n` +
        `• *Date:* \`${tx.transaction_date}\`\n` +
        (tx.account ? `• *Account:* \`${tx.account}\`\n` : '') +
        (tx.balance !== null && tx.balance !== undefined ? `• *Avail Bal:* ${sym}${formatAmount(tx.balance, tx.currency)}\n` : '') +
        (tx.notes && tx.notes !== tx.entity_person ? `• *Notes:* _${tx.notes}_\n` : '') +
        (sender ? `• *Sender:* \`${sender}\`\n` : '');

      if (reconciliation?.matched) {
        reply += `\n🎯 *Automated Analysis:* Reconciled & settled bill reminder *(ID: #${reconciliation.reminderId} - ${reconciliation.reminderTitle})*!\n`;
      }

      await sendTelegramMessage(token, chatId, reply);
    }
    return c.json({ success: true, type: tx.tx_type.toLowerCase(), tx, reconciliation });
  }

  // Check if Event / Reminder
  const isEventStatement = (
    /^(i attended|attended|went to|visited|had lunch with|had dinner with|had a meeting with|met with|flying to|flight to|booked|participated in)/i.test(rawText) ||
    /^(today|yesterday|tomorrow)\s+(i|we|there is|there was|i'm|i am)\b/i.test(rawText) ||
    /^(remind me|reminder|set a reminder|remember to|don't forget|dont forget)\b/i.test(rawText) ||
    /\b(everyday|every day|daily reminder)\b/i.test(rawText) ||
    /\b(doctor appointment|dentist appointment|meeting at|sync at|call with)\b/i.test(rawText)
  );

  if (isEventStatement) {
    const { events } = await extractAndLogEvent(c.env, rawText, username);
    if (token && chatId && events && events.length > 0) {
      const ev = events[0];
      const reply = 
        `📱 *Auto-Logged Event from SMS:*\n` +
        `📌 *${ev.title}* (ID: \`#${ev.id}\`)\n` +
        `📅 *Date:* \`${ev.event_date}\`\n` +
        (ev.location ? `📍 *Location:* ${ev.location}\n` : '') +
        (sender ? `• *Sender:* \`${sender}\`\n` : '');
      await sendTelegramMessage(token, chatId, reply);
    }
    return c.json({ success: true, type: 'event', events });
  }

  // Otherwise, log as personal note in D1 documents
  const metaObj = { text: rawText, sender, received_at: new Date().toISOString() };
  const stmt = c.env.DB.prepare(`
    INSERT INTO documents (file_path, file_type, file_size_bytes, username, source_name, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const res = await stmt.bind(`sms/${Date.now()}`, 'text/plain', rawText.length, username, sender || 'Phone SMS', JSON.stringify(metaObj)).run();
  const docId = res.meta.last_row_id;

  try {
    const textToEmbed = `SMS Message from ${sender || 'Unknown'}: ${rawText}`;
    const embedRes = await c.env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [textToEmbed] });
    await c.env.VECTORIZE.upsert([
      {
        id: `doc-${docId}`,
        values: embedRes.data[0],
        metadata: {
          type: 'document',
          id: docId,
          title: `SMS from ${sender || 'Unknown'}`,
          sender: sender || 'Unknown',
          username,
          text: rawText.slice(0, 1000),
        },
      },
    ]);
  } catch (err) {
    console.warn('Vectorize SMS note index warning:', err);
  }

  if (token && chatId) {
    await sendTelegramMessage(token, chatId, `📱 *SMS Note Received:*\n_${rawText.slice(0, 300)}_\n${sender ? `• Sender: \`${sender}\`` : ''}`);
  }

  return c.json({ success: true, type: 'note', text: rawText });
});

// View recent SMS / Webhook logs
app.get('/sms/recent', async (c) => {
  const { results: docs } = await c.env.DB.prepare(
    "SELECT id, source_name as sender, file_size_bytes, metadata_json, created_at FROM documents WHERE file_path LIKE 'sms/%' ORDER BY id DESC LIMIT 10"
  ).all();

  const { results: recentTx } = await c.env.DB.prepare(
    "SELECT id, entity_person, amount, currency, transaction_date, notes, created_at FROM transactions ORDER BY id DESC LIMIT 5"
  ).all();

  return c.json({
    recent_sms_notes: (docs || []).map((d: any) => {
      let text = '';
      try {
        const meta = JSON.parse(d.metadata_json || '{}');
        text = meta.text || '';
      } catch {}
      return { id: d.id, sender: d.sender, text, created_at: d.created_at };
    }),
    recent_transactions: recentTx || [],
  });
});

// 1. Events Endpoints
app.get('/api/v1/events', async (c) => {
  const username = c.req.query('username') || c.env.DEFAULT_USER || 'default_user';
  const category = c.req.query('category');
  const eventDate = c.req.query('event_date');
  const query = c.req.query('query');
  const limit = Number(c.req.query('limit')) || 50;

  let sql = 'SELECT * FROM personal_events WHERE username = ?';
  const params: any[] = [username];

  if (category && category !== 'ALL') {
    sql += ' AND category = ?';
    params.push(category.toUpperCase());
  }
  if (eventDate) {
    sql += ' AND event_date = ?';
    params.push(eventDate);
  }
  if (query && query.trim()) {
    const q = `%${query.trim().toLowerCase()}%`;
    sql += ' AND (LOWER(title) LIKE ? OR LOWER(details) LIKE ? OR LOWER(location) LIKE ? OR LOWER(entity_person) LIKE ?)';
    params.push(q, q, q, q);
  }

  sql += ' ORDER BY event_date DESC, id DESC LIMIT ?';
  params.push(limit);

  const { results } = await c.env.DB.prepare(sql).bind(...params).all();
  return c.json(results);
});

app.post('/api/v1/events', async (c) => {
  const body = await c.req.json();
  const username = body.username || c.env.DEFAULT_USER || 'default_user';
  const title = body.title;
  const category = (body.category || 'DAILY_EVENT').toUpperCase();
  const eventDate = body.event_date || new Date().toISOString().split('T')[0];
  const location = body.location || null;
  const entityPerson = body.entity_person || null;
  const details = body.details || null;
  const isSecure = body.is_secure ? 1 : 0;
  const status = body.status || (/daily|everyday|every day|recurring|repeat/i.test(title + ' ' + (details || '')) ? 'ACTIVE' : 'PENDING');

  if (!title) {
    return c.json({ error: 'Title is required' }, 400);
  }

  // 1. Insert into D1 SQLite
  const stmt = c.env.DB.prepare(`
    INSERT INTO personal_events (title, category, event_date, location, entity_person, details, username, is_secure, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const res = await stmt.bind(title, category, eventDate, location, entityPerson, details, username, isSecure, status).run();
  const eventId = res.meta.last_row_id;

  // 2. Generate Dense Embedding & Index into Cloudflare Vectorize
  try {
    const textToEmbed = `Personal Event (${eventDate}) [${category}]: ${title}${location ? ` at ${location}` : ''}${entityPerson ? ` with ${entityPerson}` : ''}${details ? `. Details: ${details}` : ''}`;
    const embeddingRes = await c.env.AI.run('@cf/baai/bge-small-en-v1.5', {
      text: [textToEmbed],
    });
    const vector = embeddingRes.data[0];

    await c.env.VECTORIZE.upsert([
      {
        id: `event-${eventId}`,
        values: vector,
        metadata: {
          type: 'event',
          id: eventId,
          title,
          category,
          event_date: eventDate,
          username,
          text: textToEmbed,
        },
      },
    ]);
  } catch (err) {
    console.warn('Vectorize embedding index warning:', err);
  }

  // 3. Optional Telegram Notification
  if (c.env.TELEGRAM_BOT_TOKEN && c.env.TELEGRAM_CHAT_ID) {
    const notifyText = `🌱 *New Event Logged:*\n*${title}* (${category})\n📅 Date: \`${eventDate}\``;
    c.executionCtx.waitUntil(
      sendTelegramMessage(c.env.TELEGRAM_BOT_TOKEN, c.env.TELEGRAM_CHAT_ID, notifyText)
    );
  }

  return c.json({ id: eventId, message: 'Event created and indexed at edge.' }, 201);
});

// 2. Transactions Endpoints
app.get('/api/v1/transactions', async (c) => {
  const username = c.req.query('username') || c.env.DEFAULT_USER || 'default_user';
  const entity = c.req.query('entity_person');
  const type = c.req.query('type') || c.req.query('tx_type');
  const startDate = c.req.query('start_date');
  const endDate = c.req.query('end_date');
  const month = c.req.query('month');
  const limit = Number(c.req.query('limit')) || 50;

  let sql = 'SELECT * FROM transactions WHERE username = ?';
  const params: any[] = [username];

  if (type) {
    sql += ' AND tx_type = ?';
    params.push(type.toUpperCase());
  }
  if (entity) {
    sql += ' AND LOWER(entity_person) LIKE ?';
    params.push(`%${entity.toLowerCase()}%`);
  }
  if (startDate) {
    sql += ' AND transaction_date >= ?';
    params.push(startDate);
  }
  if (endDate) {
    sql += ' AND transaction_date <= ?';
    params.push(endDate);
  }
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    sql += ' AND transaction_date LIKE ?';
    params.push(`${month}-%`);
  }

  sql += ' ORDER BY transaction_date DESC, id DESC LIMIT ?';
  params.push(limit);

  const { results } = await c.env.DB.prepare(sql).bind(...params).all();
  return c.json(results);
});

app.post('/api/v1/transactions', async (c) => {
  const body = await c.req.json();
  const username = body.username || c.env.DEFAULT_USER || 'default_user';
  const txType = (body.tx_type || body.type || 'DEBIT').toUpperCase() === 'CREDIT' ? 'CREDIT' : 'DEBIT';
  const entity = body.entity_person;
  const rawAmount = body.amount;
  const amount = typeof rawAmount === 'number'
    ? rawAmount
    : parseFloat(String(rawAmount || '').replace(/,/g, ''));
  const currency = (body.currency || 'INR').toUpperCase();
  const txDate = body.transaction_date || new Date().toISOString().split('T')[0];
  const account = body.account || null;
  const balance = body.balance !== undefined && body.balance !== null ? Number(body.balance) : null;
  const notes = body.notes || null;
  const isSecure = body.is_secure ? 1 : 0;

  if (!entity || isNaN(amount) || amount <= 0) {
    return c.json({ error: 'entity_person and a valid positive amount are required' }, 400);
  }

  const stmt = c.env.DB.prepare(`
    INSERT INTO transactions (tx_type, entity_person, amount, currency, transaction_date, account, balance, notes, username, is_secure)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const res = await stmt.bind(txType, entity, amount, currency, txDate, account, balance, notes, username, isSecure).run();
  const txId = res.meta.last_row_id;

  // Dense Embedding & Index into Vectorize
  try {
    const direction = txType === 'CREDIT' ? 'Received/credited' : 'Paid/spent';
    const textToEmbed = `Financial Transaction [${txType}]: ${direction} ${amount} ${currency} with ${entity} on ${txDate}.${account ? ` Account: ${account}.` : ''}${balance !== null ? ` Balance: ${balance}.` : ''}${notes ? ` Notes: ${notes}` : ''}`;
    const embeddingRes = await c.env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [textToEmbed] });
    const vector = embeddingRes.data[0];
    await c.env.VECTORIZE.upsert([
      {
        id: `tx-${txId}`,
        values: vector,
        metadata: {
          type: 'transaction',
          tx_type: txType,
          id: txId,
          entity_person: entity,
          amount,
          currency,
          transaction_date: txDate,
          account: account || '',
          balance: balance !== null && balance !== undefined ? balance : 0,
          username,
          text: textToEmbed,
        },
      },
    ]);
  } catch (err) {
    console.warn('Vectorize transaction index warning:', err);
  }

  return c.json({ id: txId, tx_type: txType, message: 'Transaction created and indexed.' }, 201);
});

// 3. Document / Notes Ingestion Endpoint
app.post('/api/v1/documents', async (c) => {
  const body = await c.req.json();
  const username = body.username || c.env.DEFAULT_USER || 'default_user';
  const title = body.title || 'Untitled Note';
  const content = body.content;
  if (!content) {
    return c.json({ error: 'content is required' }, 400);
  }

  const stmt = c.env.DB.prepare(`
    INSERT INTO documents (file_path, file_type, file_size_bytes, username, source_name)
    VALUES (?, ?, ?, ?, ?)
  `);
  const res = await stmt.bind(`notes/${title}`, 'text/plain', content.length, username, title).run();
  const docId = res.meta.last_row_id;

  // Embed and index document into Vectorize
  try {
    const embeddingRes = await c.env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [content] });
    const vector = embeddingRes.data[0];
    await c.env.VECTORIZE.upsert([
      {
        id: `doc-${docId}`,
        values: vector,
        metadata: {
          type: 'document',
          id: docId,
          title,
          username,
          text: content.slice(0, 1000),
        },
      },
    ]);
  } catch (err) {
    console.warn('Vectorize document index warning:', err);
  }

  return c.json({ id: docId, message: 'Document saved and indexed.' }, 201);
});

// Admin Vector Sync Endpoint
app.all('/api/v1/sync-vectors', async (c) => {
  const { results: transactions } = await c.env.DB.prepare('SELECT * FROM transactions').all();
  const { results: events } = await c.env.DB.prepare('SELECT * FROM personal_events').all();

  let txCount = 0;
  for (const t of (transactions || []) as any[]) {
    try {
      const textToEmbed = `Financial Transaction: Paid/received ${t.currency} ${t.amount} with ${t.entity_person} on ${t.transaction_date}.${t.notes ? ` Notes: ${t.notes}` : ''}`;
      const embedRes = await c.env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [textToEmbed] });
      await c.env.VECTORIZE.upsert([
        {
          id: `tx-${t.id}`,
          values: embedRes.data[0],
          metadata: {
            type: 'transaction',
            id: t.id,
            entity_person: t.entity_person,
            amount: t.amount,
            currency: t.currency,
            transaction_date: t.transaction_date,
            username: t.username,
            text: textToEmbed,
          },
        },
      ]);
      txCount++;
    } catch (e) {
      console.warn(`Failed to re-index tx-${t.id}:`, e);
    }
  }

  let eventCount = 0;
  for (const e of (events || []) as any[]) {
    try {
      const textToEmbed = `Event: [${e.category}] ${e.title} on ${e.event_date}.${e.location ? ` Location: ${e.location}.` : ''}${e.entity_person ? ` With: ${e.entity_person}.` : ''}${e.details ? ` Details: ${e.details}` : ''}`;
      const embedRes = await c.env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [textToEmbed] });
      await c.env.VECTORIZE.upsert([
        {
          id: `event-${e.id}`,
          values: embedRes.data[0],
          metadata: {
            type: 'event',
            id: e.id,
            title: e.title,
            category: e.category,
            event_date: e.event_date,
            username: e.username,
            text: textToEmbed,
          },
        },
      ]);
      eventCount++;
    } catch (err) {
      console.warn(`Failed to re-index event-${e.id}:`, err);
    }
  }

  return c.json({ ok: true, reindexed_transactions: txCount, reindexed_events: eventCount });
});

// 4. Multimodal RAG Query Engine Helper (with Conversation Memory & Similarity Threshold)
async function executeRagQuery(
  env: Env,
  rawQuery: string,
  username: string,
  chatId?: string
): Promise<{ query: string; answer: string; events: any[]; transactions: any[]; documents?: any[]; vector_matches: number; sources: string[] }> {
  // Input sanitization: trim and cap length to 500 chars to avoid CPU/neuron exhaustion
  const query = (rawQuery || '').trim().slice(0, 500);
  if (!query) {
    return {
      query: '',
      answer: 'Please provide a non-empty question.',
      events: [],
      transactions: [],
      documents: [],
      vector_matches: 0,
      sources: [],
    };
  }

  // A. Semantic Search in Vectorize (Dense Vector Similarity)
  let vectorHits: any[] = [];
  try {
    const embedRes = await env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [query] });
    const queryVector = embedRes.data[0];
    const vecResults = await env.VECTORIZE.query(queryVector, { topK: 5, returnMetadata: 'all' });
    // Similarity threshold filtering (score >= 0.60): discard low-relevance noise to prevent hallucination
    vectorHits = (vecResults.matches || []).filter((hit: any) => (hit.score ?? 0) >= 0.60);
  } catch (err) {
    console.warn('Vector search warning:', err);
  }

  // B. Relational Matching in D1
  const todayStr = getTodayDateStr(env.USER_TIMEZONE);
  const qLower = query.toLowerCase();

  // Date check
  let targetDate = '';
  if (qLower.includes('today')) {
    targetDate = todayStr;
  } else {
    const dateMatch = query.match(/\b\d{4}-\d{2}-\d{2}\b/);
    if (dateMatch) {
      targetDate = dateMatch[0];
    }
  }

  // Detect phone numbers or SMS/message query intent
  const phoneMatch = query.match(/\b\d{6,15}\b/);
  const isMessageQuery = /\b(message|messages|sms|messes|msg|msgs|text|texts|note|notes)\b/i.test(query);

  // Search personal events via keyword / date / phone
  let matchingEvents: any[] = [];
  try {
    let eventSql = 'SELECT * FROM personal_events WHERE username = ?';
    const eventParams: any[] = [username];

    if (targetDate) {
      eventSql += ' AND (event_date = ? OR category = "REMINDER" OR LOWER(title) LIKE "%remind%" OR LOWER(title) LIKE "%daily%" OR LOWER(title) LIKE "%everyday%" OR LOWER(details) LIKE "%daily%" OR LOWER(details) LIKE "%everyday%")';
      eventParams.push(targetDate);
    } else if (phoneMatch) {
      eventSql += ' AND (title LIKE ? OR details LIKE ? OR entity_person LIKE ?)';
      const pTerm = `%${phoneMatch[0]}%`;
      eventParams.push(pTerm, pTerm, pTerm);
    } else {
      eventSql += ' AND (LOWER(title) LIKE ? OR LOWER(details) LIKE ? OR LOWER(entity_person) LIKE ? OR LOWER(location) LIKE ?)';
      const term = `%${qLower}%`;
      eventParams.push(term, term, term, term);
    }
    eventSql += ' ORDER BY event_date DESC LIMIT 5';
    const { results } = await env.DB.prepare(eventSql).bind(...eventParams).all();
    matchingEvents = results || [];
  } catch (e) {
    console.warn('D1 events query error:', e);
  }

  // Search transactions via entity or general money/expense/income query or phone
  let matchingTx: any[] = [];
  const isFinancial = /\b(expense|expenses|spend|spent|spending|bought|buy|purchase|purchases|bill|bills|paid|pay|payment|cost|costs|money|transaction|transactions|finance|financial|ledger|inr|usd|eur|gbp|rs|₹|\$|credit|credits|credited|debit|debits|debited|income|salary|deposit|deposited|refund|refunded|cashback|balance|balance sheet|cash flow)\b/i.test(query);
  try {
    if (phoneMatch) {
      const pTerm = `%${phoneMatch[0]}%`;
      const { results } = await env.DB.prepare(
        'SELECT * FROM transactions WHERE username = ? AND (entity_person LIKE ? OR notes LIKE ?) ORDER BY transaction_date DESC, id DESC LIMIT 10'
      ).bind(username, pTerm, pTerm).all();
      matchingTx = results || [];
    } else if (isFinancial) {
      const { results } = await env.DB.prepare(
        'SELECT * FROM transactions WHERE username = ? ORDER BY transaction_date DESC, id DESC LIMIT 15'
      ).bind(username).all();
      matchingTx = results || [];
    } else {
      const { results } = await env.DB.prepare(
        'SELECT * FROM transactions WHERE username = ? AND (LOWER(entity_person) LIKE ? OR LOWER(notes) LIKE ?) ORDER BY transaction_date DESC, id DESC LIMIT 10'
      ).bind(username, `%${qLower}%`, `%${qLower}%`).all();
      matchingTx = results || [];
    }
  } catch (e) {
    console.warn('D1 transactions query error:', e);
  }

  // Search documents & SMS messages in D1
  let matchingDocs: any[] = [];
  try {
    let docSql = 'SELECT id, file_path, source_name, metadata_json, created_at FROM documents WHERE username = ?';
    const docParams: any[] = [username];

    if (phoneMatch) {
      docSql += ' AND (source_name LIKE ? OR metadata_json LIKE ?)';
      const pTerm = `%${phoneMatch[0]}%`;
      docParams.push(pTerm, pTerm);
    } else if (isMessageQuery) {
      const cleanedTerms = query
        .replace(/\b(show|me|the|all|recent|latest|any|from|about|of|my|messages?|messes|sms|texts?|notes?)\b/gi, ' ')
        .trim();
      if (cleanedTerms.length > 1) {
        docSql += ' AND (LOWER(source_name) LIKE ? OR LOWER(metadata_json) LIKE ?)';
        const term = `%${cleanedTerms.toLowerCase()}%`;
        docParams.push(term, term);
      } else {
        docSql += ' AND file_path LIKE "sms/%"';
      }
    } else {
      docSql += ' AND (LOWER(source_name) LIKE ? OR LOWER(metadata_json) LIKE ?)';
      const term = `%${qLower}%`;
      docParams.push(term, term);
    }
    docSql += ' ORDER BY id DESC LIMIT 5';
    const { results } = await env.DB.prepare(docSql).bind(...docParams).all();
    matchingDocs = results || [];
  } catch (e) {
    console.warn('D1 documents query error:', e);
  }

  // C. Assemble Grounded Context for LLM Synthesis
  const contextParts: string[] = [];

  // 1. Vector Semantic Snippets
  if (vectorHits.length > 0) {
    const vectorTexts = vectorHits
      .filter((hit: any) => hit.metadata?.text)
      .map((hit: any) => `- [Score ${(hit.score || 0).toFixed(2)}] ${hit.metadata.text}`);
    if (vectorTexts.length > 0) {
      contextParts.push(`Relevant Semantic Records:\n${vectorTexts.join('\n')}`);
    }
  }

  // 2. Structured D1 Events
  if (matchingEvents.length > 0) {
    contextParts.push(`Events in Ledger:\n${matchingEvents.map(e => `- [Event #${e.id}] [${e.category}] ${e.title} on ${e.event_date} at ${e.location || 'N/A'} with ${e.entity_person || 'N/A'}${e.details ? `. Note: ${e.details}` : ''}`).join('\n')}`);
  }

  // 3. Structured D1 Transactions (Income / Credits & Expense / Debits)
  if (matchingTx.length > 0) {
    contextParts.push(`Financial Records (Income/Credits & Expenses/Debits):\n${matchingTx.map(t => {
      const type = t.tx_type || 'DEBIT';
      const dir = type === 'CREDIT' ? 'Received/Credited from' : 'Paid/Debited to';
      const balStr = t.balance !== null && t.balance !== undefined ? ` (Avail Bal: ${t.balance})` : '';
      const accStr = t.account ? ` [via ${t.account}]` : '';
      return `- [Tx #${t.id} - ${type}] ${dir} ${t.currency} ${formatAmount(t.amount, t.currency)} (${t.currency}) ${t.entity_person} on ${t.transaction_date}${accStr}${balStr}${t.notes ? ` (Notes: ${t.notes})` : ''}`;
    }).join('\n')}`);
  }

  // 4. Structured D1 SMS & Document Notes
  if (matchingDocs.length > 0) {
    const docTexts = matchingDocs.map(d => {
      let text = '';
      let sender = d.source_name || 'Unknown';
      if (d.metadata_json) {
        try {
          const meta = JSON.parse(d.metadata_json);
          text = meta.text || '';
          if (meta.sender) sender = meta.sender;
        } catch {}
      }
      return `- [SMS/Note #${d.id}] From sender: "${sender}" received on ${d.created_at}: ${text || '(empty message text)'}`;
    });
    contextParts.push(`Saved Phone Messages & Notes:\n${docTexts.join('\n')}`);
  }

  // 5. Conversation History (Multi-turn chat memory)
  const recentHistory: { role: string; content: string }[] = [];
  if (chatId) {
    try {
      const { results } = await env.DB.prepare(
        'SELECT role, content FROM conversation_history WHERE chat_id = ? ORDER BY id DESC LIMIT 6'
      ).bind(chatId).all();
      if (results && results.length > 0) {
        for (let i = results.length - 1; i >= 0; i--) {
          const row: any = results[i];
          recentHistory.push({
            role: row.role === 'assistant' ? 'assistant' : 'user',
            content: row.content,
          });
        }
      }
    } catch (err) {
      console.warn('Failed to load conversation history:', err);
    }
  }

  let finalAnswer = '';
  const hasPersonalContext = contextParts.length > 0;
  const systemPrompt = `You are LifeTrace AI, a knowledgeable, concise, and helpful personal AI assistant and second brain. Today's date is ${todayStr}.
${hasPersonalContext ? `\nPersonal Ledger, Notes & Records:\n${contextParts.join('\n\n')}\n` : ''}
Instructions:
1. If the user's query asks about their personal life, schedule, expenses, notes, messages, or history:
   - Use the provided personal context to answer accurately and concisely.
   - If no relevant records exist in their personal context, clearly inform them that you couldn't find any matching records in their ledger or notes.
2. If the user asks about deleting, canceling, or modifying records without specific IDs:
   - Clearly explain that LifeTrace AI can manage and delete records directly!
   - Guide them to use "delete event <id>" (or /delete <id>) for events, or "delete expense <id>" (or /delete_expense <id>) for expenses, or /events /expenses to list IDs.
   - NEVER state that you are a generic text-based assistant unable to access, store, or modify personal data.
3. If the user's query is a GENERAL or GENERIC question (e.g., world knowledge, science, coding, recipes, writing, general advice, explanations, math):
   - Answer helpfully, accurately, and concisely using your broad general knowledge.
4. Be conversational, polite, and direct.`;

  const messages = [
    { role: 'system', content: systemPrompt },
    ...recentHistory,
    { role: 'user', content: query },
  ];

  // Use Gemma 4 26B by default for ~5x better Cloudflare Neurons efficiency (9,091 in / 27,273 out per 1M vs Llama 3.3 70B's 26,668 / 204,805)
  const primaryRagModel = env.RAG_MODEL || '@cf/google/gemma-4-26b-a4b-it';
  try {
    const ragPayload: Record<string, any> = {
      messages,
      max_tokens: 600,
      temperature: 0.2,
    };
    if (primaryRagModel.includes('gemma-4')) {
      ragPayload.chat_template_kwargs = { enable_thinking: false };
    }
    const aiRes = await env.AI.run(primaryRagModel, ragPayload);
    finalAnswer = extractAiText(aiRes);
  } catch (err) {
    console.warn(`${primaryRagModel} failed, falling back to Llama 3.1 8B FP8:`, err);
    try {
      const fallbackRes = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fp8', {
        messages,
        max_tokens: 600,
        temperature: 0.2,
      });
      finalAnswer = extractAiText(fallbackRes);
    } catch (e) {
      console.warn('Workers AI answer generation warning:', e);
    }
  }

  // Fallback if LLM gives empty output or is offline
  if (!finalAnswer && (matchingEvents.length > 0 || vectorHits.length > 0 || matchingTx.length > 0 || matchingDocs.length > 0)) {
    const fallbackLines: string[] = [];
    if (matchingEvents.length > 0) {
      fallbackLines.push(`📅 **Events:**\n` + matchingEvents.map(e => `- **[${e.category}] ${e.title}** on ${e.event_date}${e.location ? ` at ${e.location}` : ''}`).join('\n'));
    }
    if (matchingTx.length > 0) {
      fallbackLines.push(`💰 **Transactions:**\n` + matchingTx.map(t => `- **${t.entity_person}:** $${t.amount} ${t.currency} on ${t.transaction_date}`).join('\n'));
    }
    if (matchingDocs.length > 0) {
      fallbackLines.push(`📱 **Messages & Notes:**\n` + matchingDocs.map(d => {
        let text = '';
        let sender = d.source_name || 'Unknown';
        if (d.metadata_json) {
          try {
            const meta = JSON.parse(d.metadata_json);
            text = meta.text || '';
            if (meta.sender) sender = meta.sender;
          } catch {}
        }
        return `• **[#${d.id}] From ${sender}:** ${text || '(no content)'} (${d.created_at})`;
      }).join('\n'));
    }
    if (fallbackLines.length === 0 && vectorHits.length > 0) {
      const validSnippets = vectorHits.filter((h: any) => h.metadata?.text).map((h: any) => `• ${h.metadata.text}`);
      if (validSnippets.length > 0) fallbackLines.push(`🔍 **Relevant Notes:**\n` + validSnippets.join('\n'));
    }
    finalAnswer = fallbackLines.join('\n\n');
  } else if (!finalAnswer) {
    finalAnswer = `I'm having trouble processing that right now. Please try asking again.`;
  }

  // Collect traceable source citations from retrieved context
  const sourceTags: string[] = [];
  for (const e of matchingEvents) {
    sourceTags.push(`Event #${e.id} (${e.title})`);
  }
  for (const t of matchingTx) {
    sourceTags.push(`Tx #${t.id} (${t.entity_person})`);
  }
  for (const d of matchingDocs) {
    sourceTags.push(`SMS #${d.id} (${d.source_name || 'Note'})`);
  }
  // Only include vectorHits citations if no explicit relational matches were found, or if score is high
  if (sourceTags.length === 0) {
    for (const hit of vectorHits) {
      if (hit.metadata?.type === 'document' && hit.metadata?.title) {
        sourceTags.push(`Doc: ${hit.metadata.title}`);
      } else if (hit.metadata?.id) {
        const typeLabel = hit.metadata?.type === 'transaction' ? 'Tx' : 'Event';
        sourceTags.push(`${typeLabel} #${hit.metadata.id}`);
      }
    }
  }
  const uniqueSources = [...new Set(sourceTags)];

  // Persist conversation history turn into D1
  if (chatId && finalAnswer) {
    try {
      await env.DB.prepare(
        'INSERT INTO conversation_history (chat_id, role, content, username) VALUES (?, ?, ?, ?)'
      ).bind(chatId, 'user', query, username).run();

      await env.DB.prepare(
        'INSERT INTO conversation_history (chat_id, role, content, username) VALUES (?, ?, ?, ?)'
      ).bind(chatId, 'assistant', finalAnswer, username).run();

      // Prune history to last 20 messages per chat
      await env.DB.prepare(`
        DELETE FROM conversation_history 
        WHERE chat_id = ? AND id NOT IN (
          SELECT id FROM conversation_history WHERE chat_id = ? ORDER BY id DESC LIMIT 20
        )
      `).bind(chatId, chatId).run();
    } catch (err) {
      console.warn('Failed to save conversation history:', err);
    }
  }

  return {
    query,
    answer: finalAnswer,
    events: matchingEvents,
    transactions: matchingTx,
    documents: matchingDocs,
    vector_matches: vectorHits.length,
    sources: uniqueSources,
  };
}

app.post('/api/v1/query', async (c) => {
  const body = await c.req.json();
  const query = body.query;
  const username = body.username || c.env.DEFAULT_USER || 'default_user';

  if (!query) {
    return c.json({ error: 'Query is required' }, 400);
  }

  const result = await executeRagQuery(c.env, query, username);
  return c.json(result);
});

// 5. Telegram Webhook Receiver (Listens to DM & Channel Posts)
app.post('/telegram/webhook', async (c) => {
  const update = await c.req.json();
  const token = c.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    return c.json({ ok: false, error: 'TELEGRAM_BOT_TOKEN not configured in Worker' });
  }

  const message = update.message || update.edited_message || update.channel_post || update.edited_channel_post;
  if (!message || !message.text) {
    return c.json({ ok: true, note: 'No text message' });
  }

  // 1. Optional Secret Token check from Telegram
  if (c.env.TELEGRAM_SECRET_TOKEN) {
    const incomingSecret = c.req.header('X-Telegram-Bot-Api-Secret-Token');
    if (incomingSecret !== c.env.TELEGRAM_SECRET_TOKEN) {
      return c.json({ ok: false, error: 'Unauthorized webhook source' }, 401);
    }
  }

  const chatId = String(message.chat.id);
  const text = message.text.trim();
  const username = c.env.DEFAULT_USER || message.from?.username || message.from?.first_name || 'default_user';

  // 2. Chat ID Guard: Only permit interaction from the configured owner chat or channel
  const authorizedChatId = c.env.TELEGRAM_CHAT_ID;
  if (authorizedChatId && chatId !== authorizedChatId) {
    console.warn(`Blocked unauthorized access attempt from Telegram Chat ID: ${chatId}`);
    await sendTelegramMessage(token, chatId, '⛔ *Access Denied:* You are not authorized to interact with this Personal RAG.');
    return c.json({ ok: false, error: 'Unauthorized chat ID' }, 403);
  }

  // 1. Normalize and parse Telegram command
  const normalizedText = text.replace(/^\/([a-zA-Z0-9_]+)@[a-zA-Z0-9_]+/i, '/$1').trim();
  const parts = normalizedText.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const args = normalizedText.slice(parts[0].length).trim();

  // /start or /help: Display clean command guide
  if (cmd === '/start' || cmd === '/help') {
    const helpMsg = 
      `🌱 *LifeTrace AI — Command Directory*\n\n` +
      `📅 *View Your Agenda & History:*\n` +
      `• \`/yesterday\` — View yesterday's financial recap (credits, debits, transfers) & events\n` +
      `• \`/today\` or \`/digest\` — View today's agenda & expenses\n` +
      `• \`/today YYYY-MM-DD\` — View agenda for a specific date\n` +
      `• \`/bills\` or \`/reminders\` — View upcoming bills, due dates & active reminders\n` +
      `• \`/balance [period]\` — View Financial Balance Sheet (e.g. \`/balance\`, \`/balance 2026-09\`, \`/balance 7d\`)\n` +
      `• \`/expenses [period]\` — List transactions (e.g. \`/expenses\`, \`/expenses 2026-09\`, \`/expenses <vendor>\`)\n` +
      `• \`/events\` — List recent life events\n\n` +
      `✍️ *Log Events & Transactions:*\n` +
      `• \`/log <details>\` — Log an event (e.g. \`/log AI workshop at office 10am\`)\n` +
      `• \`/spend <amount> <description>\` — Log an expense (e.g. \`/spend 50 groceries\`, \`/spend 500 INR petrol\`)\n` +
      `• \`/income <amount> <source>\` — Log an income (e.g. \`/income 50000 Salary\`, \`/income 1500 Freelance\`)\n` +
      `• \`/transfer <amount> <details>\` — Log an internal transfer, credit card bill, or wallet top-up\n\n` +
      `🗑️ *Manage Entries:*\n` +
      `• \`/delete <id(s)>\` — Delete event(s) by ID (e.g. \`/delete 5\`, \`/delete 8 and 7\`, or _"delete event 8 and 7"_)\n` +
      `• \`/delete_expense <id(s)>\` — Delete transaction(s) by ID (e.g. \`/delete_expense 2\`, \`/delete_expense 2 and 3\`)\n` +
      `• Or say _"delete last event"_ / _"delete last expense"_\n` +
      `• \`/clear\` or \`/reset\` — Clear conversational memory\n\n` +
      `💬 *Or talk naturally!* Ask questions like _"What is my balance sheet this month?"_ or _"How much did I spend on groceries?"_ with multi-turn memory.`;
    await sendTelegramMessage(token, chatId, helpMsg);
    return c.json({ ok: true });
  }

  // 1. Pure View Commands: strictly /today or /digest
  if (cmd === '/today' || cmd === '/digest') {
    const isExplicitDate = args && /^\d{4}-\d{2}-\d{2}$/.test(args);
    const targetDate = isExplicitDate ? args : getTodayDateStr(c.env.USER_TIMEZONE);

    const digestData = await getDailyDigestData(c.env, username, targetDate);
    let digestText = formatEventsForDigest(targetDate, username, digestData);

    if (args && !isExplicitDate) {
      digestText += `\n\n💡 *Tip:* \`/digest\` displays your agenda. If you meant to log an event, use:\n\`/log ${args}\``;
    }

    await sendTelegramMessage(token, chatId, digestText);
    return c.json({ ok: true });
  }

  // 2. /yesterday: Dedicated financial alert & recap for yesterday (credits, debits, transfers, net, events)
  if (cmd === '/yesterday' || cmd === 'yesterday') {
    const todayStr = getTodayDateStr(c.env.USER_TIMEZONE);
    const yesterdayStr = getYesterdayDateStr(todayStr);

    const [
      { results: yesterdayTransactions },
      { results: yesterdayEvents },
    ] = await Promise.all([
      c.env.DB.prepare(
        'SELECT * FROM transactions WHERE username = ? AND transaction_date = ? ORDER BY id ASC'
      ).bind(username, yesterdayStr).all(),
      c.env.DB.prepare(
        'SELECT * FROM personal_events WHERE username = ? AND event_date = ? ORDER BY id ASC'
      ).bind(username, yesterdayStr).all(),
    ]);

    const txList = (yesterdayTransactions || []) as any[];
    const evList = (yesterdayEvents || []) as any[];
    const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };

    let reply = `📊 *Yesterday's Daily Alert & Recap (\`${yesterdayStr}\`)*\n`;
    reply += `👤 User: \`${username}\`\n\n`;

    if (txList.length === 0 && evList.length === 0) {
      reply += `_No financial transactions or life events were logged for yesterday._\n\n` +
        `_Tip: Type /balance for full monthly summary or /today for today's agenda._`;
      await sendTelegramMessage(token, chatId, reply);
      return c.json({ ok: true });
    }

    if (txList.length > 0) {
      let credits = 0;
      let debits = 0;
      let transfers = 0;
      let curr = 'INR';

      const lines = txList.map((t: any) => {
        if (t.currency) curr = t.currency;
        const sym = symbolMap[t.currency] || `${t.currency} `;
        const amt = Number(t.amount) || 0;
        if (t.tx_type === 'CREDIT') {
          credits += amt;
          return `• 🟢 (ID: \`#${t.id}\`) *${t.entity_person}:* +${sym}${formatAmount(amt, t.currency)}${t.account ? ` (${t.account})` : ''}`;
        } else if (t.tx_type === 'TRANSFER') {
          transfers += amt;
          return `• 🔄 (ID: \`#${t.id}\`) *${t.entity_person}:* ⇄ ${sym}${formatAmount(amt, t.currency)} _(Transfer/Bill)_`;
        } else {
          debits += amt;
          return `• 🔴 (ID: \`#${t.id}\`) *${t.entity_person}:* -${sym}${formatAmount(amt, t.currency)}${t.account ? ` (${t.account})` : ''}`;
        }
      });

      const sym = symbolMap[curr] || `${curr} `;
      const net = credits - debits;
      const netSign = net >= 0 ? '+' : '-';

      reply += `💰 *Financial Activity (${txList.length}):*\n` +
        `🟢 *Total Income (Credits):*     +${sym}${formatAmount(credits, curr)}\n` +
        `🔴 *Total Expenses (Debits):*   -${sym}${formatAmount(debits, curr)}\n` +
        (transfers > 0 ? `🔄 *Transfers & Card Bills:*    ⇄ ${sym}${formatAmount(transfers, curr)}\n` : '') +
        `─────────────────────────────\n` +
        `💵 *Net Cash Flow:* *${netSign}${sym}${formatAmount(Math.abs(net), curr)}*\n\n` +
        `*Transaction Details:*\n${lines.join('\n')}\n\n`;
    } else {
      reply += `💰 *Financial Activity:*\n_No transactions recorded for yesterday._\n\n`;
    }

    if (evList.length > 0) {
      reply += `📅 *Events & Notes Logged Yesterday (${evList.length}):*\n`;
      evList.forEach((e: any, idx: number) => {
        reply += `*${idx + 1}.* (ID: \`#${e.id}\`) *[${e.category}]* ${e.title}`;
        if (e.location) reply += `\n   📍 Location: ${e.location}`;
        if (e.entity_person) reply += `\n   👤 With: ${e.entity_person}`;
        if (e.details) reply += `\n   📝 _${e.details}_`;
        reply += '\n';
      });
      reply += '\n';
    }

    reply += `_Tip: Type /balance for full balance sheet or /today for today's agenda._`;
    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // 3. /bills or /reminders: View all upcoming bills, due dates, and auto-settled status
  if (cmd === '/bills' || cmd === '/reminders' || cmd === '/dues') {
    const todayStr = getTodayDateStr(c.env.USER_TIMEZONE);
    const [
      { results: pendingResults },
      { results: settledResults },
    ] = await Promise.all([
      c.env.DB.prepare(
        `SELECT * FROM personal_events 
         WHERE username = ? 
           AND (status IN ('PENDING', 'OVERDUE') OR status IS NULL)
           AND (category = 'REMINDER' OR LOWER(title) LIKE '%bill%' OR LOWER(title) LIKE '%due%')
         ORDER BY event_date ASC, id ASC LIMIT 20`
      ).bind(username).all(),
      c.env.DB.prepare(
        `SELECT e.id, e.title, e.event_date, e.entity_person, e.details, t.amount, t.currency, t.transaction_date, t.id as tx_id
         FROM personal_events e
         JOIN transactions t ON e.matched_tx_id = t.id
         WHERE e.username = ? AND e.status = 'PAID'
         ORDER BY t.transaction_date DESC, e.id DESC LIMIT 5`
      ).bind(username).all(),
    ]);

    const pendingList = (pendingResults || []) as any[];
    const settledList = (settledResults || []) as any[];

    if (pendingList.length === 0 && settledList.length === 0) {
      await sendTelegramMessage(token, chatId, '⏰ *No active bill reminders or deadlines found!*\n\n_Tip: Forward or paste any bill SMS, or use `/remind <details>` to set one._');
      return c.json({ ok: true });
    }

    const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
    let reply = '';

    if (pendingList.length > 0) {
      const lines = pendingList.map((r: any) => {
        let statusTag = '';
        if (r.status === 'OVERDUE' || (r.event_date && r.event_date < todayStr)) {
          statusTag = ' ⚠️ *(Overdue)*';
        } else if (r.event_date === todayStr) {
          statusTag = ' 🚨 *(Due Today!)*';
        } else if (r.event_date) {
          const diffMs = new Date(r.event_date).getTime() - new Date(todayStr).getTime();
          const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
          statusTag = ` _(Due in ${diffDays} day${diffDays === 1 ? '' : 's'})_`;
        }
        let line = `• (ID: \`#${r.id}\`) ⏰ *${r.title}*${statusTag}\n   📅 Due Date: \`${r.event_date || 'No Date'}\``;
        if (r.entity_person) line += ` | Biller: *${r.entity_person}*`;
        if (r.details) line += `\n   📝 _${r.details}_`;
        return line;
      });

      reply += `⏰ *Active Bills & Deadlines (${pendingList.length}):*\n\n${lines.join('\n\n')}\n\n`;
    } else {
      reply += `🎉 *All caught up! No pending bills or deadlines!*\n\n`;
    }

    if (settledList.length > 0) {
      const settledLines = settledList.map((s: any) => {
        const sym = symbolMap[s.currency] || `${s.currency} `;
        const amt = Number(s.amount) || 0;
        return `• ✅ (ID: \`#${s.id}\`) *${s.title}* — ${sym}${formatAmount(amt, s.currency)} paid on \`${s.transaction_date}\` _(Tx: #${s.tx_id})_`;
      });
      reply += `🎯 *Recently Auto-Settled Bills (${settledList.length}):*\n${settledLines.join('\n')}\n\n`;
    }

    reply += `_Tip: LifeTrace AI automatically analyzes your payments and marks bills as settled! No manual deletion needed._`;

    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // /clear or /reset: Wipe conversational memory
  if (cmd === '/clear' || cmd === '/reset') {
    await c.env.DB.prepare('DELETE FROM conversation_history WHERE chat_id = ?').bind(chatId).run();
    await sendTelegramMessage(token, chatId, '🧹 *Conversation memory cleared!* We can start a fresh topic.');
    return c.json({ ok: true });
  }

  // /events: View recent events
  if (cmd === '/events') {
    const { results } = await c.env.DB.prepare(
      'SELECT * FROM personal_events WHERE username = ? ORDER BY event_date DESC LIMIT 5'
    ).bind(username).all();
    const lines = (results || []).map((e: any) => `• (ID: \`#${e.id}\`) *[${e.category}]* ${e.title} (${e.event_date})`);
    const reply = lines.length ? `📅 *Recent Events:*\n${lines.join('\n')}\n\n_Tip: Type /delete <id> to remove an entry._` : 'No events found.';
    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // /balance or /summary: Financial Balance Sheet
  if (cmd === '/balance' || cmd === '/summary' || cmd === '/balancesheet') {
    const period = parseExpensePeriod(args || 'this month', c.env.USER_TIMEZONE);
    let sql = 'SELECT * FROM transactions WHERE username = ?';
    const params: any[] = [username];

    if (period.startDate && period.endDate) {
      if (period.startDate === period.endDate) {
        sql += ' AND transaction_date = ?';
        params.push(period.startDate);
      } else {
        sql += ' AND transaction_date >= ? AND transaction_date <= ?';
        params.push(period.startDate, period.endDate);
      }
    } else if (period.keyword) {
      sql += ' AND (LOWER(entity_person) LIKE ? OR LOWER(notes) LIKE ?)';
      params.push(`%${period.keyword}%`, `%${period.keyword}%`);
    }

    sql += ' ORDER BY transaction_date DESC, id DESC LIMIT ?';
    params.push(Math.max(50, period.limit));

    const { results } = await c.env.DB.prepare(sql).bind(...params).all();
    const txList = (results || []) as any[];

    const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };

    let totalCredits = 0;
    let totalDebits = 0;
    let totalTransfers = 0;
    let currency = 'INR';

    for (const t of txList) {
      if (t.currency) currency = t.currency;
      const amt = Number(t.amount) || 0;
      if (t.tx_type === 'CREDIT') {
        totalCredits += amt;
      } else if (t.tx_type === 'TRANSFER') {
        totalTransfers += amt;
      } else {
        totalDebits += amt;
      }
    }

    const netCashFlow = totalCredits - totalDebits;
    const sym = symbolMap[currency] || `${currency} `;
    const netSign = netCashFlow >= 0 ? '+' : '-';
    const netFormatted = `${netSign}${sym}${formatAmount(Math.abs(netCashFlow), currency)}`;

    const lines = txList.slice(0, 10).map((t: any) => {
      const s = symbolMap[t.currency] || `${t.currency} `;
      const isCredit = t.tx_type === 'CREDIT';
      const isTransfer = t.tx_type === 'TRANSFER';
      const icon = isCredit ? '🟢' : (isTransfer ? '🔄' : '🔴');
      const sign = isCredit ? '+' : (isTransfer ? '⇄ ' : '-');
      const badge = isTransfer ? ' _(Transfer/Bill)_' : '';
      return `${icon} (ID: \`#${t.id}\`) *${t.entity_person}:* ${sign}${s}${formatAmount(t.amount, t.currency)}${badge} on \`${t.transaction_date}\``;
    });

    let reply = 
      `⚖️ *Financial Balance Sheet ${period.label}:*\n\n` +
      `🟢 *Total Inflow (Income):*     +${sym}${formatAmount(totalCredits, currency)}\n` +
      `🔴 *Total Outflow (Expenses):*  -${sym}${formatAmount(totalDebits, currency)}\n` +
      (totalTransfers > 0 ? `🔄 *Transfers & Card Bills:*   ⇄ ${sym}${formatAmount(totalTransfers, currency)}\n` : '') +
      `─────────────────────────────\n` +
      `💵 *Net Cash Flow:* *${netFormatted}*\n\n` +
      (lines.length > 0 ? `*Recent Breakdown (Latest ${lines.length}):*\n${lines.join('\n')}\n\n` : '_No transactions found in this period._\n\n') +
      `_Tip: Query periods e.g. \`/balance 2026-09\`, \`/balance 7d\`, \`/balance today\`, or \`/balance last month\`._`;

    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // /expenses: View expenses with period, date range, or keyword filtering
  if (cmd === '/expenses') {
    const period = parseExpensePeriod(args, c.env.USER_TIMEZONE);
    let sql = 'SELECT * FROM transactions WHERE username = ?';
    const params: any[] = [username];

    if (period.startDate && period.endDate) {
      if (period.startDate === period.endDate) {
        sql += ' AND transaction_date = ?';
        params.push(period.startDate);
      } else {
        sql += ' AND transaction_date >= ? AND transaction_date <= ?';
        params.push(period.startDate, period.endDate);
      }
    } else if (period.keyword) {
      sql += ' AND (LOWER(entity_person) LIKE ? OR LOWER(notes) LIKE ?)';
      params.push(`%${period.keyword}%`, `%${period.keyword}%`);
    }

    sql += ' ORDER BY transaction_date DESC, id DESC LIMIT ?';
    params.push(period.limit);

    const { results } = await c.env.DB.prepare(sql).bind(...params).all();
    const txList = (results || []) as any[];

    const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
    const lines = txList.map((t: any) => {
      const sym = symbolMap[t.currency] || `${t.currency} `;
      const isCredit = t.tx_type === 'CREDIT';
      const isTransfer = t.tx_type === 'TRANSFER';
      const icon = isCredit ? '🟢' : (isTransfer ? '🔄' : '🔴');
      const sign = isCredit ? '+' : (isTransfer ? '⇄ ' : '-');
      const badge = isTransfer ? ' _(Transfer/Bill)_' : '';
      return `${icon} (ID: \`#${t.id}\`) *${t.entity_person}:* ${sign}${sym}${formatAmount(t.amount, t.currency)}${badge} on \`${t.transaction_date}\``;
    });

    let summaryTotal = '';
    if (txList.length > 0) {
      let credits = 0;
      let debits = 0;
      let transfers = 0;
      let curr = 'INR';
      for (const t of txList) {
        if (t.currency) curr = t.currency;
        const amt = Number(t.amount) || 0;
        if (t.tx_type === 'CREDIT') credits += amt;
        else if (t.tx_type === 'TRANSFER') transfers += amt;
        else debits += amt;
      }
      const sym = symbolMap[curr] || `${curr} `;
      const net = credits - debits;
      const netSign = net >= 0 ? '+' : '-';
      summaryTotal = `\n\n🟢 *Inflow:* +${sym}${formatAmount(credits, curr)} | 🔴 *Outflow:* -${sym}${formatAmount(debits, curr)}` +
        (transfers > 0 ? ` | 🔄 *Transfers:* ⇄ ${sym}${formatAmount(transfers, curr)}` : '') +
        `\n💵 *Net:* *${netSign}${sym}${formatAmount(Math.abs(net), curr)}* (${txList.length} record${txList.length === 1 ? '' : 's'})`;
    }

    let reply = '';
    if (lines.length > 0) {
      reply = `💰 *Transactions ${period.label}:*\n${lines.join('\n')}${summaryTotal}\n\n_Tip: Type /balance for full balance sheet, or /delete_expense <id> to remove._`;
    } else {
      reply = `💰 No transactions found ${period.label}.\n\n_Tip: Filter by date or period e.g. \`/expenses 2026-09\`, \`/expenses 7d\`, \`/expenses 2026-09-17\`, or \`/expenses\` for latest._`;
    }

    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // /sms: View recent SMS messages received from MacroDroid / webhook
  if (cmd === '/sms' || cmd === '/messages') {
    const { results } = await c.env.DB.prepare(
      "SELECT id, source_name as sender, metadata_json, created_at FROM documents WHERE file_path LIKE 'sms/%' ORDER BY id DESC LIMIT 5"
    ).all();
    const lines = (results || []).map((d: any) => {
      let snippet = '';
      try {
        const meta = JSON.parse(d.metadata_json || '{}');
        snippet = meta.text || '';
      } catch {}
      return `• \`#${d.id}\` from *${d.sender || 'Unknown'}* (\`${d.created_at}\`):\n  _${snippet.slice(0, 150) || '(No preview)'}_`;
    });
    const reply = lines.length ? `📱 *Recent SMS Received from Phone:*\n\n${lines.join('\n\n')}` : 'No SMS messages logged yet.';
    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // /delete: Delete event (supports single or multiple IDs, e.g. /delete 8, /delete 8 and 7, /delete 8, 7)
  if (cmd === '/delete' || cmd === '/delete_event' || cmd === '/remove' || cmd === '/remove_event') {
    const deleteReply = await handleDeleteRequest(c.env, args || text, username, chatId, 'EVENT');
    if (chatId && deleteReply) {
      try {
        await c.env.DB.prepare(
          'INSERT INTO conversation_history (chat_id, role, content, username) VALUES (?, ?, ?, ?)'
        ).bind(chatId, 'user', text, username).run();
        await c.env.DB.prepare(
          'INSERT INTO conversation_history (chat_id, role, content, username) VALUES (?, ?, ?, ?)'
        ).bind(chatId, 'assistant', deleteReply, username).run();
      } catch {}
    }
    await sendTelegramMessage(token, chatId, deleteReply);
    return c.json({ ok: true });
  }

  // /delete_expense: Delete expense (supports single or multiple IDs, e.g. /delete_expense 2, /delete_expense 2 and 3)
  if (cmd === '/delete_expense' || cmd === '/delete_tx' || cmd === '/delete_transaction' || cmd === '/remove_expense') {
    const deleteReply = await handleDeleteRequest(c.env, args || text, username, chatId, 'TRANSACTION');
    if (chatId && deleteReply) {
      try {
        await c.env.DB.prepare(
          'INSERT INTO conversation_history (chat_id, role, content, username) VALUES (?, ?, ?, ?)'
        ).bind(chatId, 'user', text, username).run();
        await c.env.DB.prepare(
          'INSERT INTO conversation_history (chat_id, role, content, username) VALUES (?, ?, ?, ?)'
        ).bind(chatId, 'assistant', deleteReply, username).run();
      } catch {}
    }
    await sendTelegramMessage(token, chatId, deleteReply);
    return c.json({ ok: true });
  }

  // /spend or /expense: Log outgoing expense
  if (cmd === '/spend' || cmd === '/expense') {
    if (!args) {
      await sendTelegramMessage(
        token,
        chatId,
        '⚠️ *Please specify the amount and item.*\n\nExamples:\n• `/spend 50 groceries`\n• `/spend $20 lunch with Sarah`\n• `/spend 500 INR petrol`\n• `/spend coffee 4.50`'
      );
      return c.json({ ok: true });
    }
    const { tx, reconciliation } = await extractAndLogExpense(c.env, `Spent ${args}`, username);
    const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
    const sym = symbolMap[tx.currency] || `${tx.currency} `;
    let reply = 
      `🔴 *Expense Logged:*\n` +
      `• *Item / Vendor:* ${tx.entity_person} (ID: \`#${tx.id}\`)\n` +
      `• *Amount:* -${sym}${formatAmount(tx.amount, tx.currency)} (${tx.currency})\n` +
      `• *Date:* \`${tx.transaction_date}\`\n` +
      (tx.notes && tx.notes !== tx.entity_person ? `• *Notes:* _${tx.notes}_\n` : '');
    if (reconciliation?.matched) {
      reply += `\n🎯 *Automated Analysis:* Reconciled & settled bill reminder *(ID: #${reconciliation.reminderId} - ${reconciliation.reminderTitle})*!\n`;
    }
    reply += `\n_Tip: Type /balance for full balance sheet or /expenses for recent entries._`;
    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // /income or /credit: Log incoming money / salary / cashback
  if (cmd === '/income' || cmd === '/credit' || cmd === '/receive') {
    if (!args) {
      await sendTelegramMessage(
        token,
        chatId,
        '⚠️ *Please specify the amount and source.*\n\nExamples:\n• `/income 50000 Salary from Employer`\n• `/income 1500 Freelance project`\n• `/income 200 Cashback from GPay`'
      );
      return c.json({ ok: true });
    }
    const { tx } = await extractAndLogExpense(c.env, `Received / credited ${args}`, username);
    const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
    const sym = symbolMap[tx.currency] || `${tx.currency} `;
    const reply = 
      `🟢 *Income Logged:*\n` +
      `• *From / Source:* ${tx.entity_person} (ID: \`#${tx.id}\`)\n` +
      `• *Amount:* +${sym}${formatAmount(tx.amount, tx.currency)} (${tx.currency})\n` +
      `• *Date:* \`${tx.transaction_date}\`\n` +
      (tx.notes && tx.notes !== tx.entity_person ? `• *Notes:* _${tx.notes}_\n` : '') +
      `\n_Tip: Type /balance for full balance sheet or /expenses for recent entries._`;
    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // /transfer or /billpay: Log an internal transfer, credit card bill repayment, or wallet top-up
  if (cmd === '/transfer' || cmd === '/billpay' || cmd === '/paybill') {
    if (!args) {
      await sendTelegramMessage(
        token,
        chatId,
        '⚠️ *Please specify the amount and transfer/bill details.*\n\nExamples:\n• `/transfer 8750 HDFC Credit Card Bill`\n• `/transfer 500 FASTag recharge`\n• `/transfer 1000 Amazon Pay wallet`\n• `/transfer 25000 to SBI Account`'
      );
      return c.json({ ok: true });
    }
    const { tx, reconciliation } = await extractAndLogExpense(c.env, `Transfer / bill payment of ${args}`, username);
    const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
    const sym = symbolMap[tx.currency] || `${tx.currency} `;
    let reply = 
      `🔄 *Transfer / Bill Payment Logged:*\n` +
      `• *To / Purpose:* ${tx.entity_person} (ID: \`#${tx.id}\`)\n` +
      `• *Amount:* ⇄ ${sym}${formatAmount(tx.amount, tx.currency)} (${tx.currency})\n` +
      `• *Date:* \`${tx.transaction_date}\`\n` +
      (tx.notes && tx.notes !== tx.entity_person ? `• *Notes:* _${tx.notes}_\n` : '');
    if (reconciliation?.matched) {
      reply += `\n🎯 *Automated Analysis:* Reconciled & settled bill reminder *(ID: #${reconciliation.reminderId} - ${reconciliation.reminderTitle})*!\n`;
    }
    reply += `\n_Tip: Type /balance for full balance sheet or /yesterday for daily recap._`;
    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // /sync: Re-index all ledger records into Vectorize
  if (cmd === '/sync') {
    const { results: transactions } = await c.env.DB.prepare('SELECT * FROM transactions WHERE username = ?').bind(username).all();
    const { results: events } = await c.env.DB.prepare('SELECT * FROM personal_events WHERE username = ?').bind(username).all();
    let txCount = 0;
    for (const t of (transactions || []) as any[]) {
      try {
        const textToEmbed = `Financial Transaction: Paid/received ${t.currency} ${t.amount} with ${t.entity_person} on ${t.transaction_date}.${t.notes ? ` Notes: ${t.notes}` : ''}`;
        const embedRes = await c.env.AI.run('@cf/baai/bge-small-en-v1.5', { text: [textToEmbed] });
        await c.env.VECTORIZE.upsert([
          {
            id: `tx-${t.id}`,
            values: embedRes.data[0],
            metadata: {
              type: 'transaction',
              id: t.id,
              entity_person: t.entity_person,
              amount: t.amount,
              currency: t.currency,
              transaction_date: t.transaction_date,
              username: t.username,
              text: textToEmbed,
            },
          },
        ]);
        txCount++;
      } catch (e) {
        console.warn('Sync vector tx error:', e);
      }
    }
    await sendTelegramMessage(token, chatId, `🔄 *Ledger Synced:*\n• Re-indexed ${txCount} transactions and ${(events || []).length} events into Vectorize.`);
    return c.json({ ok: true });
  }

  // /log or /event or /add or /remind: Explicit event & reminder logging
  if (cmd === '/log' || cmd === '/event' || cmd === '/add' || cmd === '/remind') {
    if (!args) {
      await sendTelegramMessage(token, chatId, '⚠️ Please specify the event or reminder details.\nExample: `/log attended AI workshop in office today`\nOr reminder: `/remind check application status everyday`\nOr multiple: `/log 1. Team sync at 10am 2. Dentist at 3pm`');
      return c.json({ ok: true });
    }
    const { events } = await extractAndLogEvent(c.env, args, username);
    if (!events || events.length === 0) {
      await sendTelegramMessage(token, chatId, '⚠️ Could not save event. Please try again.');
      return c.json({ ok: true });
    }

    let reply = '';
    if (events.length === 1) {
      const event = events[0];
      const isRem = event.category === 'REMINDER';
      reply = 
        `${isRem ? '⏰ *Reminder Logged:*' : '✅ *Event Logged:*'}\n` +
        `📌 *${event.title}* (ID: \`#${event.id}\`)\n` +
        `🏷️ *Category:* \`${event.category}\`\n` +
        `📅 *Date:* \`${event.event_date}\`\n` +
        (event.location ? `📍 *Location:* ${event.location}\n` : '') +
        (event.entity_person ? `👤 *With:* ${event.entity_person}\n` : '') +
        (event.details ? `📝 *Notes:* _${event.details}_\n` : '') +
        `\n_Type /today to view your updated agenda!_`;
    } else {
      const items = events.map((ev, i) => `*${i + 1}.* 📌 *${ev.title}* (ID: \`#${ev.id}\`) — \`${ev.event_date}\` [${ev.category}]`).join('\n');
      reply = `✅ *Logged ${events.length} Items:*\n\n${items}\n\n_Type /today to view your updated agenda!_`;
    }
    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // Intelligent Natural Language Message Classifier & Router:
  // Decides whether a message is:
  // 1. A Financial Transaction / Expense (bank SMS, spend notes)
  // 2. An Event / Reminder / Life Log
  // 3. A Question / Search query (routes to RAG)

  const trimmedText = text.trim();

  // 0. Automatic Deletion / Removal Detection (e.g. "delete event I'd 8 and 7", "delete expense 5", "remove event 8", "delete last event", "yes delete events")
  if (isDeleteRequest(trimmedText)) {
    const deleteReply = await handleDeleteRequest(c.env, trimmedText, username, chatId);
    if (deleteReply) {
      if (chatId) {
        try {
          await c.env.DB.prepare(
            'INSERT INTO conversation_history (chat_id, role, content, username) VALUES (?, ?, ?, ?)'
          ).bind(chatId, 'user', trimmedText, username).run();
          await c.env.DB.prepare(
            'INSERT INTO conversation_history (chat_id, role, content, username) VALUES (?, ?, ?, ?)'
          ).bind(chatId, 'assistant', deleteReply, username).run();
        } catch {}
      }
      await sendTelegramMessage(token, chatId, deleteReply);
      return c.json({ ok: true });
    }
  }

  // 1. Automatic Bill Reminder Detection (forwarded bill SMS or pasted due date alert)
  if (isBillReminder(trimmedText)) {
    const { event } = await extractAndLogBillReminder(c.env, trimmedText, username);
    const reply = 
      `⏰ *Bill Reminder Logged:*\n` +
      `📌 *${event.title}* (ID: \`#${event.id}\`)\n` +
      `📅 *Due Date:* \`${event.event_date}\`\n` +
      `👤 *Biller:* ${event.entity_person}\n` +
      `📝 *Details:* _${event.details}_\n` +
      `\n💡 _You will be alerted in your daily morning briefing as the due date approaches!\nType /bills or /reminders to view pending dues._`;
    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // 2. Automatic Financial Transaction / Bank SMS Detection
  const isBankSms = isFinancialSmsOrSpend(trimmedText);

  if (isBankSms) {
    const { tx, reconciliation } = await extractAndLogExpense(c.env, trimmedText, username);
    const symbolMap: Record<string, string> = { USD: '$', INR: '₹', EUR: '€', GBP: '£' };
    const sym = symbolMap[tx.currency] || `${tx.currency} `;
    const isCredit = tx.tx_type === 'CREDIT';
    const isTransfer = tx.tx_type === 'TRANSFER';
    const title = isCredit 
      ? '🟢 *Income / Credit Logged Automatically:*' 
      : (isTransfer ? '🔄 *Transfer / Card Bill Payment Logged Automatically:*' : '🔴 *Expense / Debit Logged Automatically:*');
    const partyLabel = isCredit ? 'From / Source' : (isTransfer ? 'Account / Card / Wallet' : 'Item / Vendor');
    const sign = isCredit ? '+' : (isTransfer ? '⇄ ' : '-');
    let reply = 
      `${title}\n` +
      `• *${partyLabel}:* ${tx.entity_person} (ID: \`#${tx.id}\`)\n` +
      `• *Amount:* ${sign}${sym}${formatAmount(tx.amount, tx.currency)} (${tx.currency})\n` +
      `• *Date:* \`${tx.transaction_date}\`\n` +
      (tx.account ? `• *Account:* \`${tx.account}\`\n` : '') +
      (tx.balance !== null && tx.balance !== undefined ? `• *Avail Bal:* ${sym}${formatAmount(tx.balance, tx.currency)}\n` : '') +
      (tx.notes && tx.notes !== tx.entity_person ? `• *Notes:* _${tx.notes}_\n` : '');

    if (reconciliation?.matched) {
      reply += `\n🎯 *Automated Analysis:* Reconciled & settled bill reminder *(ID: #${reconciliation.reminderId} - ${reconciliation.reminderTitle})*!\n`;
    }

    reply += `\n_Tip: Type /balance for full balance sheet or /expenses for recent entries._`;
    await sendTelegramMessage(token, chatId, reply);
    return c.json({ ok: true });
  }

  // 2. Automatic Event / Reminder / Life Log Detection
  const isQuestion = trimmedText.endsWith('?') || /^(what|who|when|where|why|how|is|are|did|can|could|do|does|will|show|list|summarize|tell me|give me|check|find)\b/i.test(trimmedText);
  const isEventStatement = !isQuestion && (
    /^(i attended|attended|went to|visited|had lunch with|had dinner with|had a meeting with|met with|flying to|flight to|booked|participated in)/i.test(trimmedText) ||
    /^(today|yesterday|tomorrow)\s+(i|we|there is|there was|i'm|i am)\b/i.test(trimmedText) ||
    /^(remind me|reminder|set a reminder|remember to|don't forget|dont forget)\b/i.test(trimmedText) ||
    /\b(everyday|every day|daily reminder)\b/i.test(trimmedText) ||
    /\b(doctor appointment|dentist appointment|meeting at|sync at|call with)\b/i.test(trimmedText)
  );

  if (isEventStatement) {
    const { events } = await extractAndLogEvent(c.env, trimmedText, username);
    if (events && events.length > 0) {
      let reply = '';
      if (events.length === 1) {
        const event = events[0];
        const isRem = event.category === 'REMINDER';
        reply = 
          `${isRem ? '⏰ *Reminder Logged:*' : '✅ *Event Logged:*'}\n` +
          `📌 *${event.title}* (ID: \`#${event.id}\`)\n` +
          `🏷️ *Category:* \`${event.category}\`\n` +
          `📅 *Date:* \`${event.event_date}\`\n` +
          (event.location ? `📍 *Location:* ${event.location}\n` : '') +
          (event.entity_person ? `👤 *With:* ${event.entity_person}\n` : '') +
          (event.details ? `📝 *Notes:* _${event.details}_\n` : '') +
          `\n_Type /today to view your agenda, or ask any question!_`;
      } else {
        const items = events.map((ev, i) => `*${i + 1}.* 📌 *${ev.title}* (ID: \`#${ev.id}\`) — \`${ev.event_date}\` [${ev.category}]`).join('\n');
        reply = `✅ *Logged ${events.length} Items:*\n\n${items}\n\n_Type /today to view your agenda, or ask any question!_`;
      }
      await sendTelegramMessage(token, chatId, reply);
      return c.json({ ok: true });
    }
  }

  // Natural Language Question via Edge RAG with conversational multi-turn memory
  try {
    const result = await executeRagQuery(c.env, text, username, chatId);
    let reply = `🌱 *LifeTrace AI:*\n\n${result.answer}`;
    if (result.sources && result.sources.length > 0) {
      reply += `\n\n📌 _Sources: ${result.sources.join(', ')}_`;
    }
    await sendTelegramMessage(token, chatId, reply);
  } catch (err) {
    await sendTelegramMessage(token, chatId, `⚠️ Error processing request: ${err}`);
  }

  return c.json({ ok: true });
});

// Manual Telegram Digest Trigger
app.post('/api/v1/telegram/publish-digest', async (c) => {
  const token = c.env.TELEGRAM_BOT_TOKEN;
  const chatId = c.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    return c.json({ error: 'TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be configured' }, 400);
  }

  const username = c.req.query('username') || c.env.DEFAULT_USER || 'default_user';
  const todayStr = getTodayDateStr(c.env.USER_TIMEZONE);

  const digestData = await getDailyDigestData(c.env, username, todayStr);
  const msg = formatEventsForDigest(todayStr, username, digestData);
  const delivery = await sendTelegramMessage(token, chatId, msg);

  return c.json({
    today_events_count: digestData.todayEvents.length,
    reminders_count: digestData.reminders.length,
    upcoming_events_count: digestData.upcomingEvents.length,
    today_expenses_count: digestData.todayExpenses.length,
    delivery,
  });
});

// --- Scheduled Cron Handler (Automated Daily Morning Telegram Briefing) ---
export default {
  fetch: app.fetch,

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    console.log('⏰ Cloudflare Scheduled Cron triggered at:', new Date().toISOString());
    const token = env.TELEGRAM_BOT_TOKEN;
    const chatId = env.TELEGRAM_CHAT_ID;
    if (!token || !chatId) {
      console.warn('Skipping scheduled briefing: Telegram credentials not bound.');
      return;
    }

    const username = env.DEFAULT_USER || 'default_user';
    const todayStr = getTodayDateStr(env.USER_TIMEZONE);

    const digestData = await getDailyDigestData(env, username, todayStr);
    const msg = formatEventsForDigest(todayStr, username, digestData);
    ctx.waitUntil(sendTelegramMessage(token, chatId, msg));
  },
};
