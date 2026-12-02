/**
 * Messages that both the App Router client bundle and the man page script show: the palette,
 * reading preferences, shortcuts, contents and result kinds. The message is its English text, which is also
 * what the code writes, so English costs no catalog bytes. A leading `context` + U+0004 tells apart two
 * messages whose English is the same but whose translations differ. Command names, flags, keys and code
 * are not translated. This list is for types and tests; no bundle imports it.
 */
export const common = [
  '{count, plural, one {# page} other {# pages}}',

  'Language',

  'Copy link',
  'Copy',
  'Bookmark {citation}',
  'Bookmark: {citation} (m)',

  '{count, plural, one {# option} other {# options}}',

  'on all three',
  // Translator note: {systems} is the operating-system names (GNU/Linux, FreeBSD, macOS) joined by the language's own list word ('or'); the result becomes {words} in '{flag}: {words}.'.
  'not on {systems}',
  // Translator note: {systems} is the operating-system names joined by the language's own list word ('and').
  'differs on {systems}',
  'unknown on {systems}',

  'just now',

  'Loading…',
  'Loading',
  'Theme: {mode} (d)',
  'Theme: {mode}.',

  'system',
  'light',
  'dark',

  'On this page',
  'Contents',
  'Table of contents',
  'Close',
  'Jump to a section in this man page.',

  'Command palette',
  'Command palette input',
  'Search man pages…',
  'Command palette results',
  'Searching',
  'Searching…',
  '{count, plural, one {# result} other {# results}}',
  'No matches',
  'No matches.',
  'Search failed.',
  'Actions',
  'Headings',
  'Search: {query}',
  'Go to section {section}',
  'Toggle theme',
  'Cycle: system → light → dark',
  'Go home',
  'Clear recent history',
  'Bookmarked',
  'navigate',
  'open',
  'close',
  '> actions · # headings · @distro',

  'flag',
  'task',
  'definition',
  'directive',
  'environment',
  'file',
  'errno',
  'subcommand',
  'shell',
  'command',
  'system call',
  'function',
  'device',
  'file format',
  'concept',
  'kernel',
  'page',

  'Reading preferences',
  'How the manual is set on every page.',
  'Close reading preferences, Esc',
  'Default distro',
  'Font size',
  'Reset to defaults',

  'Keyboard shortcuts',
  // Translator note: {key} is the Esc keycap, drawn as an element.
  'Press {key} to close.',
  'Close keyboard shortcuts, Esc',
  'Navigation',
  'shortcuts.g.search\u0004Search',
  'Page',
  'Man Page',
  'Jump to recent pages on Home',
  'Scroll to top',
  'Open command palette',
  'Focus search (find, on a man page)',
  'Toggle sidebar',
  'Cycle theme',
  'Show keyboard shortcuts',
  'Find in page',
  'Next, previous match',
  'Scroll down, up',
  'Top, bottom',
  'Previous, next section',
  'Toggle bookmark',
  'Open reading preferences',
  'Next find match (in find)',
  'Previous find match (in find)',
] as const

export type CommonKey = (typeof common)[number]
