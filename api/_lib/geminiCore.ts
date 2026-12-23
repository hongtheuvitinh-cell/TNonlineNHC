import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const GENERATION_MODELS = ['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen'];
const FAST_CLASSIFY_MODELS = ['gemini-3.5-flash-lite', 'gemini-helium', 'gemini-4-hydrogen'];

export const getGeminiApiKeys = (): string[] => {
  const collected: string[] = [];
  const pushSplit = (raw: string | undefined) => {
    if (!raw) return;
    for (const part of raw.split(/[\s,;]+/)) {
      const trimmed = part.trim();
      if (trimmed) collected.push(trimmed);
    }
  };

  pushSplit(process.env.GEMINI_API_KEYS);
  pushSplit(process.env.GEMINI_API_KEY);

  const numberedEntries = Object.keys(process.env)
    .filter((k) => /^GEMINI_API_KEY_\d+$/i.test(k))
    .sort((a, b) => {
      const numA = parseInt(a.replace(/\D+/g, ''), 10) || 0;
      const numB = parseInt(b.replace(/\D+/g, ''), 10) || 0;
      return numA - numB;
    });
  for (const envName of numberedEntries) {
    pushSplit(process.env[envName]);
  }

  pushSplit(process.env.API_KEY);

  return Array.from(new Set(collected));
};

const clientCache = new Map<string, GoogleGenAI>();
const pairCooldownUntil = new Map<string, number>();
const invalidKeyCooldownUntil = new Map<string, number>();
let roundRobinCursor = 0;

const getClientForKey = (apiKey: string): GoogleGenAI => {
  let cached = clientCache.get(apiKey);
  if (!cached) {
    cached = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    clientCache.set(apiKey, cached);
  }
  return cached;
};

const ensureKeysConfigured = (): string[] => {
  const keys = getGeminiApiKeys();
  if (keys.length === 0) {
    throw new Error(
      'Chưa cấu hình GEMINI_API_KEY trên máy chủ. Vui lòng thêm biến GEMINI_API_KEY (1 key) hoặc GEMINI_API_KEYS (nhiều key cách nhau bằng dấu phẩy/xuống dòng) trong Vercel Environment Variables (hoặc Settings > Secrets).'
    );
  }
  return keys;
};

const formatGeminiError = (error: unknown): string => {
  const errObj = error as { message?: string };
  const errorStr =
    errObj?.message ||
    (typeof error === 'object' && error !== null ? JSON.stringify(error) : String(error));

  if (
    errorStr.includes('404') ||
    errorStr.includes('NOT_FOUND') ||
    errorStr.includes('not found') ||
    errorStr.includes('is not found for API version') ||
    errorStr.includes('no longer available')
  ) {
    return 'Lỗi 404 (Không tìm thấy Model): Mô hình AI không khả dụng. Hệ thống đã tự động thử các mô hình dự phòng, vui lòng bấm thử lại.';
  }
  if (
    errorStr.includes('503') ||
    errorStr.includes('UNAVAILABLE') ||
    errorStr.includes('high demand') ||
    errorStr.includes('overloaded') ||
    errorStr.includes('temporary')
  ) {
    return 'Máy chủ AI của Google đang chịu tải cao tạm thời (Lỗi 503 - High Demand). Hệ thống đã tự động thử các mô hình dự phòng, vui lòng thử lại sau vài giây.';
  }
  if (
    errorStr.includes('403') ||
    errorStr.includes('PERMISSION_DENIED') ||
    errorStr.includes('permission')
  ) {
    return 'Lỗi 403 (Không có quyền truy cập): Vui lòng kiểm tra lại GEMINI_API_KEY / GEMINI_API_KEYS trên máy chủ.';
  }
  if (
    errorStr.includes('429') ||
    errorStr.includes('RESOURCE_EXHAUSTED') ||
    errorStr.includes('quota')
  ) {
    return 'Lỗi 429 (Chạm giới hạn token/lượt gọi của gói miễn phí): Hệ thống đã thử xoay vòng tất cả các key và mô hình (3.5 Flash Lite, Helium, Hydrogen) nhưng đều đang tạm hết hạn mức. Vui lòng đợi 30–60 giây, thêm key vào GEMINI_API_KEYS hoặc bật thanh toán (Billing) cho key trên máy chủ.';
  }
  if (
    errorStr.includes('API_KEY_INVALID') ||
    errorStr.includes('API key not valid') ||
    errorStr.includes('400')
  ) {
    return 'Lỗi 400: Yêu cầu hoặc GEMINI_API_KEY không hợp lệ. Vui lòng kiểm tra lại cấu hình biến môi trường trên máy chủ.';
  }
  return errorStr;
};

type ThinkingMode = 'minimal' | 'low' | 'default';

const buildConfigForModel = (
  baseConfig: Record<string, unknown> | undefined,
  model: string,
  thinkingMode: ThinkingMode
): Record<string, unknown> | undefined => {
  if (thinkingMode === 'default') return baseConfig;
  const cfg: Record<string, unknown> = { ...(baseConfig || {}) };

  if (model === 'gemini-3.5-flash-lite') {
    // Mặc định của gemini-3.5-flash-lite đã là minimal (không tốn thinking tokens)
    return cfg;
  }
  if (model === 'gemini-helium') {
    cfg.thinkingConfig = {
      thinkingLevel: thinkingMode === 'minimal' ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
    };
    return cfg;
  }
  if (model === 'gemini-4-hydrogen') {
    // gemini-4-hydrogen không hỗ trợ MINIMAL (sẽ báo lỗi 400), mức thấp nhất là LOW
    cfg.thinkingConfig = {
      thinkingLevel: ThinkingLevel.LOW,
    };
    return cfg;
  }
  return cfg;
};

const safeParseJsonArray = (raw: string | undefined): unknown[] => {
  if (!raw || typeof raw !== 'string') return [];
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  }
};

const truncateText = (val: unknown, maxLen: number): string => {
  if (!val) return '';
  const clean = String(val)
    .replace(/data:image\/[^;\s]+;base64,[A-Za-z0-9+/=]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
};

const callGeminiWithRetryAndFallback = async (
  params: {
    contents: unknown;
    config?: Record<string, unknown>;
  },
  preferredModels: string[] = GENERATION_MODELS,
  options?: { thinkingMode?: ThinkingMode }
) => {
  const keys = ensureKeysConfigured();
  let lastError: unknown = null;
  const thinkingMode = options?.thinkingMode ?? 'default';

  // Xoay vòng round-robin giữa các key để chia tải đều cho nhiều giáo viên
  const startIdx = roundRobinCursor % keys.length;
  roundRobinCursor = (roundRobinCursor + 1) % keys.length;
  const rotatedKeys = keys.map((_, i) => {
    const originalIdx = (startIdx + i) % keys.length;
    return { apiKey: keys[originalIdx], label: `Key #${originalIdx + 1}` };
  });

  for (let mIdx = 0; mIdx < preferredModels.length; mIdx++) {
    const model = preferredModels[mIdx];
    const effectiveConfig = buildConfigForModel(params.config, model, thinkingMode);
    const now = Date.now();

    // Ưu tiên các key chưa bị tạm nghỉ (cooldown) cho model này
    const orderedKeys = [...rotatedKeys].sort((a, b) => {
      const coolA = Math.max(
        invalidKeyCooldownUntil.get(a.apiKey) || 0,
        pairCooldownUntil.get(`${a.apiKey}::${model}`) || 0
      );
      const coolB = Math.max(
        invalidKeyCooldownUntil.get(b.apiKey) || 0,
        pairCooldownUntil.get(`${b.apiKey}::${model}`) || 0
      );
      const readyA = coolA <= now ? 0 : 1;
      const readyB = coolB <= now ? 0 : 1;
      if (readyA !== readyB) return readyA - readyB;
      return coolA - coolB;
    });

    for (let kIdx = 0; kIdx < orderedKeys.length; kIdx++) {
      const { apiKey, label } = orderedKeys[kIdx];
      const ai = getClientForKey(apiKey);
      const maxRetries = orderedKeys.length > 1 ? 0 : 1;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const response = await ai.models.generateContent({
            model,
            contents: params.contents as never,
            config: effectiveConfig as never,
          });
          return response;
        } catch (err: unknown) {
          lastError = err;
          const errObj = err as { message?: string };
          const errStr =
            errObj?.message ||
            (typeof err === 'object' && err !== null ? JSON.stringify(err) : String(err));

          const isNotFoundOrDeprecated =
            errStr.includes('404') ||
            errStr.includes('NOT_FOUND') ||
            errStr.includes('not found') ||
            errStr.includes('no longer available') ||
            errStr.includes('is not found for API version');

          const isInvalidOrForbidden =
            errStr.includes('API_KEY_INVALID') ||
            errStr.includes('API key not valid') ||
            (errStr.includes('403') && !errStr.includes('503'));

          const isRateLimited =
            errStr.includes('RESOURCE_EXHAUSTED') ||
            errStr.includes('429') ||
            errStr.includes('quota');

          const isTransientOverload =
            errStr.includes('503') ||
            errStr.includes('UNAVAILABLE') ||
            errStr.includes('high demand') ||
            errStr.includes('500') ||
            errStr.includes('502') ||
            errStr.includes('504') ||
            errStr.includes('overloaded');

          console.warn(
            `[Gemini API] ${label} | Model ${model} (lần ${attempt + 1}/${maxRetries + 1}) gặp lỗi:`,
            errStr.slice(0, 260)
          );

          if (isNotFoundOrDeprecated) {
            if (mIdx < preferredModels.length - 1) {
              console.log(`[Gemini API] Model ${model} không khả dụng (404), chuyển sang: ${preferredModels[mIdx + 1]}`);
              kIdx = orderedKeys.length;
              break;
            }
            throw err;
          }

          if (isInvalidOrForbidden) {
            invalidKeyCooldownUntil.set(apiKey, Date.now() + 5 * 60 * 1000);
            if (kIdx < orderedKeys.length - 1) {
              console.log(`[Gemini API] ${label} lỗi quyền/key không hợp lệ, chuyển sang ${orderedKeys[kIdx + 1].label}`);
              break;
            }
            throw err;
          }

          if (isRateLimited) {
            pairCooldownUntil.set(`${apiKey}::${model}`, Date.now() + 60 * 1000);
            if (kIdx < orderedKeys.length - 1) {
              console.log(`[Gemini API] ${label} chạm giới hạn 429 trên ${model}, chuyển sang ${orderedKeys[kIdx + 1].label}`);
              break;
            }
            if (mIdx < preferredModels.length - 1) {
              console.log(`[Gemini API] Tất cả key đều chạm 429 trên ${model}, chuyển sang model: ${preferredModels[mIdx + 1]}`);
              break;
            }
            if (attempt < maxRetries) {
              await new Promise((res) => setTimeout(res, 2000));
              continue;
            }
            throw err;
          }

          if (isTransientOverload) {
            if (attempt < maxRetries) {
              await new Promise((res) => setTimeout(res, 1200));
              continue;
            }
            if (kIdx < orderedKeys.length - 1) {
              break;
            }
            if (mIdx < preferredModels.length - 1) {
              console.log(`[Gemini API] Chuyển sang model dự phòng: ${preferredModels[mIdx + 1]}`);
              break;
            }
          }

          throw err;
        }
      }
    }
  }

  throw lastError;
};

const buildExtractionInstruction = (withSolution: boolean = true) => `Bạn là chuyên gia khảo thí và giáo viên sư phạm hàng đầu THPT quốc gia Việt Nam (Toán, Vật lí, Hóa học, Sinh học, Tin học, Ngữ văn, Lịch sử, Địa lí, GDCD, Tiếng Anh).

    NHIỆM VỤ:
    1. Trích xuất đầy đủ, trung thực và chính xác toàn bộ câu hỏi, phương án, mức độ nhận biết và ĐIỀN ĐÁP ÁN ĐÚNG ('correctAnswer') từ tài liệu được cung cấp (file PDF hoặc đoạn văn bản).
    ${withSolution ? `2. TẠO LỜI GIẢI GỌN GÀNG, SÚC TÍCH 100% CHO TẤT CẢ CÁC CÂU HỎI (BẮT BUỘC): Điền đầy đủ vào trường 'solution'. TUYỆT ĐỐI KHÔNG ĐƯỢC ĐỂ TRỐNG TRƯỜNG 'solution' Ở BẤT KỲ CÂU HỎI NÀO.

    QUY TẮC VIẾT LỜI GIẢI ('solution') - NGẮN GỌN, VIẾT CÔNG THỨC RỒI BẰNG KẾT QUẢ, THEO GẠCH ĐẦU DÒNG (CỰC KỲ QUAN TRỌNG):
    - PHONG CÁCH: Trình bày đơn giản, súc tích bằng các gạch đầu dòng (- ...).
    - CÔNG THỨC & KẾT QUẢ: Viết công thức/định luật rồi ghi dấu bằng ra kết quả luôn (Dạng: [Công thức] = [Kết quả]). 
    TUYỆT ĐỐI BỎ QUA quá trình điền/thay thế số chi tiết, vụn vặt vào giữa các phép tính để tránh làm rối lời giải.
    - KHÔNG viết văn rườm rà, giải thích lòng vòng lan man.` : `2. KHÔNG TẠO LỜI GIẢI CHI TIẾT (QUAN TRỌNG): Để trường 'solution' là chuỗi rỗng "" hoặc null cho tất cả các câu hỏi. Vẫn BẮT BUỘC phải điền đáp án đúng 'correctAnswer' chính xác 100% (cho câu MCQ, GROUP-TF và SHORT) nhưng TUYỆT ĐỐI KHÔNG viết lời giải giải thích.`}

    1. MCQ (Trắc nghiệm 4 lựa chọn):
    - 'correctAnswer': BẮT BUỘC ĐIỀN (tuyệt đối không để trống/null) và PHẢI copy CHÍNH XÁC từng ký tự của phương án đúng trong mảng 'options' (không kèm nhãn A, B, C, D và không thêm dấu chấm thừa ở cuối).
    ${withSolution ? `- 'solution': Trình bày bằng gạch đầu dòng:
        - Áp dụng công thức: [Công thức] = [Kết quả].
        - Chọn đáp án: [Nội dung phương án đúng].` : `- 'solution': Để chuỗi rỗng "".`}

    2. GROUP-TF (Trắc nghiệm Đúng/Sai):
    - 'subQuestions': BẮT BUỘC có đủ 4 ý (a, b, c, d). Mỗi ý gồm 'text', 'correctAnswer' ("True" hoặc "False" — phải khớp đúng với Đúng/Sai trong lời giải) và 'level' ("B"|"H"|"VD"|"VDC").
    ${withSolution ? `- 'solution': BẮT BUỘC trình bày theo 4 ý a, b, c, d dạng gạch đầu dòng ngắn gọn:
        - a) Đúng. Vì [Công thức] = [Kết quả].
        - b) Sai. Vì [Công thức] = [Kết quả đúng].
        - c) Đúng. Vì [Lý do / Công thức ngắn gọn].
        - d) Sai. Vì [Lý do / Công thức ngắn gọn].` : `- 'solution': Để chuỗi rỗng "".`}

    3. SHORT (Trả lời ngắn):
    - 'type': BẮT BUỘC là "short".
    - 'correctAnswer': BẮT BUỘC là giá trị con số chính xác (VD: "12", "-3.5", "0.25").
    ${withSolution ? `- 'solution': Dùng các gạch đầu dòng ngắn gọn:
        - [Công thức/Định luật] = [Kết quả].
        - Đáp số: [Số].` : `- 'solution': Để chuỗi rỗng "".`}

    4. PHÂN TÍCH ĐÁP ÁN:
    - Quét toàn bộ nội dung để tìm bảng đáp án (thường ở cuối trang hoặc đính kèm).
    - Nếu tài liệu không có bảng đáp án, AI tự tính để xác định 'correctAnswer'.

    5. NHẬN DIỆN MỨC ĐỘ (level: "B" | "H" | "VD" | "VDC"):
    - Tự động nhận diện: [B], [NB] -> "B" (Nhận biết); [H], [TH] -> "H" (Thông hiểu); [VD] -> "VD" (Vận dụng); [VDC] -> "VDC" (Vận dụng cao).

    6. QUY TẮC CÔNG THỨC & ĐƠN VỊ:
    - Mọi công thức toán học phải bọc trong cặp dấu $...$ (VD: $x^2 + y^2 = R^2$, $\\Delta t = 2$ s).
    - TUYỆT ĐỐI KHÔNG dùng thẻ \\text{...}, \\mathrm{...}, \\mbox{...} (để tránh lỗi JSON escape \\t thành 'ext').
    - Đơn vị đo (m/s, km/h, kg, g, N, J, W, V, A, Hz, s, min, h, cm, rad/s...): Viết dạng văn bản thường ngoài dấu $ (VD: '$v = 20$ m/s', '$m = 5$ kg') hoặc viết trực tiếp (VD: '$20$ m/s').
    - Chỉ số trên/dưới (VD: $v_{max}$, $F_{ms}$, $m_1$, $x_2$): Viết thẳng chữ vào chỉ số không bọc \\text{}.

    7. LÀM SẠCH NHÃN:
    - Xóa nhãn "A.", "B.", "a)", "b)", "[B]", "(H)"... ở đầu nội dung câu hỏi và các phương án nhưng giữ nguyên dấu $ của LaTeX.

    VÍ DỤ CẤU TRÚC JSON:
    - MCQ: {"type": "mcq", "level": "B", "text": "Một vật dao động điều hòa...", "options": ["$10$ cm/s", "$20$ cm/s", "$30$ cm/s", "$40$ cm/s"], "correctAnswer": "$20$ cm/s", "solution": ${withSolution ? `"- Áp dụng công thức: $v_{max} = \\\\omega A = 20$ cm/s.\\\\n- Chọn đáp án: $20$ cm/s."` : `""`}}
    - GROUP-TF: {"type": "group-tf", "level": "H", "text": "Cho một vật dao động điều hòa có phương trình $x = 5\\\\cos(2\\\\pi t)$ cm...", "subQuestions": [{"text": "Biên độ dao động của vật là $5$ cm.", "correctAnswer": "True", "level": "B"}, {"text": "Tần số góc của dao động là $4\\\\pi$ rad/s.", "correctAnswer": "False", "level": "B"}, {"text": "Vận tốc cực đại của vật là $10\\\\pi$ cm/s.", "correctAnswer": "True", "level": "H"}, {"text": "Gia tốc cực đại của vật là $100\\\\pi^2$ cm/s$^2$.", "correctAnswer": "False", "level": "VD"}], "solution": ${withSolution ? `"- a) Đúng. Biên độ $A = 5$ cm.\\\\n- b) Sai. Tần số góc $\\\\omega = 2\\\\pi$ rad/s.\\\\n- c) Đúng. Vận tốc cực đại $v_{max} = \\\\omega A = 10\\\\pi$ cm/s.\\\\n- d) Sai. Gia tốc cực đại $a_{max} = \\\\omega^2 A = 20\\\\pi^2$ cm/s$^2$."` : `""`}}
    - SHORT: {"type": "short", "level": "VD", "text": "Một mạch dao động LC lí tưởng gồm cuộn cảm thuần $L = 2$ mH và tụ điện $C = 8$ pF. Chu kỳ dao động riêng của mạch là bao nhiêu microgiây (làm tròn đến 2 chữ số thập phân)?", "correctAnswer": "0.79", "solution": ${withSolution ? `"- Chu kỳ dao động: $T = 2\\\\pi\\\\sqrt{LC} = 2,51 \\\\cdot 10^{-6}$ s = $2,51$ $\\\\mu$s.\\\\n- Đáp số: $0.79$."` : `""`}}
    `;

export interface GeminiHandlerResponse {
  status: number;
  data: Record<string, unknown>;
}

export async function handleGeminiRequest(
  action: string,
  method: string,
  body: Record<string, any> | undefined
): Promise<GeminiHandlerResponse> {
  const payload = body && typeof body === 'object' ? body : {};

  if (action === 'status') {
    if (method !== 'GET') {
      return { status: 405, data: { error: 'Method not allowed' } };
    }
    const count = getGeminiApiKeys().length;
    return { status: 200, data: { ready: count > 0, keyCount: count } };
  }

  if (method !== 'POST') {
    return { status: 405, data: { error: 'Method not allowed' } };
  }

  switch (action) {
    case 'generate-quiz': {
      try {
        ensureKeysConfigured();
        const config = payload;

        let matrixPrompt = '';
        if (config.matrix) {
          matrixPrompt = `
    MA TRẬN ĐỘ KHÓ (PHÂN BỔ THEO % TỔNG SỐ CÂU):
    - Nhận biết (Easy/Knowledge): ${config.matrix.easy}% 
    - Thông hiểu (Medium/Understanding): ${config.matrix.medium}%
    - Vận dụng (Hard/Application): ${config.matrix.hard}%
    - Vận dụng cao (Very Hard/High Application): ${config.matrix.vhard}%
    Hãy phân bổ độ khó cho các câu hỏi sao cho tỉ lệ các mức độ sát với ma trận này nhất có thể.
    `;
        }

        const sourceInstruction = config.pdfBase64
          ? 'NGUỒN DỮ LIỆU: Hãy đọc kỹ file PDF được cung cấp. BẮT BUỘC chỉ được lấy dữ liệu, ý tưởng hoặc trích xuất trực tiếp các câu hỏi từ nội dung trong file PDF này để soạn đề. Không được tự ý chế tác nội dung nằm ngoài phạm vi tài liệu PDF trừ khi cần thiết để hoàn thiện cấu trúc câu hỏi.'
          : 'NGUỒN DỮ LIỆU: Sử dụng kho tri thức chuyên sâu của bạn về chương trình giáo dục phổ thông Việt Nam để soạn đề.';

        const prompt = `Bạn là chuyên gia soạn đề thi THPT quốc gia Việt Nam môn Toán/Lý/Hóa.
    ${sourceInstruction}

    YÊU CẦU CHI TIẾT:
    - Chủ đề: ${config.topic}.
    - Khối lớp: ${config.grade}.
    - Cấu trúc: ${config.part1Count} câu trắc nghiệm 4 lựa chọn (MCQ), ${config.part2Count} câu trắc nghiệm Đúng/Sai (Group-TF), ${config.part3Count} câu trả lời ngắn (Short).
    ${matrixPrompt}

    QUY TẮC KỸ THUẬT BẮT BUỘC:
    1. LaTeX & ĐƠN VỊ:
    - Bọc RIÊNG BIỆT từng biểu thức, công thức, ký hiệu toán/lý/hóa (VD: $\\Delta\\Phi$, $\\Omega$, $x^2$, $\\vec{v}$) trong cặp dấu $...$.
    - TUYỆT ĐỐI KHÔNG bọc cả câu văn bản tiếng Việt dài vào trong $...$. Chỉ bọc phần công thức.
    - Khi viết dấu suy ra, BẮT BUỘC dùng $\\Rightarrow$ (có dấu gạch chéo \\ và khoảng cách hai bên), TUYỆT ĐỐI KHÔNG viết 'Rightarrow' thiếu gạch chéo hoặc viết liền kề biến số.
    - Ký hiệu độ C viết là ^\\circ\\text{C} (VD: $10^\\circ\\text{C}$, $50^\\circ\\text{C}$, KHÔNG viết ^oC).
    - TUYỆT ĐỐI KHÔNG dùng thẻ \\text{...}, \\mathrm{...}, \\mbox{...} cho từ tiếng Việt có dấu.
    - Đơn vị đo (m/s, km/h, kg, g, N, J, W, V, A, Hz, s, min, h, cm, rad/s...): Viết dạng văn bản thường ngoài dấu $ (VD: '$v = 20$ m/s', '$m_1 = 1$ kg', '$Q_1 = 100$ J') hoặc viết trực tiếp ($20$ m/s).
    - Chỉ số trên/dưới: Viết trực tiếp (VD: $v_{max}$, $F_{ms}$, $m_1$, $T_2$).
    2. Solution (Lời giải): Lời giải đơn giản, súc tích bằng các gạch đầu dòng (- ...). Nêu công thức rồi ghi dấu bằng ra kết quả ngay ([Công thức] = [Kết quả]), TUYỆT ĐỐI BỎ QUA quá trình thay số/điền số vụn vặt vào giữa các phép tính để tránh rối mắt.
    3. MCQ: 'correctAnswer' phải là nội dung của phương án đúng (không kèm nhãn A, B, C, D). 'solution' gồm: - Áp dụng công thức: [Công thức] = [Kết quả]. - Chọn đáp án: [Phương án đúng].
    4. GROUP-TF: 
    - 'subQuestions' phải có chính xác 4 ý (a, b, c, d).
    - 'solution' trình bày 4 gạch đầu dòng ngắn gọn:
        - a) [Đúng/Sai]. Vì [Công thức] = [Kết quả]
        - b) [Đúng/Sai]. Vì [Công thức] = [Kết quả]
        ... (tương tự cho c, d)
    5. Options: Tuyệt đối KHÔNG bao gồm nhãn "A.", "B.", "C.", "D." vào nội dung phương án.
    6. JSON: Trả về kết quả dưới dạng mảng JSON chuẩn xác theo schema đã định.`;

        const contents = config.pdfBase64
          ? {
              parts: [
                { inlineData: { mimeType: 'application/pdf', data: config.pdfBase64 } },
                { text: prompt },
              ],
            }
          : prompt;

        const response = await callGeminiWithRetryAndFallback(
          {
            contents,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    type: { type: Type.STRING },
                    text: { type: Type.STRING },
                    level: { type: Type.STRING, nullable: true },
                    points: { type: Type.NUMBER },
                    options: { type: Type.ARRAY, items: { type: Type.STRING }, nullable: true },
                    correctAnswer: { type: Type.STRING, nullable: true },
                    solution: { type: Type.STRING },
                    subQuestions: {
                      type: Type.ARRAY,
                      nullable: true,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          text: { type: Type.STRING },
                          correctAnswer: { type: Type.STRING },
                          level: { type: Type.STRING, nullable: true },
                        },
                        required: ['text', 'correctAnswer'],
                      },
                    },
                  },
                  required: ['type', 'text', 'points', 'solution'],
                },
              },
            },
          },
          GENERATION_MODELS,
          { thinkingMode: 'low' }
        );

        return { status: 200, data: { text: response.text || '[]' } };
      } catch (error: unknown) {
        return { status: 500, data: { error: 'AI không thể tạo đề: ' + formatGeminiError(error) } };
      }
    }

    case 'generate-matrix-chunk': {
      try {
        ensureKeysConfigured();
        const { subject, grade, topic, promptAdditions, pdfBase64, chunkReqs } = payload;
        const reqList = Array.isArray(chunkReqs) ? chunkReqs : [];
        const chunkTotal = reqList.reduce((sum: number, r: { count?: number }) => sum + (Number(r.count) || 0), 0);

        const reqDescription = reqList
          .map(
            (r: { chapterName: string; type: string; level: string; count: number }, idx: number) => {
              const typeStr =
                r.type === 'mcq'
                  ? 'Trắc nghiệm nhiều lựa chọn 4 phương án (type: "mcq")'
                  : r.type === 'group-tf'
                  ? 'Trắc nghiệm Đúng/Sai gồm đúng 4 ý a, b, c, d (type: "group-tf")'
                  : 'Trả lời ngắn điền số/kết quả (type: "short")';
              const levelStr =
                r.level === 'B'
                  ? 'Nhận biết (level: "B")'
                  : r.level === 'H'
                  ? 'Thông hiểu (level: "H")'
                  : r.level === 'VD'
                  ? 'Vận dụng (level: "VD")'
                  : 'Vận dụng cao (level: "VDC")';
              return `  ${idx + 1}. Chương: "${r.chapterName}" | Loại: ${typeStr} | Mức độ: ${levelStr} -> BẮT BUỘC TẠO CHÍNH XÁC ${r.count} CÂU HỎI.`;
            }
          )
          .join('\n');

        const sourceInstruction = pdfBase64
          ? 'NGUỒN TÀI LIỆU PDF: Bạn được cung cấp tệp PDF. Hãy bóc tách hoặc sáng tạo câu hỏi bám sát tài liệu này. Nếu tài liệu không đủ các câu ở mức độ yêu cầu, hãy tự động soạn câu hỏi tương ứng với nội dung kiến thức trong tài liệu theo đúng mức độ.'
          : 'NGUỒN KIẾN THỨC: Bám sát khung chương trình giáo dục phổ thông mới (GDPT 2018) của Bộ GD&ĐT Việt Nam.';

        const prompt = `Bạn là chuyên gia khảo thí và ra đề thi chuẩn GDPT 2018 của Bộ Giáo dục & Đào tạo Việt Nam.
    ${sourceInstruction}

    THÔNG TIN ĐỀ THI:
    - Môn học: ${subject || 'Vật lí'}
    - Khối lớp: ${grade}
    - Tiêu đề / Chủ đề: ${topic || `Đề thi kiểm tra môn ${subject || 'Vật lí'} Khối ${grade}`}
    ${promptAdditions ? `\n- YÊU CẦU ĐẶC BIỆT CỦA GIÁO VIÊN:\n"""\n${promptAdditions}\n"""` : ''}

    DANH SÁCH CHI TIẾT CÁC CÂU CẦN TẠO THEO MA TRẬN (TỔNG CỘNG MẺ NÀY: ${chunkTotal} CÂU):
    ${reqDescription}

    QUY TẮC KỸ THUẬT BẮT BUỘC:
    1. MỖI CÂU HỎI trong mảng JSON trả về PHẢI CÓ ĐỦ:
    - "chapterName": Tên chương chính xác như đã yêu cầu ở trên.
    - "type": "mcq" | "group-tf" | "short".
    - "level": "B" | "H" | "VD" | "VDC".
    - "text": Nội dung câu hỏi.
    - "points": 0.25 (mcq), 1.0 (group-tf), 0.5 (short).
    - "solution": Lời giải súc tích, ngắn gọn, có công thức và kết luận.
    2. LOẠI CÂU:
    - "mcq": Cung cấp "options" gồm đúng 4 lựa chọn (không gắn nhãn A, B, C, D vào nội dung). "correctAnswer" là chuỗi phương án đúng.
    - "group-tf": Cung cấp "subQuestions" gồm chính xác 4 ý (a, b, c, d), mỗi ý có "text", "correctAnswer" ("True" hoặc "False"), "level".
    - "short": "correctAnswer" là đáp số ngắn gọn (dạng số thập phân, phân số, hoặc cụm ngắn).
    3. CÔNG THỨC VÀ KÝ HIỆU TOÁN/LÝ/HÓA:
    - BẮT BUỘC bọc riêng từng công thức, phương trình trong cặp dấu $...$ (VD: $x^2 + 2x - 3 = 0$, $F = ma$, $m_1 = 1$ kg).
    - TUYỆT ĐỐI KHÔNG bọc cả câu tiếng Việt vào dấu $...$.
    - Dấu suy ra BẮT BUỘC viết là $\\Rightarrow$ (có gạch chéo và khoảng cách). Không viết 'Rightarrow' dính liền.
    - Ký hiệu độ C viết là ^\\circ\\text{C} (VD: $10^\\circ\\text{C}$, $50^\\circ\\text{C}$, KHÔNG viết ^oC).
    - Tuyệt đối KHÔNG viết tiếng Việt có dấu trong thẻ \\text{} nếu không cần thiết.
    4. JSON: Trả về một mảng JSON các câu hỏi hợp lệ theo schema.`;

        const contents = pdfBase64
          ? {
              parts: [
                { inlineData: { mimeType: 'application/pdf', data: pdfBase64 } },
                { text: prompt },
              ],
            }
          : prompt;

        const response = await callGeminiWithRetryAndFallback(
          {
            contents,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    chapterName: { type: Type.STRING },
                    type: { type: Type.STRING },
                    text: { type: Type.STRING },
                    level: { type: Type.STRING, nullable: true },
                    points: { type: Type.NUMBER, nullable: true },
                    options: { type: Type.ARRAY, items: { type: Type.STRING }, nullable: true },
                    correctAnswer: { type: Type.STRING, nullable: true },
                    solution: { type: Type.STRING },
                    subQuestions: {
                      type: Type.ARRAY,
                      nullable: true,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          text: { type: Type.STRING },
                          correctAnswer: { type: Type.STRING },
                          level: { type: Type.STRING, nullable: true },
                        },
                        required: ['text', 'correctAnswer'],
                      },
                    },
                  },
                  required: ['type', 'text', 'solution'],
                },
              },
            },
          },
          GENERATION_MODELS,
          { thinkingMode: 'low' }
        );

        return { status: 200, data: { text: response.text || '[]' } };
      } catch (error: unknown) {
        return {
          status: 500,
          data: { error: `AI không thể tạo câu hỏi theo ma trận: ${formatGeminiError(error)}` },
        };
      }
    }

    case 'parse-pdf': {
      try {
        ensureKeysConfigured();
        const { base64Data, withSolution = true } = payload;
        const includeSol = Boolean(withSolution);
        const instruction = buildExtractionInstruction(includeSol);

        const itemProperties: Record<string, unknown> = {
          type: { type: Type.STRING },
          text: { type: Type.STRING },
          level: { type: Type.STRING, nullable: true },
          options: { type: Type.ARRAY, items: { type: Type.STRING }, nullable: true },
          correctAnswer: { type: Type.STRING, nullable: true },
          subQuestions: {
            type: Type.ARRAY,
            nullable: true,
            items: {
              type: Type.OBJECT,
              properties: {
                text: { type: Type.STRING },
                correctAnswer: { type: Type.STRING },
                level: { type: Type.STRING, nullable: true },
              },
              required: ['text', 'correctAnswer'],
            },
          },
        };
        if (includeSol) {
          itemProperties.solution = { type: Type.STRING, nullable: true };
        }

        const response = await callGeminiWithRetryAndFallback(
          {
            contents: {
              parts: [
                { inlineData: { mimeType: 'application/pdf', data: base64Data } },
                { text: instruction },
              ],
            },
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: itemProperties,
                  required: ['type', 'text'],
                },
              },
            },
          },
          GENERATION_MODELS,
          { thinkingMode: 'low' }
        );

        return { status: 200, data: { text: response.text || '[]' } };
      } catch (error: unknown) {
        return { status: 500, data: { error: 'Lỗi đọc PDF: ' + formatGeminiError(error) } };
      }
    }

    case 'parse-text': {
      try {
        ensureKeysConfigured();
        const { rawText, withSolution = true } = payload;
        const includeSol = Boolean(withSolution);
        const instruction = buildExtractionInstruction(includeSol);

        const itemProperties: Record<string, unknown> = {
          type: { type: Type.STRING },
          text: { type: Type.STRING },
          level: { type: Type.STRING, nullable: true },
          options: { type: Type.ARRAY, items: { type: Type.STRING }, nullable: true },
          correctAnswer: { type: Type.STRING, nullable: true },
          subQuestions: {
            type: Type.ARRAY,
            nullable: true,
            items: {
              type: Type.OBJECT,
              properties: {
                text: { type: Type.STRING },
                correctAnswer: { type: Type.STRING },
                level: { type: Type.STRING, nullable: true },
              },
              required: ['text', 'correctAnswer'],
            },
          },
        };
        if (includeSol) {
          itemProperties.solution = { type: Type.STRING, nullable: true };
        }

        const response = await callGeminiWithRetryAndFallback(
          {
            contents: `${instruction}\n\nNỘI DUNG VĂN BẢN CẦN TRÍCH XUẤT:\n${rawText || ''}`,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: itemProperties,
                  required: ['type', 'text'],
                },
              },
            },
          },
          GENERATION_MODELS,
          { thinkingMode: 'low' }
        );

        return { status: 200, data: { text: response.text || '[]' } };
      } catch (error: unknown) {
        return { status: 500, data: { error: 'Lỗi bóc tách văn bản: ' + formatGeminiError(error) } };
      }
    }

    case 'solve-question': {
      try {
        ensureKeysConfigured();
        const { question, subject = 'Vật lí', grade = '12' } = payload;

        let questionDesc = `NỘI DUNG CÂU HỎI:\n${question?.text || ''}\n`;
        if (question?.type === 'mcq' && Array.isArray(question.options)) {
          questionDesc += `CÁC PHƯƠNG ÁN:\n${question.options
            .map((opt: string, i: number) => `${String.fromCharCode(65 + i)}. ${opt}`)
            .join('\n')}\n`;
          if (question.correctAnswer) {
            questionDesc += `ĐÁP ÁN ĐÃ CHỌN: ${question.correctAnswer}\n`;
          }
        } else if (question?.type === 'group-tf' && Array.isArray(question.subQuestions)) {
          questionDesc += `CÁC Ý TRẮC NGHIỆM ĐÚNG/SAI:\n${question.subQuestions
            .map(
              (sq: { text: string; correctAnswer: string }, i: number) =>
                `${String.fromCharCode(97 + i)}) ${sq.text} (Hiện tại: ${sq.correctAnswer === 'True' ? 'Đúng' : 'Sai'})`
            )
            .join('\n')}\n`;
        } else if (question?.type === 'short' && question.correctAnswer) {
          questionDesc += `ĐÁP SỐ ĐÃ NHẬP: ${question.correctAnswer}\n`;
        }

        const prompt = `Bạn là giáo viên chuyên môn môn ${subject} khối lớp ${grade} THPT Việt Nam.
    NHIỆM VỤ: Hãy giải bài toán/câu hỏi sau một cách ngắn gọn, sư phạm, bước giải súc tích, mạch lạc và chính xác 100%.

    ${questionDesc}

    YÊU CẦU LỜI GIẢI ('solution') - BẮT BUỘC:
    1. PHONG CÁCH & QUY TẮC CÔNG THỨC:
    - Trình bày đơn giản bằng các gạch đầu dòng (- ...).
    - Nêu công thức/định luật rồi ghi dấu bằng ra kết quả luôn (Dạng: [Công thức] = [Kết quả]). 
    - TUYỆT ĐỐI BỎ QUA quá trình điền/thay thế số chi tiết, vụn vặt vào giữa các phép tính để tránh rối mắt.
    2. CẤU TRÚC THEO DẠNG:
    - Với MCQ (Trắc nghiệm 4 lựa chọn):
        - Áp dụng công thức: [Công thức] = [Kết quả].
        - Chọn đáp án: [Phương án đúng].
    - Với GROUP-TF (Đúng/Sai): BẮT BUỘC giải thích cho cả 4 ý theo gạch đầu dòng ngắn gọn:
        - a) [Đúng/Sai]. Vì [Công thức] = [Kết quả].
        - b) [Đúng/Sai]. Vì [Công thức] = [Kết quả đúng].
        - c) [Đúng/Sai]. Vì [Công thức / Lý do ngắn gọn].
        - d) [Đúng/Sai]. Vì [Công thức / Lý do ngắn gọn].
    - Với SHORT (Trả lời ngắn):
        - [Công thức/Định luật] = [Kết quả].
        - Đáp số: [Số].
    3. CÔNG THỨC, KÝ HIỆU & ĐƠN VỊ:
    - Mọi công thức, biểu thức bọc RIÊNG BIỆT trong $...$. TUYỆT ĐỐI KHÔNG bọc cả đoạn văn hoặc cả câu tiếng Việt vào $...$.
    - Dấu suy ra BẮT BUỘC viết có dấu gạch chéo \\ và khoảng cách: $\\Rightarrow$ hoặc \\Rightarrow (TUYỆT ĐỐI KHÔNG viết Rightarrow thiếu gạch chéo hoặc viết dính liền biến số).
    - Ký hiệu độ C viết là ^\\circ\\text{C} (VD: $10^\\circ\\text{C}$, $50^\\circ\\text{C}$, KHÔNG viết ^oC).
    - TUYỆT ĐỐI KHÔNG dùng \\text{...}, \\mathrm{...} cho các từ tiếng Việt có dấu trong công thức.
    - Đơn vị viết bên ngoài dấu $ (VD: '$v = 20$ m/s', '$m_1 = 1$ kg', '$Q_1 = 100$ J').
    - Chỉ số dưới viết trực tiếp (VD: $v_{max}$, $F_{ms}$, $m_1$, $T_2$).
    4. ĐÁP ÁN ĐÚNG ('correctAnswer'): Nếu câu hỏi chưa có đáp án hoặc bạn tìm ra đáp án đúng, hãy cung cấp nội dung đáp án đúng.`;

        const response = await callGeminiWithRetryAndFallback(
          {
            contents: prompt,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  solution: { type: Type.STRING },
                  correctAnswer: { type: Type.STRING, nullable: true },
                },
                required: ['solution'],
              },
            },
          },
          GENERATION_MODELS,
          { thinkingMode: 'low' }
        );

        return { status: 200, data: { text: response.text || '{}' } };
      } catch (error: unknown) {
        return { status: 500, data: { error: 'Lỗi AI giải câu hỏi: ' + formatGeminiError(error) } };
      }
    }

    case 'classify-chapters': {
      try {
        ensureKeysConfigured();
        const { batch, chapters, subject = 'Vật lí', grade = '12' } = payload;

        const chaptersList: { id: string; name: string }[] = Array.isArray(chapters) ? chapters : [];
        const batchList: {
          id: string;
          text?: string;
          options?: string[];
          subQuestions?: { text?: string }[];
        }[] = Array.isArray(batch) ? batch : [];

        if (chaptersList.length === 0 || batchList.length === 0) {
          return { status: 200, data: { text: '[]' } };
        }

        const chaptersListText = chaptersList
          .map((c, idx) => `${idx}: ${truncateText(c.name, 80)}`)
          .join('\n');

        const questionsText = batchList
          .map((q, idx) => {
            let line = `${idx}: ${truncateText(q.text, 240)}`;
            if (Array.isArray(q.subQuestions) && q.subQuestions.length > 0) {
              line += ` | Ý: ${q.subQuestions.map((s) => truncateText(s.text, 70)).join('; ')}`;
            } else if (Array.isArray(q.options) && q.options.length > 0) {
              line += ` | PA: ${truncateText(q.options.join('/'), 100)}`;
            }
            return line;
          })
          .join('\n');

        const isPhysics = String(subject).toLowerCase().includes('lý') || String(subject).toLowerCase().includes('lí');
        const physicsNote = isPhysics
          ? '\nLưu ý Vật lí: "khí lí tưởng/khối khí/đẳng áp/đẳng nhiệt/đẳng tích/Boyle/Charles/pV/T/áp suất khí" -> Khí lí tưởng; "nhiệt dung riêng/chuyển thể/nóng chảy/hóa hơi/nội năng ΔU=A+Q/thang nhiệt độ" -> Vật lí nhiệt.'
          : '';

        const prompt = `Gán chương môn ${subject} ${grade} (GDPT 2018).
Chương:
${chaptersListText}
${physicsNote}

Câu hỏi (${batchList.length} câu):
${questionsText}

Trả về JSON array [{"i": <chỉ số câu>, "c": <chỉ số chương 0..${chaptersList.length - 1}>}].`;

        const response = await callGeminiWithRetryAndFallback(
          {
            contents: prompt,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    i: { type: Type.INTEGER },
                    c: { type: Type.INTEGER },
                  },
                  required: ['i', 'c'],
                },
              },
            },
          },
          FAST_CLASSIFY_MODELS,
          { thinkingMode: 'minimal' }
        );

        const compact = safeParseJsonArray(response.text) as { i?: number; c?: number }[];
        const mapped = compact
          .map((item) => {
            const q = typeof item?.i === 'number' ? batchList[item.i] : undefined;
            const ch = typeof item?.c === 'number' ? chaptersList[item.c] : undefined;
            if (!q || !ch) return null;
            return {
              questionId: q.id,
              chapterId: ch.id,
              chapterName: ch.name,
            };
          })
          .filter(Boolean);

        return { status: 200, data: { text: JSON.stringify(mapped) } };
      } catch (error: unknown) {
        return { status: 500, data: { error: formatGeminiError(error) } };
      }
    }

    case 'classify-levels': {
      try {
        ensureKeysConfigured();
        const { batch, subject = 'Vật lí', grade = '12' } = payload;
        const batchList: {
          id: string;
          type: string;
          text?: string;
          options?: string[];
          subQuestions?: { text?: string }[];
          solution?: string;
        }[] = Array.isArray(batch) ? batch : [];

        if (batchList.length === 0) {
          return { status: 200, data: { text: '[]' } };
        }

        const questionsText = batchList
          .map((q, idx) => {
            let line = `${idx} [${q.type}]: ${truncateText(q.text, 240)}`;
            if (q.type === 'group-tf' && Array.isArray(q.subQuestions) && q.subQuestions.length > 0) {
              line +=
                ' | ' +
                q.subQuestions
                  .map((sq, sIdx) => `${String.fromCharCode(97 + sIdx)}) ${truncateText(sq.text, 85)}`)
                  .join(' ; ');
            } else if (Array.isArray(q.options) && q.options.length > 0) {
              line += ` | PA: ${truncateText(q.options.join('/'), 90)}`;
            }
            if (q.solution) {
              line += ` | Giải: ${truncateText(q.solution, 100)}`;
            }
            return line;
          })
          .join('\n');

        const prompt = `Gán mức độ nhận thức THPT môn ${subject} ${grade} cho ${batchList.length} câu:
- B: Nhận biết (đọc trực tiếp, khái niệm/công thức 1 bước)
- H: Thông hiểu (biến đổi 2-3 bước cơ bản, hiểu bản chất)
- VD: Vận dụng (tổng hợp nhiều bước, bài toán thực tế)
- VDC: Vận dụng cao (cực trị/tham số khó, phân loại 9-10)
Với [group-tf]: phân tích độc lập từng ý a,b,c,d (KHÔNG rập khuôn a=B,b=H,c=VD,d=VDC) và trả thêm mảng "s" gồm đúng số phần tử ý con.

Câu hỏi:
${questionsText}

Trả về JSON array [{"i": <chỉ số>, "l": "B"|"H"|"VD"|"VDC", "s": ["B","H",...]}].`;

        const response = await callGeminiWithRetryAndFallback(
          {
            contents: prompt,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    i: { type: Type.INTEGER },
                    l: { type: Type.STRING, enum: ['B', 'H', 'VD', 'VDC'] },
                    s: {
                      type: Type.ARRAY,
                      nullable: true,
                      items: { type: Type.STRING, enum: ['B', 'H', 'VD', 'VDC'] },
                    },
                  },
                  required: ['i', 'l'],
                },
              },
            },
          },
          FAST_CLASSIFY_MODELS,
          { thinkingMode: 'minimal' }
        );

        const compact = safeParseJsonArray(response.text) as { i?: number; l?: string; s?: string[] }[];
        const mapped = compact
          .map((item) => {
            const q = typeof item?.i === 'number' ? batchList[item.i] : undefined;
            if (!q) return null;
            const subQuestionLevels = Array.isArray(item.s)
              ? item.s.map((lvl, idx) => ({ index: idx, level: lvl }))
              : undefined;
            return {
              questionId: q.id,
              level: item.l || 'H',
              subQuestionLevels,
            };
          })
          .filter(Boolean);

        return { status: 200, data: { text: JSON.stringify(mapped) } };
      } catch (error: unknown) {
        return { status: 500, data: { error: formatGeminiError(error) } };
      }
    }

    default:
      return { status: 404, data: { error: `Unknown Gemini API action: ${action}` } };
  }
}
