export const DEFAULT_DUOLINGO_QUESTIONS = {
  ru: {
    basic: [
      {
        type: 'choice',
        prompt: '"Привет" có nghĩa là gì?',
        options: ['Xin chào', 'Tạm biệt', 'Cảm ơn', 'Xin lỗi'],
        answer: 0,
        explanation: '"Привет" (Privet) là cách chào thân mật trong tiếng Nga.'
      },
      {
        type: 'choice',
        prompt: '"Спасибо" có nghĩa là gì?',
        options: ['Làm ơn', 'Xin lỗi', 'Cảm ơn', 'Không có gì'],
        answer: 2,
        explanation: '"Спасибо" (Spasibo) có nghĩa là Cảm ơn.'
      },
      {
        type: 'choice',
        prompt: 'Từ nào có nghĩa là "Nước"?',
        options: ['Хлеб', 'Вода', 'Молоко', 'Кофе'],
        answer: 1,
        explanation: '"Вода" (Voda) = Nước; Хлеб = Bánh mì; Молоко = Sữa.'
      },
      {
        type: 'fill',
        prompt: 'Điền vào chỗ trống: "Меня ____ Иван." (Tôi tên là Ivan)',
        options: ['зовут', 'живут', 'идут', 'знают'],
        answer: 0,
        explanation: 'Cấu trúc giới thiệu tên: "Меня зовут ..."'
      },
      {
        type: 'unscramble',
        prompt: 'Ghép thành câu: "Tôi yêu tiếng Nga"',
        scrambled: ['русский', 'Я', 'язык', 'люблю'],
        answer: ['Я', 'люблю', 'русский', 'язык'],
        explanation: 'Trật tự chuẩn: "Я люблю русский язык".'
      },
      {
        type: 'choice',
        prompt: '"До свидания" dùng khi nào?',
        options: ['Khi gặp mặt', 'Khi tạm biệt lịch sự', 'Khi cảm ơn', 'Khi chúc ngủ ngon'],
        answer: 1,
        explanation: '"До свидания" (Do svidaniya) là câu tạm biệt lịch sự.'
      }
    ],
    advanced: [
      {
        type: 'choice',
        prompt: '"Несмотря на дождь" nghĩa là gì?',
        options: ['Bởi vì trời mưa', 'Mặc dù trời mưa', 'Trước khi trời mưa', 'Sau cơn mưa'],
        answer: 1,
        explanation: '"Несмотря на + Danh từ (Cách 4)" = Mặc dù...'
      },
      {
        type: 'fill',
        prompt: 'Chọn dạng đúng: "Я интересуюсь ____." (Tôi quan tâm đến lịch sử)',
        options: ['история', 'историю', 'историей', 'истории'],
        answer: 2,
        explanation: 'Động từ "интересоваться" đòi hỏi Cách 5 (Творительный падеж): историей.'
      },
      {
        type: 'choice',
        prompt: 'Thành ngữ "Вешать нос" nghĩa là gì?',
        options: ['Tự hào', 'Nản lòng, buồn bã', 'Tức giận', 'Ngạc nhiên'],
        answer: 1,
        explanation: '"Не вешай нос" = Đừng nản lòng / Đừng buồn!'
      },
      {
        type: 'unscramble',
        prompt: 'Ghép thành câu: "Hôm nay thời tiết rất đẹp"',
        scrambled: ['очень', 'Сегодня', 'погода', 'хорошая'],
        answer: ['Сегодня', 'очень', 'хорошая', 'погода'],
        explanation: '"Сегодня очень хорошая погода" = Hôm nay thời tiết rất đẹp.'
      },
      {
        type: 'choice',
        prompt: '"В конце концов" có nghĩa tương đương với?',
        options: ['Ngay lập tức', 'Cuối cùng thì', 'Ngẫu nhiên', 'Ít nhất'],
        answer: 1,
        explanation: '"В конце концов" = Cuối cùng thì / Sau tất cả.'
      }
    ]
  },
  zh: {
    basic: [
      {
        type: 'choice',
        prompt: '"你好 (Nǐ hǎo)" có nghĩa là gì?',
        options: ['Tạm biệt', 'Xin chào', 'Cảm ơn', 'Xin lỗi'],
        answer: 1,
        explanation: '"你好" là lời chào phổ biến nhất trong tiếng Trung.'
      },
      {
        type: 'choice',
        prompt: '"谢谢 (Xièxie)" có nghĩa là gì?',
        options: ['Cảm ơn', 'Không sao', 'Xin lỗi', 'Chúc mừng'],
        answer: 0,
        explanation: '"谢谢" có nghĩa là Cảm ơn.'
      },
      {
        type: 'pronunciation',
        prompt: 'Phiên âm của từ "水" (Nước) là gì?',
        options: ['huǒ', 'shuǐ', 'mù', 'shān'],
        answer: 1,
        explanation: '水 (shuǐ) = Nước; 火 (huǒ) = Lửa.'
      },
      {
        type: 'fill',
        prompt: 'Điền vào chỗ trống: "我____学生。" (Tôi là học sinh)',
        options: ['有', '在', '是', '去'],
        answer: 2,
        explanation: 'Động từ "是 (shì)" dùng để nối danh từ: "Tôi là...".'
      },
      {
        type: 'unscramble',
        prompt: 'Ghép thành câu: "Tôi thích uống trà"',
        scrambled: ['喝茶', '我', '喜欢'],
        answer: ['我', '喜欢', '喝茶'],
        explanation: '"我喜欢喝茶 (Wǒ xǐhuan hē chá)" = Tôi thích uống trà.'
      },
      {
        type: 'choice',
        prompt: '"再见 (Zàijiàn)" nghĩa là gì?',
        options: ['Hẹn gặp lại / Tạm biệt', 'Chào buổi sáng', 'Xin mời', 'Không có gì'],
        answer: 0,
        explanation: '"再见" nghĩa đen là "gặp lại", dùng để chào tạm biệt.'
      }
    ],
    advanced: [
      {
        type: 'choice',
        prompt: '"虽然...但是..." là cặp liên từ nào?',
        options: ['Bởi vì... nên...', 'Tuy... nhưng...', 'Nếu... thì...', 'Không những... mà còn...'],
        answer: 1,
        explanation: '"虽然 (suīrán)... 但是 (dànshì)..." = Tuy... nhưng...'
      },
      {
        type: 'fill',
        prompt: 'Điền bổ ngữ kết quả: "我听____了。" (Tôi nghe hiểu rồi)',
        options: ['懂', '看', '去', '来'],
        answer: 0,
        explanation: '"听懂 (tīng dǒng)" = Nghe hiểu.'
      },
      {
        type: 'choice',
        prompt: 'Thành ngữ "画蛇添足" (Họa xà thiêm túc) nghĩa là gì?',
        options: ['Làm việc chăm chỉ', 'Vẽ rắn thêm chân (làm thừa)', 'Nhanh như chớp', 'Đoàn kết là sức mạnh'],
        answer: 1,
        explanation: '"画蛇添足" chỉ việc làm thêm điều thừa thãi không cần thiết.'
      },
      {
        type: 'unscramble',
        prompt: 'Ghép thành câu: "Anh ấy nói tiếng Trung rất lưu loát"',
        scrambled: ['中文', '说得', '他', '很流利'],
        answer: ['他', '中文', '说得', '很流利'],
        explanation: '"他中文说得很流利" dùng bổ ngữ trình độ 得.'
      },
      {
        type: 'choice',
        prompt: '"无论如何" có nghĩa là gì?',
        options: ['Bất kể thế nào / Dù sao đi nữa', 'Đột nhiên', 'Thỉnh thoảng', 'Thực ra'],
        answer: 0,
        explanation: '"无论如何 (wúlùn rúhé)" = Dù thế nào đi nữa.'
      }
    ]
  },
  en: {
    basic: [
      {
        type: 'choice',
        prompt: 'Chọn nghĩa đúng của "Library":',
        options: ['Hiệu sách', 'Thư viện', 'Bệnh viện', 'Trường học'],
        answer: 1,
        explanation: '"Library" = Thư viện (Bookstore mới là hiệu sách).'
      },
      {
        type: 'fill',
        prompt: 'Điền dạng đúng: "She ____ to school every day."',
        options: ['go', 'goes', 'going', 'gone'],
        answer: 1,
        explanation: 'Ngôi thứ 3 số ít ở thì hiện tại đơn thêm -es: "goes".'
      },
      {
        type: 'choice',
        prompt: 'Từ trái nghĩa của "Ancient" là gì?',
        options: ['Old', 'Modern', 'Heavy', 'Quiet'],
        answer: 1,
        explanation: '"Ancient" (cổ đại) trái nghĩa với "Modern" (hiện đại).'
      },
      {
        type: 'unscramble',
        prompt: 'Ghép thành câu hoàn chỉnh:',
        scrambled: ['is', 'Learning', 'fun', 'English'],
        answer: ['Learning', 'English', 'is', 'fun'],
        explanation: 'Danh động từ làm chủ ngữ: "Learning English is fun".'
      },
      {
        type: 'choice',
        prompt: '"Make up your mind" nghĩa là gì?',
        options: ['Trang điểm', 'Quyết định đi', 'Quên mất rồi', 'Đi ngủ'],
        answer: 1,
        explanation: '"Make up one\'s mind" = Đưa ra quyết định.'
      }
    ],
    advanced: [
      {
        type: 'fill',
        prompt: 'Chọn cấu trúc đúng: "Had I known earlier, I ____ differently."',
        options: ['would act', 'would have acted', 'acted', 'will act'],
        answer: 1,
        explanation: 'Đảo ngữ câu điều kiện loại 3: "Had + S + V3, S + would have + V3".'
      },
      {
        type: 'choice',
        prompt: '"Ubiquitous" gần nghĩa nhất với từ nào?',
        options: ['Rare', 'Omnipresent', 'Fragile', 'Ambiguous'],
        answer: 1,
        explanation: '"Ubiquitous" = Có mặt khắp mọi nơi (Omnipresent).'
      },
      {
        type: 'choice',
        prompt: 'Cụm từ "Beat around the bush" có nghĩa là:',
        options: ['Nói vòng vo tam quốc', 'Đi thẳng vào vấn đề', 'Làm việc hiệu quả', 'Bỏ cuộc giữa chừng'],
        answer: 0,
        explanation: '"Beat around the bush" = Nói vòng vo, tránh trọng tâm.'
      },
      {
        type: 'unscramble',
        prompt: 'Ghép thành câu đảo ngữ:',
        scrambled: ['seen', 'Never', 'such', 'have', 'beauty', 'I'],
        answer: ['Never', 'have', 'I', 'seen', 'such', 'beauty'],
        explanation: 'Đảo ngữ với "Never" đứng đầu câu: "Never have I seen such beauty".'
      },
      {
        type: 'fill',
        prompt: 'Chọn giới từ đúng: "She is adept ____ solving complex problems."',
        options: ['at', 'on', 'with', 'to'],
        answer: 0,
        explanation: '"Adept at + V-ing / Noun" = Thành thạo việc gì đó.'
      }
    ]
  }
};

export function getDefaultDuolingoQuestions(lang, level) {
  const langBank = DEFAULT_DUOLINGO_QUESTIONS[lang];
  if (!langBank) return [];
  return langBank[level] ?? langBank.basic ?? [];
}
