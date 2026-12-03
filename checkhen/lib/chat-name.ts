import type { Prisma } from '@prisma/client';
import { generateUniqueAnonymousName } from './anonymousNames';
import { instructorEmails } from './instructor';

/** The longest chat name a student may choose. Generated names are shorter. */
export const MAX_CHAT_NAME = 32;

// Control, format, private-use, and unassigned characters. A zero-width joiner is
// allowed: emoji sequences use it. (RegExp, not a literal: the compile target predates /u.)
const INVISIBLE = new RegExp('(?!\\u200D)[\\p{Cc}\\p{Cf}\\p{Co}\\p{Cn}]', 'u');
// A name needs at least one letter, number, symbol, or punctuation mark to be seen.
const VISIBLE = new RegExp('[\\p{L}\\p{N}\\p{S}\\p{P}]', 'u');

/** A chosen chat name was refused. The message is safe to show the student. */
export class ChatNameError extends Error {}

/**
 * Trim and collapse spaces. Refuse an empty or long name and invisible characters.
 * Words are not filtered: the student is told who sees the name.
 */
export function normalizeChatName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ChatNameError('Enter a chat name');
  }
  const name = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!name) {
    throw new ChatNameError('Enter a chat name');
  }
  if (INVISIBLE.test(name) || !VISIBLE.test(name)) {
    throw new ChatNameError('Use letters, numbers, spaces, and punctuation only');
  }
  // Counted in code points: a joined emoji such as a family uses several.
  if (Array.from(name).length > MAX_CHAT_NAME) {
    throw new ChatNameError(`Use ${MAX_CHAT_NAME} characters or fewer`);
  }
  return name;
}

/** Comparison key: names that differ only in case or spacing are the same name. */
export function chatNameKey(name: string): string {
  return name.normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

/** A made-up name that no name in use matches, ignoring case and spacing. */
export function madeUpChatName(inUse: string[]): string {
  const keys = new Set(inUse.map(chatNameKey));
  let name = generateUniqueAnonymousName(inUse);
  // A chosen name may match a made-up one in another case, such as "swift panda".
  for (let attempt = 0; attempt < 100 && keys.has(chatNameKey(name)); attempt++) {
    name = generateUniqueAnonymousName(inUse);
  }
  // Still taken after every attempt: number it until it is free.
  const base = name;
  for (let counter = 2; keys.has(chatNameKey(name)); counter++) {
    name = `${base} ${counter}`;
  }
  return name;
}

/**
 * Names nobody may choose in this course: "Instructor", and the real names and
 * nicknames of everyone on its roster or staff and of the deployment's instructors.
 * They stop one person from posting as another.
 */
export async function reservedChatNames(
  tx: Prisma.TransactionClient,
  courseId: string
): Promise<Set<string>> {
  const users = await tx.user.findMany({
    where: {
      OR: [
        { rosterEntries: { some: { courseId } } },
        { staffOf: { some: { courseId } } },
        { email: { in: instructorEmails() } },
      ],
    },
    select: { name: true, displayName: true },
  });
  const names = new Set([chatNameKey('Instructor')]);
  for (const user of users) {
    for (const name of [user.name, user.displayName]) {
      if (name?.trim()) {
        names.add(chatNameKey(name));
      }
    }
  }
  return names;
}

/**
 * The chat name this student last chose in this course, in any of its sessions.
 * An instructor's reset ends the choice, so the next session gets a made-up name.
 */
export async function chosenChatName(
  tx: Prisma.TransactionClient,
  courseId: string,
  userId: string
): Promise<string | null> {
  const latest = await tx.participationEvent.findFirst({
    where: { courseId, userId, kind: 'CHAT_NAME_CHANGED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  const payload = (latest?.payload ?? {}) as Record<string, unknown>;
  return latest && payload.reset !== true && typeof payload.anonymousName === 'string'
    ? payload.anonymousName
    : null;
}

/** The one refusal for a name in use or reserved, so it reveals no roster names. */
export const NAME_UNAVAILABLE = 'That name is not available. Choose another.';
