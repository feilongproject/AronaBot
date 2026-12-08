const TOKEN_KEY = 'arona_settings_token';

export type SettingsMeta = {
    configPath?: string;
    botType?: string | null;
    devEnv?: boolean;
    hint?: string;
    hotReload?: {
        applied: string[];
        deferred: string[];
    };
};

export type ConfigResponse = SettingsMeta & {
    config: Record<string, unknown>;
    /** 解析后的全局 rootPath（空配置时 = cwd） */
    rootPathResolved?: string;
    /** JSON Schema（字段说明） */
    schema?: Record<string, unknown> | null;
};

export type AIConfigResponse = SettingsMeta & {
    config: Record<string, unknown>;
    /** settings.json 中的 bot 键列表（activeBot 候选） */
    botNames?: string[];
    /** JSON Schema（字段说明） */
    schema?: Record<string, unknown> | null;
};

function getToken(): string {
    return sessionStorage.getItem(TOKEN_KEY) || '';
}

export function setToken(token: string | null) {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
}

export function hasToken(): boolean {
    return Boolean(getToken());
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const headers = new Headers(options.headers || {});
    if (!headers.has('Content-Type') && options.body) {
        headers.set('Content-Type', 'application/json');
    }
    const token = getToken();
    if (token) headers.set('X-Settings-Token', token);

    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const message =
            (data as { message?: string; msg?: string }).message ||
            (data as { msg?: string }).msg ||
            res.statusText ||
            '请求失败';
        throw new Error(message);
    }
    return data as T;
}

export function auth() {
    return request<{ ok: boolean; botType: string | null; devEnv: boolean }>('/api/settings/auth');
}

export function fetchConfig() {
    return request<ConfigResponse>('/api/settings/config');
}

export function saveConfig(config: unknown) {
    return request<ConfigResponse>('/api/settings/config', {
        method: 'PUT',
        body: JSON.stringify({ config }),
    });
}

export function fetchAIConfig() {
    return request<AIConfigResponse>('/api/settings/ai');
}

export function saveAIConfig(config: unknown) {
    return request<AIConfigResponse>('/api/settings/ai', {
        method: 'PUT',
        body: JSON.stringify({ config }),
    });
}

export type AIApiTestKind = 'chat' | 'vision' | 'search';

export type AIApiTestResponse = {
    ok: boolean;
    kind: AIApiTestKind;
    baseURL: string;
    model: string;
    message: string;
    ping: {
        ok: boolean;
        latencyMs: number;
        content: string;
        error?: string;
    };
    models: {
        ok: boolean;
        count: number;
        currentListed: boolean | null;
        sample: string[];
        error?: string;
    };
    balance?: {
        available: boolean;
        currency: string;
        total: string;
        granted: string;
        toppedUp: string;
    };
    warning?: string;
    /** 提交给上游的请求体 */
    apiRequest?: unknown;
    /** 上游 chat.completions 原始响应 */
    apiResponse?: unknown;
};

/** 结构化输出模式：配置项直选，不按模型名筛选 */
export type StructuredOutputMode = 'off' | 'json_object' | 'json_schema';

export const STRUCTURED_OUTPUT_MODES: readonly StructuredOutputMode[] = [
    'off',
    'json_object',
    'json_schema',
] as const;

/** 用当前表单值测试对话 / 看图 / 联网搜索 API，无需先保存 */
export async function testAIApi(body: {
    kind: AIApiTestKind;
    baseURL?: string;
    apiKey?: string;
    model?: string;
    structuredOutputMode?: StructuredOutputMode | string;
}) {
    try {
        return await request<AIApiTestResponse>('/api/settings/ai/test', {
            method: 'POST',
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(35000),
        });
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/not found/i.test(msg) || /找不到/i.test(msg)) {
            throw new Error('后端尚未加载测试接口，请重启 bot 进程后再试');
        }
        throw e;
    }
}

// —— 表情包图库 ——

export type StickerItem = {
    _id: string;
    summary: string;
    tags: string[];
    emotionTags?: string[];
    styleTags?: string[];
    sceneTags?: string[];
    contentTags?: string[];
    subjectTags?: string[];
    status: string;
    nsfwRisk: string;
    isMeme: boolean;
    width?: number;
    height?: number;
    byteSize?: number;
    useCount: number;
    ts: string | null;
    groupOpenid: string;
    captureAuthorId: string;
    imageUrl: string;
};

export type StickerListResponse = {
    total: number;
    page: number;
    pageSize: number;
    stats: Record<string, number>;
    list: StickerItem[];
};

export function fetchStickers(params: {
    q?: string;
    status?: string;
    page?: number;
    pageSize?: number;
}): Promise<StickerListResponse> {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.status) sp.set('status', params.status);
    sp.set('page', String(params.page || 1));
    sp.set('pageSize', String(params.pageSize || 24));
    return request<StickerListResponse>(`/api/settings/stickers?${sp.toString()}`);
}

export function setStickerStatus(_id: string, status: string) {
    return request<{ ok: boolean }>('/api/settings/stickers/status', {
        method: 'POST',
        body: JSON.stringify({ _id, status }),
    });
}

/** 编辑摘要 / 标签 */
export function updateSticker(
    _id: string,
    data: {
        summary?: string;
        tags?: string[] | string;
        emotionTags?: string[] | string;
        styleTags?: string[] | string;
        sceneTags?: string[] | string;
        contentTags?: string[] | string;
        subjectTags?: string[] | string;
    },
) {
    return request<{
        ok: boolean;
        _id: string;
        summary: string;
        tags: string[];
        emotionTags?: string[];
        styleTags?: string[];
        sceneTags?: string[];
        contentTags?: string[];
        subjectTags?: string[];
    }>('/api/settings/stickers/update', {
        method: 'POST',
        body: JSON.stringify({ _id, ...data }),
    });
}

export function deleteStickers(ids: string[]) {
    return request<{ ok: boolean; deleted: number; failed: string[] }>(
        '/api/settings/stickers/delete',
        { method: 'POST', body: JSON.stringify({ ids }) },
    );
}

// —— 群命名图库（annal 添加xxx / 来点xxx）——

export type GallerySummaryItem = {
    gallery_name: string;
    count: number;
    latestTs: string | null;
};

export type GalleryGroupSummary = {
    /** 真实群号（groupMap 映射后） */
    gid: string;
    imageCount: number;
    galleryCount: number;
    galleries: GallerySummaryItem[];
};

export type GalleryListResponse = {
    total: number;
    groups: GalleryGroupSummary[];
};

export type GalleryImageItem = {
    _id: string;
    id: number;
    gid: string;
    gallery_name: string;
    cosKey: string;
    /** 上传者 openid */
    aid: string;
    createdAt: string | null;
    /** 压缩预览图（!Image3500K） */
    imageUrl: string;
    /** 原图 */
    imageUrlRaw: string;
};

export type GalleryImagesResponse = {
    total: number;
    page: number;
    pageSize: number;
    gid: string;
    gallery: string;
    list: GalleryImageItem[];
};

export function fetchGalleries(): Promise<GalleryListResponse> {
    return request<GalleryListResponse>('/api/settings/galleries');
}

export function fetchGalleryImages(params: {
    gid: string;
    gallery?: string;
    page?: number;
    pageSize?: number;
}): Promise<GalleryImagesResponse> {
    const sp = new URLSearchParams();
    sp.set('gid', params.gid);
    if (params.gallery) sp.set('gallery', params.gallery);
    sp.set('page', String(params.page || 1));
    sp.set('pageSize', String(params.pageSize || 24));
    return request<GalleryImagesResponse>(`/api/settings/galleries/images?${sp.toString()}`);
}

export function fetchSchema() {
    return request<Record<string, unknown>>('/api/settings/schema');
}

/**
 * 从 JSON Schema 取 description。
 * path 示例：`studentInfo`、`redis.socket.host`、`images.characters`、`bots.appID`（走 $defs.bot）
 */
export function schemaDescription(
    schema: Record<string, unknown> | null | undefined,
    propPath: string,
): string {
    if (!schema || !propPath) return '';
    const parts = propPath.split('.').filter(Boolean);
    let node: any = schema;

    for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        // bots.<BotName>.xxx → 跳过实例名，用 $defs.bot
        if (p === 'bots' && parts.length > 2 && node?.properties?.bots) {
            node = (schema as any).$defs?.bot || node.properties.bots;
            // 下一节是 bot 实例名，再下一节才是字段
            if (i + 1 < parts.length) {
                i += 1; // skip AronaBot 等
            }
            continue;
        }

        const props = node?.properties;
        if (props && props[p]) {
            node = props[p];
            continue;
        }
        // 回退 $defs.bot
        const botProps = (schema as any).$defs?.bot?.properties;
        if (botProps?.[p]) {
            node = botProps[p];
            continue;
        }
        return '';
    }

    return typeof node?.description === 'string' ? node.description : '';
}

/** 推特推送 Redis 运行时配置（订阅账号 + 账号推送类型 + 运行时代理） */
export type TwitterPushTypes = {
    tweet: boolean;
    retweet: boolean;
    quote: boolean;
    reply: boolean;
};

export type TwitterRedisAccount = {
    key: string;
    screenName: string;
    displayName: string;
    pushTypes: TwitterPushTypes;
    targets: { type: string; id: string; name: string; enable: boolean }[];
};

export type TwitterRedisResponse = {
    ok: boolean;
    proxyOverride: string;
    accounts: TwitterRedisAccount[];
};

export function fetchTwitterRedis() {
    return request<TwitterRedisResponse>('/api/settings/twitter/redis');
}

export function saveTwitterRedis(data: {
    proxyOverride: string;
    accounts: { key: string; pushTypes: TwitterPushTypes }[];
}) {
    return request<{ ok: boolean; updated: number; proxyAction: string; message?: string }>(
        '/api/settings/twitter/redis',
        { method: 'PUT', body: JSON.stringify(data) },
    );
}
