import { ApplicationCommandOptionType, ChannelType } from 'discord.js';
import { buildLolSlashOptions } from '../lolCommands.js';
import { buildTftSlashOptions } from '../tftCommands.js';

export const MUSIC_SLASH_TYPES = new Set([
  'musicplay',
  'musicskip',
  'musicstop',
  'musicqueue',
  'musicnp',
  'musicpause',
  'musicresume',
  'musicvolume',
  'music247',
]);

export function buildSlashCommands(config) {
  return config.commands
    .filter((command) => command.enabled && (!command.type.startsWith('music') || MUSIC_SLASH_TYPES.has(command.type)))
    .map((command) => ({
      name: command.name,
      description: command.description || `Run ${command.name}`,
      dmPermission: false,
      options: buildSlashOptions(command)
    }));
}

function buildSlashOptions(command) {
  if (command.type === 'help') {
    return [
      {
        name: 'group',
        description: 'Chọn nhóm câu lệnh cần trợ giúp',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: '⚙️ Hệ Thống Bot & Cơ Bản', value: 'core' },
          { name: '🛠️ Tiện Ích & Học Tập', value: 'utility' },
          { name: '🛡️ Quản Lý & Kiểm Duyệt', value: 'moderation' },
          { name: '👤 Thành Viên & Cấp Độ', value: 'levels' },
          { name: '💰 Kinh Tế & Trò Chơi', value: 'economy' },
          { name: '⚔️ League of Legends & Esports', value: 'riot' },
          { name: '🎶 Âm Nhạc & Kênh Thoại', value: 'music' }
        ]
      }
    ];
  }

  if (['warnings', 'clearwarns'].includes(command.type)) {
    return [
      {
        name: 'target',
        description: 'Target user',
        type: ApplicationCommandOptionType.User,
        required: true
      }
    ];
  }

  if (command.type === 'balance') {
    return [
      {
        name: 'target',
        description: 'User to inspect',
        type: ApplicationCommandOptionType.User,
        required: false
      }
    ];
  }

  if (command.type === 'economyleaderboard') {
    return [
      {
        name: 'currency',
        description: 'Currency leaderboard',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: 'Bạc', value: 'silver' },
          { name: 'Vàng', value: 'gold' },
          { name: 'Kim cương', value: 'diamond' }
        ]
      }
    ];
  }

  if (['blackjack', 'poker', 'slots'].includes(command.type)) {
    return [
      {
        name: 'bet',
        description: 'Bet amount',
        type: ApplicationCommandOptionType.Integer,
        minValue: 1,
        required: true
      },
    ];
  }

  if (command.type === 'coinflip') {
    return [
      {
        name: 'bet',
        description: 'Bet amount',
        type: ApplicationCommandOptionType.Integer,
        minValue: 1,
        required: true
      },
      {
        name: 'side',
        description: 'Pick heads or tails',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: 'Heads', value: 'heads' },
          { name: 'Tails', value: 'tails' }
        ]
      }
    ];
  }

  if (command.type === 'taixiu') {
    return [
      {
        name: 'bet',
        description: 'Mức cược mặc định điền sẵn cho bàn (bỏ trống = mức tối thiểu)',
        type: ApplicationCommandOptionType.Integer,
        minValue: 1,
        required: false
      },
      {
        name: 'currency',
        description: 'Loại tiền dùng chung cho cả bàn (mặc định: Bạc)',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: 'Bạc (Silver)', value: 'silver' },
          { name: 'Vàng (Gold)', value: 'gold' },
          { name: 'Kim cương (Diamond)', value: 'diamond' }
        ]
      },
      {
        name: 'duration',
        description: 'Thời gian mở cược (15–60 giây, mặc định 30s)',
        type: ApplicationCommandOptionType.Integer,
        minValue: 15,
        maxValue: 60,
        required: false
      },
      {
        name: 'side',
        description: 'Chủ bàn đặt sẵn 1 cửa ngay khi mở sòng (tùy chọn)',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: '🔥 Tài (11–17 • 2x)', value: 'tai' },
          { name: '❄️ Xỉu (4–10 • 2x)', value: 'xiu' },
          { name: '2️⃣ Chẵn (2x)', value: 'chan' },
          { name: '1️⃣ Lẻ (2x)', value: 'le' },
          { name: '💥 Bão bất kỳ (30x)', value: 'bao' }
        ]
      }
    ];
  }

  if (command.type === 'dice') {
    return [
      {
        name: 'bet',
        description: 'Bet amount',
        type: ApplicationCommandOptionType.Integer,
        minValue: 1,
        required: true
      },
      {
        name: 'prediction',
        description: 'Chọn số (1-6), hoặc Tài/Xỉu/Chẵn/Lẻ',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: '1', value: '1' },
          { name: '2', value: '2' },
          { name: '3', value: '3' },
          { name: '4', value: '4' },
          { name: '5', value: '5' },
          { name: '6', value: '6' },
          { name: 'Tài (High: 4-6)', value: 'high' },
          { name: 'Xỉu (Low: 1-3)', value: 'low' },
          { name: 'Chẵn (Even)', value: 'even' },
          { name: 'Lẻ (Odd)', value: 'odd' }
        ]
      }
    ];
  }

  if (['ecoadd', 'ecoset', 'ecoremove'].includes(command.type)) {
    return [
      {
        name: 'target',
        description: 'Target user',
        type: ApplicationCommandOptionType.User,
        required: true
      },
      {
        name: 'currency',
        description: 'Currency',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Bạc', value: 'silver' },
          { name: 'Vàng', value: 'gold' },
          { name: 'Kim cương', value: 'diamond' }
        ]
      },
      {
        name: 'amount',
        description: 'Amount',
        type: ApplicationCommandOptionType.Integer,
        minValue: command.type === 'ecoset' ? 0 : 1,
        maxValue: 10_000_000,
        required: true
      }
    ];
  }

  if (command.type === 'pay') {
    return [
      {
        name: 'target',
        description: 'Thành viên nhận tiền',
        type: ApplicationCommandOptionType.User,
        required: true
      },
      {
        name: 'amount',
        description: 'Số tiền muốn chuyển',
        type: ApplicationCommandOptionType.Integer,
        minValue: 1,
        maxValue: 10_000_000,
        required: true
      },
      {
        name: 'currency',
        description: 'Loại tiền tệ (mặc định: Bạc)',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: '🥈 Bạc (silver)', value: 'silver' },
          { name: '🪙 Vàng (gold)', value: 'gold' },
          { name: '💎 Kim cương (diamond)', value: 'diamond' }
        ]
      }
    ];
  }

  if (command.type === 'shop') {
    return [
      {
        name: 'list',
        description: 'Xem danh sách Role đang bán trong cửa hàng',
        type: ApplicationCommandOptionType.Subcommand
      },
      {
        name: 'buy',
        description: 'Mua một Role trong cửa hàng Economy',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: 'item',
            description: 'Số thứ tự (#), ID hoặc tên vật phẩm trong /shop list',
            type: ApplicationCommandOptionType.String,
            required: true
          }
        ]
      }
    ];
  }

  if (command.type === 'remind') {
    return [
      {
        name: 'create',
        description: 'Tạo lời nhắc nhở mới',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: 'message',
            description: 'Nội dung cần nhắc',
            type: ApplicationCommandOptionType.String,
            required: true
          },
          {
            name: 'time',
            description: 'Thời gian (VD: 15m, 2h, 1h30m, 1d hoặc 2026-12-20 09:00)',
            type: ApplicationCommandOptionType.String,
            required: true
          },
          {
            name: 'repeat',
            description: 'Chu kỳ lặp lại',
            type: ApplicationCommandOptionType.String,
            required: false,
            choices: [
              { name: 'Một lần (none)', value: 'none' },
              { name: 'Hàng giờ (hourly)', value: 'hourly' },
              { name: 'Hàng ngày (daily)', value: 'daily' },
              { name: 'Hàng tuần (weekly)', value: 'weekly' }
            ]
          },
          {
            name: 'channel',
            description: 'Kênh gửi (chỉ Admin/ManageGuild)',
            type: ApplicationCommandOptionType.Channel,
            channelTypes: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
            required: false
          },
          {
            name: 'role',
            description: 'Tag Role (chỉ Admin/ManageGuild)',
            type: ApplicationCommandOptionType.Role,
            required: false
          },
          {
            name: 'image',
            description: 'Ảnh đính kèm nhắc nhở (tự nén & lưu Upstash)',
            type: ApplicationCommandOptionType.Attachment,
            required: false
          }
        ]
      },
      {
        name: 'list',
        description: 'Xem danh sách lời nhắc đang bật',
        type: ApplicationCommandOptionType.Subcommand
      },
      {
        name: 'delete',
        description: 'Xóa lời nhắc theo ID',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: 'id',
            description: 'ID lời nhắc (lấy từ /remind list)',
            type: ApplicationCommandOptionType.String,
            required: true
          }
        ]
      }
    ];
  }

  if (command.type === 'birthday') {
    return [
      {
        name: 'set',
        description: 'Lưu ngày sinh nhật của bạn (phản hồi ẩn để bảo mật năm sinh)',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          { name: 'day', description: 'Ngày sinh (1–31)', type: ApplicationCommandOptionType.Integer, minValue: 1, maxValue: 31, required: true },
          { name: 'month', description: 'Tháng sinh (1–12)', type: ApplicationCommandOptionType.Integer, minValue: 1, maxValue: 12, required: true },
          { name: 'year', description: 'Năm sinh (tùy chọn, không bị lộ nếu không bật show_year)', type: ApplicationCommandOptionType.Integer, minValue: 1900, maxValue: 2100, required: false },
          { name: 'show_year', description: 'Cho phép hiển thị tuổi/năm sinh (mặc định: TẮT)', type: ApplicationCommandOptionType.Boolean, required: false },
        ],
      },
      {
        name: 'remove',
        description: 'Xóa ngày sinh nhật của bạn trên server này',
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: 'view',
        description: 'Xem ngày sinh nhật của bạn hoặc một thành viên',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          { name: 'user', description: 'Thành viên cần xem (bỏ trống = chính bạn)', type: ApplicationCommandOptionType.User, required: false },
        ],
      },
      {
        name: 'list',
        description: 'Xem danh sách sinh nhật sắp tới',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          { name: 'limit', description: 'Số lượng hiển thị (1–15, mặc định 10)', type: ApplicationCommandOptionType.Integer, minValue: 1, maxValue: 15, required: false },
        ],
      },
      {
        name: 'config',
        description: 'Admin: cấu hình tính năng Sinh Nhật (ManageGuild)',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          { name: 'enabled', description: 'Bật hoặc tắt chúc mừng sinh nhật', type: ApplicationCommandOptionType.Boolean, required: false },
          { name: 'channel', description: 'Kênh gửi lời chúc', type: ApplicationCommandOptionType.Channel, channelTypes: [ChannelType.GuildText, ChannelType.GuildAnnouncement], required: false },
          { name: 'role', description: 'Role sinh nhật (gán tối đa 1 lần/năm, gỡ khi hết ngày)', type: ApplicationCommandOptionType.Role, required: false },
          { name: 'clear_role', description: 'Gỡ bỏ cấu hình role sinh nhật', type: ApplicationCommandOptionType.Boolean, required: false },
          { name: 'hour', description: 'Giờ gửi lời chúc (0–23, mặc định 8)', type: ApplicationCommandOptionType.Integer, minValue: 0, maxValue: 23, required: false },
          { name: 'minute', description: 'Phút gửi lời chúc (0–59, mặc định 0)', type: ApplicationCommandOptionType.Integer, minValue: 0, maxValue: 59, required: false },
          { name: 'timezone', description: 'Múi giờ IANA (mặc định Asia/Ho_Chi_Minh)', type: ApplicationCommandOptionType.String, required: false },
          { name: 'message', description: 'Mẫu lời chúc khi HIỆN tuổi ({user}, {username}, {age}, {server})', type: ApplicationCommandOptionType.String, required: false },
          { name: 'message_no_age', description: 'Mẫu lời chúc khi ẨN tuổi ({user}, {username}, {server})', type: ApplicationCommandOptionType.String, required: false },
        ],
      },
    ];
  }

  if (command.type === 'rememberbirthday') {
    return [
      {
        name: 'date',
        description: 'Ngày sinh: dd/mm hoặc dd/mm/yyyy (VD: 15/08 hoặc 15/08/2003)',
        type: ApplicationCommandOptionType.String,
        required: true,
      },
      {
        name: 'show_year',
        description: 'Cho phép hiển thị tuổi/năm sinh (mặc định: TẮT)',
        type: ApplicationCommandOptionType.Boolean,
        required: false,
      },
    ];
  }

  if (command.type === 'forgetbirthday') {
    return [];
  }

  if (command.type === 'nextbirthdays') {
    return [
      {
        name: 'limit',
        description: 'Số lượng hiển thị (1–15, mặc định 10)',
        type: ApplicationCommandOptionType.Integer,
        minValue: 1,
        maxValue: 15,
        required: false,
      },
    ];
  }

  if (command.type === 'setuserbirthday') {
    return [
      {
        name: 'user',
        description: 'Thành viên cần đặt sinh nhật',
        type: ApplicationCommandOptionType.User,
        required: true,
      },
      {
        name: 'date',
        description: 'Ngày sinh: dd/mm hoặc dd/mm/yyyy (VD: 15/08 hoặc 15/08/2003)',
        type: ApplicationCommandOptionType.String,
        required: true,
      },
      {
        name: 'show_year',
        description: 'Cho phép hiển thị tuổi/năm sinh (mặc định: TẮT)',
        type: ApplicationCommandOptionType.Boolean,
        required: false,
      },
    ];
  }

  if (command.type === 'unsetuserbirthday') {
    return [
      {
        name: 'user',
        description: 'Thành viên cần xóa sinh nhật',
        type: ApplicationCommandOptionType.User,
        required: true,
      },
    ];
  }

  if (command.type === 'musicplay') {
    return [
      {
        name: 'query',
        description: 'Tên bài hát hoặc link YouTube / SoundCloud / Spotify',
        type: ApplicationCommandOptionType.String,
        required: true
      }
    ];
  }

  if (command.type === 'musicvolume') {
    return [
      {
        name: 'level',
        description: 'Mức âm lượng (0–200%)',
        type: ApplicationCommandOptionType.Integer,
        minValue: 0,
        maxValue: 200,
        required: true
      }
    ];
  }

  if (command.type === 'music247') {
    return [
      {
        name: 'start',
        description: 'Bật treo bot 24/7 trong Voice Channel',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: 'channel',
            description: 'Kênh Voice muốn treo (bỏ trống = kênh bạn đang ngồi)',
            type: ApplicationCommandOptionType.Channel,
            channelTypes: [ChannelType.GuildVoice],
            required: false,
          },
        ],
      },
      {
        name: 'stop',
        description: 'Tắt chế độ treo 24/7 và rời Voice Channel',
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: 'status',
        description: 'Xem trạng thái treo Voice 24/7 hiện tại',
        type: ApplicationCommandOptionType.Subcommand,
      },
    ];
  }

  if (['musicskip', 'musicstop', 'musicqueue', 'musicnp', 'musicpause', 'musicresume'].includes(command.type)) {
    return [];
  }

  if (['warn', 'kick', 'ban'].includes(command.type)) {
    return [
      {
        name: 'target',
        description: 'Target user',
        type: ApplicationCommandOptionType.User,
        required: true
      },
      {
        name: 'reason',
        description: 'Reason',
        type: ApplicationCommandOptionType.String,
        required: false
      }
    ];
  }

  if (command.type === 'timeout') {
    return [
      {
        name: 'target',
        description: 'Target user',
        type: ApplicationCommandOptionType.User,
        required: true
      },
      {
        name: 'minutes',
        description: 'Timeout duration in minutes',
        type: ApplicationCommandOptionType.Integer,
        minValue: 1,
        maxValue: 10080,
        required: true
      },
      {
        name: 'reason',
        description: 'Reason',
        type: ApplicationCommandOptionType.String,
        required: false
      }
    ];
  }

  if (['user', 'avatar', 'rank'].includes(command.type)) {
    return [
      {
        name: 'target',
        description: 'User to inspect',
        type: ApplicationCommandOptionType.User,
        required: false
      }
    ];
  }

  if (command.type === 'say') {
    return [
      {
        name: 'message',
        description: 'Message to send',
        type: ApplicationCommandOptionType.String,
        required: true
      }
    ];
  }

  if (command.type === 'announce') {
    return [
      {
        name: 'message',
        description: 'Announcement text',
        type: ApplicationCommandOptionType.String,
        required: true
      }
    ];
  }

  if (command.type === 'voice') {
    return [
      {
        name: 'action',
        description: 'Hành động điều khiển phòng thoại',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: '🔒 Khóa phòng (lock)', value: 'lock' },
          { name: '🔓 Mở khóa phòng (unlock)', value: 'unlock' },
          { name: '✏️ Đổi tên phòng (name)', value: 'name' },
          { name: '👥 Giới hạn số người (limit)', value: 'limit' },
          { name: '🟢 Cấp quyền truy cập (permit)', value: 'permit' },
          { name: '🔴 Cấm truy cập (reject)', value: 'reject' },
          { name: '🥾 Đuổi người khỏi phòng (kick)', value: 'kick' },
          { name: '📩 Mời người dùng vào phòng (invite)', value: 'invite' },
          { name: '📻 Đổi Bitrate âm thanh (bitrate)', value: 'bitrate' },
          { name: '👑 Nhượng quyền chủ phòng (transfer)', value: 'transfer' },
          { name: '👑 Nhận quyền chủ phòng (claim)', value: 'claim' }
        ]
      },
      {
        name: 'value',
        description: 'Tên mới, giới hạn số người, hoặc tag @thành_viên',
        type: ApplicationCommandOptionType.String,
        required: false
      }
    ];
  }

  if (command.type === 'setup' || command.name === 'setup') {
    return [
      {
        name: 'default',
        description: 'Tạo kênh Join to Create mặc định',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: 'category',
            description: 'Chọn Category có sẵn để đặt kênh Join to Create',
            type: ApplicationCommandOptionType.Channel,
            channelTypes: [ChannelType.GuildCategory],
            required: false
          },
          {
            name: 'permission',
            description: 'Tên kênh Join to Create (Mặc định: ➕ Join to Create)',
            type: ApplicationCommandOptionType.String,
            required: false,
            choices: [
              { name: '➕ Join to Create', value: '➕ Join to Create' },
              { name: '🔊 Join to Create', value: '🔊 Join to Create' },
              { name: '🎙️ Create Voice Channel', value: '🎙️ Create Voice Channel' },
              { name: '🎧 Tạo phòng thoại', value: '🎧 Tạo phòng thoại' }
            ]
          },
          {
            name: 'editable',
            description: 'Cho phép thành viên tự chỉnh sửa phòng (Mặc định: True)',
            type: ApplicationCommandOptionType.Boolean,
            required: false
          }
        ]
      },
      {
        name: 'reset',
        description: 'Xóa cấu hình VoiceMaster và kênh Master',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: 'confirm',
            description: 'Xác nhận xóa (Mặc định: True)',
            type: ApplicationCommandOptionType.Boolean,
            required: false
          }
        ]
      }
    ];
  }

  if (command.type === 'purge') {
    return [
      {
        name: 'amount',
        description: 'Number of messages to delete, 1-100',
        type: ApplicationCommandOptionType.Integer,
        minValue: 1,
        maxValue: 100,
        required: true
      }
    ];
  }

  if (command.type === 'lolquiz') {
    return [];
  }

  if (command.type === 'translate') {
    return [
      {
        name: 'text',
        description: 'Văn bản cần dịch',
        type: ApplicationCommandOptionType.String,
        required: true
      },
      {
        name: 'target',
        description: 'Ngôn ngữ đích (mặc định: tự động Việt/Anh)',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: '🇻🇳 Tiếng Việt (vi)', value: 'vi' },
          { name: '🇺🇸 English (en)', value: 'en' },
          { name: '🇷🇺 Русский (ru)', value: 'ru' },
          { name: '🇯🇵 日本語 (ja)', value: 'ja' },
          { name: '🇨🇳 中文 (zh)', value: 'zh' }
        ]
      },
      {
        name: 'source',
        description: 'Ngôn ngữ nguồn (mặc định: Tự động nhận diện)',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: '🔍 Tự động nhận diện (auto)', value: 'auto' },
          { name: '🇻🇳 Tiếng Việt (vi)', value: 'vi' },
          { name: '🇺🇸 English (en)', value: 'en' },
          { name: '🇷🇺 Русский (ru)', value: 'ru' },
          { name: '🇯🇵 日本語 (ja)', value: 'ja' },
          { name: '🇨🇳 中文 (zh)', value: 'zh' }
        ]
      }
    ];
  }

  if (command.type === 'duolingo') {
    return [
      {
        name: 'action',
        description: 'Chọn hành động: Bắt đầu học, Bảng xếp hạng, Xem thống kê, hoặc Lịch sử học tập',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: '🚀 Bắt đầu bài học (start)', value: 'start' },
          { name: '📊 Bảng xếp hạng (leaderboard)', value: 'leaderboard' },
          { name: '👤 Thống kê của tôi (stats)', value: 'stats' },
          { name: '📜 Lịch sử học tập (history)', value: 'history' }
        ]
      },
      {
        name: 'language',
        description: 'Ngôn ngữ muốn học (chỉ dùng cho Bắt đầu học)',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: '🇷🇺 Tiếng Nga (ru)', value: 'ru' },
          { name: '🇨🇳 Tiếng Trung (zh)', value: 'zh' },
          { name: '🇬🇧 Tiếng Anh (en)', value: 'en' }
        ]
      },
      {
        name: 'level',
        description: 'Độ khó (chỉ dùng cho Bắt đầu học)',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: '🟢 Cơ bản (basic)', value: 'basic' },
          { name: '🔥 Nâng cao (advanced)', value: 'advanced' }
        ]
      }
    ];
  }

  // ── Counters & Esports ───────────────────────────────────────────────────
  if (command.type === 'counters') {
    return [
      {
        name: 'sync',
        description: 'Tạo kênh mới và cập nhật tên tất cả kênh Counter',
        type: ApplicationCommandOptionType.Subcommand
      },
      {
        name: 'setup',
        description: 'Khởi tạo các kênh Counter mặc định',
        type: ApplicationCommandOptionType.Subcommand
      },
      {
        name: 'list',
        description: 'Xem danh sách các kênh Counter đang hoạt động',
        type: ApplicationCommandOptionType.Subcommand
      }
    ];
  }

  if (command.type === 'esports') {
    return [
      {
        name: 'league',
        description: 'Giải đấu cần xem lịch thi đấu',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: '🇰🇷 LCK Korea', value: 'lck' },
          { name: '🌏 LCP Pacific', value: 'lcp' },
          { name: '🇨🇳 LPL China', value: 'lpl' },
          { name: '🇪🇺 LEC Europe', value: 'lec' },
          { name: '🇺🇸 LCS Americas', value: 'lcs' },
          { name: '🏆 Worlds', value: 'worlds' },
          { name: '🥇 MSI', value: 'msi' }
        ]
      }
    ];
  }

  // ── League of Legends ───────────────────────────────────────────────────
  if (['lsd', 'lolprofile', 'lolmatch', 'lolchamp', 'lolitem', 'lolrunes', 'lolpatch', 'lollink', 'lolunlink'].includes(command.type)) {
    return buildLolSlashOptions(command.type);
  }

  // ── Teamfight Tactics ────────────────────────────────────────────────────
  if (['tftlsd', 'tftprofile', 'tftmatch', 'tftlink', 'tftunlink'].includes(command.type)) {
    return buildTftSlashOptions(command.type);
  }

  return [
    {
      name: 'args',
      description: 'Optional text arguments',
      type: ApplicationCommandOptionType.String,
      required: false
    }
  ];
}