import OpenAI, { APIPromise } from 'openai';
import { ChatCompletion, ChatCompletionCreateParamsNonStreaming } from 'openai/resources';
import { mailerError } from '../libs/mailer';
import { IMessageGROUP } from '../libs/IMessageEx';
import config from '../../config/config';

/** aiTranslate.baseURL 留空时的缺省值（阿里云百炼 OpenAI 兼容接口） */
const DEFAULT_TRANSLATE_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

/** 读取配置的 baseURL：留空回落缺省；去掉尾部斜杠避免拼接出 // */
function resolveTranslateBaseURL(): string {
    const configured = String(config.aiTranslate.baseURL ?? '').trim();
    return (configured || DEFAULT_TRANSLATE_BASE_URL).replace(/\/+$/, '');
}

const openai = new OpenAI({
    apiKey: config.aiTranslate.apiKey,
    baseURL: resolveTranslateBaseURL(),
});

export async function translate(msg: IMessageGROUP) {
    if (
        ![
            '4EED09912319896C18B10D226E572BB5',
            '065510E7B82601CE7A1F76C021743D25',
            '57A9BFF9A91410926173B10A33E18E3D',
            'BDDD328FA39B05B30C88D111CB5F162B',
        ].includes(msg.group_id)
    )
        return;
    // 设置页热加载后同步最新 apiKey / baseURL
    openai.apiKey = config.aiTranslate.apiKey;
    openai.baseURL = resolveTranslateBaseURL();
    const postData: ChatCompletionCreateParamsNonStreaming = JSON.parse(
        JSON.stringify(config.aiTranslate.createParams),
    );

    const translateContent = msg.content
        .replace(/\/?.?翻译/, '')
        .trim()
        .replace(`^<@[0-9A-F]+>`, '');
    log.debug('translateContent:', translateContent);
    if (!translateContent) return msg.sendMsgEx({ content: `请输入需要翻译的内容` });
    const loadingMsg = await msg
        .sendMsgEx({ content: `正在翻译中，请稍后\n(使用模型: ${postData.model})` })
        .catch((err) => log.error(err));
    if (!loadingMsg) return msg.sendMsgEx({ content: `发送失败，请稍后再试` });

    postData.messages.push({ role: 'user', content: translateContent });

    const translated = await getTranslated(postData);
    log.debug('translated:', JSON.stringify(translated, null, 4));
    if (typeof translated == 'string') return msg.sendMsgEx({ content: translated });

    const text: string = formalizeQuotation(translated.choices[0].message.content || '')
        .replaceAll('...', '…')
        .replaceAll('.', '。')
        .replaceAll(',', '，');
    return msg
        .sendMarkdown({
            content: '返回结果:\n' + `\`\`\`text\n${text}\n\`\`\``,
            deleteMsgId: loadingMsg.result.id,
        })
        .catch((err) => {
            log.error('Error sending message:', err);
            return msg.sendMsgEx({
                content: `发送失败\n` + JSON.stringify(err).replaceAll('.', ','),
            });
        });
}

async function getTranslated(
    postData: ChatCompletionCreateParamsNonStreaming,
): Promise<APIPromise<ChatCompletion> | string> {
    for (let i = 0; i < 5; i++) {
        let text;
        log.debug(`第 ${i + 1} 次尝试获取翻译结果`);
        try {
            const completion = await openai.chat.completions.create(postData);
            if (completion.choices[0].message.content) return completion;
        } catch (err) {
            await mailerError({ postData, text }, new Error(err as any));
        }
    }

    return '多次重试未能获取到有效内容，请稍后再试';
}

function contentTokenizer(content: string) {
    const contentToken: ContentToken[] = [];
    let currentPos = 0;
    let quotationMarkCount = 0;
    let singleQuotationMarkCount = 0;
    while (currentPos < content.length) {
        const currentChar = content[currentPos];
        if (['"', '＂', '“', '”', '「', '」'].includes(currentChar)) {
            quotationMarkCount++;
            contentToken.push({
                type: 'QuotationMark',
                value: quotationMarkCount % 2 === 0 ? 'Close' : 'Open',
            });
            currentPos++;
            continue;
        }

        if (["'", '＇', '‘', '’', '『', '』'].includes(currentChar)) {
            singleQuotationMarkCount++;
            contentToken.push({
                type: 'SingleQuotationMark',
                value: singleQuotationMarkCount % 2 === 0 ? 'Close' : 'Open',
            });
            currentPos++;
            continue;
        }

        contentToken.push({
            type: 'Text',
            value: currentChar,
        });
        currentPos++;
    }
    return contentToken;
}

function quotationFormalizer(content: ContentToken[]) {
    let contentString = '';
    for (const token of content) {
        if (token.type === 'QuotationMark') {
            contentString += token.value === 'Open' ? '“' : '”';
        } else if (token.type === 'SingleQuotationMark') {
            contentString += token.value === 'Open' ? '‘' : '’';
        } else {
            contentString += token.value;
        }
    }
    return contentString;
}

function formalizeQuotation(content: string) {
    const contentToken = contentTokenizer(content);
    return quotationFormalizer(contentToken);
}

interface ContentToken {
    type: 'Text' | 'QuotationMark' | 'SingleQuotationMark';
    value: string;
}
