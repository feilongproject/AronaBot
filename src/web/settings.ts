import fs from 'fs';
import path from 'path';
import Router from '@koa/router';
import type { Context, Next } from 'koa';
import config, {
    getAIConfigFilePath,
    getConfigFilePath,
    normalizeRawConfigPaths,
    previewJoinedPath,
    readAISchema,
    readRawAIConfigFile,
    readRawConfigFile,
    readSettingsSchema,
    resolveRootPath,
    writeRawAIConfigFile,
    writeRawConfigFile,
} from '../../config/config';
import { chatCollection, CHAT_COLLECTION, aiDb } from '../plugins/chatbot/db';
import { testChatbotApi, type AIApiTestKind } from './aiApiTest';

const STICKER_STATUSES = new Set(['pending', 'ready', 'hidden', 'rejected']);

/** 推特推送 Redis 运行时配置（键名与 plugins/twitterDynamic.ts 保持一致） */
const TWITTER_SUB_HASH_KEY = 'twitterPush:subscriptions';
const TWITTER_PROXY_OVERRIDE_KEY = 'twitterPush:proxyUrl';
const TWITTER_PUSH_TYPE_KEYS = ['tweet', 'retweet', 'quote', 'reply'] as const;

type TwitterPushTypeKey = (typeof TWITTER_PUSH_TYPE_KEYS)[number];
type TwitterPushTypes = Record<TwitterPushTypeKey, boolean>;

interface TwitterSubTargetShape {
    type?: string;
    id?: string;
    name?: string;
    enable?: boolean;
}

interface TwitterSubEntryShape {
    screenName?: string;
    displayName?: string;
    pushTypes?: Partial<TwitterPushTypes>;
    targets?: TwitterSubTargetShape[];
}

function twitterRedisClient() {
    return typeof global.redis === 'undefined' ? null : global.redis;
}

/** 未设置的推送类型默认开启（与命令端一致） */
function resolveTwitterPushTypes(src?: Partial<TwitterPushTypes>): TwitterPushTypes {
    return {
        tweet: typeof src?.tweet === 'boolean' ? src.tweet : true,
        retweet: typeof src?.retweet === 'boolean' ? src.retweet : true,
        quote: typeof src?.quote === 'boolean' ? src.quote : true,
        reply: typeof src?.reply === 'boolean' ? src.reply : true,
    };
}

function parseTwitterSubEntry(text: string): TwitterSubEntryShape | null {
    try {
        const entry = JSON.parse(text) as TwitterSubEntryShape;
        return entry && typeof entry === 'object' ? entry : null;
    } catch {
        return null;
    }
}

/** 删除 COS 对象（回调风格封装为 Promise） */
function cosDeleteObject(key: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
        global.cos.deleteObject(
            { Bucket: config.cos.Bucket, Region: config.cos.Region, Key: key },
            (err: unknown, data: unknown) => (err ? reject(err) : resolve(data)),
        );
    });
}

const GALLERY_TABLE = 'group_named_gallery';

/** 与 plugins/annal.ts 的 NamedGalleryDoc 保持一致（id/gid/gallery_name/cos_key/aid/created_at） */
interface NamedGalleryDoc {
    _id: string;
    id: number;
    gid: string;
    gallery_name: string;
    cos_key: string;
    aid: string;
    created_at: Date;
}

/** 群图库集合（bot 主库）；MongoDB 未连接时返回 null */
function galleryCollection() {
    if (!global.mongoDb) return null;
    return global.mongoDb.collection<NamedGalleryDoc>(GALLERY_TABLE);
}

/** Vue3 构建产物目录（pnpm --dir web build → public/settings） */
const SETTINGS_DIST = path.join(process.cwd(), 'public', 'settings');
const SETTINGS_INDEX = path.join(SETTINGS_DIST, 'index.html');

const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
};

function getWebSettings(): WebSettingsConfig {
    // 优先读磁盘最新值（设置页改 token 后无需重启即可用新 token 校验）
    try {
        const raw = readRawConfigFile();
        return {
            enabled: raw.webSettings?.enabled !== false,
            token: raw.webSettings?.token || '',
        };
    } catch {
        return { enabled: false, token: '' };
    }
}

function extractToken(ctx: Context): string {
    const header = (ctx.get('x-settings-token') || ctx.get('authorization') || '').trim();
    if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
    if (header) return header;
    const q = ctx.query.token;
    return typeof q === 'string' ? q : '';
}

function requireSettingsAuth(ctx: Context): boolean {
    const ws = getWebSettings();
    if (!ws.enabled) {
        ctx.status = 403;
        ctx.body = { message: 'Web 设置页已禁用（webSettings.enabled=false）' };
        return false;
    }
    if (!ws.token) {
        ctx.status = 403;
        ctx.body = { message: '未配置 webSettings.token，拒绝访问' };
        return false;
    }
    const token = extractToken(ctx);
    if (!token || token !== ws.token) {
        ctx.status = 401;
        ctx.body = { message: '口令无效' };
        return false;
    }
    return true;
}

function validateConfigShape(data: unknown): data is AppConfigFile {
    if (!data || typeof data !== 'object') return false;
    const obj = data as Record<string, unknown>;
    if (!obj.bots || typeof obj.bots !== 'object' || Array.isArray(obj.bots)) return false;
    if (typeof obj.cosUrl !== 'string') return false;
    if (typeof obj.retryTime !== 'number') return false;
    if (!obj.redis || typeof obj.redis !== 'object') return false;
    if (!obj.mariadb || typeof obj.mariadb !== 'object') return false;
    if (!obj.mongo || typeof obj.mongo !== 'object') return false;
    if (!obj.cos || typeof obj.cos !== 'object') return false;
    return true;
}

async function saveConfigHandler(ctx: Context) {
    if (!requireSettingsAuth(ctx)) return;
    const body = (ctx.request.body || {}) as { config?: unknown };
    const data = body.config ?? body;
    if (!validateConfigShape(data)) {
        ctx.status = 400;
        ctx.body = {
            message:
                '配置结构不合法：需要包含 bots / redis / mariadb / mongo / cos / cosUrl / retryTime 等字段',
        };
        return;
    }
    try {
        const hot = writeRawConfigFile(data);
        if (typeof log !== 'undefined') {
            log.mark(
                `[web-settings] 配置已写入并热加载 by remote ${ctx.ip} applied=${hot.applied.join(',') || '-'}`,
            );
        }
        const appliedText = hot.applied.length
            ? `已热生效: ${hot.applied.join('、')}`
            : '内存配置已更新';
        const deferredText = hot.deferred.length
            ? `仍需重启才生效: ${hot.deferred.join('；')}`
            : '';
        ctx.body = {
            ok: true,
            configPath: getConfigFilePath(),
            botType: typeof botType !== 'undefined' ? botType : null,
            devEnv: typeof devEnv !== 'undefined' ? devEnv : false,
            hotReload: hot,
            hint: [
                `已写入 settings.json（含 $schema），并热替换当前进程内存配置。`,
                '字段说明见 config/settings.schema.json（编辑器可补全/校验）。',
                appliedText,
                deferredText,
            ]
                .filter(Boolean)
                .join('\n'),
        };
    } catch (err) {
        ctx.status = 500;
        ctx.body = { message: `写入配置失败: ${(err as Error).message}` };
    }
}

async function saveAIConfigHandler(ctx: Context) {
    if (!requireSettingsAuth(ctx)) return;
    const body = (ctx.request.body || {}) as { config?: unknown };
    const data = body.config ?? body;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        ctx.status = 400;
        ctx.body = { message: 'AI 配置格式不合法：需要 JSON 对象（含 bots 等字段）' };
        return;
    }
    try {
        const hot = writeRawAIConfigFile(data);
        if (typeof log !== 'undefined') {
            log.mark(
                `[web-settings] AI 配置已写入并热加载 by remote ${ctx.ip} applied=${hot.applied.join(',') || '-'}`,
            );
        }
        ctx.body = {
            ok: true,
            configPath: getAIConfigFilePath(),
            botType: typeof botType !== 'undefined' ? botType : null,
            devEnv: typeof devEnv !== 'undefined' ? devEnv : false,
            hotReload: hot,
            hint: [
                '已写入 ai.json（含 $schema），并热替换当前进程 AI 配置（chatbot.apiKey/baseURL 立即生效）。',
                '字段说明见 config/ai.schema.json（编辑器可补全/校验）。',
            ].join('\n'),
        };
    } catch (err) {
        ctx.status = 500;
        ctx.body = { message: `写入 AI 配置失败: ${(err as Error).message}` };
    }
}

/**
 * 安全解析 SPA 静态资源路径，防止 path traversal
 */
function resolveStaticFile(urlPath: string): string | null {
    // /settings 或 /settings/ → index.html
    let rel = urlPath.replace(/^\/settings\/?/, '');
    if (!rel || rel.endsWith('/')) rel += 'index.html';
    // 去掉 query
    rel = rel.split('?')[0];
    const abs = path.normalize(path.join(SETTINGS_DIST, rel));
    if (!abs.startsWith(SETTINGS_DIST)) return null;
    return abs;
}

function sendFile(ctx: Context, filePath: string): boolean {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    const ext = path.extname(filePath).toLowerCase();
    ctx.type = MIME[ext] || 'application/octet-stream';
    ctx.body = fs.createReadStream(filePath);
    // 构建产物带 hash，可缓存；index.html 不缓存
    if (path.basename(filePath) === 'index.html') {
        ctx.set('Cache-Control', 'no-cache');
    } else if (ext === '.js' || ext === '.css' || ext === '.woff2') {
        ctx.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
    return true;
}

/**
 * 注册 Web 设置页路由（挂在 Koa HTTP 端口上；与 eventTransport 无关，websocket 模式也可用）
 *
 * SPA:  GET /settings  /settings/*   → public/settings（Vue3 构建产物）
 * API:  GET  /api/settings/auth
 *       GET  /api/settings/config
 *       PUT  /api/settings/config
 *       POST /api/settings/config
 *       GET/PUT/POST /api/settings/ai
 *       POST /api/settings/ai/test   chatbot 对话 / 看图 / 联网搜索 API 连通测试
 *       GET/PUT /api/settings/twitter/redis   推特推送 Redis 运行时配置
 *       GET  /api/settings/galleries          群命名图库概览（按群聚合）
 *       GET  /api/settings/galleries/images   群命名图库分页图片列表
 */
export function registerSettingsRoutes(router: Router): void {
    // API 优先
    router.get('/api/settings/auth', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        ctx.body = {
            ok: true,
            botType: typeof botType !== 'undefined' ? botType : null,
            devEnv: typeof devEnv !== 'undefined' ? devEnv : false,
        };
    });

    router.get('/api/settings/config', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        try {
            const raw = readRawConfigFile();
            const config = normalizeRawConfigPaths(raw);
            const rootPathResolved = resolveRootPath(config);
            ctx.body = {
                config,
                rootPathResolved,
                schema: readSettingsSchema(),
                configPath: getConfigFilePath(),
                botType: typeof botType !== 'undefined' ? botType : null,
                devEnv: typeof devEnv !== 'undefined' ? devEnv : false,
            };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `读取配置失败: ${(err as Error).message}` };
        }
    });

    /** AI 独立配置（config/ai.json 扁平：activeBot/chatbot/mongo） */
    router.get('/api/settings/ai', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        try {
            const ai = readRawAIConfigFile();
            // 宿主候选列表来自 settings.json 的 bots 键
            let botNames: string[] = [];
            try {
                botNames = Object.keys(readRawConfigFile().bots || {});
            } catch {
                botNames = [];
            }
            ctx.body = {
                config: ai,
                botNames,
                schema: readAISchema(),
                configPath: getAIConfigFilePath(),
                botType: typeof botType !== 'undefined' ? botType : null,
                devEnv: typeof devEnv !== 'undefined' ? devEnv : false,
            };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `读取 AI 配置失败: ${(err as Error).message}` };
        }
    });

    /** JSON Schema（字段说明 / 校验，替代文件内注释） */
    router.get('/api/settings/schema', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        const schema = readSettingsSchema();
        if (!schema) {
            ctx.status = 404;
            ctx.body = { message: 'settings.schema.json 不存在' };
            return;
        }
        ctx.body = schema;
    });

    /** 预览 rootPath + child 拼接结果 */
    router.post('/api/settings/preview-path', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        try {
            const body = (ctx.request.body || {}) as {
                rootPath?: string;
                child?: string;
            };
            const joined = previewJoinedPath(body.rootPath ?? '', body.child ?? '');
            ctx.body = {
                ok: true,
                joined,
                rootPathResolved: resolveRootPath({
                    rootPath: body.rootPath ?? '',
                } as AppConfigFile),
            };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `预览失败: ${(err as Error).message}` };
        }
    });

    router.put('/api/settings/config', saveConfigHandler);
    router.post('/api/settings/config', saveConfigHandler);
    router.put('/api/settings/ai', saveAIConfigHandler);
    router.post('/api/settings/ai', saveAIConfigHandler);

    /** chatbot 对话 / 看图 / 联网搜索 API 连通测试（用请求体当前值，不要求先保存） */
    router.post('/api/settings/ai/test', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        const body = (ctx.request.body || {}) as {
            kind?: string;
            baseURL?: string;
            apiKey?: string;
            model?: string;
            structuredOutputMode?: string;
            structuredOutput?: boolean;
        };
        const kind = body.kind as AIApiTestKind;
        if (kind !== 'chat' && kind !== 'vision' && kind !== 'search') {
            ctx.status = 400;
            ctx.body = { message: 'kind 须为 chat、vision 或 search' };
            return;
        }
        try {
            const result = await testChatbotApi({
                kind,
                baseURL: body.baseURL,
                apiKey: body.apiKey,
                model: body.model,
                structuredOutputMode: body.structuredOutputMode,
                structuredOutput: body.structuredOutput,
            });
            ctx.body = result;
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `API 测试失败: ${(err as Error).message}` };
        }
    });

    // —— 推特推送 Redis 运行时配置（订阅、账号推送类型、运行时代理）——
    router.get('/api/settings/twitter/redis', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        const redis = twitterRedisClient();
        if (!redis) {
            ctx.status = 503;
            ctx.body = { message: 'Redis 未连接，推特推送配置不可用' };
            return;
        }
        try {
            const [raw, proxyOverride] = await Promise.all([
                redis.hGetAll(TWITTER_SUB_HASH_KEY),
                redis.get(TWITTER_PROXY_OVERRIDE_KEY),
            ]);
            const accounts: {
                key: string;
                screenName: string;
                displayName: string;
                pushTypes: TwitterPushTypes;
                targets: { type: string; id: string; name: string; enable: boolean }[];
            }[] = [];
            for (const [key, text] of Object.entries(raw || {})) {
                const entry = parseTwitterSubEntry(text);
                if (!entry) continue;
                accounts.push({
                    key,
                    screenName: entry.screenName || key,
                    displayName: entry.displayName || '',
                    pushTypes: resolveTwitterPushTypes(entry.pushTypes),
                    targets: (entry.targets || []).map((t) => ({
                        type: t.type || '',
                        id: t.id || '',
                        name: t.name || t.id || '',
                        enable: t.enable !== false,
                    })),
                });
            }
            accounts.sort((a, b) => a.screenName.localeCompare(b.screenName));
            ctx.body = { ok: true, proxyOverride: proxyOverride || '', accounts };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `读取推特推送 Redis 配置失败: ${(err as Error).message}` };
        }
    });

    router.put('/api/settings/twitter/redis', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        const redis = twitterRedisClient();
        if (!redis) {
            ctx.status = 503;
            ctx.body = { message: 'Redis 未连接，推特推送配置不可用' };
            return;
        }
        const body = (ctx.request.body || {}) as {
            proxyOverride?: unknown;
            accounts?: unknown;
        };

        let proxyAction: 'keep' | 'set' | 'clear' = 'keep';
        let proxyUrl = '';
        if (body.proxyOverride !== undefined) {
            if (body.proxyOverride === null || body.proxyOverride === '') {
                proxyAction = 'clear';
            } else if (typeof body.proxyOverride === 'string') {
                proxyUrl = body.proxyOverride.trim();
                if (!proxyUrl) {
                    proxyAction = 'clear';
                } else {
                    try {
                        const u = new URL(proxyUrl);
                        if (u.protocol !== 'http:' && u.protocol !== 'https:')
                            throw new Error('protocol');
                    } catch {
                        ctx.status = 400;
                        ctx.body = { message: '运行时代理仅支持 http/https URL' };
                        return;
                    }
                    proxyAction = 'set';
                }
            } else {
                ctx.status = 400;
                ctx.body = { message: 'proxyOverride 必须是字符串或 null' };
                return;
            }
        }

        const updates: { key: string; pushTypes: TwitterPushTypes }[] = [];
        if (Array.isArray(body.accounts)) {
            for (const item of body.accounts) {
                if (!item || typeof item !== 'object') continue;
                const key = String((item as { key?: unknown }).key || '')
                    .trim()
                    .toLowerCase();
                const types = (item as { pushTypes?: unknown }).pushTypes;
                if (!key || !types || typeof types !== 'object') continue;
                updates.push({
                    key,
                    pushTypes: resolveTwitterPushTypes(types as Partial<TwitterPushTypes>),
                });
            }
        }

        try {
            let updated = 0;
            for (const item of updates) {
                const text = await redis.hGet(TWITTER_SUB_HASH_KEY, item.key);
                if (!text) continue;
                const entry = parseTwitterSubEntry(text);
                if (!entry) continue;
                // 全部开启时删除字段，保持订阅数据精简（读取端缺省即全开）
                if (TWITTER_PUSH_TYPE_KEYS.every((k) => item.pushTypes[k])) delete entry.pushTypes;
                else entry.pushTypes = item.pushTypes;
                await redis.hSet(TWITTER_SUB_HASH_KEY, item.key, JSON.stringify(entry));
                updated++;
            }
            if (proxyAction === 'clear') await redis.del(TWITTER_PROXY_OVERRIDE_KEY);
            else if (proxyAction === 'set') await redis.set(TWITTER_PROXY_OVERRIDE_KEY, proxyUrl);
            ctx.body = {
                ok: true,
                updated,
                proxyAction,
                message:
                    `已保存推特推送 Redis 配置（账号 ${updated} 个` +
                    (proxyAction === 'set'
                        ? '，运行时代理已更新）'
                        : proxyAction === 'clear'
                          ? '，运行时代理覆盖已清除）'
                          : '）'),
            };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `保存推特推送 Redis 配置失败: ${(err as Error).message}` };
        }
    });

    // —— 表情包图库管理（chatSticker）——
    router.get('/api/settings/stickers', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        try {
            if (!aiDb()) {
                ctx.status = 503;
                ctx.body = { message: 'AI MongoDB 未连接（chatSticker 集合不可用）' };
                return;
            }
            const q = String(ctx.query.q || '').trim();
            const status = String(ctx.query.status || '').trim();
            const page = Math.max(1, Number(ctx.query.page) || 1);
            const pageSize = Math.min(100, Math.max(1, Number(ctx.query.pageSize) || 24));
            const col = chatCollection(CHAT_COLLECTION.sticker);
            const filter: Record<string, unknown> = {};
            if (status) filter.status = status;
            if (q)
                filter.$or = [
                    { summary: { $regex: q, $options: 'i' } },
                    { tags: { $regex: q, $options: 'i' } },
                    { emotionTags: { $regex: q, $options: 'i' } },
                    { styleTags: { $regex: q, $options: 'i' } },
                    { sceneTags: { $regex: q, $options: 'i' } },
                    { contentTags: { $regex: q, $options: 'i' } },
                    { subjectTags: { $regex: q, $options: 'i' } },
                    { cosKey: { $regex: q, $options: 'i' } },
                ];
            const [total, list] = await Promise.all([
                col.countDocuments(filter),
                col
                    .find(filter)
                    .sort({ ts: -1 })
                    .skip((page - 1) * pageSize)
                    .limit(pageSize)
                    .toArray(),
            ]);
            const stats: Record<string, number> = {};
            for (const s of STICKER_STATUSES) {
                stats[s] = await col.countDocuments({ status: s });
            }
            stats.total = total;
            ctx.body = {
                total,
                page,
                pageSize,
                stats,
                list: list.map((d) => ({
                    _id: String(d._id),
                    summary: d.summary || '',
                    tags: d.tags || [],
                    emotionTags: d.emotionTags || [],
                    styleTags: d.styleTags || [],
                    sceneTags: d.sceneTags || [],
                    contentTags: d.contentTags || [],
                    subjectTags: d.subjectTags || [],
                    status: d.status || 'ready',
                    nsfwRisk: d.nsfwRisk || 'low',
                    isMeme: !!d.isMeme,
                    width: d.width,
                    height: d.height,
                    byteSize: d.byteSize,
                    useCount: d.useCount || 0,
                    ts: d.ts ? new Date(d.ts).toISOString() : null,
                    groupOpenid: d.groupOpenid || '',
                    captureAuthorId: d.captureAuthorId || '',
                    imageUrl: d.cosKey ? cosUrl(d.cosKey, '') : '',
                })),
            };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `图库查询失败: ${(err as Error).message}` };
        }
    });

    router.post('/api/settings/stickers/status', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        try {
            if (!aiDb()) {
                ctx.status = 503;
                ctx.body = { message: 'AI MongoDB 未连接' };
                return;
            }
            const body = (ctx.request.body || {}) as { _id?: string; status?: string };
            if (!body._id || !STICKER_STATUSES.has(body.status || '')) {
                ctx.status = 400;
                ctx.body = { message: `status 必须是 ${[...STICKER_STATUSES].join('/')}` };
                return;
            }
            const col = chatCollection(CHAT_COLLECTION.sticker);
            const res = await col.updateOne(
                { _id: body._id },
                { $set: { status: body.status, statusUpdatedAt: new Date() } },
            );
            if (!res.matchedCount) {
                ctx.status = 404;
                ctx.body = { message: '图库条目不存在' };
                return;
            }
            ctx.body = { ok: true, _id: body._id, status: body.status };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `更新状态失败: ${(err as Error).message}` };
        }
    });

    /** 编辑摘要 / 标签（人工校对 vision 打标结果） */
    router.post('/api/settings/stickers/update', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        try {
            if (!aiDb()) {
                ctx.status = 503;
                ctx.body = { message: 'AI MongoDB 未连接' };
                return;
            }
            const body = (ctx.request.body || {}) as {
                _id?: string;
                summary?: string;
                tags?: string[] | string;
                emotionTags?: string[] | string;
                styleTags?: string[] | string;
                sceneTags?: string[] | string;
                contentTags?: string[] | string;
                subjectTags?: string[] | string;
            };
            if (!body._id) {
                ctx.status = 400;
                ctx.body = { message: '_id 不能为空' };
                return;
            }
            const parseTagField = (v: string[] | string | undefined, max: number) => {
                if (v === undefined) return undefined;
                const raw = Array.isArray(v)
                    ? v
                    : String(v || '')
                          .split(/[,，\s]+/)
                          .filter(Boolean);
                return raw
                    .map((t) => String(t).trim())
                    .filter(Boolean)
                    .slice(0, max);
            };
            const $set: Record<string, unknown> = { summaryUpdatedAt: new Date() };
            if (typeof body.summary === 'string') {
                const summary = body.summary.trim();
                if (!summary) {
                    ctx.status = 400;
                    ctx.body = { message: 'summary 不能为空' };
                    return;
                }
                if (summary.length > 500) {
                    ctx.status = 400;
                    ctx.body = { message: 'summary 过长（≤500）' };
                    return;
                }
                $set.summary = summary;
            }
            const tags = parseTagField(body.tags, 24);
            const emotionTags = parseTagField(body.emotionTags, 12);
            const styleTags = parseTagField(body.styleTags, 8);
            const sceneTags = parseTagField(body.sceneTags, 6);
            const contentTags = parseTagField(body.contentTags, 10);
            const subjectTags = parseTagField(body.subjectTags, 10);
            if (tags !== undefined) $set.tags = tags;
            if (emotionTags !== undefined) $set.emotionTags = emotionTags;
            if (styleTags !== undefined) $set.styleTags = styleTags;
            if (sceneTags !== undefined) $set.sceneTags = sceneTags;
            if (contentTags !== undefined) $set.contentTags = contentTags;
            if (subjectTags !== undefined) $set.subjectTags = subjectTags;
            // 只改了扁平 tags 时，按分类规则同步各桶
            const noBuckets =
                emotionTags === undefined &&
                styleTags === undefined &&
                sceneTags === undefined &&
                contentTags === undefined &&
                subjectTags === undefined;
            if (tags !== undefined && noBuckets) {
                const { classifyStickerTags } = await import('../plugins/chatbot/models');
                const c = classifyStickerTags({ tags });
                $set.emotionTags = c.emotionTags;
                $set.styleTags = c.styleTags;
                $set.sceneTags = c.sceneTags;
                $set.contentTags = c.contentTags;
                $set.subjectTags = c.subjectTags;
                $set.tags = c.tags;
            }
            if (Object.keys($set).length <= 1) {
                ctx.status = 400;
                ctx.body = { message: '请提供 summary 或 tags' };
                return;
            }
            const col = chatCollection(CHAT_COLLECTION.sticker);
            const res = await col.updateOne({ _id: body._id }, { $set });
            if (!res.matchedCount) {
                ctx.status = 404;
                ctx.body = { message: '图库条目不存在' };
                return;
            }
            const doc = await col.findOne({ _id: body._id });
            ctx.body = {
                ok: true,
                _id: body._id,
                summary: doc?.summary || '',
                tags: doc?.tags || [],
                emotionTags: doc?.emotionTags || [],
                styleTags: doc?.styleTags || [],
                sceneTags: doc?.sceneTags || [],
                contentTags: doc?.contentTags || [],
                subjectTags: doc?.subjectTags || [],
            };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `更新图库失败: ${(err as Error).message}` };
        }
    });

    router.post('/api/settings/stickers/delete', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        try {
            if (!aiDb()) {
                ctx.status = 503;
                ctx.body = { message: 'AI MongoDB 未连接' };
                return;
            }
            const body = (ctx.request.body || {}) as { ids?: string[] };
            const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
            if (!ids.length) {
                ctx.status = 400;
                ctx.body = { message: 'ids 不能为空' };
                return;
            }
            const col = chatCollection(CHAT_COLLECTION.sticker);
            const docs = await col
                .find({ _id: { $in: ids } }, { projection: { _id: 1, cosKey: 1 } })
                .toArray();
            const failed: string[] = [];
            let deleted = 0;
            for (const d of docs) {
                try {
                    if (d.cosKey) await cosDeleteObject(d.cosKey);
                } catch (err) {
                    log.error(`图库删除 COS 失败: ${d.cosKey}`, err);
                }
                const r = await col.deleteOne({ _id: d._id });
                if (r.deletedCount) deleted++;
                else failed.push(String(d._id));
            }
            const missing = ids.filter((id) => !docs.some((d) => String(d._id) === id));
            ctx.body = { ok: true, deleted, failed: [...failed, ...missing] };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `删除失败: ${(err as Error).message}` };
        }
    });

    // —— 群命名图库浏览（group_named_gallery，对应 plugins/annal.ts 的 添加/来点图库）——
    /** 概览：按群聚合图库名与数量 */
    router.get('/api/settings/galleries', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        try {
            const col = galleryCollection();
            if (!col) {
                ctx.status = 503;
                ctx.body = { message: 'MongoDB 未连接（群图库不可用）' };
                return;
            }
            const rows = await col
                .aggregate<{
                    _id: string;
                    imageCount: number;
                    galleryCount: number;
                    galleries: { gallery_name: string; count: number; latestTs: Date | null }[];
                }>([
                    {
                        $group: {
                            _id: { gid: '$gid', gallery_name: '$gallery_name' },
                            count: { $sum: 1 },
                            latestTs: { $max: '$created_at' },
                        },
                    },
                    {
                        $group: {
                            _id: '$_id.gid',
                            imageCount: { $sum: '$count' },
                            galleryCount: { $sum: 1 },
                            galleries: {
                                $push: {
                                    gallery_name: '$_id.gallery_name',
                                    count: '$count',
                                    latestTs: '$latestTs',
                                },
                            },
                        },
                    },
                    { $sort: { imageCount: -1, _id: 1 } },
                ])
                .toArray();
            const groups = rows.map((r) => ({
                gid: r._id,
                imageCount: r.imageCount,
                galleryCount: r.galleryCount,
                galleries: r.galleries
                    .sort(
                        (a, b) =>
                            b.count - a.count || a.gallery_name.localeCompare(b.gallery_name, 'zh'),
                    )
                    .map((g) => ({
                        gallery_name: g.gallery_name,
                        count: g.count,
                        latestTs: g.latestTs ? new Date(g.latestTs).toISOString() : null,
                    })),
            }));
            ctx.body = {
                total: groups.reduce((s, g) => s + g.imageCount, 0),
                groups,
            };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `群图库查询失败: ${(err as Error).message}` };
        }
    });

    /** 分页图片列表：必选群（真实群号），可选图库名 */
    router.get('/api/settings/galleries/images', async (ctx) => {
        if (!requireSettingsAuth(ctx)) return;
        try {
            const col = galleryCollection();
            if (!col) {
                ctx.status = 503;
                ctx.body = { message: 'MongoDB 未连接（群图库不可用）' };
                return;
            }
            const gid = String(ctx.query.gid || '').trim();
            if (!gid) {
                ctx.status = 400;
                ctx.body = { message: '缺少 gid 参数' };
                return;
            }
            const gallery = String(ctx.query.gallery || '').trim();
            const page = Math.max(1, Number(ctx.query.page) || 1);
            const pageSize = Math.min(100, Math.max(1, Number(ctx.query.pageSize) || 24));
            const filter: Record<string, unknown> = { gid };
            if (gallery) filter.gallery_name = gallery;
            const [total, list] = await Promise.all([
                col.countDocuments(filter),
                col
                    .find(filter)
                    .sort({ created_at: -1, id: -1 })
                    .skip((page - 1) * pageSize)
                    .limit(pageSize)
                    .toArray(),
            ]);
            ctx.body = {
                total,
                page,
                pageSize,
                gid,
                gallery,
                list: list.map((d) => ({
                    _id: String(d._id),
                    id: d.id,
                    gid: d.gid,
                    gallery_name: d.gallery_name,
                    cosKey: d.cos_key,
                    aid: d.aid,
                    createdAt: d.created_at ? new Date(d.created_at).toISOString() : null,
                    imageUrl: d.cos_key ? cosUrl(d.cos_key) : '',
                    imageUrlRaw: d.cos_key ? cosUrl(d.cos_key, '') : '',
                })),
            };
        } catch (err) {
            ctx.status = 500;
            ctx.body = { message: `群图库查询失败: ${(err as Error).message}` };
        }
    });

    // SPA 页面与静态资源
    router.get('/settings', async (ctx) => {
        const ws = getWebSettings();
        if (!ws.enabled) {
            ctx.status = 403;
            ctx.type = 'text/plain; charset=utf-8';
            ctx.body = 'Web 设置页已禁用';
            return;
        }
        if (!fs.existsSync(SETTINGS_INDEX)) {
            ctx.status = 500;
            ctx.type = 'text/plain; charset=utf-8';
            ctx.body =
                '设置页前端未构建。请在仓库根目录执行: pnpm web:build\n产物应位于 public/settings/index.html';
            return;
        }
        sendFile(ctx, SETTINGS_INDEX);
    });

    // path-to-regexp v8：通配用 /settings/*path
    router.get('/settings/*path', async (ctx) => {
        const ws = getWebSettings();
        if (!ws.enabled) {
            ctx.status = 403;
            ctx.type = 'text/plain; charset=utf-8';
            ctx.body = 'Web 设置页已禁用';
            return;
        }
        if (!fs.existsSync(SETTINGS_DIST)) {
            ctx.status = 500;
            ctx.body = 'public/settings 不存在，请先 pnpm web:build';
            return;
        }

        const file = resolveStaticFile(ctx.path);
        if (file && sendFile(ctx, file)) return;

        // SPA fallback → index.html（前端路由预留）
        if (fs.existsSync(SETTINGS_INDEX)) {
            sendFile(ctx, SETTINGS_INDEX);
            return;
        }
        ctx.status = 404;
        ctx.body = 'Not Found';
    });
}

/** 可选中间件：记录设置页访问 */
export async function settingsAccessLog(ctx: Context, next: Next) {
    if (ctx.path.startsWith('/settings') || ctx.path.startsWith('/api/settings')) {
        if (typeof log !== 'undefined') {
            log.debug(`[web-settings] ${ctx.method} ${ctx.path} ip=${ctx.ip}`);
        }
    }
    await next();
}
