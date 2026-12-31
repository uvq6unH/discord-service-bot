import { renderCommandResponse } from '../responses.js';
import { createCommandContext } from './runtime.js';
import { handleHelp } from './handlers/help.js';
import { handleGeneral } from './handlers/general.js';
import { handleModeration } from './handlers/moderation.js';
import { handleLevels } from './handlers/levels.js';
import { handleEconomy } from './handlers/economy.js';
import { handlePanels } from './handlers/panels.js';
import { handleRiot } from './handlers/riot.js';
import { handleTranslate } from './handlers/translate.js';
import { handleDuolingo } from './handlers/duolingo.js';
import { handleVoiceControl } from './handlers/tempVcSetup.js';
import { handleCountersCommand } from './handlers/counters.js';
import { handleEsports } from './handlers/esports.js';
import { handleMusicSlash } from './handlers/music.js';
import { handleRemind } from './handlers/reminders.js';
import { handleBirthday } from './handlers/birthday.js';

const HANDLERS = [
  handleHelp,
  handleGeneral,
  handleModeration,
  handleLevels,
  handleEconomy,
  handlePanels,
  handleRiot,
  handleEsports,
  handleTranslate,
  handleDuolingo,
  handleVoiceControl,
  handleCountersCommand,
  handleMusicSlash,
  handleRemind,
  handleBirthday
];

export async function runBuiltInCommand(params) {
  const ctx = await createCommandContext(params);
  if (ctx.denied) return ctx.deniedResult;

  const store = params.stateStore ?? ctx.client?.stateStore;
  if (store && ctx.guild?.id) {
    store.recordTelemetryEvent(
      ctx.guild.id,
      ctx.user?.id,
      ctx.command?.name,
      ctx.command?.type
    ).catch(() => null);
  }

  const redis = params.redis ?? ctx.client?.redis;
  if (redis) {
    import('../logging.js').then(({ pushLiveLog }) => {
      pushLiveLog(redis, {
        type: 'CMD',
        message: `Executed /${ctx.command?.name ?? 'command'} by ${ctx.user?.tag ?? ctx.user?.username ?? 'user'} in ${ctx.guild?.name ?? ctx.guild?.id}`,
        metadata: ctx.guild?.id ?? 'GLOBAL'
      }).catch(() => null);
    }).catch(() => null);
  }

  for (const handler of HANDLERS) {
    const result = await handler(ctx);
    if (result !== undefined || ctx.replied) return result;
  }

  const responseText = renderCommandResponse(ctx.command.response, {
    client: ctx.client,
    context: ctx.context,
    config: ctx.config,
    args: ctx.args
  });

  return ctx.reply(responseText || '❌ Lệnh custom chưa cấu hình nội dung phản hồi.');
}
