import crypto from 'node:crypto';
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { sendLog } from '../../logging.js';
import { resolveMentionedUser } from '../../embeds.js';
import {
  CURRENCIES, GAME_CURRENCY, blackjackSessions, pokerSessions, createDeck, createBlackjackPlayer,
  validateGameBet, parseBetCommand, parseBet, formatCurrency, currencyMeta, normalizeCurrency,
  isCurrencyToken, playCoinflip, playDice, playSlots, buildBlackjackPayload, buildPokerPayload,
  persistGameSession, scheduleSessionExpiry, expireSession, serializeSession
} from '../../games.js';

async function startDurableGameBet({ client, guildId, userId, config, currency, bet, game, disabledMessage, reply, isInteraction, source }) {
  const store = client.stateStore;
  if (typeof store?.createPendingGameTransaction !== 'function') {
    const balance = await validateGameBet({
      client, guildId, userId, config, currency, bet, game, disabledMessage, reply, isInteraction
    });
    return balance ? { balance, opId: null } : null;
  }

  if (!config.economyEnabled || config[`${game}Enabled`] === false) {
    await reply(isInteraction ? { content: disabledMessage, ephemeral: true } : disabledMessage);
    return null;
  }

  const min = config[`${game}MinBet`] ?? config.blackjackMinBet;
  const max = config[`${game}MaxBet`] ?? config.blackjackMaxBet;
  if (!Number.isInteger(bet) || bet < min || bet > max) {
    const message = `Bet must be between ${min} and ${max}.`;
    await reply(isInteraction ? { content: message, ephemeral: true } : message);
    return null;
  }

  const opId = source?.id ? `${game}:${source.id}` : crypto.randomUUID();
  await store.createPendingGameTransaction({ guildId, opId, type: game, userId, currency, amount: bet });
  const debit = await store.debitGameTransactionAtomic(guildId, opId);
  if (!debit.ok) {
    await store.refundGameTransactionAtomic(guildId, opId).catch(() => null);
    const message = `Not enough ${currencyMeta(config, currency).name}.`;
    await reply(isInteraction ? { content: message, ephemeral: true } : message);
    return null;
  }

  return { balance: debit.user, opId };
}

/** @returns {Promise<unknown>|undefined} */
export async function handleEconomy(ctx) {
  const {
    client, config, command, source, args, isInteraction, guild, channel, user, permissions,
    reply, context, actorMember
  } = ctx;
  const _eco = new Set(['balance', 'daily', 'economyleaderboard', 'blackjack', 'poker', 'coinflip', 'dice', 'slots', 'ecoadd', 'ecoset', 'ecoremove']);
  if (!_eco.has(command.type)) return;

  if (command.type === 'balance') {
    if (!config.economyEnabled) {
      return reply(isInteraction ? { content: 'Economy is disabled.', ephemeral: true } : 'Economy is disabled.');
    }
    const targetUser = isInteraction ? source.options.getUser('target') ?? user : null;
    const target = targetUser
      ? { user: targetUser, member: await guild.members.fetch(targetUser.id).catch(() => null) }
      : await resolveMentionedUser(client, guild, args, user);
    const balance = await client.stateStore.getBalance(guild.id, target.user.id);
    return reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`${target.user.username}'s balance`)
          .setDescription(CURRENCIES.map((currency) => formatCurrency(config, currency, balance[currency] ?? 0)).join('\n'))
          .setColor(0xd8b428)
      ]
    });
  }

  if (command.type === 'daily') {
    if (!config.economyEnabled || !config.dailyEnabled) {
      return reply(isInteraction ? { content: 'Daily rewards are disabled.', ephemeral: true } : 'Daily rewards are disabled.');
    }
    const rewards = {
      silver: config.dailySilverAmount,
      gold: config.dailyGoldAmount,
      diamond: config.dailyDiamondAmount
    };
    // dailyResetUtcOffset from config (minutes, e.g. 420 = UTC+7).
    // Falls back to DAILY_RESET_UTC_OFFSET_MINUTES env var, then UTC+7.
    const utcOffset =
      Number.isFinite(config.dailyResetUtcOffset)
        ? config.dailyResetUtcOffset
        : (Number.parseInt(process.env.DAILY_RESET_UTC_OFFSET_MINUTES, 10) || 420);
    const result = await client.stateStore.claimDaily(guild.id, user.id, rewards, {
      utcOffsetMinutes: utcOffset
    });
    if (!result.claimed) {
      return reply(isInteraction ? { content: `You can claim daily again <t:${Math.floor(result.nextAt / 1000)}:R>.`, ephemeral: true } : `You can claim daily again <t:${Math.floor(result.nextAt / 1000)}:R>.`);
    }
    const claimed = CURRENCIES
      .filter((currency) => rewards[currency] > 0)
      .map((currency) => formatCurrency(config, currency, rewards[currency]))
      .join('\n') || 'No rewards configured.';
    return reply({ embeds: [new EmbedBuilder().setTitle('Daily claimed').setDescription(claimed).setColor(0x3ba55d)] });
  }

  if (command.type === 'economyleaderboard') {
    if (!config.economyEnabled) {
      return reply(isInteraction ? { content: 'Economy is disabled.', ephemeral: true } : 'Economy is disabled.');
    }
    const currency = normalizeCurrency(isInteraction ? source.options.getString('currency') : args.split(/\s+/)[0]);
    const top = await client.stateStore.getEconomyLeaderboard(guild.id, currency, 10);
    const meta = currencyMeta(config, currency);
    const description = top.length
      ? top.map((entry, index) => `${index + 1}. <@${entry.userId}> - ${formatCurrency(config, currency, entry.amount)}`).join('\n')
      : `No ${meta.name} yet.`;
    return reply({ embeds: [new EmbedBuilder().setTitle(`${meta.icon} ${meta.name} leaderboard`).setDescription(description).setColor(0xd8b428)] });
  }

  if (command.type === 'blackjack') {
    const { bet, currency } = parseBetCommand({ isInteraction, source, args });
    const started = await startDurableGameBet({
      client,
      guildId: guild.id,
      userId: user.id,
      config,
      currency,
      bet,
      game: 'blackjack',
      disabledMessage: 'Blackjack is disabled.',
      reply,
      isInteraction,
      source
    });
    if (!started) return;
    const { balance, opId } = started;
    const deck = createDeck();
    const session = {
      guildId: guild.id,
      opId,
      currency,
      bet,
      deck,
      dealer: [deck.pop(), deck.pop()],
      players: [createBlackjackPlayer(user, bet, deck, balance[currency] ?? 0)],
      activePlayerIndex: 0,
      status: 'active',
      settlementState: 'ACTIVE',
      createdAt: Date.now()
    };

    let message = null;
    try {
      const sent = await reply(buildBlackjackPayload(config, session));
      message = isInteraction ? await source.fetchReply().catch(() => null) : sent;
      if (!message?.id) {
        if (opId && typeof client.stateStore?.refundGameTransactionAtomic === 'function') {
          await client.stateStore.refundGameTransactionAtomic(guild.id, opId).catch(() => null);
        } else {
          await client.stateStore?.adjustBalance?.(guild.id, user.id, currency, bet).catch(() => null);
        }
        return;
      }
      if (opId && typeof client.stateStore?.markGameTransactionMessageCreated === 'function') {
        await client.stateStore.markGameTransactionMessageCreated(guild.id, opId, message.id).catch(() => null);
      }
      session.messageId = message.id;
      session.timeout = scheduleSessionExpiry(client, 'blackjack', blackjackSessions, message.id);
      blackjackSessions.set(message.id, session);
      if (opId && typeof client.stateStore?.activateGameSessionFromTransaction === 'function') {
        await client.stateStore.activateGameSessionFromTransaction(guild.id, opId, 'blackjack', message.id, serializeSession(session));
      } else {
        await persistGameSession(client, 'blackjack', message.id, session);
      }
    } catch (err) {
      if (message?.id) expireSession(blackjackSessions, message.id);
      if (opId && typeof client.stateStore?.refundGameTransactionAtomic === 'function') {
        await client.stateStore.refundGameTransactionAtomic(guild.id, opId).catch(() => null);
      } else {
        await client.stateStore?.adjustBalance?.(guild.id, user.id, currency, bet).catch(() => null);
      }
      throw err;
    }
    return;
  }

  if (command.type === 'poker') {
    const { bet, currency } = parseBetCommand({ isInteraction, source, args });
    const started = await startDurableGameBet({
      client,
      guildId: guild.id,
      userId: user.id,
      config,
      currency,
      bet,
      game: 'poker',
      disabledMessage: 'Poker is disabled.',
      reply,
      isInteraction,
      source
    });
    if (!started) return;
    const { balance, opId } = started;

    const deck = createDeck();
    const session = {
      guildId: guild.id,
      opId,
      userId: user.id,
      currency,
      bet,
      deck,
      hand: [deck.pop(), deck.pop(), deck.pop(), deck.pop(), deck.pop()],
      held: new Set(),
      status: 'active',
      settlementState: 'ACTIVE',
      createdAt: Date.now()
    };
    let message = null;
    try {
      const sent = await reply(buildPokerPayload(config, session));
      message = isInteraction ? await source.fetchReply().catch(() => null) : sent;
      if (!message?.id) {
        if (opId && typeof client.stateStore?.refundGameTransactionAtomic === 'function') {
          await client.stateStore.refundGameTransactionAtomic(guild.id, opId).catch(() => null);
        } else {
          await client.stateStore?.adjustBalance?.(guild.id, user.id, currency, bet).catch(() => null);
        }
        return;
      }
      if (opId && typeof client.stateStore?.markGameTransactionMessageCreated === 'function') {
        await client.stateStore.markGameTransactionMessageCreated(guild.id, opId, message.id).catch(() => null);
      }
      session.messageId = message.id;
      session.timeout = scheduleSessionExpiry(client, 'poker', pokerSessions, message.id);
      pokerSessions.set(message.id, session);
      if (opId && typeof client.stateStore?.activateGameSessionFromTransaction === 'function') {
        await client.stateStore.activateGameSessionFromTransaction(guild.id, opId, 'poker', message.id, serializeSession(session));
      } else {
        await persistGameSession(client, 'poker', message.id, session);
      }
    } catch (err) {
      if (message?.id) expireSession(pokerSessions, message.id);
      if (opId && typeof client.stateStore?.refundGameTransactionAtomic === 'function') {
        await client.stateStore.refundGameTransactionAtomic(guild.id, opId).catch(() => null);
      } else {
        await client.stateStore?.adjustBalance?.(guild.id, user.id, currency, bet).catch(() => null);
      }
      throw err;
    }
    return;
  }

  if (command.type === 'coinflip') {
    const parts = args.split(/\s+/).filter(Boolean);
    const bet = isInteraction ? source.options.getInteger('bet') : parseBet(parts[0]);
    const sideArg = isInteraction ? source.options.getString('side') : parts[1];
    const currency = GAME_CURRENCY;
    const balance = await validateGameBet({
      client,
      guildId: guild.id,
      userId: user.id,
      config,
      currency,
      bet,
      game: 'coinflip',
      disabledMessage: 'Coinflip is disabled.',
      reply,
      isInteraction
    });
    if (!balance) return;

    const game = playCoinflip(sideArg);
    // tryDebitBalance already deducted bet; on win return 2x stake, on loss do nothing
    const delta = game.outcome === 'win' ? bet * 2 : 0;
    const nextBalance = await client.stateStore.adjustBalance(guild.id, user.id, currency, delta);
    return reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(game.outcome === 'win' ? 'Coinflip - won' : 'Coinflip - lost')
          .setDescription([
            `Bet: ${formatCurrency(config, currency, bet)}`,
            `Pick: ${game.choice}`,
            `Result: ${game.result}`,
            `Balance: ${formatCurrency(config, currency, nextBalance[currency] ?? balance[currency])}`
          ].join('\n'))
          .setColor(game.outcome === 'win' ? 0x3ba55d : 0xed4245)
      ]
    });
  }

  if (command.type === 'dice') {
    const { parts, bet, currency } = parseBetCommand({ isInteraction, source, args, defaultCurrencyIndex: 2 });
    const balance = await validateGameBet({
      client,
      guildId: guild.id,
      userId: user.id,
      config,
      currency,
      bet,
      game: 'dice',
      disabledMessage: 'Dice is disabled.',
      reply,
      isInteraction
    });
    if (!balance) return;

    const target = isInteraction ? source.options.getString('prediction') : parts[1];
    const game = playDice(target);
    // tryDebitBalance already deducted bet; on win return multiplier * stake, on loss do nothing
    const delta = game.outcome === 'win' ? bet * game.multiplier : 0;
    const nextBalance = await client.stateStore.adjustBalance(guild.id, user.id, currency, delta);
    return reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(game.outcome === 'win' ? 'Dice - won' : 'Dice - lost')
          .setDescription([
            `Bet: ${formatCurrency(config, currency, bet)}`,
            `Pick: ${game.target}`,
            `Roll: ${game.roll}`,
            `Payout: ${game.outcome === 'win' ? `${game.multiplier}x` : '0x'}`,
            `Balance: ${formatCurrency(config, currency, nextBalance[currency] ?? balance[currency])}`
          ].join('\n'))
          .setColor(game.outcome === 'win' ? 0x3ba55d : 0xed4245)
      ]
    });
  }

  if (command.type === 'slots') {
    const { bet, currency } = parseBetCommand({ isInteraction, source, args });
    const balance = await validateGameBet({
      client,
      guildId: guild.id,
      userId: user.id,
      config,
      currency,
      bet,
      game: 'slots',
      disabledMessage: 'Slots is disabled.',
      reply,
      isInteraction
    });
    if (!balance) return;

    const game = playSlots();
    // tryDebitBalance already deducted bet; on win return multiplier * stake, on loss do nothing
    const delta = game.multiplier > 0 ? bet * game.multiplier : 0;
    const nextBalance = await client.stateStore.adjustBalance(guild.id, user.id, currency, delta);
    return reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(game.outcome === 'win' ? 'Slots - won' : 'Slots - lost')
          .setDescription([
            `Bet: ${formatCurrency(config, currency, bet)}`,
            `Reels: ${game.reels.join(' | ')}`,
            `Payout: ${game.multiplier}x`,
            `Balance: ${formatCurrency(config, currency, nextBalance[currency] ?? balance[currency])}`
          ].join('\n'))
          .setColor(game.outcome === 'win' ? 0x3ba55d : 0xed4245)
      ]
    });
  }

  if (['ecoadd', 'ecoset', 'ecoremove'].includes(command.type)) {
    if (!config.economyEnabled) {
      return reply(isInteraction ? { content: 'Economy is disabled.', ephemeral: true } : 'Economy is disabled.');
    }
    if (!permissions?.has(PermissionFlagsBits.ManageGuild)) {
      return reply(isInteraction ? { content: 'You need Manage Server permission.', ephemeral: true } : 'You need Manage Server permission.');
    }
    const parts = args.split(/\s+/).filter(Boolean);
    const targetUser = isInteraction ? source.options.getUser('target') : null;
    const target = targetUser
      ? { user: targetUser, member: await guild.members.fetch(targetUser.id).catch(() => null) }
      : await resolveMentionedUser(client, guild, args, user);
    const currency = normalizeCurrency(isInteraction ? source.options.getString('currency') : parts.find(isCurrencyToken) ?? 'silver');
    const amount = isInteraction ? source.options.getInteger('amount') : parseBet(parts.find((part) => /^\d+$/.test(part)));
    if (!Number.isInteger(amount) || amount < 0) {
      return reply(isInteraction ? { content: 'Amount must be a positive number.', ephemeral: true } : 'Amount must be a positive number.');
    }
    const next = command.type === 'ecoset'
      ? await client.stateStore.setBalance(guild.id, target.user.id, currency, amount)
      : await client.stateStore.adjustBalance(guild.id, target.user.id, currency, command.type === 'ecoremove' ? -amount : amount);
    const content = command.response
      .replaceAll('{target}', `<@${target.user.id}>`)
      .replaceAll('{amount}', String(amount))
      .replaceAll('{currency}', currencyMeta(config, currency).name);
    await sendLog(guild, config, content);
    return reply(isInteraction ? { content: `${content} Balance: ${formatCurrency(config, currency, next[currency])}`, ephemeral: true } : `${content} Balance: ${formatCurrency(config, currency, next[currency])}`);
  }
}