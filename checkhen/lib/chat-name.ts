import type { Prisma } from '@prisma/client';
import { generateUniqueAnonymousName } from './anonymousNames';
import { instructorEmails } from './instructor';

/** The longest chat name a student may choose. Generated names are shorter. */
export const MAX_CHAT_NAME = 32;

// RegExp objects, not literals: the compile target predates the /u flag.
// The parts of an emoji that are invisible on their own: a variation selector or a
// skin-tone modifier after a character, and a joiner between two pictographs.
const EMOJI_PARTS = new RegExp(
  '(?<=\\p{Extended_Pictographic}[\\uFE0F\\p{Emoji_Modifier}]*)\\u200D(?=\\p{Extended_Pictographic})|(?<=\\S)[\\uFE0E\\uFE0F]',
  'gu'
);
// Control, format, private-use, unassigned, lone-surrogate, and default-ignorable
// characters, such as a right-to-left override, a lone joiner, or a Hangul filler.
const INVISIBLE = new RegExp(
  '[\\p{Cc}\\p{Cf}\\p{Co}\\p{Cn}\\p{Cs}\\p{Default_Ignorable_Code_Point}]',
  'u'
);
// A name needs a letter, number, symbol, or punctuation mark that draws something.
// U+2800 is a blank braille pattern.
const VISIBLE = new RegExp('[\\p{L}\\p{N}\\p{S}\\p{P}]', 'u');
const BLANK_BRAILLE = /\u2800/g;
const IGNORABLE = new RegExp('\\p{Default_Ignorable_Code_Point}', 'gu');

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
  if (
    INVISIBLE.test(name.replace(EMOJI_PARTS, '')) ||
    !VISIBLE.test(name.replace(BLANK_BRAILLE, ''))
  ) {
    throw new ChatNameError('Use letters, numbers, spaces, and punctuation only');
  }
  // Counted in code points: a joined emoji such as a family uses several.
  if (Array.from(name).length > MAX_CHAT_NAME) {
    throw new ChatNameError(`Use ${MAX_CHAT_NAME} characters or fewer`);
  }
  return name;
}

/**
 * Comparison key: names that differ only in case, spacing, or invisible characters
 * are the same name.
 */
export function chatNameKey(name: string): string {
  // Normalized again after stripping: an ignorable between a letter and its accent
  // would otherwise leave them uncombined.
  return name
    .normalize('NFC')
    .replace(IGNORABLE, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase();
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
 * nicknames of everyone on its active roster or staff and of the deployment's instructors.
 * They stop one person from posting as another.
 */
export async function reservedChatNames(
  tx: Prisma.TransactionClient,
  courseId: string
): Promise<Set<string>> {
  const users = await tx.user.findMany({
    where: {
      OR: [
        { rosterEntries: { some: { courseId, active: true } } },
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
