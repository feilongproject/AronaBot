<script setup lang="ts">
import { onMounted, ref } from 'vue';
import {
    fetchTwitterRedis,
    saveTwitterRedis,
    type TwitterPushTypes,
    type TwitterRedisAccount,
} from '../api';

const TYPE_KEYS: { key: keyof TwitterPushTypes; label: string }[] = [
    { key: 'tweet', label: '原创' },
    { key: 'retweet', label: '转推' },
    { key: 'quote', label: '引用' },
    { key: 'reply', label: '回复' },
];

const loading = ref(false);
const saving = ref(false);
const error = ref('');
const status = ref('');
const proxyOverride = ref('');
const accounts = ref<TwitterRedisAccount[]>([]);

async function load() {
    loading.value = true;
    error.value = '';
    status.value = '';
    try {
        const data = await fetchTwitterRedis();
        proxyOverride.value = data.proxyOverride || '';
        accounts.value = data.accounts || [];
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err);
    } finally {
        loading.value = false;
    }
}

async function save() {
    saving.value = true;
    error.value = '';
    status.value = '';
    try {
        const res = await saveTwitterRedis({
            proxyOverride: proxyOverride.value.trim(),
            accounts: accounts.value.map((a) => ({
                key: a.key,
                pushTypes: { ...a.pushTypes },
            })),
        });
        const message = res.message || '已保存';
        await load();
        status.value = message;
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err);
    } finally {
        saving.value = false;
    }
}

onMounted(load);
</script>

<template>
    <div class="space-y-4 rounded-xl border border-slate-700/80 bg-slate-950/40 p-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
                <h3 class="text-sm font-semibold text-slate-200">Redis 运行时配置</h3>
                <p class="mt-0.5 text-xs text-slate-500">
                    订阅关系与账号推送类型存于 Redis（twitterPush:subscriptions），保存后立即生效。
                </p>
            </div>
            <button
                type="button"
                class="rounded-lg border border-slate-600 px-3 py-1 text-sm text-slate-300 transition hover:border-sky-500 hover:text-sky-300 disabled:opacity-50"
                :disabled="loading || saving"
                @click="load"
            >
                刷新
            </button>
        </div>

        <p v-if="error" class="text-xs text-rose-300">{{ error }}</p>
        <p v-if="status" class="text-xs text-emerald-300">{{ status }}</p>

        <div class="space-y-1.5">
            <label class="block text-sm font-medium text-slate-300">
                运行时代理覆盖 (twitterPush:proxyUrl)
            </label>
            <input
                v-model="proxyOverride"
                autocomplete="off"
                spellcheck="false"
                placeholder="http://127.0.0.1:10809；留空并保存即清除覆盖"
                class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 outline-none transition placeholder:text-slate-600 focus:border-sky-500 focus:ring-2 focus:ring-sky-500/25"
            />
            <p class="text-xs leading-relaxed text-slate-500">
                运行时值优先于上方 proxyUrl 配置；仅支持 http/https。
            </p>
        </div>

        <div class="space-y-2">
            <div class="flex items-center justify-between">
                <span class="text-sm font-medium text-slate-300">订阅账号推送类型</span>
                <span class="text-xs text-slate-500">{{ accounts.length }} 个账号</span>
            </div>
            <div
                v-if="!accounts.length && !loading"
                class="rounded-lg border border-dashed border-slate-700 px-3 py-4 text-center text-xs text-slate-500"
            >
                暂无订阅，使用 /推特订阅 命令添加
            </div>
            <div
                v-for="account in accounts"
                :key="account.key"
                class="space-y-1.5 rounded-lg border border-slate-700/80 bg-slate-900/40 p-3"
            >
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="text-sm text-slate-200">
                        {{ account.displayName ? `${account.displayName} ` : ''
                        }}<span class="font-mono text-slate-400">@{{ account.screenName }}</span>
                    </div>
                    <div class="text-xs text-slate-500">
                        目标 {{ account.targets.filter((t) => t.enable).length }}/{{
                            account.targets.length
                        }}
                    </div>
                </div>
                <div class="flex flex-wrap gap-x-4 gap-y-1">
                    <label
                        v-for="item in TYPE_KEYS"
                        :key="item.key"
                        class="inline-flex cursor-pointer items-center gap-1.5 text-xs text-slate-300"
                    >
                        <input
                            v-model="account.pushTypes[item.key]"
                            type="checkbox"
                            class="h-3.5 w-3.5 accent-sky-500"
                        />
                        {{ item.label }}
                    </label>
                </div>
                <p v-if="account.targets.length" class="text-[11px] leading-relaxed text-slate-500">
                    目标:
                    {{
                        account.targets
                            .map((t) => `${t.name || t.id}${t.enable ? '' : '（已停用）'}`)
                            .join('、')
                    }}
                </p>
            </div>
        </div>

        <div class="flex flex-wrap items-center gap-3">
            <button
                type="button"
                class="rounded-lg border border-sky-500/70 bg-sky-500/15 px-3 py-1.5 text-sm text-sky-200 transition hover:bg-sky-500/25 disabled:opacity-50"
                :disabled="loading || saving"
                @click="save"
            >
                {{ saving ? '保存中…' : '保存 Redis 配置' }}
            </button>
            <span class="text-xs text-slate-500">只修改推送类型与运行时代理，不改动订阅目标。</span>
        </div>
    </div>
</template>
