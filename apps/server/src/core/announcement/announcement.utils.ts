import { BadRequestException } from '@nestjs/common';
import { Announcement } from '@docmost/db/types/entity.types';

export const ANNOUNCEMENT_TYPES = [
  'info',
  'success',
  'warning',
  'critical',
  'neutral',
] as const;

export const ANNOUNCEMENT_COLORS = [
  'blue',
  'green',
  'yellow',
  'red',
  'purple',
  'gray',
  'black',
] as const;

export const ANNOUNCEMENT_AUDIENCES = ['members', 'everyone'] as const;

export const ANNOUNCEMENT_LIST_STATUSES = [
  'active',
  'archived',
  'all',
] as const;

export const ANNOUNCEMENT_MAX_TITLE_LENGTH = 100;
export const ANNOUNCEMENT_MAX_TEXT_LENGTH = 500;

// The client polls every 5 minutes and filters by time itself, so it needs
// announcements that start before its next poll.
export const VISIBLE_HORIZON_MS = 10 * 60 * 1000;

export type AnnouncementStatus = 'scheduled' | 'active' | 'archived';
export type AnnouncementListStatus =
  (typeof ANNOUNCEMENT_LIST_STATUSES)[number];

type Mark =
  | { type: 'bold' | 'italic' | 'underline' }
  | { type: 'link'; attrs: { href: string } };

type TextNode = { type: 'text'; text: string; marks?: Mark[] };

export type AnnouncementContent = {
  type: 'doc';
  content: [{ type: 'paragraph'; content?: TextNode[] }];
};

const SAFE_LINK_PROTOCOLS = ['https:', 'http:', 'mailto:'];
// Mirrors the client's isSafeAnnouncementHref
const UNSAFE_HREF_CHARACTERS = /[\p{Cc}\p{Cs}]/u;
// Postgres cannot store NUL or lone surrogates in text or jsonb
// eslint-disable-next-line no-control-regex
const UNSTORABLE_CHARACTERS = /[\u0000\p{Cs}]/u;

export function isSafeAnnouncementHref(href: unknown): boolean {
  if (typeof href !== 'string') {
    return false;
  }
  const value = href.trim();
  if (UNSAFE_HREF_CHARACTERS.test(value)) {
    return false;
  }
  if (value.startsWith('/')) {
    return !value.startsWith('//') && !value.startsWith('/\\');
  }
  try {
    return SAFE_LINK_PROTOCOLS.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function invalidContent(): never {
  throw new BadRequestException('Invalid announcement message');
}

/**
 * Accepts only what the client's single-paragraph editor produces and rebuilds
 * it, so stored content never carries attributes the banner does not render.
 */
export function normalizeAnnouncementContent(raw: unknown): {
  content: AnnouncementContent;
  textContent: string;
} {
  const doc = raw as any;
  if (
    !doc ||
    doc.type !== 'doc' ||
    !Array.isArray(doc.content) ||
    doc.content.length !== 1
  ) {
    invalidContent();
  }
  const paragraph = doc.content[0];
  if (!paragraph || paragraph.type !== 'paragraph') {
    invalidContent();
  }
  if (paragraph.content !== undefined && !Array.isArray(paragraph.content)) {
    invalidContent();
  }

  const nodes: TextNode[] = [];
  for (const node of paragraph.content ?? []) {
    if (
      !node ||
      node.type !== 'text' ||
      typeof node.text !== 'string' ||
      node.text.length === 0 ||
      UNSTORABLE_CHARACTERS.test(node.text)
    ) {
      invalidContent();
    }
    if (node.marks !== undefined && !Array.isArray(node.marks)) {
      invalidContent();
    }
    const marks: Mark[] = [];
    for (const mark of node.marks ?? []) {
      let normalized: Mark;
      if (
        mark?.type === 'bold' ||
        mark?.type === 'italic' ||
        mark?.type === 'underline'
      ) {
        normalized = { type: mark.type };
      } else if (mark?.type === 'link') {
        if (!isSafeAnnouncementHref(mark.attrs?.href)) {
          throw new BadRequestException(
            'Unsupported link in announcement message',
          );
        }
        normalized = { type: 'link', attrs: { href: mark.attrs.href } };
      } else {
        invalidContent();
      }
      if (!marks.some((existing) => existing.type === normalized.type)) {
        marks.push(normalized);
      }
    }
    nodes.push(
      marks.length > 0
        ? { type: 'text', text: node.text, marks }
        : { type: 'text', text: node.text },
    );
  }

  const textContent = nodes.map((node) => node.text).join('');
  if (!textContent.trim()) {
    throw new BadRequestException('Announcement message is required');
  }
  if (textContent.length > ANNOUNCEMENT_MAX_TEXT_LENGTH) {
    throw new BadRequestException('Announcement message is too long');
  }

  const content: AnnouncementContent = {
    type: 'doc',
    content: [
      nodes.length > 0
        ? { type: 'paragraph', content: nodes }
        : { type: 'paragraph' },
    ],
  };
  return { content, textContent };
}

export function normalizeAnnouncementTitle(title: string): string {
  const value = title.trim();
  if (!value) {
    throw new BadRequestException('Announcement title is required');
  }
  if (value.length > ANNOUNCEMENT_MAX_TITLE_LENGTH) {
    throw new BadRequestException('Announcement title is too long');
  }
  if (UNSTORABLE_CHARACTERS.test(value)) {
    throw new BadRequestException('Invalid announcement title');
  }
  return value;
}

const time = (value: Date | string | null): number | null =>
  value === null ? null : new Date(value).getTime();

export function isExpired(
  a: Pick<Announcement, 'endsAt'>,
  now: number,
): boolean {
  return a.endsAt !== null && time(a.endsAt) <= now;
}

// Live: not archived and not past its end, so it shows now or later
export function isLive(
  a: Pick<Announcement, 'archivedAt' | 'endsAt'>,
  now: number,
): boolean {
  return a.archivedAt === null && !isExpired(a, now);
}

export function getAnnouncementStatus(
  a: Pick<Announcement, 'archivedAt' | 'endsAt' | 'startsAt'>,
  now: number,
): AnnouncementStatus {
  if (!isLive(a, now)) {
    return 'archived';
  }
  return time(a.startsAt) > now ? 'scheduled' : 'active';
}

export function isVisibleSoon(
  a: Pick<Announcement, 'archivedAt' | 'endsAt' | 'startsAt' | 'audience'>,
  now: number,
  publicOnly: boolean,
): boolean {
  return (
    isLive(a, now) &&
    time(a.startsAt) <= now + VISIBLE_HORIZON_MS &&
    (!publicOnly || a.audience === 'everyone')
  );
}

export type Window = { start: number; end: number | null };

export function windowsOverlap(a: Window, b: Window): boolean {
  return (
    (b.end === null || a.start < b.end) && (a.end === null || b.start < a.end)
  );
}

export function toWindow(a: Pick<Announcement, 'startsAt' | 'endsAt'>): Window {
  return { start: time(a.startsAt), end: time(a.endsAt) };
}

// The span over which the given announcements and the window show together
export function getConflictSpan(
  window: Window,
  clashes: Pick<Announcement, 'startsAt' | 'endsAt'>[],
): { from: string; to: string | null } {
  const windows = clashes.map(toWindow);
  const from = Math.max(window.start, Math.min(...windows.map((w) => w.start)));
  const clashEnd = windows.some((w) => w.end === null)
    ? null
    : Math.max(...windows.map((w) => w.end));
  const to =
    window.end === null
      ? clashEnd
      : clashEnd === null
        ? window.end
        : Math.min(window.end, clashEnd);
  return {
    from: new Date(from).toISOString(),
    to: to === null ? null : new Date(to).toISOString(),
  };
}
