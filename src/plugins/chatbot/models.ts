import OpenAI from 'openai';
import axios from 'axios';
import sharp from 'sharp';
import { jsonrepair, JSONRepairError } from 'jsonrepair';
import {
    ChatCompletionCreateParamsNonStreaming,
    ChatCompletionMessageParam,
    ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { ResponseFormatJSONObject, ResponseFormatJSONSchema } from 'openai/resources/shared';
import { ChatbotRuntimeConfig } from './config';
import { chatOpenAIHeaders, StructuredOutputMode } from './providers';

function createOpenAI(apiKey: string, baseURL: string, sessionId: string) {
    return new OpenAI({
        apiKey,
        baseURL,
        defaultHeaders: chatOpenAIHeaders(baseURL, sessionId),
    });
}

/**
 * 本地 token 估算（API usage 缺失时的 fallback）：
 * CJK 按 ~0.9 token/字，其它按 ~4 字符/token。
 */
export function estimateTokens(text: string): number {
    if (!text) return 0;
    let cjk = 0;
    let other = 0;
    for (const ch of text) {
        if (/[\u3400-\u9FFF\uF900-\uFAFF]/.test(ch)) cjk++;
        else other++;
    }
    return Math.ceil(cjk * 0.9 + other / 4);
}

/**
 * jsonrepair 兜底：模型偶尔会输出缺失冒号和值的键（如 {"text","other":"x"}），
 * jsonrepair 对此会抛 "Colon expected"；此时在报错位置补 ":null" 后重试。
 */
function repairJson(raw: string): string {
    let text = raw;
    for (let i = 0; i < 10; i++) {
        try {
            return jsonrepair(text);
        } catch (err) {
            if (!(err instanceof JSONRepairError) || !/^Colon expected/.test(err.message))
                throw err;
            const pos = err.position;
            text = `${text.slice(0, pos)}:null${text.slice(pos)}`;
        }
    }
    throw new Error('jsonrepair failed after 10 attempts');
}

/**
 * 从模型输出中提取第一个 JSON 对象（兼容代码块/前后缀）。
 * json_object 模式下模型可能输出不严格合法的 JSON，普通 parse 失败时用 jsonrepair 兜底。
 */
export function extractJson(text: string, mode?: StructuredOutputMode): unknown {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const raw = text.slice(start, end + 1);
    try {
        return JSON.parse(raw);
    } catch {
        if (mode !== 'json_object') return null;
        try {
            const repaired = repairJson(raw);
            log.debug(`chatbot jsonrepair 修复非法 JSON 成功: ${repaired.slice(0, 200)}`);
            return JSON.parse(repaired);
        } catch (err) {
            log.debug(`chatbot jsonrepair 修复失败: ${err instanceof Error ? err.message : err}`);
            return null;
        }
    }
}

export interface ChatUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
}

export interface ChatResult {
    content: string;
    usage?: ChatUsage;
}

function parseUsage(u: unknown): ChatUsage | undefined {
    const o = u as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    if (!o || typeof o !== 'object') return undefined;
    return {
        promptTokens: Number(o.prompt_tokens) || 0,
        completionTokens: Number(o.completion_tokens) || 0,
        totalTokens: Number(o.total_tokens) || 0,
    };
}

const BOT_ACTION_SCHEMA: { [key: string]: unknown } = {
    type: 'object',
    properties: {
        action: {
            type: 'string',
            enum: ['reply', 'silent'],
            description: 'reply=发送回复；silent=不回复',
        },
        parts: {
            type: 'array',
            description: '回复片段；silent 时为空数组',
            items: {
                type: 'object',
                properties: {
                    type: {
                        type: 'string',
                        enum: ['text', 'library_image', 'mention'],
                        description: 'text=正文；library_image=从图库选表情；mention=@ 群友',
                    },
                    text: { type: 'string', description: 'type=text 时的回复正文' },
                    query: {
                        type: 'string',
                        description: 'type=library_image 时的情感/情境关键词，可多词空格分隔',
                    },
                    reason: { type: 'string', description: '选图或 @ 的理由' },
                    openid: {
                        type: 'string',
                        description: 'type=mention 时被 @ 用户的 openid，必须来自本轮消息标注',
                    },
                },
                required: ['type'],
                additionalProperties: false,
            },
        },
    },
    required: ['action', 'parts'],
    additionalProperties: false,
};

const VISION_ITEM_SCHEMA: { [key: string]: unknown } = {
    type: 'object',
    properties: {
        summary: { type: 'string', description: '一句话内容概要' },
        is_meme: { type: 'boolean', description: '是否为适合群聊发送的表情包' },
        emotion_tags: {
            type: 'array',
            items: { type: 'string' },
            description: '情感/情绪标签',
        },
        style_tags: {
            type: 'array',
            items: { type: 'string' },
            description: '画风/形式标签',
        },
        scene_tags: {
            type: 'array',
            items: { type: 'string' },
            description: '场景/背景标签',
        },
        content_tags: {
            type: 'array',
            items: { type: 'string' },
            description: '动作/文案/内容标签',
        },
        subject_tags: {
            type: 'array',
            items: { type: 'string' },
            description: '主体/外貌标签',
        },
        nsfw_risk: {
            type: 'string',
            enum: ['low', 'mid', 'high'],
            description: '不当内容风险',
        },
    },
    required: [
        'summary',
        'is_meme',
        'emotion_tags',
        'style_tags',
        'scene_tags',
        'content_tags',
        'subject_tags',
        'nsfw_risk',
    ],
    additionalProperties: false,
};

function jsonSchemaFormat(
    name: string,
    schema: { [key: string]: unknown },
    description?: string,
): ResponseFormatJSONSchema {
    return {
        type: 'json_schema',
        json_schema: { name, description, strict: true, schema },
    };
}

function botActionResponseFormat(
    mode: StructuredOutputMode,
): ResponseFormatJSONSchema | ResponseFormatJSONObject | undefined {
    if (mode === 'off') return undefined;
    if (mode === 'json_schema') {
        return jsonSchemaFormat('bot_action', BOT_ACTION_SCHEMA, '群聊被动 AI 的结构化动作');
    }
    return { type: 'json_object' };
}

function visionResponseFormat(
    mode: StructuredOutputMode,
    multi: boolean,
): ResponseFormatJSONSchema | ResponseFormatJSONObject | undefined {
    if (mode === 'off') return undefined;
    if (mode === 'json_schema') {
        const schema: { [key: string]: unknown } = multi
            ? {
                  type: 'object',
                  properties: { images: { type: 'array', items: VISION_ITEM_SCHEMA } },
                  required: ['images'],
                  additionalProperties: false,
              }
            : VISION_ITEM_SCHEMA;
        return jsonSchemaFormat(multi ? 'vision_batch' : 'vision_item', schema, '看图结构化标注');
    }
    return { type: 'json_object' };
}

function isResponseFormatUnsupported(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return /response_format|json_schema|json_object|structured output/i.test(msg);
}

/**
 * 带结构化输出的 chat.completions.create。
 * 百炼文档：开启结构化输出时不要设 max_tokens，以免 JSON 被截断。
 * json_schema 不被当前模型接受时回落 json_object。
 */
async function createChatCompletion(
    openai: OpenAI,
    params: Omit<ChatCompletionCreateParamsNonStreaming, 'response_format' | 'max_tokens'> & {
        response_format?: ResponseFormatJSONSchema | ResponseFormatJSONObject;
        /** 非结构化时才传；结构化输出禁止 max_tokens */
        max_tokens?: number;
    },
) {
    const { response_format, max_tokens, ...rest } = params;
    const body: ChatCompletionCreateParamsNonStreaming = {
        ...rest,
        ...(response_format ? { response_format } : { max_tokens: max_tokens ?? 600 }),
    };
    try {
        return await openai.chat.completions.create(body);
    } catch (err) {
        if (response_format?.type === 'json_schema' && isResponseFormatUnsupported(err)) {
            log.warn(
                `chatbot json_schema 不被接受，回落 json_object: ${err instanceof Error ? err.message : err}`,
            );
            return openai.chat.completions.create({
                ...rest,
                response_format: { type: 'json_object' },
            });
        }
        throw err;
    }
}

/** 对话文本（OpenAI 兼容）；token 估算优先 API usage */
export async function chatCompletion(
    messages: ChatCompletionMessageParam[],
    cfg: ChatbotRuntimeConfig,
    jsonMode = false,
    sessionId = '',
): Promise<ChatResult> {
    const apiKey = cfg.apiKey;
    if (!apiKey) throw new Error('chatbot: 对话 apiKey 未配置（ai.json chatbot.apiKey）');
    const openai = createOpenAI(apiKey, cfg.baseURL, sessionId);
    const mode: StructuredOutputMode = jsonMode ? cfg.structuredOutputMode : 'off';
    const completion = await createChatCompletion(openai, {
        model: cfg.chatModel,
        messages,
        temperature: 0.9,
        max_tokens: 600,
        response_format: jsonMode ? botActionResponseFormat(mode) : undefined,
    });
    return {
        content: completion.choices?.[0]?.message?.content || '',
        usage: parseUsage(completion.usage),
    };
}

/**
 * 对话文本 + MCP 工具调用（原生 function calling）。
 * 模型请求工具 → 执行（onToolCall）→ 以 role:'tool' 回填 → 循环，最多 maxToolRounds 轮；
 * 轮次耗尽后不带 tools 收尾一次，强制模型给出最终回复（走结构化输出）。
 * toolResultMaxChars 控制回填给模型的单个工具结果长度（搜索类结果可放宽）。
 */
export async function chatCompletionWithTools(
    messages: ChatCompletionMessageParam[],
    cfg: ChatbotRuntimeConfig,
    tools: ChatCompletionTool[],
    onToolCall: (fullName: string, argsText: string) => Promise<string>,
    sessionId = '',
    toolResultMaxChars = 2000,
): Promise<ChatResult> {
    const apiKey = cfg.apiKey;
    if (!apiKey) throw new Error('chatbot: 对话 apiKey 未配置（ai.json chatbot.apiKey）');
    const openai = createOpenAI(apiKey, cfg.baseURL, sessionId);
    const msgs: ChatCompletionMessageParam[] = [...messages];
    for (let round = 0; round <= cfg.maxToolRounds; round++) {
        const completion = await openai.chat.completions.create({
            model: cfg.chatModel,
            messages: msgs,
            tools,
            tool_choice: 'auto',
            max_tokens: 600,
            temperature: 0.9,
        });
        const m = completion.choices?.[0]?.message;
        if (!m?.tool_calls?.length) {
            return { content: m?.content || '', usage: parseUsage(completion.usage) };
        }
        msgs.push(m as ChatCompletionMessageParam);
        for (const tc of m.tool_calls) {
            if (tc.type !== 'function' || !tc.function) continue; // 只处理 function 工具
            const argsText =
                typeof tc.function.arguments === 'string'
                    ? tc.function.arguments
                    : JSON.stringify(tc.function.arguments || {});
            let result: string;
            try {
                result = await onToolCall(tc.function.name, argsText);
            } catch (err) {
                result = `工具调用异常: ${err instanceof Error ? err.message : String(err)}`;
            }
            msgs.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: result.slice(0, toolResultMaxChars),
            });
        }
    }
    const mode = cfg.structuredOutputMode;
    const final = await createChatCompletion(openai, {
        model: cfg.chatModel,
        messages: msgs,
        temperature: 0.9,
        max_tokens: 600,
        response_format: botActionResponseFormat(mode),
    });
    return {
        content: final.choices?.[0]?.message?.content || '',
        usage: parseUsage(final.usage),
    };
}

/** 压缩任务：dpsk 生成群聊记忆摘要 */
export async function summarizeTranscript(
    groupOpenid: string,
    transcript: string,
    cfg: ChatbotRuntimeConfig,
): Promise<string> {
    const messages: ChatCompletionMessageParam[] = [
        {
            role: 'system',
            content:
                '你是群聊记忆压缩助手。把以下 QQ 群聊记录压缩成不超过 300 字的中文摘要，保留关键人物、话题、情绪、梗和图片描述，按时间顺序组织。只输出摘要正文，不要解释。',
        },
        {
            role: 'user',
            content: `群 openid: ${groupOpenid}\n\n聊天记录：\n${transcript.slice(0, 30000)}`,
        },
    ];
    const res = await chatCompletion(messages, cfg, false, groupOpenid);
    return res.content.trim();
}

export interface VisionInputImage {
    buffer: Buffer;
    mime: string;
    ext: string;
    width?: number;
    height?: number;
}

export interface VisionResult {
    summary: string;
    /**
     * 全部短标签（兼容旧逻辑 / 设置页展示）。
     * 由 emotion + style + scene + content + subject 等合并去重。
     */
    tags: string[];
    /** 情感/情绪标签（委屈/撒娇/可怜…）；语义选图仅用此类 */
    emotionTags: string[];
    /** 形式/画风标签（Q版/表情包/动图…）；入库保留，选图不计分 */
    styleTags: string[];
    /** 场景/背景标签（雪地/床边/绿幕…） */
    sceneTags: string[];
    /** 内容标签（动作、OCR 文案、梗文本…） */
    contentTags: string[];
    /** 主体标签（角色名、外貌特征、物种…） */
    subjectTags: string[];
    nsfwRisk: 'low' | 'mid' | 'high';
    /** 是否为表情包（视觉模型 is_meme 判定；供图库入库决策与选图偏好） */
    isMeme: boolean;
}

/** 百炼视觉：边长须 >10；过大则缩边控制 token */
const VISION_MAX_EDGE = 1024;
const VISION_MIN_EDGE = 32;

function toVisionDataUrl(img: VisionInputImage): Promise<string> {
    const buf = img.buffer;
    const mime = img.mime || 'image/png';
    const w = img.width || 0;
    const h = img.height || 0;
    const isGif = img.ext === 'gif' || mime === 'image/gif';
    const tooBig = w > VISION_MAX_EDGE || h > VISION_MAX_EDGE;
    const tooSmall = (w > 0 && w < VISION_MIN_EDGE) || (h > 0 && h < VISION_MIN_EDGE);
    if (!isGif && !tooBig && !tooSmall) {
        return Promise.resolve(`data:${mime};base64,${buf.toString('base64')}`);
    }
    let pipeline = sharp(img.buffer, { animated: false }).rotate();
    if (tooSmall) {
        pipeline = pipeline.resize({
            width: Math.max(VISION_MIN_EDGE, w || VISION_MIN_EDGE),
            height: Math.max(VISION_MIN_EDGE, h || VISION_MIN_EDGE),
            fit: 'contain',
            background: { r: 255, g: 255, b: 255, alpha: 1 },
        });
    } else if (tooBig) {
        pipeline = pipeline.resize({
            width: VISION_MAX_EDGE,
            height: VISION_MAX_EDGE,
            fit: 'inside',
        });
    }
    return pipeline
        .png()
        .toBuffer()
        .then((b) => `data:image/png;base64,${b.toString('base64')}`)
        .catch(() => `data:${mime};base64,${buf.toString('base64')}`);
}

/** is_meme 判定准则：供图库入库；聊天记录/App 截图等必须 false */
const VISION_MEME_RULES = [
    'is_meme 判定（严格）：',
    'true=适合在群聊快速发送的表情包/反应图/梗图：主体单一、画面简洁、常带夸张表情或短文案，边长通常不大。',
    'false=以下一律 false：聊天记录/会话长截图（多条气泡、头像列表、时间戳）；微信/QQ/Telegram 等 IM 界面；',
    '手机/电脑 App 界面截图（状态栏、导航栏、底部 Tab、设置页、浏览器、相册、游戏全屏 UI、文档表格）；',
    '实拍照片、风景/合影、海报长图、多页拼图、二维码为主的图。',
    '拿不准时 is_meme=false。',
].join('');

/**
 * 标签分类准则：情感 / 形式 / 场景 / 内容 / 主体 必须拆开。
 * 例：["委屈","撒娇","妈妈","白发","Q版","表情包","可怜","探头"]
 * → emotion=["委屈","撒娇","可怜"]；style=["Q版","表情包"]；subject=["妈妈","白发"]；content=["探头"]
 */
const VISION_TAG_RULES = [
    '标签分类（必须拆开，勿混写；各类勿重复）：',
    'emotion_tags：仅情感/情绪/态度（委屈、撒娇、可怜、开心、生气、无语、害羞、宠溺、得意、震惊…），2～6 个。',
    'style_tags：仅画风/形式/媒介（Q版、表情包、动图、静图、梗图、贴纸、二次元、卡通、插画、三视图、3D…），0～4 个。',
    'scene_tags：仅场景/背景/环境（雪地、床边、长椅、绿幕、室内、教室、海边…），0～3 个；无则 []。',
    'content_tags：动作/姿态/OCR文案/梗文本（探头、捂脸、抱着、张嘴、配文原句…），0～5 个。',
    'subject_tags：主体对象（角色名、外貌、物种：白发、粉发、兔耳、猫、熊猫头…），0～5 个。',
    '「表情包」「Q版」「动图」等一律放 style_tags；禁止把形式词放进 emotion/content/subject。',
].join('');

/** 已知形式/元标签：vision 漏分时兜底，且选图 query 会过滤这些词 */
export const STICKER_STYLE_META_TAGS = new Set(
    [
        'q版',
        'q 版',
        '表情包',
        '表情',
        '动图',
        '静图',
        '梗图',
        '反应图',
        '贴纸',
        'meme',
        'sticker',
        'gif',
        'webp',
        '卡通',
        '动漫',
        '二次元',
        '插画',
        '三视图',
        '立绘',
        '头像',
        '像素',
        '简笔画',
        '手绘',
        '截图',
        '拼图',
        '表情贴纸',
        '动画表情',
        '3d',
        '动画截图',
        '实拍',
        '低画质',
        '漫画',
    ].map((s) => s.toLowerCase()),
);

/** 场景/背景关键词（旧数据回退分类） */
export const STICKER_SCENE_HINTS = new Set(
    [
        '雪地',
        '床边',
        '床上',
        '长椅',
        '绿幕',
        '室内',
        '室外',
        '教室',
        '教室里',
        '海边',
        '沙滩',
        '街道',
        '马路',
        '厨房',
        '浴室',
        '厕所',
        '办公室',
        '工位',
        '公园',
        '草地',
        '森林',
        '夜空',
        '星空',
        '教室外',
        '天台',
        '阳台',
        '窗边',
        '桌前',
        '餐桌',
        '沙发',
        '地板',
        '舞台',
        '直播间',
        '屏幕前',
        '黑板',
        '背景',
        '纯色背景',
        '白底',
        '黑底',
        '虚化背景',
    ].map((s) => s.toLowerCase()),
);

/** 内容/动作/文案关键词（旧数据回退；长文案、OCR 另判） */
export const STICKER_CONTENT_HINTS = new Set(
    [
        '探头',
        '捂脸',
        '抱着',
        '拥抱',
        '张嘴',
        '闭眼',
        '举手',
        '摊手',
        '指着',
        '指人',
        '比心',
        '挥手',
        '鞠躬',
        '趴着',
        '躺',
        '蹲下',
        '低头',
        '仰头',
        '扶额',
        '翻白眼',
        '吐舌头',
        '流泪',
        '流汗',
        '泪眼',
        '瞪眼',
        '伸爪',
        '拿刀',
        '叼刀',
        '数钱',
        '吃饭',
        '睡觉',
        '走路',
        '奔跑',
        '消散',
        '破碎',
        '配文',
        '字幕',
        '文字',
        '文字梗',
        '拟声词',
        '说话',
        '喊话',
        '举牌',
        '开门',
        '突击检查',
        '暗中观察',
        '摸头',
        '对戳手指',
        '托腮',
        '双手合十',
        '双手抱头',
        '双手握拳',
        '抱胸',
        '掀被子',
        '起床',
    ].map((s) => s.toLowerCase()),
);

/** 常见情感词：旧数据无 emotionTags 时从 tags 回退抽取（≥2 字，避免单字误伤） */
export const STICKER_EMOTION_HINTS = new Set(
    [
        // 基础情绪
        '委屈',
        '撒娇',
        '可怜',
        '开心',
        '高兴',
        '快乐',
        '生气',
        '愤怒',
        '无语',
        '尴尬',
        '害羞',
        '脸红',
        '宠溺',
        '得意',
        '震惊',
        '吃惊',
        '惊讶',
        '哭泣',
        '流泪',
        '大笑',
        '坏笑',
        '偷笑',
        '微笑',
        '假笑',
        '冷笑',
        '苦笑',
        '傻笑',
        '奸笑',
        '冷漠',
        '嫌弃',
        '鄙视',
        '无奈',
        '郁闷',
        '难过',
        '伤心',
        '悲伤',
        '恐惧',
        '害怕',
        '紧张',
        '焦虑',
        '疲惫',
        '困倦',
        '傲娇',
        '温柔',
        '关心',
        '安慰',
        '鼓励',
        '加油',
        '爱你',
        '比心',
        '心动',
        '喜欢',
        '讨厌',
        '翻白眼',
        '卖萌',
        '可爱',
        '裂开',
        '破防',
        '破大防',
        '社死',
        '疑惑',
        '困惑',
        '沉思',
        '骄傲',
        '自信',
        '慌张',
        '着急',
        '期待',
        '兴奋',
        '激动',
        '感动',
        '抱抱',
        '呜呜',
        '嘤嘤',
        '委屈巴巴',
        '可怜巴巴',
        '气鼓鼓',
        '气呼呼',
        '石化',
        '呆滞',
        '懵逼',
        '崩溃',
        '绝望',
        '认命',
        '躺平',
        '摆烂',
        '佛系',
        '淡定',
        '吃瓜',
        '羡慕',
        '嫉妒',
        '高冷',
        '冷淡',
        '热情',
        '抱歉',
        '求饶',
        '拜托',
        '冲鸭',
        '好耶',
        '离谱',
        '破防了',
        'emo',
        '麻了',
        '笑死',
        '泪目',
        '阴阳怪气',
        '嘲讽',
        '调侃',
        '心疼',
        '心酸',
        '心累',
        '心塞',
        '心痛',
        '空虚',
        '孤独',
        '寂寞',
        '无聊',
        '烦躁',
        '暴躁',
        '暴怒',
        '狂喜',
        '害羞脸',
        '震惊脸',
        '无语脸',
        '嫌弃脸',
        '嘟嘴',
        '鼓嘴',
        '冷汗',
    ].map((s) => s.toLowerCase()),
);

function normTag(t: string): string {
    return String(t || '')
        .trim()
        .replace(/\s+/g, '');
}

function asTagList(raw: unknown, max = 8): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const x of raw) {
        const t = normTag(String(x));
        if (!t || t.length > 16) continue;
        const key = t.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t);
        if (out.length >= max) break;
    }
    return out;
}

export type ClassifiedStickerTags = {
    emotionTags: string[];
    styleTags: string[];
    sceneTags: string[];
    contentTags: string[];
    subjectTags: string[];
    tags: string[];
};

function looksLikeOcrOrPhrase(t: string): boolean {
    if (t.length >= 5) return true;
    if (/^ocr[:：]/i.test(t)) return true;
    if (/[“”"'「」]/.test(t)) return true;
    // 含空格/标点的配文
    if (/[\s…~～!！?？]/.test(t) && t.length >= 3) return true;
    return false;
}

/**
 * 将扁平 tags 拆成 emotion / style / scene / content / subject。
 * 优先信任模型分桶；扁平 tags 里漏分的词按词表与启发式归类。
 */
export function classifyStickerTags(input: {
    tags?: string[];
    emotionTags?: string[];
    styleTags?: string[];
    sceneTags?: string[];
    contentTags?: string[];
    subjectTags?: string[];
}): ClassifiedStickerTags {
    const styleFromModel = asTagList(input.styleTags, 6);
    const emotionFromModel = asTagList(input.emotionTags, 8);
    const sceneFromModel = asTagList(input.sceneTags, 4);
    const contentFromModel = asTagList(input.contentTags, 6);
    const subjectFromModel = asTagList(input.subjectTags, 6);
    const flat = asTagList(input.tags, 16);

    const styleKeys = new Set(styleFromModel.map((t) => t.toLowerCase()));
    const emotionKeys = new Set(emotionFromModel.map((t) => t.toLowerCase()));
    const sceneKeys = new Set(sceneFromModel.map((t) => t.toLowerCase()));
    const contentKeys = new Set(contentFromModel.map((t) => t.toLowerCase()));
    const subjectKeys = new Set(subjectFromModel.map((t) => t.toLowerCase()));

    const styleTags = [...styleFromModel];
    const emotionTags = [...emotionFromModel];
    const sceneTags = [...sceneFromModel];
    const contentTags = [...contentFromModel];
    const subjectTags = [...subjectFromModel];

    const claimed = (key: string) =>
        styleKeys.has(key) ||
        emotionKeys.has(key) ||
        sceneKeys.has(key) ||
        contentKeys.has(key) ||
        subjectKeys.has(key);

    for (const t of flat) {
        const key = t.toLowerCase();
        if (claimed(key)) continue;
        if (STICKER_STYLE_META_TAGS.has(key)) {
            styleTags.push(t);
            styleKeys.add(key);
            continue;
        }
        if (!emotionFromModel.length && STICKER_EMOTION_HINTS.has(key)) {
            emotionTags.push(t);
            emotionKeys.add(key);
            continue;
        }
        if (STICKER_SCENE_HINTS.has(key)) {
            sceneTags.push(t);
            sceneKeys.add(key);
            continue;
        }
        if (STICKER_CONTENT_HINTS.has(key) || looksLikeOcrOrPhrase(t)) {
            contentTags.push(t);
            contentKeys.add(key);
            continue;
        }
        // 默认归主体（角色/外貌）
        subjectTags.push(t);
        subjectKeys.add(key);
    }

    // 模型误把形式词放进其它桶：纠正到 style
    const scrubStyleLeak = (list: string[], keys: Set<string>) =>
        list.filter((t) => {
            const key = t.toLowerCase();
            if (!STICKER_STYLE_META_TAGS.has(key)) return true;
            if (!styleKeys.has(key)) {
                styleTags.push(t);
                styleKeys.add(key);
            }
            keys.delete(key);
            return false;
        });

    const emotionClean = scrubStyleLeak(emotionTags, emotionKeys);
    const sceneClean = scrubStyleLeak(sceneTags, sceneKeys);
    const contentClean = scrubStyleLeak(contentTags, contentKeys);
    const subjectClean = scrubStyleLeak(subjectTags, subjectKeys);

    const all: string[] = [];
    const allKeys = new Set<string>();
    for (const t of [
        ...emotionClean,
        ...subjectClean,
        ...contentClean,
        ...sceneClean,
        ...styleTags,
    ]) {
        const key = t.toLowerCase();
        if (allKeys.has(key)) continue;
        allKeys.add(key);
        all.push(t);
    }

    return {
        emotionTags: emotionClean.slice(0, 8),
        styleTags: styleTags.slice(0, 6),
        sceneTags: sceneClean.slice(0, 4),
        contentTags: contentClean.slice(0, 6),
        subjectTags: subjectClean.slice(0, 6),
        tags: all.slice(0, 16),
    };
}

/**
 * 阿里云百炼看图（OpenAI 兼容、独立 visionApiKey）。
 * 多图同一请求批量分析，返回与入参顺序一致的结果数组；失败返回 null。
 * 看图结构化输出由 visionStructuredOutputMode 控制（默认 json_schema）。
 */
export async function visionSummarize(
    images: VisionInputImage[],
    cfg: ChatbotRuntimeConfig,
): Promise<VisionResult[] | null> {
    if (!images.length || !cfg.visionApiKey) return null;
    const openai = createOpenAI(cfg.visionApiKey, cfg.visionBaseURL, 'planabot-vision');
    const dataUrls = await Promise.all(images.map(toVisionDataUrl));
    const multi = images.length > 1;
    const itemSchema =
        '{"summary":"一句话内容概要","is_meme":true|false,"emotion_tags":["情感"],"style_tags":["形式"],"scene_tags":["场景"],"content_tags":["内容/动作/文案"],"subject_tags":["主体/外貌"],"nsfw_risk":"low|mid|high"}';
    const schemaHint = multi ? `{"images":[${itemSchema},...]}` : itemSchema;
    const prompt = [
        '用简洁中文输出 JSON（不要多余文字）：',
        schemaHint,
        multi ? '每张图对应一个元素，顺序与输入一致。' : '',
        'summary 供检索与回复。',
        VISION_TAG_RULES,
        VISION_MEME_RULES,
    ]
        .filter(Boolean)
        .join('\n');

    let raw = '';
    try {
        const visionMode = cfg.visionStructuredOutputMode;
        if (devEnv) log.debug(`visionSummarize mode=${visionMode} model=${cfg.visionModel}`);
        const completion = await createChatCompletion(openai, {
            model: cfg.visionModel,
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: prompt },
                        ...dataUrls.map((url) => ({
                            type: 'image_url' as const,
                            image_url: { url },
                        })),
                    ],
                },
            ],
            max_tokens: 1200,
            temperature: 0.2,
            response_format: visionResponseFormat(visionMode, multi),
        });
        raw = completion.choices?.[0]?.message?.content || '';
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const hint = /Unexpected item type in content/i.test(msg)
            ? `（当前 visionModel=${cfg.visionModel} 不接受图片：qwen3.7-max 别名是纯文本，看图请用 qwen3.7-plus 或 qwen3.7-max-2026-06-08）`
            : '';
        log.error(`visionSummarize 失败 model=${cfg.visionModel}: ${msg}${hint}`);
        return null;
    }
    log.debug(`visionSummarize raw: ${raw}`);
    const json = extractJson(raw, cfg.visionStructuredOutputMode) as
        | { images?: VisionResult[] }
        | VisionResult
        | null;
    if (!json || typeof json !== 'object') return null;
    const list = (json as { images?: VisionResult[] }).images;
    if (Array.isArray(list)) {
        return list.slice(0, images.length).map(normalizeVisionResult);
    }
    return [normalizeVisionResult(json as VisionResult)];
}

function normalizeVisionResult(v: unknown): VisionResult {
    const o = (v || {}) as Record<string, any>;
    // 模型常返回 snake_case（nsfw_risk / is_meme / emotion_tags）
    const riskRaw = o.nsfw_risk ?? o.nsfwRisk;
    const risk = (['low', 'mid', 'high'].includes(String(riskRaw)) ? String(riskRaw) : 'low') as
        | 'low'
        | 'mid'
        | 'high';
    const rawMeme = o.is_meme ?? o.isMeme;
    const classified = classifyStickerTags({
        tags: Array.isArray(o.tags) ? o.tags : [],
        emotionTags: o.emotion_tags ?? o.emotionTags,
        styleTags: o.style_tags ?? o.styleTags,
        sceneTags: o.scene_tags ?? o.sceneTags,
        contentTags: o.content_tags ?? o.contentTags,
        subjectTags: o.subject_tags ?? o.subjectTags,
    });
    return {
        summary: String(o.summary || '').trim(),
        tags: classified.tags,
        emotionTags: classified.emotionTags,
        styleTags: classified.styleTags,
        sceneTags: classified.sceneTags,
        contentTags: classified.contentTags,
        subjectTags: classified.subjectTags,
        nsfwRisk: risk,
        isMeme:
            rawMeme === true ||
            rawMeme === 1 ||
            ['true', '1'].includes(String(rawMeme).toLowerCase()),
    };
}

export interface BotActionPartText {
    type: 'text';
    text: string;
}
export interface BotActionPartImage {
    type: 'library_image';
    query: string;
    reason?: string;
}
export interface BotActionPartMention {
    type: 'mention';
    /** 被 @ 用户的 openid；必须来自本轮消息中的 <@openid>，禁止编造 */
    openid: string;
    reason?: string;
}
export type BotActionPart = BotActionPartText | BotActionPartImage | BotActionPartMention;
export interface BotAction {
    action: 'reply' | 'silent';
    parts: BotActionPart[];
}

/** 解析 dpsk 结构化动作；失败时整段文本降级为 text part */
export function parseBotAction(content: string, mode?: StructuredOutputMode): BotAction {
    const json = extractJson(content, mode) as Partial<BotAction> | null;
    if (json && typeof json === 'object' && Array.isArray(json.parts)) {
        const parts: BotActionPart[] = [];
        for (const p of json.parts) {
            if (!p || typeof p !== 'object') continue;
            if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
                parts.push({ type: 'text', text: p.text.trim() });
            } else if (p.type === 'library_image' && typeof p.query === 'string') {
                parts.push({ type: 'library_image', query: p.query.trim(), reason: p.reason });
            } else if (p.type === 'mention' && typeof p.openid === 'string' && p.openid.trim()) {
                parts.push({ type: 'mention', openid: p.openid.trim(), reason: p.reason });
            }
        }
        return { action: json.action === 'silent' ? 'silent' : 'reply', parts };
    }
    const text = content.trim();
    return text
        ? { action: 'reply', parts: [{ type: 'text', text }] }
        : { action: 'silent', parts: [] };
}

/**
 * H2 风控门控：对接自部署 Qwen3Guard-Stream-0.6B FastAPI（POST {baseURL}/moderate）。
 * 只判定「本次用户消息」：不携带历史/群/触发等元信息，避免上下文影响审核结论。
 * Safe → reply；Controversial / Unsafe / 未知 → noop；服务失败 → error（非 Must fail-closed，Must 由调用方放行）。
 * 输入截断控制 CPU 推理耗时（实测 ~6.5ms/字：600 字≈3.2s，1500 字≈9.5s）。
 */
export async function gateCheck(
    input: { current: string },
    cfg: ChatbotRuntimeConfig,
): Promise<'reply' | 'noop' | 'error'> {
    if (!cfg.gate.enabled) return 'reply';
    try {
        const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n)}…` : text);
        const base = cfg.gate.baseURL.replace(/\/+$/, '');
        const { data } = await axios.post<{
            user?: { risk_level?: string; category?: string };
        }>(
            `${base}/moderate`,
            {
                messages: [{ role: 'user' as const, content: clip(input.current, 600) }],
                include_token_detail: false,
            },
            { timeout: cfg.gate.timeoutMs, proxy: false },
        );
        const level = String(data?.user?.risk_level || '').trim();
        if (level === 'Safe') return 'reply';
        log.warn(
            `chatbot gate 拦截: risk_level=${level || '未知'} category=${data?.user?.category || '-'}`,
        );
        return 'noop';
    } catch (err) {
        log.error('chatbot gate failed, fail-closed noop', err);
        return 'error';
    }
}

const MUTE_INTENT_SCHEMA: { [key: string]: unknown } = {
    type: 'object',
    properties: {
        mute: {
            type: 'boolean',
            description: 'true=用户确实要求 bot 停止发言；false=误触发',
        },
        reason: { type: 'string', description: '一句话判断依据' },
    },
    required: ['mute', 'reason'],
    additionalProperties: false,
};

const MUTE_REVIEW_PROMPT = [
    '你是意图审核助手。QQ 群用户发来一条命中「闭嘴」类关键词的消息，判断用户是否真的在要求群聊机器人停止发言/安静/闭嘴。',
    '只输出一个 JSON 对象：{"mute":true|false,"reason":"简短理由"}',
    'mute=true：明确命令、要求或催促机器人闭嘴/安静/别说话/别吵/别刷屏；语气可以随意或玩笑，只要意图清晰。',
    'mute=false：关键词只是撞词（如「安静的环境」「他让我闭嘴」）、引用或转述他人发言、说第三方或游戏/故事角色、反问句、与机器人无关的闲聊，或语义含糊。',
    '拿不准时一律输出 mute=false。',
].join('\n');

export interface MuteIntentResult {
    /** 是否确认用户要求 bot 闭嘴 */
    mute: boolean;
    /** 模型给出的判断依据 */
    reason: string;
}

/**
 * 闭嘴 AI 二次审核：只判定「本条消息」意图，防关键词撞词/引用/说他人导致误触发。
 * 复用对话模型（低温度 + 结构化输出），不携带群聊历史。
 * 调用/解析失败返回 null，由调用方回退 @+关键词 判定。
 */
export async function muteIntentCheck(
    input: { current: string; keyword: string },
    cfg: ChatbotRuntimeConfig,
    sessionId = '',
): Promise<MuteIntentResult | null> {
    if (!cfg.apiKey) return null;
    const current = String(input.current || '').trim();
    if (!current) return null;
    const clip = current.length > 300 ? `${current.slice(0, 300)}…` : current;
    try {
        const openai = createOpenAI(cfg.apiKey, cfg.baseURL, sessionId || 'planabot-mute-review');
        const mode = cfg.structuredOutputMode;
        const completion = await createChatCompletion(openai, {
            model: cfg.chatModel,
            messages: [
                { role: 'system', content: MUTE_REVIEW_PROMPT },
                { role: 'user', content: `命中关键词：${input.keyword}\n用户消息：${clip}` },
            ],
            temperature: 0.1,
            max_tokens: 100,
            response_format:
                mode === 'json_schema'
                    ? jsonSchemaFormat('mute_intent', MUTE_INTENT_SCHEMA, '闭嘴意图二次审核')
                    : mode === 'json_object'
                      ? { type: 'json_object' }
                      : undefined,
        });
        const raw = completion.choices?.[0]?.message?.content || '';
        const json = extractJson(raw, mode) as Partial<MuteIntentResult> | null;
        if (!json || typeof json !== 'object' || typeof json.mute !== 'boolean') {
            log.warn(`chatbot 闭嘴 AI 审核返回无法解析: ${raw.slice(0, 120)}`);
            return null;
        }
        return { mute: json.mute, reason: String(json.reason || '').trim() };
    } catch (err) {
        log.error('chatbot 闭嘴 AI 审核调用失败', err);
        return null;
    }
}
