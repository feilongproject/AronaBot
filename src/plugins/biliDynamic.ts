/// <reference lib="dom" />
import axios from 'axios';
import imageSize from 'image-size';
import * as puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'fs';
import { BiliDynamic, DynamicPushList, BiliUserCard } from '../types/Dynamic';
import { sendToAdmin } from '../libs/common';
import {
    IMessageC2C,
    IMessageDIRECT,
    IMessageGROUP,
    IMessageGUILD,
    MessageType,
} from '../libs/IMessageEx';
import config from '../../config/config';
import { mailerError } from '../libs/mailer';

const browserCkFile = `${_path}/data/ck.json`;
const dynamicPushFilePath = `${_path}/data/dynamicPush.ts`;
const userAgent =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 Edg/133.0.0.0';
const userAgentAndroid =
    'Mozilla/5.0 (Linux; Android 8.0.0; SM-G955U Build/R16NW) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

export async function mainCheck(
    msg?: IMessageGUILD | IMessageDIRECT | IMessageGROUP | IMessageC2C,
) {
    if ((await redis.get('devEnv')) && !devEnv) return;
    await msg?.sendMsgEx({ content: `${devEnv},checking` });

    const dynamicPushList: DynamicPushList.Root = (await import(dynamicPushFilePath)).pushList; // 推送列表
    await initBrowser();

    const dynamicItems = await getNewDynamic()
        .catch((err) => {
            if (devEnv) log.error(err);
            const _err = `api出错: ${strFormat(err)}`.replaceAll('.', ',');
            return (msg ? msg.sendMsgEx({ content: _err }) : sendToAdmin(_err)).then(() => {});
        })
        .catch((err) => {});
    if (!dynamicItems)
        return await msg?.sendMsgEx(`未获取到动态列表: ${JSON.stringify(dynamicItems)}`);

    // debugger;
    if (devEnv) await msg?.sendMsgEx({ content: `检测到 ${dynamicItems.items.length} 个动态` });

    for (const item of dynamicItems.items) {
        // 检查每个动态
        const { id_str: dynamicId } = item;
        const userId = item.modules.module_author.mid;
        const bUser = dynamicPushList.find((v) => v.id.toString() === userId.toString());
        if (!bUser) continue; // 不在列表中跳过

        const idPushed = await redis.hmGet(
            `biliMessage:idPushed:${dynamicId}`,
            bUser.list.map((v) => v.id),
        );
        const notPushedList = bUser.list.filter((_, i) => !idPushed[i]).filter((v) => v.enable);
        if (!notPushedList.length) continue; // 跳过已推送完毕列表
        log.info(`正在推送 ${bUser.name} ${dynamicId}`);

        if (devEnv) log.debug(`pushing ${userId}-${dynamicId}`);
        const imageKey = `${userId}-${dynamicId}-${new Date().getTime()}.png`;

        try {
            await msg?.sendMsgEx({ content: `开始截图 ${dynamicId}` });
            const imageBuffer = await screenshot(
                dynamicId,
                item.modules.module_author.pub_ts.toString(),
                30,
            );
            debugger;
            if (!imageBuffer || !imageBuffer.length) {
                log.error(`screenshot(${dynamicId}) not return buff, div not found`);
                await sendToAdmin(`screenshot(${dynamicId}) not return buff, div not found`);
                return;
            }
            writeFileSync(`${config.imagesOut}/bili-${imageKey}`, imageBuffer);
            await cosPutObject({ Key: `biliDynamic/${imageKey}`, Body: imageBuffer });
            if (devEnv) log.debug(`${config.imagesOut}/bili-${imageKey}`);

            for (const pushInfo of notPushedList) {
                // 检查未推送的
                await dynamicPush(dynamicId, pushInfo, item, imageKey, imageBuffer);
                await sleep(5 * 1000);
            }
        } catch (err) {
            await mailerError(
                { bUser, dynamicId, imageKey, notPushedList, idPushed, item },
                err instanceof Error ? err : new Error(strFormat(err)),
            ).catch((err) => log.error(err));
            await sleep(10 * 1000);
            continue;
        }
    }

    delete require.cache[dynamicPushFilePath];
}

async function dynamicPush(
    dynamicId: string,
    pushInfo: DynamicPushList.PushInfo,
    item: BiliDynamic.Item,
    imageKey: string,
    imageBuffer: Buffer,
) {
    const openId = Object.entries(config.bots[botType].groupMap).find(
        ([, realId]) => realId == pushInfo.id,
    )?.[0];
    if (!openId) {
        log.error(`dynamicPush: 未在 groupMap 找到群 openId, pushInfo.id=${pushInfo.id}`);
        return;
    }

    // 优先使用该群最近交互的 eventId，便于主动消息窗口内发送
    const eventId = await redis.get(`groupLastestEventId:${botType}:${openId}`);
    const msg = new IMessageGROUP(
        {
            group_id: openId,
            group_openid: openId,
            event_id: eventId || undefined,
            content: '',
            timestamp: new Date().toISOString(),
            author: { id: '', username: '', bot: true },
            message_scene: { source: 'dynamicPush', ext: [] },
        } as any,
        false,
    );

    const imageUrl = cosUrl(
        `biliDynamic/${imageKey}`,
        imageBuffer.length < 4 * 1000 * 1000 ? '' : undefined,
    );
    const { width: imgWidth, height: imgHeight } = imageSize(imageBuffer);

    await msg.sendMarkdown({
        // imageUrl: imageUrl,
        content:
            `${devEnv ? 'dev ' : ''}${item?.modules?.module_author?.name || '<未知>'} 更新了一条动态\n` +
            `[🔗https://t.bilibili.com/${item.id_str}](https://t.bilibili.com/${item.id_str})\n` +
            `![gui #${imgWidth}px #${imgHeight}px](${imageUrl})`,
        ref: false,
    });

    return redis.hSet(`biliMessage:idPushed:${dynamicId}`, pushInfo.id, pushInfo.id);
}

async function getNewDynamic(type = 'all', page = 1) {
    const list = await axios<BiliDynamic.SpaceListRoot>({
        url: `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/all`,
        params: {
            timezone_offset: '-480',
            type: type,
            page: page,
            features: 'itemOpusStyle',
        },
        headers: {
            Cookie: await getCookie(),
            'User-Agent': userAgent,
        },
        timeout: 10 * 1000,
    }).then((res) => res.data);

    if (list.code !== 0) throw new Error(JSON.stringify(list));

    return list.data;
}

export async function getUserCard(userId: string): Promise<BiliUserCard.Root> {
    // https://api.bilibili.com/x/web-interface/card?mid=1
    return axios<BiliUserCard.Root>({
        url: `https://api.bilibili.com/x/web-interface/card?mid=${userId}`,
        headers: {
            'User-Agent': userAgent, // userAgent,
            Cookie: await getCookie(),
            'accept-language': 'en,zh-CN;q=0.9,zh;q=0.8',
        },
    }).then((res) => res.data);
}

/** 获取 cookie 过期时间（秒）；SESSDATA 的值内嵌过期时间，无法判断时视为有效 */
function getCookieExpires(cookie: puppeteer.Cookie): number {
    if (cookie.expires && cookie.expires > 0) return cookie.expires;
    if (cookie.name === 'SESSDATA') {
        try {
            const expires = Number(decodeURIComponent(cookie.value).split(',')[1]);
            if (Number.isFinite(expires) && expires > 0) return expires;
        } catch {}
    }
    return Infinity;
}

/** 剔除过期 cookie；某域 SESSDATA 已过期时，同时丢弃该域残留的 bili_jct */
function filterValidBiliCookies(cookies: puppeteer.Cookie[]): puppeteer.Cookie[] {
    const now = Date.now() / 1000;
    const expiredSessDomains = new Set(
        cookies
            .filter((v) => v.name === 'SESSDATA' && getCookieExpires(v) <= now)
            .map((v) => v.domain),
    );
    return cookies.filter(
        (v) =>
            getCookieExpires(v) > now &&
            !(expiredSessDomains.has(v.domain) && ['SESSDATA', 'bili_jct'].includes(v.name)),
    );
}

//参考: https://github.com/SocialSisterYi/bilibili-API-collect/issues/686
export async function getCookie(): Promise<string> {
    await initBrowser();

    // 同名 cookie 会同时存在于 .bilibili.com / .bilibili.cn 等多个域，
    // 必须去重并剔除过期项，否则请求头会出现多个 SESSDATA，B 站取最后一个导致 -101
    const cookies = filterValidBiliCookies(await browser.cookies()).filter((v) =>
        ['SESSDATA', 'bili_jct'].includes(v.name),
    );
    const domainWeight = (domain: string) => {
        if (domain === '.bilibili.com' || domain === 'bilibili.com') return 3;
        if (domain.endsWith('bilibili.com')) return 2;
        if (domain.endsWith('bilibili.cn')) return 1;
        return 0;
    };
    const pick = (name: string) =>
        cookies
            .filter((v) => v.name === name)
            .sort(
                (a, b) =>
                    domainWeight(b.domain) - domainWeight(a.domain) ||
                    getCookieExpires(b) - getCookieExpires(a),
            )[0];

    const sessdata = pick('SESSDATA');
    if (!sessdata) throw 'cookie关键参数 SESSDATA 未找到或已过期';
    // bili_jct 优先与 SESSDATA 同域，避免混用不同登录态的 cookie
    const biliJct =
        cookies.find((v) => v.name === 'bili_jct' && v.domain === sessdata.domain) ??
        pick('bili_jct');
    if (!biliJct) throw 'cookie关键参数 bili_jct 未找到';

    if (devEnv) {
        const expires = getCookieExpires(sessdata);
        log.debug(
            `getCookie: SESSDATA@${sessdata.domain}, expires=${
                Number.isFinite(expires) ? new Date(expires * 1000).toISOString() : 'unknown'
            }`,
        );
    }
    return `SESSDATA=${sessdata.value}; bili_jct=${biliJct.value}`;
}

/**
 * 测试推送用，输入动态链接后缀数字部分即可，如 https://t.bilibili.com/123456789 则输入 123456789
 * @param msg 消息体
 */
export async function biliDynamicByid(msg: IMessageGROUP | IMessageC2C) {
    const dynamicId = msg.content.match(/\d+/)?.[0];
    if (!dynamicId) return;
    if (!adminId.includes(msg.author.id)) return;

    await initBrowser();
    const imageBuffer = await screenshot(dynamicId, '');
    if (!imageBuffer) return msg.sendMsgEx({ content: `imageBuffer not found` });

    const imageKey = `233114659-${dynamicId}-${new Date().getTime()}.png`; // 注意，这里为用户 id

    writeFileSync(`${config.imagesOut}/bili-${imageKey}`, imageBuffer);
    await cosPutObject({ Key: `biliDynamic/${imageKey}`, Body: imageBuffer });
    if (devEnv) log.debug(`${config.imagesOut}/bili-${imageKey}`);

    const dynamicPushList: DynamicPushList.Root = (await import(dynamicPushFilePath)).pushList;
    const pushInfo: DynamicPushList.PushInfo = {
        id: '874688335',
        name: '测试群',
        type: MessageType.GROUP,
        enable: true,
    };
    const item: BiliDynamic.Item = { id_str: dynamicId } as any;
    await dynamicPush(dynamicId, pushInfo, item, imageKey, imageBuffer);

    // const imageUrl = cosUrl(
    //     `biliDynamic/${imageKey}`,
    //     imageBuffer.length < 4 * 1000 * 1000 ? '' : undefined,
    // );

    // await msg.sendMsgEx({
    //     imageUrl: imageUrl,
    //     content: `${imageKey}`,
    // });
}

async function screenshot(
    dynamicId: string,
    pubTs: string,
    quality = 50,
): Promise<Buffer | undefined> {
    const page = await browser.newPage();
    await page.setUserAgent({ userAgent: userAgentAndroid });
    await page.setViewport({
        width: 500,
        height: 800,
        deviceScaleFactor: 3,
        isMobile: true,
    });
    await page.goto(`https://t.bilibili.com/${dynamicId}`, {
        waitUntil: ['networkidle0', 'domcontentloaded'],
    });
    if (await page.$('#app > div > div > div.launch-app-btn.opus-module-blocked'))
        await page.reload({ waitUntil: ['networkidle0', 'domcontentloaded'] });
    await page.waitForNetworkIdle({
        idleTime: 1000,
        concurrency: 0,
    });

    await page.evaluate(() => {
        document.querySelector(`body > div.geetest_panel.geetest_wind`)?.remove(); //删除验证码遮罩
        const r = '#app > div > div';
        document
            .querySelector(`#app > div > m-open-app.m-open-app.fixed-openapp.dynamic-float-btn`)
            ?.remove(); // 删除打开 app
        document.querySelector(
            `#app > div > m-open-app.m-open-app.card-wrap > div > div.dyn-header > div.dyn-header__right > div`,
        ); // 删除关注按钮

        document.querySelector('.opus-nav')?.remove(); //删除nav
        document.querySelector(`${r}.m-navbar`)?.remove(); //删除nav
        document.querySelector(`${r}.openapp-dialog.large`)?.remove(); //删除阴影遮罩
        document.querySelector(`${r}.v-switcher.v-switcher--fluid`)?.remove(); //删除"评论"

        document.querySelector(`${r}.launch-app-btn.card-wrap > div > div.dyn-share`)?.remove(); //删除分享至 (dynamic)
        document
            .querySelector(
                `${r}.launch-app-btn.card-wrap > div > div.dyn-header > div.dyn-header__right`,
            )
            ?.remove(); //删除"关注"按钮 (dynamic)
        document
            .querySelector(
                `${r}.launch-app-btn.card-wrap > div > div.dyn-content > div.dyn-content__orig.reference > div.dyn-content__orig__additional`,
            )
            ?.remove(); //删除"相关游戏" (dynamic)

        document.querySelector(`${r}.launch-app-btn.float-openapp.opus-float-btn`)?.remove(); //删除"打开app"按钮
        document
            .querySelector(`${r}.opus-modules > div.opus-module-content.limit`)
            ?.classList.remove('limit'); //"展开阅读全文" (opus)
        document
            .querySelector(`${r}.opus-modules > div.opus-module-content > div.opus-read-more`)
            ?.remove(); //删除"展开阅读全文"阴影 (opus)
        document
            .querySelector(`${r}.opus-modules > div.opus-module-content > div.link-card-para`)
            ?.remove(); //删除"相关游戏" (opus)
        document
            .querySelector(
                `${r}.opus-modules > div.opus-module-author > div.launch-app-btn.opus-module-author__action`,
            )
            ?.remove(); //删除"关注"按钮 (opus)

        document.getElementsByClassName('m-fixed-openapp')?.[0]?.remove();
        document.getElementsByClassName('openapp-dialog')?.[0]?.remove();
        document.getElementsByClassName('dyn-header__following')?.[0]?.remove();

        document.querySelector<HTMLElement>('.opus-read-more')?.click();
        setTimeout(() => {
            document
                .querySelector<HTMLElement>('div.v5-dialog__action.v5-dialog__action--left')
                ?.click();
        }, 1000 * 1);
        // 点击打开app按钮，展开更多
    });
    await sleep(1000 * 2); // 等待展开动画
    // debugger;
    const _ =
        (await page.$('.dyn-card')) ||
        (await page.$('.opus-modules')) ||
        (await page.$('#app > div'));
    if (!_) {
        await page.close();
        return undefined;
    }
    const clip = {
        x: 0,
        y: 0,
        width: await _.evaluate((_: any) => _.scrollWidth || _?.offsetWidth),
        height: Math.min(5000, await _.evaluate((_: any) => _.scrollHeight || _?.offsetHeight)),
    };

    const b64 = await _.screenshot({
        type: 'jpeg',
        encoding: 'base64',
        quality,
        clip: clip,
    });
    // debugger;
    writeFileSync(browserCkFile, strFormat(filterValidBiliCookies(await global.browser.cookies())));
    if (!devEnv) await page.close();
    return Buffer.from(b64, 'base64') || undefined;
}

export async function getDynamicInfo(dynamicId: string): Promise<BiliDynamic.InfoRoot> {
    return axios<BiliDynamic.InfoRoot>({
        url: `https://api.bilibili.com/x/polymer/web-dynamic/v1/detail?id=${dynamicId}`,
        headers: {
            'User-Agent': userAgent, // userAgent,
            Cookie: await getCookie(),
            'accept-language': 'en,zh-CN;q=0.9,zh;q=0.8',
        },
    }).then((res) => res.data);
}

async function initBrowser() {
    if (!global.browser || !browser.connected)
        global.browser = await puppeteer.launch({
            // headless: true,
            headless: !process.env.DISPLAY,
            args: ['--no-sandbox'],
            protocolTimeout: 240000,
        });

    const cookies = filterValidBiliCookies(
        JSON.parse(readFileSync(browserCkFile).toString() || '[]'),
    );
    cookies.map((v) => delete v.sameSite);
    await browser.setCookie(...cookies);
}
