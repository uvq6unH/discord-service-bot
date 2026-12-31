import {
  ActionRowBuilder,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder
} from 'discord.js';

export const groupMap = {
  // Core Domain
  ping: 'core',
  help: 'core',
  config: 'core',

  // Utility & Tools Domain
  server: 'utility',
  user: 'utility',
  avatar: 'utility',
  say: 'utility',
  announce: 'utility',
  translate: 'utility',
  duolingo: 'utility',
  counters: 'utility',
  custom: 'utility',
  remind: 'utility',
  birthday: 'utility',
  rememberbirthday: 'utility',
  forgetbirthday: 'utility',
  nextbirthdays: 'utility',
  setuserbirthday: 'utility',
  unsetuserbirthday: 'utility',

  // Moderation Domain
  warn: 'moderation',
  kick: 'moderation',
  ban: 'moderation',
  timeout: 'moderation',
  purge: 'moderation',
  warnings: 'moderation',
  clearwarns: 'moderation',
  rolepanel: 'moderation',
  ticketpanel: 'moderation',

  // Members & XP Levels Domain
  rank: 'levels',
  leaderboard: 'levels',

  // Economy & Minigames Domain
  balance: 'economy',
  daily: 'economy',
  pay: 'economy',
  shop: 'economy',
  economyleaderboard: 'economy',
  ecoadd: 'economy',
  ecoset: 'economy',
  ecoremove: 'economy',
  blackjack: 'economy',
  poker: 'economy',
  coinflip: 'economy',
  dice: 'economy',
  slots: 'economy',
  taixiu: 'economy',

  // Riot Games & Esports Domain
  lsd: 'riot',
  lolprofile: 'riot',
  lolmatch: 'riot',
  lolchamp: 'riot',
  lolitem: 'riot',
  lolrunes: 'riot',
  lolpatch: 'riot',
  lollink: 'riot',
  lolunlink: 'riot',
  tftlsd: 'riot',
  tftprofile: 'riot',
  tftmatch: 'riot',
  tftlink: 'riot',
  tftunlink: 'riot',
  lolquiz: 'riot',
  esports: 'riot',
  lck: 'riot',
  lcp: 'riot',
  lpl: 'riot',
  lec: 'riot',
  lcs: 'riot',

  // Music & Voice Domain
  play: 'music',
  skip: 'music',
  stop: 'music',
  pause: 'music',
  resume: 'music',
  loop: 'music',
  queue: 'music',
  np: 'music',
  nowplaying: 'music',
  volume: 'music',
  remove: 'music',
  autoplay: 'music',
  musicplay: 'music',
  musicskip: 'music',
  musicstop: 'music',
  musicpause: 'music',
  musicresume: 'music',
  musicloop: 'music',
  musicqueue: 'music',
  musicnp: 'music',
  musicvolume: 'music',
  musicremove: 'music',
  musicautoplay: 'music',
  voice: 'music',
  setup: 'music'
};

const groupMetadata = {
  core: {
    title: '⚙️ ║ HỆ THỐNG BOT & CƠ BẢN',
    description: 'Các lệnh kiểm tra cấu hình hệ thống, độ trễ ping và bảng hướng dẫn.'
  },
  utility: {
    title: '🛠️ ║ TIỆN ÍCH & HỌC TẬP',
    description: 'Các lệnh công cụ máy chủ, gửi thông báo, dịch thuật, Duolingo, Counters và lệnh Custom.'
  },
  moderation: {
    title: '🛡️ ║ QUẢN LÝ & KIỂM DUYỆT',
    description: 'Các lệnh cấm, kích, dọn dẹp tin nhắn, cảnh cáo thành viên, Ticket và Self-Role.'
  },
  levels: {
    title: '👤 ║ THÀNH VIÊN & CẤP ĐỘ',
    description: 'Các lệnh xem cấp độ kinh nghiệm (XP) và bảng xếp hạng thành viên.'
  },
  economy: {
    title: '💰 ║ KINH TẾ & TRÒ CHƠI',
    description: 'Các lệnh ví tiền, điểm danh hàng ngày và mini-games (Blackjack, Poker, Slots, Coinflip, Dice).'
  },
  riot: {
    title: '⚔️ ║ LEAGUE OF LEGENDS & ESPORTS',
    description: 'Tra cứu lịch sử đấu LoL/ĐTCL, thông tin tướng, bảng ngọc, LoL Quiz và lịch thi đấu Esports.'
  },
  music: {
    title: '🎶 ║ ÂM NHẠC & KÊNH THOẠI',
    description: 'Các lệnh phát nhạc trực tiếp (Lavalink) và tạo kênh voice tự động VoiceMaster.'
  }
};

export async function buildHelpPayload(client, config, guild, userId, selectedGroup = null) {
  const [guildCommands, appCommands] = await Promise.all([
    guild?.commands?.fetch?.().catch(() => new Map()) ?? new Map(),
    client?.application?.commands?.fetch?.().catch(() => new Map()) ?? new Map(),
  ]);
  const cmdMap = new Map();
  for (const cmd of appCommands?.values?.() || []) {
    cmdMap.set(cmd.name, cmd.id);
  }
  for (const cmd of guildCommands?.values?.() || []) {
    cmdMap.set(cmd.name, cmd.id);
  }

  const prefix = config.prefix || '/';

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId(`help_select:${userId}`)
    .setPlaceholder('Chọn danh mục câu lệnh...')
    .addOptions(
      new StringSelectMenuOptionBuilder()
        .setLabel('Hệ Thống Bot & Cơ Bản')
        .setValue('help_group:core')
        .setDescription('Lệnh cấu hình, ping, hướng dẫn bot')
        .setEmoji('⚙️')
        .setDefault(selectedGroup === 'core'),
      new StringSelectMenuOptionBuilder()
        .setLabel('Tiện Ích & Học Tập')
        .setValue('help_group:utility')
        .setDescription('Thông báo, dịch thuật, Duolingo, Counters, Custom')
        .setEmoji('🛠️')
        .setDefault(selectedGroup === 'utility'),
      new StringSelectMenuOptionBuilder()
        .setLabel('Quản Lý & Kiểm Duyệt')
        .setValue('help_group:moderation')
        .setDescription('Ban, kick, dọn tin nhắn, cảnh cáo, Ticket & Self-Role')
        .setEmoji('🛡️')
        .setDefault(selectedGroup === 'moderation'),
      new StringSelectMenuOptionBuilder()
        .setLabel('Thành Viên & Cấp Độ')
        .setValue('help_group:levels')
        .setDescription('Cấp độ XP, bảng xếp hạng thành viên')
        .setEmoji('👤')
        .setDefault(selectedGroup === 'levels'),
      new StringSelectMenuOptionBuilder()
        .setLabel('Kinh Tế & Trò Chơi')
        .setValue('help_group:economy')
        .setDescription('Ví tiền, điểm danh, Blackjack, Poker, Slots, Dice')
        .setEmoji('💰')
        .setDefault(selectedGroup === 'economy'),
      new StringSelectMenuOptionBuilder()
        .setLabel('League of Legends & Esports')
        .setValue('help_group:riot')
        .setDescription('Tra cứu LoL/ĐTCL, LoL Quiz, lịch thi đấu Esports')
        .setEmoji('⚔️')
        .setDefault(selectedGroup === 'riot'),
      new StringSelectMenuOptionBuilder()
        .setLabel('Âm Nhạc & Kênh Thoại')
        .setValue('help_group:music')
        .setDescription('Phát nhạc Lavalink, kênh voice tự động VoiceMaster')
        .setEmoji('🎶')
        .setDefault(selectedGroup === 'music')
    );

  const row = new ActionRowBuilder().addComponents(selectMenu);

  const embed = new EmbedBuilder()
    .setColor(0x5865F2)
    .setThumbnail(guild.iconURL({ size: 256 }) || client.user.displayAvatarURL());

  if (!selectedGroup) {
    embed.setTitle(`🎮 ║ HƯỚNG DẪN SỬ DỤNG BOT — ${guild.name.toUpperCase()}`)
      .setDescription(
        `> 📜 *Chào mừng bạn đến với bảng hướng dẫn! Tiền tố mặc định của máy chủ là \`${prefix}\`.*\n\n` +
        `✦ ───────────────────────────── ✦\n` +
        `### 📌 **DANH MỤC CÂU LỆNH HỆ THỐNG:**\n` +
        `• ⚙️ **Hệ Thống Bot & Cơ Bản**: Cấu hình, ping, độ trễ hệ thống.\n` +
        `• 🛠️ **Tiện Ích & Học Tập**: Thông báo, dịch thuật, Duolingo, Counters, Custom.\n` +
        `• 🛡️ **Quản Lý & Kiểm Duyệt**: Ban, kick, dọn tin nhắn, cảnh cáo, Ticket & Self-Role.\n` +
        `• 👤 **Thành Viên & Cấp Độ**: Cấp độ XP, bảng xếp hạng thành viên.\n` +
        `• 💰 **Kinh Tế & Trò Chơi**: Ví tiền, điểm danh, Blackjack, Poker, Slots, Dice.\n` +
        `• ⚔️ **League of Legends & Esports**: Tra cứu LoL/ĐTCL, LoL Quiz, lịch đấu Esports.\n` +
        `• 🎶 **Âm Nhạc & Kênh Thoại**: Phát nhạc Lavalink, kênh voice tự động VoiceMaster.\n` +
        `✦ ───────────────────────────── ✦`
      )
      .setFooter({ text: '💡 Vui lòng sử dụng trình đơn Select Menu bên dưới để chọn nhóm câu lệnh' })
      .setTimestamp();
  } else {
    const meta = groupMetadata[selectedGroup] || groupMetadata.core;
    const disabledSet = new Set((config.disabledCommands ?? []).map((c) => String(c).trim().toLowerCase()));
    const groupCommands = (config.commands || []).filter(
      (cmd) => cmd.enabled && !disabledSet.has(cmd.name) && (groupMap[cmd.type] === selectedGroup || groupMap[cmd.name] === selectedGroup)
    );

    embed.setTitle(meta.title)
      .setDescription(
        `> 📜 *${meta.description}*\n\n` +
        `✦ ───────────────────────────── ✦\n` +
        (groupCommands.length ? '' : '*Chưa có câu lệnh nào được bật trong nhóm này.*')
      );

    for (const cmd of groupCommands.slice(0, 25)) {
      const isSlash = cmdMap.has(cmd.name);
      const isMusic = String(cmd.type || '').startsWith('music');
      const cmdPrefix = isMusic ? `${config.musicPrefix || 'hb'} ` : prefix;
      const cmdDisplay = isSlash ? `</${cmd.name}:${cmdMap.get(cmd.name)}>` : `\`${cmdPrefix}${cmd.name}\``;
      embed.addFields({
        name: `🔹 ${cmdDisplay}`,
        value: `> *${cmd.description || 'Không có mô tả.'}*`,
        inline: false
      });
    }

    embed.setFooter({ text: `Danh mục: ${meta.title} | Tổng số: ${groupCommands.length} câu lệnh` }).setTimestamp();
  }

  return { embeds: [embed], components: [row] };
}
