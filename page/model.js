/**
 * Library loading, filtering, grouping and the export run. Pure logic: no DOM, no chrome API.
 */

import { BridgeError, BridgeUnavailableError } from './bridge-client.js';

const UNNAMED_PROJECT = 'Unnamed project';
const NOT_IN_PROJECT = 'Not in a project';
const ID_PATTERN = /^[A-Za-z0-9-]+$/;

export const CHATS_PER_PART = 500;

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

function timeOf(date) {
  return date ? date.getTime() : -Infinity;
}

function newestFirst(a, b) {
  const ta = timeOf(a.updatedAt);
  const tb = timeOf(b.updatedAt);
  if (ta === tb) return 0;
  return tb > ta ? 1 : -1;
}

function byProjectName(a, b) {
  return a.name.localeCompare(b.name);
}

function dayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function nextDayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

async function defaultCreateWriter(options) {
  const { ZipWriter } = await import('./zip.js');
  return new ZipWriter(options);
}

function uniqueChats(picked) {
  const seen = new Set();
  const chats = [];
  for (const item of picked) {
    const chat = typeof item === 'string' ? { uuid: item, projectUuid: null } : { uuid: item?.uuid, projectUuid: item?.projectUuid ?? null };
    if (typeof chat.uuid === 'string' && seen.has(chat.uuid)) continue;
    seen.add(chat.uuid);
    chats.push(chat);
  }
  return chats;
}

async function fetchChat(client, { uuid, projectUuid }) {
  if (typeof uuid !== 'string' || !ID_PATTERN.test(uuid)) {
    return { uuid, status: 'failed', error: 'Invalid id' };
  }
  try {
    const raw = await client.getConversation(uuid);
    return { uuid, status: 'ok', raw, projectUuid: projectUuid ?? raw?.project_uuid ?? raw?.project?.uuid ?? null };
  } catch (error) {
    if (error instanceof BridgeUnavailableError || error?.name === 'AbortError') throw error;
    if (error instanceof BridgeError && error.status > 0) {
      return { uuid, status: 'failed', error: `HTTP ${error.status}` };
    }
    return { uuid, status: 'failed', error: error?.message || 'Unknown error' };
  }
}

/**
 * Maps a raw claude.ai list item to the fields the page uses.
 * @param {object} raw
 * @returns {{ uuid: string, name: string, updatedAt: Date|null, createdAt: Date|null, isStarred: boolean, projectUuid: string|null }}
 */
export function toListItem(raw) {
  return {
    uuid: raw.uuid,
    name: typeof raw.name === 'string' ? raw.name : '',
    updatedAt: parseDate(raw.updated_at),
    createdAt: parseDate(raw.created_at),
    isStarred: raw.is_starred === true,
    projectUuid: raw.project_uuid || raw.project?.uuid || null,
  };
}

async function loadByMembership(client, items, concurrency, onProgress) {
  try {
    const rawProjects = await client.listProjects();
    const projects = rawProjects
      .filter((project) => project?.uuid)
      .map((project) => ({ uuid: project.uuid, name: project.name || UNNAMED_PROJECT }));
    let done = 0;
    const memberships = await mapWithConcurrency(projects, concurrency, async (project) => {
      const members = await client.listProjectConversations(project.uuid);
      done += 1;
      onProgress?.({ step: 'membership', done, total: projects.length });
      return members;
    });
    const projectOf = new Map();
    memberships.forEach((members, index) => {
      for (const raw of members) {
        if (raw?.uuid) projectOf.set(raw.uuid, projects[index].uuid);
      }
    });
    const conversations = items.map((item) =>
      projectOf.has(item.uuid) ? { ...item, projectUuid: projectOf.get(item.uuid) } : item,
    );
    return { conversations, projects, projectsKnown: true };
  } catch {
    return null;
  }
}

async function loadByItemProjects(client, items, concurrency, onProgress) {
  const ids = [...new Set(items.map((item) => item.projectUuid).filter(Boolean))];
  if (ids.length === 0) return null;
  let done = 0;
  const projects = await mapWithConcurrency(ids, concurrency, async (uuid) => {
    let name = UNNAMED_PROJECT;
    try {
      const raw = await client.getProject(uuid);
      name = raw?.name || UNNAMED_PROJECT;
    } catch {
      name = UNNAMED_PROJECT;
    }
    done += 1;
    onProgress?.({ step: 'names', done, total: ids.length });
    return { uuid, name };
  });
  return { conversations: items, projects, projectsKnown: true };
}

/**
 * Loads all chats and finds their projects. Tries the project list first, then the project ids on the
 * chat items, then falls back to a flat list. Chat list errors propagate.
 * @param {object} client BridgeClient (or compatible).
 * @param {{ concurrency?: number, onProgress?: (p: { step: string, done: number, total: number }) => void }} [options]
 * @returns {Promise<{ conversations: object[], projects: { uuid: string, name: string }[], projectsKnown: boolean }>}
 */
export async function loadLibrary(client, { concurrency = 3, onProgress } = {}) {
  const items = (await client.listConversations())
    .map(toListItem)
    .filter((item) => item.uuid);
  const byMembership = await loadByMembership(client, items, concurrency, onProgress);
  if (byMembership) return byMembership;
  const byItems = await loadByItemProjects(client, items, concurrency, onProgress);
  if (byItems) return byItems;
  return { conversations: items, projects: [], projectsKnown: false };
}

/**
 * Filters chats by title, last-updated date range (inclusive days) and starred state.
 * @param {object[]} conversations
 * @param {{ query?: string, from?: Date|null, to?: Date|null, starredOnly?: boolean }} [filters]
 * @returns {object[]}
 */
export function filterConversations(conversations, { query = '', from = null, to = null, starredOnly = false } = {}) {
  const needle = query.trim().toLowerCase();
  const hasDate = Boolean(from || to);
  const fromStart = from ? dayStart(from) : null;
  const toEnd = to ? nextDayStart(to) : null;
  return conversations.filter((item) => {
    if (needle && !item.name.toLowerCase().includes(needle)) return false;
    if (starredOnly && !item.isStarred) return false;
    if (!hasDate) return true;
    if (!item.updatedAt) return false;
    if (fromStart && item.updatedAt < fromStart) return false;
    if (toEnd && item.updatedAt >= toEnd) return false;
    return true;
  });
}

/**
 * Groups chats by project. Projects sorted by name, "Not in a project" last, only groups with chats,
 * newest chat first within a group.
 * @param {object[]} conversations
 * @param {{ uuid: string, name: string }[]} projects
 * @returns {{ projectUuid: string|null, name: string, conversations: object[] }[]}
 */
export function groupByProject(conversations, projects) {
  const names = new Map(projects.map((project) => [project.uuid, project.name]));
  const groups = new Map();
  for (const item of conversations) {
    const key = item.projectUuid ?? null;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const named = [];
  let loose = null;
  for (const [projectUuid, items] of groups) {
    items.sort(newestFirst);
    if (projectUuid === null) {
      loose = { projectUuid, name: NOT_IN_PROJECT, conversations: items };
    } else {
      named.push({ projectUuid, name: names.get(projectUuid) || UNNAMED_PROJECT, conversations: items });
    }
  }
  named.sort(byProjectName);
  return loose ? [...named, loose] : named;
}

/**
 * Runs fn over items with at most `limit` calls in flight. Results keep the input order. Once the signal
 * is aborted no new work starts and the call throws an AbortError.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @param {AbortSignal} [signal]
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, limit, fn, signal) {
  const results = new Array(items.length);
  let next = 0;
  let stop = false;
  const worker = async () => {
    while (!stop && next < items.length) {
      if (signal?.aborted) throw abortError();
      const index = next;
      next += 1;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        stop = true;
        throw error;
      }
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker);
  await Promise.all(workers);
  if (signal?.aborted) throw abortError();
  return results;
}

function exportDay(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * @param {Date} date
 * @returns {string} e.g. `beneath-chat-export-2026-12-07.zip` (local date).
 */
export function exportFileName(date) {
  return `beneath-chat-export-${exportDay(date)}.zip`;
}

/**
 * @param {Date} date
 * @param {number} part 1-based part number.
 * @param {number} partCount
 * @returns {string} The plain file name when there is one part, else e.g.
 *   `beneath-chat-export-2026-12-07-part-1-of-3.zip`.
 */
export function exportPartFileName(date, part, partCount) {
  if (partCount <= 1) return exportFileName(date);
  return `beneath-chat-export-${exportDay(date)}-part-${part}-of-${partCount}.zip`;
}

/**
 * Splits fetched chats (in pick order) into parts of up to CHATS_PER_PART. Always returns at least one part.
 * @param {object[]} results
 * @returns {object[][]}
 */
function splitIntoParts(results) {
  const partCount = Math.max(1, Math.ceil(results.length / CHATS_PER_PART));
  return Array.from({ length: partCount }, (_, index) =>
    results.slice(index * CHATS_PER_PART, (index + 1) * CHATS_PER_PART),
  );
}

/**
 * Writes one part: its conversations, the projects used in it, and its manifest.json.
 * @param {object} options
 * @param {object[]} options.entries Fetched chats of this part, in pick order.
 * @param {number} options.part 1-based part number.
 * @param {number} options.partCount
 * @param {Date} options.date
 * @param {{ uuid: string, name: string }[]} options.projects Known projects.
 * @param {string} options.extensionVersion
 * @param {(options: { date: Date }) => Promise<{ add(name: string, data: string): Promise<void>, toBlob(): Blob }>} options.createWriter
 * @returns {Promise<{ blob: Blob, manifest: object, fileName: string }>}
 */
async function writePart({ entries, part, partCount, date, projects, extensionVersion, createWriter }) {
  const writer = await createWriter({ date });
  const okEntries = entries.filter((entry) => entry.status === 'ok');
  for (const entry of okEntries) {
    await writer.add(`conversations/${entry.uuid}.json`, JSON.stringify(entry.raw));
  }
  const usedProjectUuids = new Set(okEntries.map((entry) => entry.projectUuid).filter(Boolean));
  const knownProjects = projects.filter((project) => usedProjectUuids.has(project.uuid));
  const knownUuids = new Set(knownProjects.map((project) => project.uuid));
  const unknownProjects = [...usedProjectUuids]
    .filter((uuid) => !knownUuids.has(uuid))
    .map((uuid) => ({ uuid, name: UNNAMED_PROJECT }));
  const manifest = {
    format: 'beneath-chat-export',
    formatVersion: 1,
    source: 'claude',
    exportedAt: date.toISOString(),
    extensionVersion,
    ...(partCount > 1 ? { part, partCount } : {}),
    projects: [...knownProjects, ...unknownProjects].map((project) => ({ uuid: project.uuid, name: project.name })),
    conversations: entries.map((entry) =>
      entry.status === 'ok'
        ? { uuid: entry.uuid, file: `conversations/${entry.uuid}.json`, projectUuid: entry.projectUuid, status: 'ok' }
        : { uuid: entry.uuid, file: null, projectUuid: null, status: 'failed', error: entry.error },
    ),
  };
  await writer.add('manifest.json', JSON.stringify(manifest, null, 2));
  return { blob: writer.toBlob(), manifest, fileName: exportPartFileName(date, part, partCount) };
}

/**
 * Fetches the picked chats and packs them into one ZIP per part of up to CHATS_PER_PART chats. Each part has its
 * own manifest.json. Chat failures are recorded in the manifest. Unavailable bridge and abort errors stop the export.
 * @param {object} options
 * @param {object} options.client BridgeClient (or compatible).
 * @param {(string|{ uuid: string, projectUuid?: string|null })[]} options.picked Chats in display order: list items or uuids.
 * @param {{ uuid: string, name: string }[]} options.projects Known projects.
 * @param {string} options.extensionVersion
 * @param {AbortSignal} [options.signal]
 * @param {(p: { done: number, total: number, failed: number }) => void} [options.onProgress]
 * @param {number} [options.concurrency=3]
 * @param {() => Date} [options.now]
 * @param {(options: { date: Date }) => Promise<{ add(name: string, data: string): Promise<void>, toBlob(): Blob }>} [options.createWriter]
 * @returns {Promise<{ parts: { blob: Blob, manifest: object, fileName: string }[], failedCount: number }>}
 *   One entry per ZIP file, in part order. `failedCount` counts failed chats across all parts.
 */
export async function runExport({
  client,
  picked,
  projects,
  extensionVersion,
  signal,
  onProgress,
  concurrency = 3,
  now = () => new Date(),
  createWriter = defaultCreateWriter,
}) {
  const date = now();
  const chats = uniqueChats(picked);
  const total = chats.length;
  let done = 0;
  let failedCount = 0;
  const results = await mapWithConcurrency(
    chats,
    concurrency,
    async (chat) => {
      const entry = await fetchChat(client, chat);
      done += 1;
      if (entry.status === 'failed') failedCount += 1;
      onProgress?.({ done, total, failed: failedCount });
      return entry;
    },
    signal,
  );
  const slices = splitIntoParts(results);
  const parts = [];
  for (const [index, entries] of slices.entries()) {
    parts.push(
      await writePart({
        entries,
        part: index + 1,
        partCount: slices.length,
        date,
        projects,
        extensionVersion,
        createWriter,
      }),
    );
  }
  return { parts, failedCount };
}
