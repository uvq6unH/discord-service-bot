/**
 * ticketTranscript.js — Fetches bounded ticket message history and builds a dark
 * Discord-styled standalone HTML transcript with strict HTML escaping (XSS-safe).
 */

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatUtcPlus7(tsMs) {
  const ms = Number(tsMs);
  if (!Number.isFinite(ms)) return '';
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(ms)) + ' (UTC+7)';
  } catch {
    return new Date(ms).toISOString();
  }
}

/**
 * Paginate channel.messages.fetch up to `maxMessages` (default 500) and sort oldest → newest.
 */
export async function fetchTicketMessages(channel, maxMessages = 500) {
  if (!channel?.messages?.fetch) return [];
  const cap = Math.max(1, Math.min(500, Number(maxMessages) || 500));
  const collected = [];
  let beforeId;

  while (collected.length < cap) {
    const batchLimit = Math.min(100, cap - collected.length);
    const batch = await channel.messages.fetch({
      limit: batchLimit,
      ...(beforeId ? { before: beforeId } : {}),
    }).catch(() => null);

    if (!batch || typeof batch.values !== 'function') break;
    const arr = [...batch.values()];
    if (arr.length === 0) break;

    collected.push(...arr);
    beforeId = arr[arr.length - 1]?.id;
    if (arr.length < batchLimit || !beforeId) break;
  }

  return collected
    .slice(0, cap)
    .sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));
}

function getSafeHttpUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function buildTicketTranscriptHtml({
  guildName = 'Discord Server',
  channelName = 'ticket',
  openerId = '',
  closedByTag = 'Staff',
  messages = [],
  generatedAt = new Date().toISOString(),
} = {}) {
  const safeMsgs = Array.isArray(messages) ? messages : [];

  const rowsHtml = safeMsgs.map((m) => {
    const authorTag = escapeHtml(m?.author?.tag ?? m?.author?.username ?? 'Unknown User');
    const isBotBadge = m?.author?.bot ? '<span class="badge">BOT</span>' : '';
    const timeStr = escapeHtml(formatUtcPlus7(m?.createdTimestamp));
    const contentHtml = m?.content
      ? `<div class="content">${escapeHtml(m.content).replaceAll('\n', '<br>')}</div>`
      : '';

    const embeds = Array.isArray(m?.embeds) ? m.embeds : [];
    const embedsHtml = embeds.map((emb) => {
      const title = emb?.title ? `<div class="embed-title">${escapeHtml(emb.title)}</div>` : '';
      const desc = emb?.description ? `<div class="embed-desc">${escapeHtml(emb.description).replaceAll('\n', '<br>')}</div>` : '';
      return title || desc ? `<div class="embed">${title}${desc}</div>` : '';
    }).join('');

    const rawAttachments = m?.attachments
      ? (typeof m.attachments.values === 'function' ? [...m.attachments.values()] : Array.isArray(m.attachments) ? m.attachments : [])
      : [];
    const attHtml = rawAttachments.map((att) => {
      const safeUrl = getSafeHttpUrl(att?.url);
      if (!safeUrl) return '';
      const safeName = escapeHtml(att?.name || 'attachment');
      return `<div class="att">📎 <a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${safeName}</a></div>`;
    }).join('');

    return `
      <div class="msg">
        <div class="meta">
          <span class="author">${authorTag}</span>${isBotBadge}
          <span class="ts">${timeStr}</span>
        </div>
        ${contentHtml}${embedsHtml}${attHtml}
      </div>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Ticket Transcript — #${escapeHtml(channelName)}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #1e1f22; color: #dbdee1; line-height: 1.5; }
    .header { background: #2b2d31; border-bottom: 1px solid #3f4147; padding: 20px 28px; }
    .header h1 { margin: 0 0 8px; font-size: 20px; color: #ffffff; }
    .header .grid { display: flex; flex-wrap: wrap; gap: 18px; font-size: 13px; color: #b5bac1; }
    .list { max-width: 960px; margin: 20px auto; padding: 0 20px 40px; }
    .msg { padding: 10px 14px; border-bottom: 1px solid #2b2d31; }
    .msg:hover { background: #2b2d31; border-radius: 6px; }
    .meta { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
    .author { font-weight: 600; color: #ffffff; }
    .badge { background: #5865f2; color: #fff; font-size: 10px; padding: 1px 5px; border-radius: 3px; font-weight: 700; }
    .ts { font-size: 12px; color: #949ba4; }
    .content { white-space: normal; word-break: break-word; }
    .embed { margin-top: 6px; padding: 8px 12px; border-left: 4px solid #5865f2; background: #2b2d31; border-radius: 4px; }
    .embed-title { font-weight: 600; color: #fff; margin-bottom: 4px; }
    .embed-desc { font-size: 14px; color: #dbdee1; }
    .att { margin-top: 6px; font-size: 13px; }
    .att a { color: #00a8fc; text-decoration: none; }
    .att a:hover { text-decoration: underline; }
    .empty { color: #949ba4; padding: 24px 0; text-align: center; }
  </style>
</head>
<body>
  <header class="header">
    <h1>📜 Ticket Transcript — #${escapeHtml(channelName)}</h1>
    <div class="grid">
      <div><strong>Server:</strong> ${escapeHtml(guildName)}</div>
      <div><strong>Opener ID:</strong> ${escapeHtml(openerId || 'N/A')}</div>
      <div><strong>Closed by:</strong> ${escapeHtml(closedByTag)}</div>
      <div><strong>Messages:</strong> ${safeMsgs.length}</div>
      <div><strong>Generated:</strong> ${escapeHtml(formatUtcPlus7(new Date(generatedAt).getTime()))}</div>
    </div>
  </header>
  <main class="list">
    ${rowsHtml || '<div class="empty">Không có tin nhắn nào trong ticket này.</div>'}
  </main>
</body>
</html>`;
}
