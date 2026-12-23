export function normalizeInlineCodeFences(text: string) {
  if (!text || typeof text !== 'string') return text;
  try {
    return text.replace(/```[ \t]*([^\n\r]+?)[ \t]*```/g, '`$1`');
  } catch {
    return text;
  }
}

export function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Removes Codex's outer plan transport envelope while preserving its Markdown.
 * The closing tag is optional because streamed plans expose the opening tag
 * before the complete response arrives.
 */
export function stripProposedPlanEnvelope(text: string) {
  if (!text || typeof text !== 'string') return text;

  const openingTag = /^\s*<proposed_plan>[ \t]*(?:\r?\n)?/i;
  if (!openingTag.test(text)) return text;

  const withoutOpeningTag = text.replace(openingTag, '');
  return withoutOpeningTag.replace(/(?:\r?\n)?[ \t]*<\/proposed_plan>\s*$/i, '');
}

/**
 * A PR drive's background worker ends its replies with a block for Codey to
 * read (shared/skills: a `<codey-deploy-status>` JSON report or a
 * `<codey-pr-status>` line), and so does a session 全面贯彻 opened for a work
 * item (`<plan-item>`, codey's src/workbench-plan-runs.mjs). Markdown runs
 * that together with the prose, so it is shown as a code block instead; one
 * already inside a fence stays as is.
 */
const WORKER_STATUS_BLOCK = /(^|\n)[ \t]*(<codey-deploy-status>[\s\S]*?<\/codey-deploy-status>|<plan-item>[\s\S]*?<\/plan-item>|<codey-pr-status\b[^>\n]*>[^\n]*?<\/codey-pr-status>)[ \t]*(?=\r?\n|$)/g;

export function fenceWorkerStatusBlocks(text: string) {
  if (!text || typeof text !== 'string' || !/<(?:codey-|plan-item>)/.test(text)) return text;
  return text.replace(WORKER_STATUS_BLOCK, (match, lead: string, block: string, offset: number) => {
    const fencesBefore = text.slice(0, offset).match(/^[ \t]*```/gm)?.length ?? 0;
    if (fencesBefore % 2 === 1) return match;
    return `${lead}\n${'```'}text\n${block.trim()}\n${'```'}\n`;
  });
}

export function formatUsageLimitText(text: string) {
  try {
    if (typeof text !== 'string') return text;
    return text.replace(/Claude AI usage limit reached\|(\d{10,13})/g, (match, ts) => {
      let timestampMs = parseInt(ts, 10);
      if (!Number.isFinite(timestampMs)) return match;
      if (timestampMs < 1e12) timestampMs *= 1000;
      const reset = new Date(timestampMs);

      const timeStr = new Intl.DateTimeFormat(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(reset);

      const offsetMinutesLocal = -reset.getTimezoneOffset();
      const sign = offsetMinutesLocal >= 0 ? '+' : '-';
      const abs = Math.abs(offsetMinutesLocal);
      const offH = Math.floor(abs / 60);
      const offM = abs % 60;
      const gmt = `GMT${sign}${offH}${offM ? ':' + String(offM).padStart(2, '0') : ''}`;
      const tzId = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const cityRaw = tzId.split('/').pop() || '';
      const city = cityRaw
        .replace(/_/g, ' ')
        .toLowerCase()
        .replace(/\b\w/g, (char) => char.toUpperCase());
      const tzHuman = city ? `${gmt} (${city})` : gmt;

      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const dateReadable = `${reset.getDate()} ${months[reset.getMonth()]} ${reset.getFullYear()}`;

      return `Claude usage limit reached. Your limit will reset at **${timeStr} ${tzHuman}** - ${dateReadable}`;
    });
  } catch {
    return text;
  }
}
