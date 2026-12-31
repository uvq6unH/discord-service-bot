export const AUTO_DEFER_COMMAND_TYPES = new Set([
  'help', 'warnings', 'clearwarns', 'rank', 'leaderboard', 'balance', 'daily', 'economyleaderboard',
  'blackjack', 'poker', 'coinflip', 'dice', 'slots', 'taixiu', 'lolquiz', 'duolingo'
]);

export const EPHEMERAL_AUTO_DEFER_COMMAND_TYPES = new Set([
  'warnings', 'clearwarns'
]);
