import type { ChatAttachment } from '@/shared/types';

/**
 * The attachments of a message from a shared session's page. The Portal names
 * them in a `<files_input>` block inside the message's
 * `<codey-session-message>` envelope (codey src/message-service.mjs), the one
 * the node writes for its own attachments. Claude's and Codex's history hand
 * them back as files already; a live turn and Antigravity's history still carry
 * the block, which is read here the same way as on the node
 * (server/shared/image-attachments.ts `parseFilesInputTag`).
 */

const ENVELOPE_START = '<codey-session-message';
const FILES_INPUT_BLOCK = /\s*<files_input>([\s\S]*?)<\/files_input>\s*/g;
const FILE_LINE = /^\d+\.\s+(.+?)(?:\s+\(original name: ([^)]*)\))?\s*$/;
const IMAGE_FILE = /\.(?:jpe?g|png|gif|webp)$/i;

/** An enveloped message without its attachment block, and the files the block names; any other text is returned as it is. */
export function splitSessionMessageFiles(content: string): { text: string; files: ChatAttachment[] } {
  if (!content.trimStart().startsWith(ENVELOPE_START) || !content.includes('<files_input>')) {
    return { text: content, files: [] };
  }
  // Only the last block carries attachments: an earlier one is what the sender typed.
  const block = [...content.matchAll(FILES_INPUT_BLOCK)].pop();
  if (!block || block.index === undefined) {
    return { text: content, files: [] };
  }
  const files = block[1].split('\n').flatMap((line): ChatAttachment[] => {
    const entry = FILE_LINE.exec(line.trim());
    return entry ? [{ path: entry[1], ...(entry[2]?.trim() ? { name: entry[2].trim() } : {}) }] : [];
  });
  return {
    text: `${content.slice(0, block.index)}\n${content.slice(block.index + block[0].length)}`.trim(),
    files,
  };
}

/** The pictures among a message's files, which are shown rather than listed. */
export function separateImages(files: ChatAttachment[]): { images: ChatAttachment[]; others: ChatAttachment[] } {
  const isImage = (file: ChatAttachment) => IMAGE_FILE.test(file.path ?? '');
  return { images: files.filter(isImage), others: files.filter((file) => !isImage(file)) };
}
