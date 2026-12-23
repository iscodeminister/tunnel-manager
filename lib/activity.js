// Activity history: an append-only JSON-lines file.

import { access, appendFile, copyFile, mkdir, open } from "fs/promises";
import path from "path";
import { clientIp } from "../auth.js";
import { LEGACY_LOG_FILE, REQUEST_LOG_FILE } from "./config.js";

const exists = file => access(file).then(() => true, () => false);

// Prepares the file: carries over a log from the old location and checks it is writable.
export async function initActivityStore() {
  await mkdir(path.dirname(REQUEST_LOG_FILE), { recursive: true });
  if (LEGACY_LOG_FILE && !(await exists(REQUEST_LOG_FILE)) && (await exists(LEGACY_LOG_FILE))) {
    await copyFile(LEGACY_LOG_FILE, REQUEST_LOG_FILE);
    console.log(`moved activity history from ${LEGACY_LOG_FILE} to ${REQUEST_LOG_FILE}`);
  }
  await appendFile(REQUEST_LOG_FILE, "");
  console.log(`activity history: ${REQUEST_LOG_FILE}`);
}

async function append(entry) {
  await mkdir(path.dirname(REQUEST_LOG_FILE), { recursive: true });
  await appendFile(REQUEST_LOG_FILE, `${JSON.stringify(entry)}\n`, "utf8");
}

/**
 * Middleware that records a change once it is answered. Handlers can add to the entry through
 * res.locals: `before` (the record as it was, so a mistake can be undone by hand), `saved` (the
 * record's content as Cloudflare stored it) and `error`.
 */
export function recordActivity(req, res, next) {
  const startedAt = Date.now();
  res.on("finish", () => {
    append({
      timestamp: new Date().toISOString(),
      ip: clientIp(req),
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
      ...(req.user?.name ? { user: req.user.name } : {}),
      body: req.body && Object.keys(req.body).length ? req.body : null,
      ...(res.locals.before ? { before: res.locals.before } : {}),
      ...(res.locals.saved ? { saved: res.locals.saved } : {}),
      ...(res.locals.error ? { error: res.locals.error } : {})
    }).catch(err => console.error("failed to write activity", err));
  });
  next();
}

export async function readRequestHistory(limit = 50) {
  let file;
  try {
    file = await open(REQUEST_LOG_FILE, "r");
    let position = (await file.stat()).size;
    const entries = [];
    let fragments = [];

    // Scan from the newest end. Join split lines before decoding UTF-8.
    function finishLine(first) {
      fragments.push(first);
      const line = Buffer.concat(fragments.reverse()).toString("utf8");
      fragments = [];
      if (!line) return;
      try {
        const entry = JSON.parse(line);
        if (entry) entries.push(entry);
      } catch {
        // Skip incomplete or malformed log lines.
      }
    }

    while (position > 0 && entries.length < limit) {
      const size = Math.min(position, 16 * 1024);
      position -= size;
      const block = Buffer.alloc(size);
      const { bytesRead } = await file.read(block, 0, size, position);
      let end = bytesRead;
      for (let index = end - 1; index >= 0 && entries.length < limit; index--) {
        if (block[index] === 10) {
          finishLine(block.subarray(index + 1, end));
          end = index;
        }
      }
      fragments.push(block.subarray(0, end));
    }
    if (entries.length < limit) finishLine(Buffer.alloc(0));
    return entries;
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  } finally {
    await file?.close();
  }
}
