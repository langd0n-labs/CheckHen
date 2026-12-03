import { ChatNameError, chatNameKey, madeUpChatName, normalizeChatName } from '@/lib/chat-name';

it('trims and collapses spaces in a chosen name', () => {
  expect(normalizeChatName('  Night   Owl \t')).toBe('Night Owl');
});

it('allows emoji, including joined emoji sequences', () => {
  expect(normalizeChatName('Owl 🦉')).toBe('Owl 🦉');
  expect(normalizeChatName('Fam 👨‍👩‍👧')).toBe('Fam 👨‍👩‍👧');
  expect(normalizeChatName('❤️ Owl')).toBe('❤️ Owl');
  expect(normalizeChatName('👍🏽 Owl')).toBe('👍🏽 Owl');
});

it.each([
  ['an empty name', '   '],
  ['a non-string', 42],
  ['a right-to-left override', 'Owl‮wol'],
  ['a control character', 'Owl\u0007'],
  ['a name over 32 characters', 'x'.repeat(33)],
  ['only a zero-width joiner', '\u200D'],
  ['a joiner between letters', 'Ni\u200Dght'],
  ['a Hangul filler', 'Owl\u3164'],
  ['only a blank braille pattern', '\u2800\u2800'],
  ['a lone surrogate', 'Owl\uD83E'],
])('refuses %s', (_label, raw) => {
  expect(() => normalizeChatName(raw)).toThrow(ChatNameError);
});

it('counts characters, not UTF-16 units, toward the limit', () => {
  expect(normalizeChatName('🦉'.repeat(32))).toBe('🦉'.repeat(32));
});

it('compares names without case, spacing, or invisible differences', () => {
  expect(chatNameKey(' Swift  PANDA ')).toBe(chatNameKey('swift panda'));
  expect(chatNameKey('Swi\u200Bft Pan\u00ADda')).toBe(chatNameKey('Swift Panda'));
  // An invisible character between a letter and its accent.
  expect(chatNameKey('Jose\u200B\u0301')).toBe(chatNameKey('Jos\u00E9'));
});

it('makes up a name that no name in use matches, ignoring case', () => {
  const random = jest.spyOn(Math, 'random');
  // First draw: adjective 0, animal 0 (Admiring Panda), taken in lower case. Then a free one.
  random.mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(0.5).mockReturnValueOnce(0.5);
  const name = madeUpChatName(['admiring panda']);
  random.mockRestore();
  expect(chatNameKey(name)).not.toBe('admiring panda');
});

it('numbers a made-up name when every draw is taken', () => {
  const random = jest.spyOn(Math, 'random').mockReturnValue(0);
  const name = madeUpChatName(['admiring panda']);
  random.mockRestore();
  expect(name).toBe('Admiring Panda 2');
});
