const MAX_SERVER_CHAT_LENGTH = 100;
const SERVER_CHAT_INTERVAL_MS = 1100;
const sendQueues = new WeakMap();

function cleanServerChat(message) {
  return String(message ?? "")
    .replace(/\u00a7[0-9a-fk-or]/gi, "")
    .replace(/[\u0000-\u0020\u007f]+/g, " ")
    .replace(/\u00a7/g, "")
    .trim();
}

function splitServerChat(prefix, message) {
  const command = cleanServerChat(prefix);
  const content = cleanServerChat(message);
  const leadingText = command ? `${command} ` : "";
  const contentLimit = MAX_SERVER_CHAT_LENGTH - leadingText.length;
  if (!content || contentLimit < 2) return [];

  const messages = [];
  let remaining = content;
  while (remaining.length > contentLimit) {
    let end = contentLimit;
    // Do not split a supplementary Unicode character between packets.
    const previous = remaining.charCodeAt(end - 1);
    const next = remaining.charCodeAt(end);
    if (
      previous >= 0xd800 &&
      previous <= 0xdbff &&
      next >= 0xdc00 &&
      next <= 0xdfff
    ) {
      end--;
    }

    const wordBreak = remaining.lastIndexOf(" ", end);
    if (wordBreak > 0) end = wordBreak;
    messages.push(leadingText + remaining.slice(0, end));
    remaining = remaining.slice(end).trimStart();
  }
  if (remaining) messages.push(leadingText + remaining);
  return messages;
}

function reportSendFailure(api, error) {
  try {
    api.debugLog?.(`[BWU] Server chat send failed: ${error?.message ?? error}`);
  } catch {
    // Logging must not turn a handled network failure into a rejected task.
  }
}

function sendServerChat(api, prefix, message, { isActive = () => true } = {}) {
  const messages = splitServerChat(prefix, message);
  if (messages.length === 0) return Promise.resolve(false);

  let queue = sendQueues.get(api);
  if (!queue) {
    queue = { tail: Promise.resolve(), lastSentAt: null };
    sendQueues.set(api, queue);
  }

  const pending = queue.tail.then(async () => {
    for (const packet of messages) {
      if (!isActive()) return false;
      const waitMs =
        queue.lastSentAt === null
          ? 0
          : SERVER_CHAT_INTERVAL_MS - (Date.now() - queue.lastSentAt);
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      if (!isActive()) return false;
      const sent = await api.sendChatToServer(packet);
      if (sent === false) return false;
      queue.lastSentAt = Date.now();
    }
    return true;
  });

  const result = pending.catch((error) => {
    reportSendFailure(api, error);
    return false;
  });
  queue.tail = result;
  return result;
}

module.exports = {
  MAX_SERVER_CHAT_LENGTH,
  SERVER_CHAT_INTERVAL_MS,
  cleanServerChat,
  splitServerChat,
  sendServerChat,
};
